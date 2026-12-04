// brainOS fork (multi-tenant Phase 6.3): the device bridge, inside the Gateway.
//
// The brainOS apps (Chrome side panel, VS Code / Cursor, brainOS Desktop) keep one WebSocket open to
// /browser-bridge (or /api/browser-bridge behind the proxy), signed in with their brainOS token
// (`?token=`, HS256, BRAINOS_JWT_SECRET) and `?client=browser|vscode|desktop`. Each socket belongs to
// the person's Gateway profile (by the token's email). Agent tools reach "this person's browser /
// editor / desktop" through callDevice; nothing crosses between people.
//
// Protocol (unchanged from brainOS's own bridge, so the apps don't change):
//   gateway -> app   { id, action, params }
//   app -> gateway   { id, ok: true, result } | { id, ok: false, error }
//   app -> gateway   { type: "hello", version, browser|editor|app, project } | { type: "context", project }
//   either way       { type: "ping" } / { type: "pong" }
//   app -> gateway   { type: "handoff", target, payload, ref }   (to the same person's other app)
//   app -> gateway   { type: "remote_ask" | "remote_cancel", ... } (queued for the front end: drainBridgeEvents)
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { isBrainosDeviceRevoked } from "../state/brainos-devices.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";

export const BRIDGE_PATHS = new Set(["/browser-bridge", "/api/browser-bridge"]);
export const BRIDGE_CLIENTS = ["browser", "vscode", "desktop"] as const;
export type BridgeClient = (typeof BRIDGE_CLIENTS)[number];

const DEFAULT_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_FRAME_BYTES = 8 * 1024 * 1024; // screenshots
const MAX_QUEUED_EVENTS = 1000;

const OFFLINE: Record<BridgeClient, string> = {
  browser:
    "The user's browser is not connected. Ask them to open the brainOS side panel in Chrome (click the brainOS icon in the toolbar) and try again.",
  vscode:
    "The user's code editor is not connected. Ask them to open the brainOS panel in VS Code or Cursor and sign in, then try again.",
  desktop:
    "The brainOS desktop app is not connected. Ask them to open brainOS Desktop and pick their project folder, then try again.",
};
const LABEL: Record<BridgeClient, string> = {
  browser: "browser",
  vscode: "editor",
  desktop: "desktop app",
};

type BridgeSocket = WebSocket & {
  profileId: string;
  email: string;
  userId: string;
  client: BridgeClient;
  device: string | null;
  connectedAt: number;
  isAlive: boolean;
  info?: {
    version?: unknown;
    browser?: unknown;
    editor?: unknown;
    app?: unknown;
    project?: string | null;
  };
};
type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  ws: BridgeSocket;
};

const sockets = new Map<string, Set<BridgeSocket>>(); // `${profileId}|${client}`
const pending = new Map<string, Pending>();
const queued: Array<{
  email: string;
  userId: string;
  client: BridgeClient;
  message: Record<string, unknown>;
}> = [];
let wss: WebSocketServer | undefined;
let sweep: NodeJS.Timeout | undefined;

const keyOf = (profileId: string, client: BridgeClient) => `${profileId}|${client}`;
const isClient = (value: unknown): value is BridgeClient =>
  typeof value === "string" && (BRIDGE_CLIENTS as readonly string[]).includes(value);
const clipName = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;

export type BrainosTokenClaims = {
  userId: string;
  email: string;
  orgId: string | null;
  device: string | null;
};

