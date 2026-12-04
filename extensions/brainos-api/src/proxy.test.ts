import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApiProxy, upstreamPath } from "./proxy.js";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => {
      s.closeAllConnections();
      return new Promise<void>((r) => {
        s.close(() => r());
      });
    }),
  );
});

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

/** A stand-in brainOS backend: echo, server-sent events, and a raw WebSocket-style upgrade echo. */
async function fakeBackend(): Promise<{ port: number; release: () => void }> {
  let release = () => {};
  const server = http.createServer((req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      release = () => res.end("data: last\n\n");
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("Set-Cookie", ["a=1", "b=2"]);
      res.writeHead(201, {
        "Content-Type": "application/json",
        "X-Seen-Host": req.headers.host ?? "",
      });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          body,
          auth: req.headers.authorization ?? null,
        }),
      );
    });
  });
  server.on("upgrade", (req, socket) => {
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\nX-Url: ${req.url}\r\n\r\n`,
    );
    socket.on("data", (d) => socket.write(`echo:${String(d)}`));
    socket.on("end", () => socket.destroy());
  });
  const port = await listen(server);
  return { port, release: () => release() };
}

async function front(backendPort: number): Promise<number> {
  const proxy = createApiProxy({ prefix: "/brainos-api", host: "127.0.0.1", port: backendPort });
  const server = http.createServer((req, res) => {
    void proxy.handleRequest(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404).end("gateway page");
      }
    });
  });
  server.on("upgrade", (req, socket, head) => {
    if (!proxy.handleUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });
  return await listen(server);
}

describe("brainos-api proxy", () => {
  it("maps only paths under the prefix", () => {
    expect(upstreamPath("/brainos-api", "/brainos-api")).toBe("/");
    expect(upstreamPath("/brainos-api/tasks/run?x=1", "/brainos-api")).toBe("/tasks/run?x=1");
    expect(upstreamPath("/brainos-api?x=1", "/brainos-api")).toBe("/?x=1");
    expect(upstreamPath("/brainos-apix", "/brainos-api")).toBeNull();
    expect(upstreamPath("/", "/brainos-api")).toBeNull();
    expect(upstreamPath("/api/chat", "/brainos-api")).toBeNull();
  });

  it("passes requests, bodies and headers through", async () => {
    const backend = await fakeBackend();
    const port = await front(backend.port);
    const res = await fetch(`http://127.0.0.1:${port}/brainos-api/auth/login?x=1`, {
      method: "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.c" }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(res.headers.get("x-seen-host")).toBe(`127.0.0.1:${port}`);
    expect(await res.json()).toEqual({
      method: "POST",
      url: "/auth/login?x=1",
      body: '{"email":"a@b.c"}',
      auth: "Bearer t",
    });
    expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
  });

  it("streams server-sent events as they come", async () => {
    const backend = await fakeBackend();
    const port = await front(backend.port);
    const res = await fetch(`http://127.0.0.1:${port}/brainos-api/events`);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("data: first");
    backend.release();
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      rest += new TextDecoder().decode(r.value);
    }
    expect(rest).toContain("data: last");
  });

  it("answers 503 when the backend is down, and never falls through", async () => {
    const closed = await listen(http.createServer());
    await new Promise<void>((r) => {
      servers.pop()!.close(() => r());
    });
    const port = await front(closed);
    const res = await fetch(`http://127.0.0.1:${port}/brainos-api/status`);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/starting/);
  });

  it("passes WebSocket upgrades through with the path rewritten", async () => {
    const backend = await fakeBackend();
    const port = await front(backend.port);
    const socket = net.connect({ host: "127.0.0.1", port });
    const got: string[] = [];
    socket.on("data", (d) => got.push(String(d)));
    await new Promise((r) => {
      socket.once("connect", r);
    });
    socket.write(
      "GET /brainos-api/browser-bridge?token=t HTTP/1.1\r\nHost: x\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n",
    );
    await expect.poll(() => got.join("")).toContain("101 Switching Protocols");
    expect(got.join("")).toContain("X-Url: /browser-bridge?token=t");
    socket.write("hello");
    await expect.poll(() => got.join("")).toContain("echo:hello");
    socket.destroy();
  });
});
