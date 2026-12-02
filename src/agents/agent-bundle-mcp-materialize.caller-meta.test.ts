import { expect, it, vi } from "vitest";
import { fixtureCatalog, fixtureRuntime } from "./agent-bundle-mcp-fixture.test-support.js";
import {
  buildMcpCallerMeta,
  materializeBundleMcpToolsForRun,
  MCP_CALLER_META_AGENT_ID,
  MCP_CALLER_META_SESSION_KEY,
} from "./agent-bundle-mcp-materialize.js";

// mock-isolation: This fixture supplies its runtime directly; never consult the process MCP manager.
vi.mock("./agent-bundle-mcp-manager-api.js", () => ({ peekSessionMcpRuntime: vi.fn() }));
vi.mock("./agent-bundle-mcp-manager-cleanup.js", () => ({ releaseSessionMcpRuntime: vi.fn() }));

const catalog = fixtureCatalog("demo", [{ toolName: "ping" }], 1);

async function callWith(sessionKey: string | undefined, agentId: string | undefined) {
  const callTool = vi.fn(async () => ({ content: [] }));
  const runtime = fixtureRuntime(() => catalog, {
    ...(sessionKey ? { sessionKey } : {}),
    createdAt: 1,
    lastUsedAt: 1,
    peekCatalog: () => catalog,
    markUsed: () => {},
    callTool,
    acquireLease: () => () => {},
    joinCleanup: async () => {},
  });
  const tools = await materializeBundleMcpToolsForRun({
    runtime,
    ...(agentId ? { agentId } : {}),
  });
  try {
    await tools.tools[0]!.execute("call", { q: 1 });
  } finally {
    await tools.dispose();
  }
  return callTool.mock.calls[0] as unknown[];
}

it("sends the calling session and agent in the MCP tools/call _meta", async () => {
  const [server, tool, input, options] = await callWith("agent:u-42:c1234", "u-42");
  expect([server, tool, input]).toEqual(["demo", "ping", { q: 1 }]);
  expect(options).toEqual({
    _meta: {
      [MCP_CALLER_META_SESSION_KEY]: "agent:u-42:c1234",
      [MCP_CALLER_META_AGENT_ID]: "u-42",
    },
  });
});

it("sends no _meta when the run has no session or agent", async () => {
  const call = await callWith(undefined, undefined);
  expect(call[3]).toBeUndefined();
});

it("builds caller meta from whichever identity is known", () => {
  expect(buildMcpCallerMeta(undefined, "main")).toEqual({ [MCP_CALLER_META_AGENT_ID]: "main" });
  expect(buildMcpCallerMeta("", undefined)).toBeUndefined();
});