/** Verifies a brainOS sign-in token (HS256 JWT) with BRAINOS_JWT_SECRET. */
export function verifyBrainosToken(token: string, nowMs = Date.now()): BrainosTokenClaims | null {
  const secret = process.env.BRAINOS_JWT_SECRET?.trim();
  if (!secret || typeof token !== "string") {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [headerText, payloadText, signatureText] = parts as [string, string, string];
  try {
    const header = JSON.parse(Buffer.from(headerText, "base64url").toString("utf8")) as {
      alg?: string;
    };
    if (header.alg !== "HS256") {
      return null;
    }
    const expected = createHmac("sha256", secret).update(`${headerText}.${payloadText}`).digest();
    const actual = Buffer.from(signatureText, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return null;
    }
    const claims = JSON.parse(Buffer.from(payloadText, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const now = Math.floor(nowMs / 1000);
    if (typeof claims.exp === "number" && claims.exp <= now) {
      return null;
    }
    if (typeof claims.nbf === "number" && claims.nbf > now) {
      return null;
    }
    if (
      typeof claims.id !== "string" ||
      typeof claims.email !== "string" ||
      !claims.email.includes("@")
    ) {
      return null;
    }
    return {
      userId: claims.id,
      email: claims.email.trim().toLowerCase(),
      orgId: typeof claims.orgId === "string" ? claims.orgId : null,
      device: typeof claims.device === "string" ? claims.device : null,
    };
  } catch {
    return null;
  }
}

/** The person's Gateway profile for an email (the same one their trusted-proxy connection gets). */
export function profileIdForEmail(email: string): string {
  return ensureProfileForEmail(email).id;
}

function add(ws: BridgeSocket): void {
  const key = keyOf(ws.profileId, ws.client);
  if (!sockets.has(key)) {
    sockets.set(key, new Set());
  }
  sockets.get(key)!.add(ws);
}

function remove(ws: BridgeSocket): void {
  const key = keyOf(ws.profileId, ws.client);
  const set = sockets.get(key);
  if (set) {
    set.delete(ws);
    if (!set.size) {
      sockets.delete(key);
    }
  }
  for (const [id, call] of pending) {
    if (call.ws === ws) {
      clearTimeout(call.timer);
      pending.delete(id);
      const what =
        ws.client === "vscode"
          ? "editor extension"
          : ws.client === "desktop"
            ? "desktop app"
            : "extension";
      call.reject(new Error(`The brainOS ${what} disconnected before finishing.`));
    }
  }
}

/** The most recently connected app of this kind for this person. */
function socketFor(profileId: string, client: BridgeClient): BridgeSocket | null {
  let latest: BridgeSocket | null = null;
  for (const ws of sockets.get(keyOf(profileId, client)) ?? []) {
    if (ws.readyState === ws.OPEN && (!latest || ws.connectedAt > latest.connectedAt)) {
      latest = ws;
    }
  }
  return latest;
}

export function listDevices(profileId: string) {
  return BRIDGE_CLIENTS.flatMap((client) => {
    const ws = socketFor(profileId, client);
    if (!ws) {
      return [];
    }
    const app = ws.info?.editor ?? ws.info?.browser ?? ws.info?.app ?? null;
    return [
      {
        client,
        project: ws.info?.project ?? null,
        app: typeof app === "string" ? app : null,
        since: ws.connectedAt,
      },
    ];
  });
}

export function callDevice(
  profileId: string,
  client: BridgeClient,
  action: string,
  params: unknown = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const ws = socketFor(profileId, client);
  if (!ws) {
    return Promise.reject(new Error(OFFLINE[client]));
  }
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(
        new Error(
          `The ${LABEL[client]} did not finish "${action}" in ${Math.round(timeoutMs / 1000)}s.`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer, ws });
    ws.send(JSON.stringify({ id, action, params }));
  });
}

/** A one-way message to the person's newest app of that kind. False when none is connected. */
export function notifyDevice(
  profileId: string,
  client: BridgeClient,
  message: Record<string, unknown>,
): boolean {
  const ws = socketFor(profileId, client);
  if (!ws) {
    return false;
  }
  ws.send(JSON.stringify(message));
  return true;
}

/** Messages from apps that the front end handles (phone approvals); taken once. */
export function drainBridgeEvents() {
  return queued.splice(0);
}

function onMessage(ws: BridgeSocket, raw: unknown): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(String(raw)) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") {
    return;
  }
  if (msg.type === "ping") {
    ws.send(JSON.stringify({ type: "pong" }));
    return;
  }
  if (msg.type === "hello") {
    ws.info = {
      version: msg.version,
      browser: msg.browser,
      editor: msg.editor,
      app: msg.app,
      project: clipName(msg.project),
    };
    return;
  }
  if (msg.type === "context") {
    ws.info = { ...ws.info, project: clipName(msg.project) };
    return;
  }
  if (msg.type === "remote_ask" || msg.type === "remote_cancel") {
    queued.push({ email: ws.email, userId: ws.userId, client: ws.client, message: msg });
    if (queued.length > MAX_QUEUED_EVENTS) {
      queued.shift();
    }
    return;
  }
  // One of the person's apps hands something to another of their own (Chrome "Fix in code" -> editor).
  if (msg.type === "handoff") {
    const target =
      isClient(msg.target) && msg.target !== ws.client ? socketFor(ws.profileId, msg.target) : null;
    if (target) {
      target.send(JSON.stringify({ type: "handoff", from: ws.client, payload: msg.payload ?? {} }));
    }
    ws.send(
      JSON.stringify({
        type: "handoff_result",
        ref: msg.ref ?? null,
        ok: Boolean(target),
        error: target
          ? null
          : isClient(msg.target)
            ? OFFLINE[msg.target]
            : "That app is not connected.",
      }),
    );
    return;
  }
  const id = typeof msg.id === "string" ? msg.id : null;
  const call = id ? pending.get(id) : undefined;
  if (!id || !call || call.ws !== ws) {
    return; // only the socket that was asked may answer
  }
  clearTimeout(call.timer);
  pending.delete(id);
  if (msg.ok) {
    call.resolve(msg.result);
  } else {
    call.reject(
      new Error(typeof msg.error === "string" ? msg.error : "The browser action failed."),
    );
  }
}

