import { afterEach, expect, it } from "vitest";
import { resolveSessionCreateVisibility } from "./session-create-visibility.js";
import { defaultSessionVisibility, resolveSessionVisibility } from "./session-sharing-policy.js";

const ENV = "OPENCLAW_DEFAULT_SESSION_VISIBILITY";
afterEach(() => {
  delete process.env[ENV];
});

it("keeps the upstream default (shared) when nothing is configured", () => {
  expect(defaultSessionVisibility()).toBe("shared");
  expect(resolveSessionVisibility({})).toBe("shared");
});

it("treats sessions without a visibility as drafts on a multi-tenant Gateway", () => {
  process.env[ENV] = "draft";
  expect(resolveSessionVisibility({})).toBe("draft");
  expect(resolveSessionVisibility({ visibility: "shared" })).toBe("shared");
});

it("ignores an unknown value", () => {
  process.env[ENV] = "everyone";
  expect(defaultSessionVisibility()).toBe("shared");
});

it("writes the configured default on a new session, but never changes an existing one", () => {
  process.env[ENV] = "draft";
  const created = resolveSessionCreateVisibility({ cfg: {} }, undefined);
  expect(created).toEqual({ ok: true, value: "draft" });
  const existing = resolveSessionCreateVisibility({ cfg: {} }, { sessionId: "s", updatedAt: 1 } as never);
  expect(existing).toEqual({ ok: true, value: undefined });
  const explicit = resolveSessionCreateVisibility({ cfg: {}, visibility: "shared" }, undefined);
  expect(explicit).toEqual({ ok: true, value: "shared" });
});

it("leaves new sessions unset (shared) without the setting", () => {
  expect(resolveSessionCreateVisibility({ cfg: {} }, undefined)).toEqual({ ok: true, value: undefined });
});
