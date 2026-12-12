/**
 * brainOS bridge: claims each admitted direct message on the configured channels (WhatsApp) before
 * OpenClaw dispatches it, and hands it to the brainOS backend (POST <brainosUrl>/whatsapp/inbound).
 * brainOS runs it as the person whose channel account it arrived on and sends the answer back itself.
 *
 * Every WhatsApp account is one person's: the server owner's is the `default` account, everyone else
 * has their own (`channels.whatsapp.accounts.<id>`). When brainOS does not take a message within a
 * few seconds, OpenClaw may answer it only for the owner writing in their own "Message yourself"
 * chat on the default account. Everything else is held: OpenClaw's own agents never answer another
 * person's account or a contact.
 *
 * Auth: BRAINOS_MCP_TOKEN (gateway environment or <state dir>/.env), the secret OpenClaw already uses
 * to call brainOS tools.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BRAINOS_URL = "http://127.0.0.1:4000";
export const DEFAULT_ACCOUNT_ID = "default";
const FORWARD_TIMEOUT_MS = 5000;
const OWNER_CACHE_MS = 30_000;

export type BridgeConfig = {
  brainosUrl: string;
  channels: Set<string>;
  ownerNumbers: string[];
};

export type DispatchEvent = {
  content?: string;
  body?: string;
  channel?: string;
  senderId?: string;
  messageId?: string;
  isGroup?: boolean;
  timestamp?: number;
};

export type DispatchContext = {
  channelId?: string;
  accountId?: string;
  conversationId?: string;
  senderId?: string;
  messageId?: string;
};

type Logger = { warn?: (message: string) => void; info?: (message: string) => void };

type BridgeDeps = {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  readFile?: (file: string) => string;
  now?: () => number;
  logger?: Logger;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "")
    : [];

/** "+92 300 1234567", "923001234567@s.whatsapp.net", "923001234567:12@…" → "923001234567" */
export const digits = (value: unknown): string =>
  (String(value ?? "").split(/[:@]/)[0] ?? "").replace(/[^\d]/g, "");

export function resolveBridgeConfig(raw: unknown): BridgeConfig {
  const cfg = isRecord(raw) ? raw : {};
  const url =
    typeof cfg.brainosUrl === "string" && cfg.brainosUrl.trim()
      ? cfg.brainosUrl.trim()
      : DEFAULT_BRAINOS_URL;
  const channels = strings(cfg.channels);
  return {
    brainosUrl: url.replace(/\/+$/, ""),
    channels: new Set(channels.length ? channels : ["whatsapp"]),
    ownerNumbers: strings(cfg.ownerNumbers),
  };
}

function stateDir(env: NodeJS.ProcessEnv): string {
  return env.OPENCLAW_STATE_DIR?.trim() || path.join(os.homedir(), ".openclaw");
}

export function createBridge(config: BridgeConfig, deps: BridgeDeps = {}) {
  const env = deps.env ?? process.env;
  const doFetch = deps.fetch ?? fetch;
  const readFile = deps.readFile ?? ((file: string) => fs.readFileSync(file, "utf8"));
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? console;
  const stats = { forwarded: 0, held: 0, lastForwardAt: 0, lastError: null as string | null };

  function token(): string {
    if (env.BRAINOS_MCP_TOKEN) {
      return env.BRAINOS_MCP_TOKEN;
    }
    try {
      const text = readFile(path.join(stateDir(env), ".env"));
      const m = text.match(/^\s*BRAINOS_MCP_TOKEN\s*=\s*"?([^"\r\n]+)"?/m);
      return m?.[1]?.trim() ?? "";
    } catch {
      return "";
    }
  }

  // The owner's number(s), read again from openclaw.json now and then (brainOS writes them when the
  // owner links WhatsApp), so a change applies without a gateway restart.
  let owners = { at: -Infinity, set: new Set<string>() };
  function ownerSet(): Set<string> {
    if (now() - owners.at < OWNER_CACHE_MS) {
      return owners.set;
    }
    let list = config.ownerNumbers;
    try {
      const file = env.OPENCLAW_CONFIG_PATH?.trim() || path.join(stateDir(env), "openclaw.json");
      const parsed: unknown = JSON.parse(readFile(file));
      const entries =
        isRecord(parsed) && isRecord(parsed.plugins) && isRecord(parsed.plugins.entries)
          ? parsed.plugins.entries
          : {};
      const mine = isRecord(entries["brainos-bridge"]) ? entries["brainos-bridge"] : {};
      const fromFile = isRecord(mine.config) ? strings(mine.config.ownerNumbers) : [];
      if (fromFile.length) {
        list = fromFile;
      }
    } catch {}
    owners = { at: now(), set: new Set(list.map(digits).filter(Boolean)) };
    return owners.set;
  }

  async function beforeDispatch(event: DispatchEvent, ctx: DispatchContext = {}) {
    const channel = event?.channel || ctx?.channelId;
    if (!channel || !config.channels.has(channel) || event?.isGroup) {
      return undefined;
    }
    const accountId = ctx?.accountId?.trim() || DEFAULT_ACCOUNT_ID;
    const sender = digits(event.senderId || ctx?.senderId);
    const conversation = digits(ctx?.conversationId);
    const ownerNumbers = ownerSet();
    // The owner writing in their own "Message yourself" chat on the server's own (default) account.
    const ownSelfChat =
      accountId === DEFAULT_ACCOUNT_ID &&
      ownerNumbers.has(sender) &&
      (!conversation || ownerNumbers.has(conversation));
    // When brainOS can't take it: OpenClaw may answer the owner, nobody else.
    const fallback = ownSelfChat ? undefined : { handled: true };
    const secret = token();
    if (!secret) {
      stats.lastError = "BRAINOS_MCP_TOKEN not set";
      log.warn?.("[brainos-bridge] BRAINOS_MCP_TOKEN not set");
      if (fallback) {
        stats.held++;
      }
      return fallback;
    }
    try {
      const res = await doFetch(`${config.brainosUrl}/whatsapp/inbound`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify({
          channel,
          text: event.content ?? event.body ?? "",
          senderId: event.senderId || ctx?.senderId || null,
          messageId: event.messageId || ctx?.messageId || null,
          accountId,
          conversationId: ctx?.conversationId || null,
          isGroup: Boolean(event.isGroup),
          timestamp: event.timestamp || now(),
        }),
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      const out: unknown = await res.json().catch(() => ({}));
      if (res.ok && isRecord(out) && out.handled) {
        stats.forwarded++;
        stats.lastForwardAt = now();
        stats.lastError = null;
        return { handled: true };
      }
      stats.lastError = `brainOS answered ${res.status}`;
    } catch (err) {
      stats.lastError = err instanceof Error ? err.message : String(err);
      log.warn?.(
        `[brainos-bridge] brainOS unreachable (${stats.lastError})${ownSelfChat ? " — OpenClaw answers the owner" : " — message held"}`,
      );
    }
    if (fallback) {
      stats.held++;
    }
    return fallback;
  }

  function status() {
    return {
      ok: true,
      brainosUrl: config.brainosUrl,
      channels: [...config.channels],
      tokenConfigured: token() !== "",
      ownerNumbers: ownerSet().size,
      ...stats,
    };
  }

  return { beforeDispatch, status };
}