function refuseUpgrade(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/**
 * Takes the upgrade when it is for the bridge; returns false for every other path. Authenticated by
 * the brainOS token alone (not the Gateway's own auth): the token is the person's sign-in.
 */
export function handleBrainosBridgeUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return false;
  }
  if (!BRIDGE_PATHS.has(url.pathname)) {
    return false;
  }
  const claims = verifyBrainosToken(url.searchParams.get("token") ?? "");
  if (!claims) {
    refuseUpgrade(socket, 401, "Unauthorized");
    return true;
  }
  let profileId: string;
  try {
    profileId = profileIdForEmail(claims.email);
    if (claims.device && isBrainosDeviceRevoked(profileId, claims.device)) {
      refuseUpgrade(socket, 401, "Unauthorized");
      return true;
    }
  } catch {
    refuseUpgrade(socket, 503, "Service Unavailable");
    return true;
  }
  const requested = url.searchParams.get("client");
  const client: BridgeClient = isClient(requested) ? requested : "browser";
  wss ??= new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  ensureSweep();
  wss.handleUpgrade(req, socket, head, (raw) => {
    const ws = raw as BridgeSocket;
    Object.assign(ws, {
      profileId,
      email: claims.email,
      userId: claims.userId,
      client,
      device: claims.device,
      connectedAt: Date.now(),
      isAlive: true,
    });
    add(ws);
    ws.on("message", (data) => {
      ws.isAlive = true;
      onMessage(ws, data);
    });
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("close", () => remove(ws));
    ws.on("error", () => {});
  });
  return true;
}

// Drop sockets that stopped answering (sleeping laptop, killed browser).
function ensureSweep(): void {
  if (sweep) {
    return;
  }
  sweep = setInterval(() => {
    for (const set of sockets.values()) {
      for (const ws of set) {
        if (!ws.isAlive) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          // closed meanwhile
        }
      }
    }
  }, 30_000);
  sweep.unref?.();
}

/** Closes the sockets of one signed-out desktop sign-in right away. */
export function disconnectDevice(profileId: string, device: string): number {
  let closed = 0;
  for (const client of BRIDGE_CLIENTS) {
    for (const ws of sockets.get(keyOf(profileId, client)) ?? []) {
      if (ws.device === device) {
        ws.close(4001, "signed out");
        closed++;
      }
    }
  }
  return closed;
}
