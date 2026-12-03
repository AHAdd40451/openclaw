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
