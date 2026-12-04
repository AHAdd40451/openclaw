/**
 * Serves the brainOS API on the gateway port: every request and WebSocket under the prefix goes to the
 * backend child, byte for byte (server-sent events stream as they come). Everything under the prefix is
 * answered here, also when the backend is down (503), so such a request never reaches other gateway pages.
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

// Hop-by-hop headers belong to one connection, not to the request (RFC 9110 7.6.1).
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
]);

/** "/brainos-api/tasks/run?x=1" -> "/tasks/run?x=1"; null when the URL is not under the prefix. */
export function upstreamPath(url: string | undefined, prefix: string): string | null {
  const raw = url ?? "/";
  if (raw === prefix) {
    return "/";
  }
  if (raw.startsWith(`${prefix}/`)) {
    return raw.slice(prefix.length);
  }
  if (raw.startsWith(`${prefix}?`)) {
    return `/${raw.slice(prefix.length)}`;
  }
  return null;
}

function forwardHeaders(headers: IncomingMessage["headers"]): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  const named = new Set(
    String(headers.connection ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(key) && !named.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

const UNAVAILABLE = JSON.stringify({ error: "brainOS is starting. Try again in a moment." });

export function createApiProxy(params: { prefix: string; host: string; port: number }) {
  const { prefix, host, port } = params;

  const handleRequest = (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = upstreamPath(req.url, prefix);
    if (path === null) {
      return Promise.resolve(false);
    }
    // Resolves once the backend answered (or failed); the body keeps streaming afterwards, so a
    // long run's server-sent events don't hold the gateway's request bookkeeping open.
    return new Promise((resolve) => {
      const upstream = http.request(
        { host, port, method: req.method, path, headers: forwardHeaders(req.headers) },
        (upRes) => {
          const headers = forwardHeaders(upRes.headers);
          res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, headers);
          if (String(upRes.headers["content-type"] ?? "").startsWith("text/event-stream")) {
            res.flushHeaders();
            req.socket.setNoDelay(true);
          }
          upRes.pipe(res);
          upRes.once("error", () => res.destroy());
          resolve(true);
        },
      );
      upstream.once("error", () => {
        if (!res.headersSent) {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "3" });
          res.end(UNAVAILABLE);
        } else {
          res.destroy();
        }
        resolve(true);
      });
      // The client went away (closed tab, stopped run): stop the backend's side too.
      res.once("close", () => {
        if (!res.writableFinished) {
          upstream.destroy();
        }
        resolve(true);
      });
      req.pipe(upstream);
    });
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const path = upstreamPath(req.url, prefix);
    if (path === null) {
      return false;
    }
    const upstream = net.connect({ host, port });
    const fail = () => {
      if (socket.writable) {
        socket.end(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
      }
      socket.destroy();
      upstream.destroy();
    };
    upstream.once("error", fail);
    socket.once("error", () => upstream.destroy());
    upstream.once("connect", () => {
      upstream.removeListener("error", fail);
      upstream.once("error", () => socket.destroy());
      const lines = [`${req.method ?? "GET"} ${path} HTTP/${req.httpVersion}`];
      for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) {
        upstream.write(head);
      }
      upstream.pipe(socket);
      socket.pipe(upstream);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => socket.destroy());
    });
    return true;
  };

  return { handleRequest, handleUpgrade };
}
