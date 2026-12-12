import { afterEach, describe, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { brainosSessionsHandlers } from "./brainos-sessions.js";

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
});

const human = (id: string) => ({ type: "human" as const, source: "profile" as const, id });

async function call(params: Record<string, unknown>) {
  let reply: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await brainosSessionsHandlers["brainos.sessions.requireSandbox"]({
    req: { type: "req", id: "1", method: "brainos.sessions.requireSandbox", params },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      reply = { ok, payload, error };
    },
    context: { getRuntimeConfig: () => ({}) },
  } as never);
  return reply;
}

describe("brainos.sessions.requireSandbox", () => {
  it("stamps only the listed creators' unstamped sessions and keeps their keys", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const at = (sessionKey: string) => ({ agentId: "main", env: state.env, sessionKey });
      await upsertSessionEntryCore(at("agent:main:ualice"), {
        sessionId: "alice-1",
        updatedAt: 1,
        createdActor: human("alice"),
      });
      await upsertSessionEntryCore(at("agent:main:ualice:c1"), {
        sessionId: "alice-2",
        updatedAt: 2,
        createdActor: human("alice"),
      });
      await upsertSessionEntryCore(at("agent:main:uowner"), {
        sessionId: "owner-1",
        updatedAt: 3,
        createdActor: human("owner"),
      });
      await upsertSessionEntryCore(at("agent:main:legacy"), { sessionId: "legacy-1", updatedAt: 4 });

      const reply = await call({ profileIds: ["alice"] });
      expect(reply?.ok).toBe(true);
      const payload = reply?.payload as {
        stamped: Array<{ key: string; profileId: string }>;
        busy: unknown[];
        failed: unknown[];
        scanned: number;
      };
      expect(payload.stamped.map((row) => row.key).toSorted()).toEqual([
        "agent:main:ualice",
        "agent:main:ualice:c1",
      ]);
      expect(payload.stamped.every((row) => row.profileId === "alice")).toBe(true);
      expect(payload.busy).toEqual([]);
      expect(payload.failed).toEqual([]);
      expect(payload.scanned).toBeGreaterThanOrEqual(4);

      const alice = loadSessionEntry(at("agent:main:ualice"));
      expect(alice?.sandbox).toBe("required");
      expect(alice?.sessionId).toBe("alice-1");
      expect(alice?.createdActor).toEqual(human("alice"));
      expect(loadSessionEntry(at("agent:main:uowner"))?.sandbox).toBeUndefined();
      expect(loadSessionEntry(at("agent:main:legacy"))?.sandbox).toBeUndefined();

      // A second call finds nothing left to do.
      const again = await call({ profileIds: ["alice"] });
      expect((again?.payload as { stamped: unknown[] }).stamped).toEqual([]);
    });
  });

  it("never stamps the Gateway owner and honours the agent filter", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const at = (sessionKey: string) => ({ agentId: "main", env: state.env, sessionKey });
      await upsertSessionEntryCore(at("agent:main:ubob"), {
        sessionId: "bob-1",
        updatedAt: 1,
        createdActor: human("bob"),
      });
      const elsewhere = await call({ profileIds: ["bob"], agentIds: ["not-configured"] });
      expect((elsewhere?.payload as { stamped: unknown[] }).stamped).toEqual([]);
      expect(loadSessionEntry(at("agent:main:ubob"))?.sandbox).toBeUndefined();

      const ownerOnly = await call({ profileIds: ["gateway-owner"] });
      expect((ownerOnly?.payload as { stamped: unknown[] }).stamped).toEqual([]);
    });
  });

  it("rejects bad params", async () => {
    const reply = await call({ profileIds: [] });
    expect(reply?.ok).toBe(false);
  });
});
