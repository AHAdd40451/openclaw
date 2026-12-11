import { expect, it } from "vitest";
import { resolveSqliteMaxStores } from "./sqlite-worker-broker.js";

it("keeps 64 unless a sane cap is given", () => {
  expect(resolveSqliteMaxStores(undefined)).toBe(64);
  expect(resolveSqliteMaxStores("abc")).toBe(64);
  expect(resolveSqliteMaxStores("4")).toBe(64);
  expect(resolveSqliteMaxStores("999999")).toBe(64);
  expect(resolveSqliteMaxStores("1024")).toBe(1024);
});
