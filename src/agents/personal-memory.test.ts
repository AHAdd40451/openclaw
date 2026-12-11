import { afterEach, expect, it, vi } from "vitest";
import { isPersonalMemoryAgent } from "./workspace-personal-bootstrap.js";

const ENV = "OPENCLAW_PERSONAL_MEMORY_AGENTS";
afterEach(() => {
  delete process.env[ENV];
  vi.resetModules();
});

it("is off unless configured", () => {
  expect(isPersonalMemoryAgent("brainos-ea")).toBe(false);
});

it("names agents that serve many people", () => {
  process.env[ENV] = "brainos-ea, email-specialist";
  expect(isPersonalMemoryAgent("brainos-ea")).toBe(true);
  expect(isPersonalMemoryAgent("email-specialist")).toBe(true);
  expect(isPersonalMemoryAgent("main")).toBe(false);
  expect(isPersonalMemoryAgent(undefined)).toBe(false);
});

it("accepts * for every agent", () => {
  process.env[ENV] = "*";
  expect(isPersonalMemoryAgent("main")).toBe(true);
});

it("accepts a prefix ending in *", () => {
  process.env[ENV] = "brainos-ea,lib-*";
  expect(isPersonalMemoryAgent("lib-fitness-coach")).toBe(true);
  expect(isPersonalMemoryAgent("library")).toBe(false);
  expect(isPersonalMemoryAgent("main")).toBe(false);
});

it("personal_memory asks the Gateway for the requesting person's MEMORY.md", async () => {
  const request = vi.fn(async () => ({
    agentId: "brainos-ea",
    profileId: "p1",
    content: "",
    hash: null,
    missing: true,
  }));
  vi.doMock("./tools/in-process-gateway.js", () => ({
    bindAgentToolGatewayRequest: () => request,
  }));
  vi.doMock("./tools/gateway-caller-context.js", () => ({
    getGatewayToolCallerIdentity: () => ({
      operatorAuthority: { profileId: "p1" },
      operationalRunInstance: {},
    }),
  }));
  vi.doMock("./admitted-run-context.js", () => ({ assertAdmittedRunOperatorAuthority: () => {} }));
  const { createPersonalMemoryTool } = await import("./tools/personal-memory-tool.js");
  const tool = createPersonalMemoryTool("brainos-ea");
  expect(tool.name).toBe("personal_memory");
  await tool.execute("call", { action: "get" }, undefined);
  await tool.execute(
    "call",
    { action: "set", content: "- Has a cat named Zebrino", expectedHash: null },
    undefined,
  );
  expect(request.mock.calls[0][0]).toMatchObject({
    method: "users.personalFile.get",
    params: { agentId: "brainos-ea", file: "MEMORY.md" },
  });
  expect(request.mock.calls[1][0]).toMatchObject({
    method: "users.personalFile.set",
    params: { agentId: "brainos-ea", file: "MEMORY.md", content: "- Has a cat named Zebrino" },
  });
});

it("searches only the lines of the person's memory that match", async () => {
  const { searchPersonalMemory } = await import("./tools/personal-memory-tool.js");
  const memory =
    "# Memory\n\nDurable facts.\n\n- Has a parrot named Kiwi\n- Prefers Roman Urdu\n- Parrot vet is Dr. Ali\n";
  expect(searchPersonalMemory(memory, "parrot vet")).toEqual([
    "Parrot vet is Dr. Ali",
    "Has a parrot named Kiwi",
  ]);
  expect(searchPersonalMemory(memory, "car")).toEqual([]);
  expect(searchPersonalMemory(memory, "# !")).toEqual([]);
});

it("flushes a multi-user agent into the person's own memory, never the shared workspace", async () => {
  const { toPersonalMemoryFlushResolution } =
    await import("../auto-reply/reply/memory-flush-plan.js");
  const { PERSONAL_MEMORY_FLUSH_OWNER } = await import("./agent-tools.memory-flush.types.js");
  const personal = toPersonalMemoryFlushResolution({
    pluginId: "memory-core",
    selectedSlotOwner: true,
    plan: {
      relativePath: "memory/2026-12-03.md",
      prompt: "p",
      systemPrompt: "s",
      softThresholdTokens: 4000,
      forceFlushTranscriptBytes: 1024,
      reserveTokensFloor: 2000,
    },
  } as never);
  expect(personal.pluginId).toBe(PERSONAL_MEMORY_FLUSH_OWNER);
  expect(personal.plan).toMatchObject({
    persistenceToolNames: ["personal_memory"],
    softThresholdTokens: 4000,
    forceFlushTranscriptBytes: 1024,
    reserveTokensFloor: 2000,
  });
  expect("relativePath" in personal.plan).toBe(false);
  expect(personal.plan.prompt).toContain("personal_memory");
});

it("the per-person flush keeps only personal_memory (and read) as tools", async () => {
  const { projectMemoryFlushTools } = await import("./agent-tools.memory-flush.js");
  const { PERSONAL_MEMORY_FLUSH_OWNER } = await import("./agent-tools.memory-flush.types.js");
  const tool = (name: string) => ({ name, execute: async () => ({}) }) as never;
  const projected = projectMemoryFlushTools(
    [tool("read"), tool("write"), tool("personal_memory"), tool("exec")],
    {
      flushId: "f",
      ownerPluginId: PERSONAL_MEMORY_FLUSH_OWNER,
      persistenceToolNames: ["personal_memory"],
      recordPersistenceToolSuccess: () => {},
    },
  );
  expect(projected.map((t: { name: string }) => t.name)).toEqual(["read", "personal_memory"]);
});

it("the flush copy of personal_memory reads and writes only the session person's file", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createFlushPersonalMemoryTool } = await import("./tools/personal-memory-tool.js");
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "flush-personal-"));
  try {
    await fs.mkdir(path.join(workspace, "users", "bob"), { recursive: true });
    await fs.writeFile(path.join(workspace, "users", "bob", "MEMORY.md"), "- Bob's secret\n");
    const config = { agents: { entries: { lead: { workspace } } } } as never;
    const tool = createFlushPersonalMemoryTool({ config, agentId: "lead", profileId: "alice" });
    const call = async (args: object) =>
      JSON.parse(
        (
          (await tool.execute("t", args as never, undefined as never)) as {
            content: Array<{ text: string }>;
          }
        ).content[0]!.text,
      );
    const first = await call({ action: "get" });
    expect(first).toMatchObject({ content: "", hash: null, missing: true });
    await call({ action: "set", content: "- Sister Zoya\n", expectedHash: null });
    expect(await fs.readFile(path.join(workspace, "users", "alice", "MEMORY.md"), "utf8")).toBe(
      "- Sister Zoya\n",
    );
    expect((await call({ action: "search", query: "zoya" })).matches).toEqual(["Sister Zoya"]);
    await expect(call({ action: "set", content: "x", expectedHash: null })).rejects.toThrow(
      /changed/,
    );
    expect(await fs.readFile(path.join(workspace, "users", "bob", "MEMORY.md"), "utf8")).toBe(
      "- Bob's secret\n",
    );
    expect(() =>
      createFlushPersonalMemoryTool({ config, agentId: "lead", profileId: "../bob" }),
    ).toThrow();
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
