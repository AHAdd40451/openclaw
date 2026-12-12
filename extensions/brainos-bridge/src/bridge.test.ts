import { describe, expect, it, vi } from "vitest";
import { createBridge, digits, resolveBridgeConfig } from "./bridge.js";

const OWNER = "923001234567";
const config = resolveBridgeConfig({ ownerNumbers: [`+${OWNER}`] });
const env = {
  BRAINOS_MCP_TOKEN: "secret-token",
  OPENCLAW_STATE_DIR: "/nowhere",
} as NodeJS.ProcessEnv;
const noFile = () => {
  throw new Error("ENOENT");
};

function ok(body: unknown = { handled: true }, status = 202) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

describe("brainos-bridge", () => {
  it("reads its config with safe defaults", () => {
    const cfg = resolveBridgeConfig({ brainosUrl: "http://127.0.0.1:4100/", channels: [] });
    expect(cfg.brainosUrl).toBe("http://127.0.0.1:4100");
    expect([...cfg.channels]).toEqual(["whatsapp"]);
    expect(digits("923001234567:12@s.whatsapp.net")).toBe(OWNER);
  });

  it("hands a person's own-account message to brainOS with its account id", async () => {
    const fetch = ok();
    const bridge = createBridge(config, { fetch, env, readFile: noFile });
    const result = await bridge.beforeDispatch(
      { channel: "whatsapp", content: "hi", senderId: "923331112222@s.whatsapp.net" },
      { accountId: "u0123456789abcdef", conversationId: "923331112222@s.whatsapp.net" },
    );
    expect(result).toEqual({ handled: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4000/whatsapp/inbound");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret-token");
    expect(JSON.parse(String(init.body))).toMatchObject({
      accountId: "u0123456789abcdef",
      text: "hi",
    });
    expect(bridge.status()).toMatchObject({ forwarded: 1, tokenConfigured: true });
  });

  it("holds another person's message when brainOS is down: OpenClaw never answers it", async () => {
    const fetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const bridge = createBridge(config, { fetch, env, readFile: noFile, logger: {} });
    // Even when that person's number is the owner's (a second phone of the owner, or a spoof).
    const result = await bridge.beforeDispatch(
      { channel: "whatsapp", content: "hi", senderId: OWNER },
      { accountId: "u0123456789abcdef", conversationId: OWNER },
    );
    expect(result).toEqual({ handled: true });
    expect(bridge.status()).toMatchObject({ held: 1, lastError: "ECONNREFUSED" });
  });

  it("lets OpenClaw answer only the owner's own chat on the default account when brainOS is down", async () => {
    const fetch = ok({}, 503);
    const bridge = createBridge(config, { fetch, env, readFile: noFile, logger: {} });
    expect(
      await bridge.beforeDispatch(
        { channel: "whatsapp", content: "hi", senderId: OWNER },
        { conversationId: OWNER },
      ),
    ).toBeUndefined();
    // A contact writing to the owner is held.
    expect(
      await bridge.beforeDispatch(
        { channel: "whatsapp", content: "hi", senderId: "447700900123" },
        { accountId: "default", conversationId: "447700900123" },
      ),
    ).toEqual({ handled: true });
  });

  it("holds every message when the token is missing, except the owner's own chat", async () => {
    const fetch = ok();
    const bridge = createBridge(config, { fetch, env: {}, readFile: noFile, logger: {} });
    expect(
      await bridge.beforeDispatch(
        { channel: "whatsapp", senderId: "447700900123" },
        { accountId: "u1" },
      ),
    ).toEqual({ handled: true });
    expect(
      await bridge.beforeDispatch({ channel: "whatsapp", senderId: OWNER }, {}),
    ).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves groups and other channels to OpenClaw", async () => {
    const fetch = ok();
    const bridge = createBridge(config, { fetch, env, readFile: noFile });
    expect(await bridge.beforeDispatch({ channel: "whatsapp", isGroup: true }, {})).toBeUndefined();
    expect(await bridge.beforeDispatch({ channel: "discord", senderId: "1" }, {})).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("takes the owner's number from openclaw.json when brainOS has written it there", async () => {
    const fetch = ok({}, 503);
    const readFile = (file: string) => {
      if (file.endsWith("openclaw.json")) {
        return JSON.stringify({
          plugins: {
            entries: { "brainos-bridge": { config: { ownerNumbers: ["+447700900999"] } } },
          },
        });
      }
      throw new Error("ENOENT");
    };
    const bridge = createBridge(resolveBridgeConfig({}), { fetch, env, readFile, logger: {} });
    expect(
      await bridge.beforeDispatch({ channel: "whatsapp", senderId: "447700900999" }, {}),
    ).toBeUndefined();
    expect(await bridge.beforeDispatch({ channel: "whatsapp", senderId: OWNER }, {})).toEqual({
      handled: true,
    });
  });
});
