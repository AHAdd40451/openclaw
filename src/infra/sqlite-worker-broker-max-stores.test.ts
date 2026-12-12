import { afterEach, expect, it } from "vitest";
import { maxStores, resolveSqliteMaxStores } from "./sqlite-worker-broker.js";

const saved = process.env.OPENCLAW_SQLITE_MAX_STORES;
afterEach(() => {
  if (saved === undefined) delete process.env.OPENCLAW_SQLITE_MAX_STORES;
  else process.env.OPENCLAW_SQLITE_MAX_STORES = saved;
});

it("keeps 64 unless a sane cap is given", () => {
  expect(resolveSqliteMaxStores(undefined)).toBe(64);
  expect(resolveSqliteMaxStores("abc")).toBe(64);
  expect(resolveSqliteMaxStores("4")).toBe(64);
  expect(resolveSqliteMaxStores("999999")).toBe(64);
  expect(resolveSqliteMaxStores("1024")).toBe(1024);
});

// The gateway imports the broker before it loads ~/.openclaw/.env: the cap must follow the
// environment at use, not the value it had at import.
it("reads the cap when used, after the module was imported", () => {
  delete process.env.OPENCLAW_SQLITE_MAX_STORES;
  expect(maxStores()).toBe(64);
  process.env.OPENCLAW_SQLITE_MAX_STORES = "1024";
  expect(maxStores()).toBe(1024);
});
