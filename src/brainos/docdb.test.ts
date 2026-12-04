import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  bulkWrite,
  distinct,
  dropDatabase,
  execDocdbOp,
  listCollections,
  runAggregate,
  sweepExpired,
} from "./docdb-ops.js";
import {
  closeDocdb,
  countDocuments,
  createIndex,
  deleteDocs,
  find,
  findOne,
  findOneAndUpdate,
  insertMany,
  insertOne,
  updateMany,
  updateOne,
} from "./docdb.js";

let dir: string;
const DB = "t";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "docdb-"));
  process.env.BRAINOS_DOCDB_PATH = path.join(dir, "docdb.sqlite");
});
afterEach(() => {
  closeDocdb();
  delete process.env.BRAINOS_DOCDB_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});
const ids = (docs: Array<Record<string, unknown>>) => docs.map((d) => d.id);

it("inserts, finds and filters with the operators brainOS uses", () => {
  createIndex(DB, "agents", { orgId: 1, userId: 1 });
  insertMany(DB, "agents", [
    {
      id: "a",
      orgId: "o1",
      userId: "u1",
      name: "Lead",
      n: 1,
      tags: ["x", "y"],
      createdAt: "2026-01-01",
    },
    {
      id: "b",
      orgId: "o1",
      userId: "u2",
      name: "Sales",
      n: 5,
      tags: ["y"],
      createdAt: "2026-02-01",
      parentId: null,
    },
    { id: "c", orgId: "o2", userId: "u1", name: "HR", n: 9, createdAt: "2026-03-01" },
  ]);
  expect(ids(find(DB, "agents", { orgId: "o1" }))).toEqual(["a", "b"]);
  expect(findOne(DB, "agents", { id: "c" })?.name).toBe("HR");
  expect(ids(find(DB, "agents", { orgId: { $in: ["o1", "o2"] }, n: { $gte: 5 } }))).toEqual([
    "b",
    "c",
  ]);
  expect(ids(find(DB, "agents", { userId: { $nin: ["u1"] } }))).toEqual(["b"]);
  expect(ids(find(DB, "agents", { n: { $gt: 1, $lt: 9 } }))).toEqual(["b"]);
  expect(ids(find(DB, "agents", { tags: "x" }))).toEqual(["a"]);
  expect(ids(find(DB, "agents", { tags: { $all: ["x", "y"] } }))).toEqual(["a"]);
  expect(ids(find(DB, "agents", { tags: { $size: 1 } }))).toEqual(["b"]);
  expect(ids(find(DB, "agents", { tags: { $exists: false } }))).toEqual(["c"]);
  expect(ids(find(DB, "agents", { parentId: null }))).toEqual(["a", "b", "c"]);
  expect(ids(find(DB, "agents", { $or: [{ name: "HR" }, { n: 1 }] }))).toEqual(["a", "c"]);
  expect(ids(find(DB, "agents", { name: { $regex: "^s", $options: "i" } }))).toEqual(["b"]);
  expect(ids(find(DB, "agents", { name: { $ne: "Lead" }, orgId: "o1" }))).toEqual(["b"]);
  expect(ids(find(DB, "agents", { n: { $not: { $gt: 4 } } }))).toEqual(["a"]);
  expect(ids(find(DB, "agents", { name: { $type: "string" }, tags: { $type: "array" } }))).toEqual([
    "a",
    "b",
  ]);
  expect(ids(find(DB, "agents", { n: { $type: "number" }, parentId: { $type: "null" } }))).toEqual([
    "b",
  ]);
  expect(ids(find(DB, "agents", { missing: { $type: "string" } }))).toEqual([]);
  expect(ids(find(DB, "agents", {}, { sort: { createdAt: -1 }, skip: 1, limit: 1 }))).toEqual([
    "b",
  ]);
  expect(countDocuments(DB, "agents", { orgId: "o1" })).toBe(2);
  expect(countDocuments(DB, "agents", {}, { limit: 1 })).toBe(1);
  expect(find(DB, "agents", { id: "a" }, { projection: { _id: 0, id: 1, name: 1 } })).toEqual([
    { id: "a", name: "Lead" },
  ]);
  expect(
    Object.keys(find(DB, "agents", { id: "a" }, { projection: { tags: 0 } })[0]!),
  ).not.toContain("tags");
  expect(distinct(DB, "agents", "tags", {})).toEqual(["x", "y"]);
});

it("updates like MongoDB: dotted paths, $inc, $push/$each/$slice, $addToSet, $pull, $unset, upsert", () => {
  insertOne(DB, "s", { id: "1", a: { b: 1 }, list: [1, 2], set: ["p"] });
  expect(
    updateOne(DB, "s", { id: "1" }, { $set: { "a.c": 2, x: "y" }, $inc: { "a.b": 2, count: 1 } }),
  ).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
  updateOne(
    DB,
    "s",
    { id: "1" },
    {
      $push: { list: { $each: [3, 4, 5], $slice: -3 } },
      $addToSet: { set: { $each: ["p", "q"] } },
    },
  );
  updateOne(
    DB,
    "s",
    { id: "1" },
    { $pull: { list: 4 }, $unset: { x: "" }, $max: { hi: 7 }, $min: { lo: 3 } },
  );
  const d = findOne(DB, "s", { id: "1" })!;
  expect(d).toMatchObject({
    a: { b: 3, c: 2 },
    count: 1,
    list: [3, 5],
    set: ["p", "q"],
    hi: 7,
    lo: 3,
  });
  expect(d.x).toBeUndefined();
  expect(
    updateOne(DB, "s", { id: "1" }, { $set: { x: undefined, a: { b: 3, c: 2 } } }).modifiedCount,
  ).toBe(0);
  const up = updateOne(
    DB,
    "s",
    { id: "2", kind: "k" },
    { $set: { v: 1 }, $setOnInsert: { createdAt: "now" } },
    { upsert: true },
  );
  expect(up.upsertedCount).toBe(1);
  expect(findOne(DB, "s", { id: "2" })).toMatchObject({
    id: "2",
    kind: "k",
    v: 1,
    createdAt: "now",
  });
  updateOne(
    DB,
    "s",
    { id: "2" },
    { $set: { v: 2 }, $setOnInsert: { createdAt: "later" } },
    { upsert: true },
  );
  expect(findOne(DB, "s", { id: "2" })).toMatchObject({ v: 2, createdAt: "now" });
  expect(updateMany(DB, "s", {}, { $set: { all: true } }).modifiedCount).toBe(2);
  expect(() => updateOne(DB, "s", { id: "1" }, { plain: 1 })).toThrow(/atomic operators/);
});

it("positional updates and $elemMatch (e-signature signers)", () => {
  insertOne(DB, "sign", {
    id: "r",
    signers: [
      { id: "s1", status: "sent" },
      { id: "s2", status: "pending" },
    ],
  });
  updateOne(
    DB,
    "sign",
    { id: "r", "signers.id": "s2" },
    { $set: { "signers.$.status": "viewed", "signers.$.viewedAt": "t" } },
  );
  expect(findOne(DB, "sign", { id: "r" })!.signers).toEqual([
    { id: "s1", status: "sent" },
    { id: "s2", status: "viewed", viewedAt: "t" },
  ]);
  const r = updateOne(
    DB,
    "sign",
    { id: "r", signers: { $elemMatch: { id: "s1", status: { $ne: "signed" } } } },
    { $set: { "signers.$.status": "signed" } },
  );
  expect(r.modifiedCount).toBe(1);
  expect(findOne(DB, "sign", { id: "r" })!.signers).toMatchObject([
    { status: "signed" },
    { status: "viewed" },
  ]);
  expect(
    updateOne(
      DB,
      "sign",
      { id: "r", signers: { $elemMatch: { id: "s1", status: { $ne: "signed" } } } },
      { $set: { "signers.$.status": "x" } },
    ).matchedCount,
  ).toBe(0);
  expect(
    find(
      DB,
      "sign",
      { "signers.status": "viewed" },
      { projection: { _id: 0, id: 1, "signers.status": 1 } },
    ),
  ).toEqual([{ id: "r", signers: [{ status: "signed" }, { status: "viewed" }] }]);
});

it("findOneAndUpdate claims a document once (routines, approvals)", () => {
  insertOne(DB, "q", { id: "job", state: "pending", n: 0 });
  const first = findOneAndUpdate(
    DB,
    "q",
    { id: "job", state: "pending" },
    { $set: { state: "running" } },
    { returnDocument: "after" },
  );
  const second = findOneAndUpdate(
    DB,
    "q",
    { id: "job", state: "pending" },
    { $set: { state: "running" } },
    { returnDocument: "after" },
  );
  expect(first?.state).toBe("running");
  expect(second).toBeNull();
  expect(findOneAndUpdate(DB, "q", { id: "job" }, { $inc: { n: 1 } })?.n).toBe(0);
});

it("unique indexes (plain and partial) refuse duplicates with code 11000", () => {
  createIndex(DB, "users", { email: 1 }, { unique: true });
  createIndex(
    DB,
    "bookings",
    { hostUserId: 1, start: 1 },
    { unique: true, partialFilterExpression: { status: "confirmed" } },
  );
  insertOne(DB, "users", { id: "1", email: "a@x" });
  expect(() => insertOne(DB, "users", { id: "2", email: "a@x" })).toThrow(
    expect.objectContaining({ code: 11000 }),
  );
  insertOne(DB, "bookings", { id: "b1", hostUserId: "h", start: "9", status: "confirmed" });
  insertOne(DB, "bookings", { id: "b2", hostUserId: "h", start: "9", status: "cancelled" });
  expect(() =>
    insertOne(DB, "bookings", { id: "b3", hostUserId: "h", start: "9", status: "confirmed" }),
  ).toThrow(/duplicate key/);
  expect(() => updateOne(DB, "bookings", { id: "b2" }, { $set: { status: "confirmed" } })).toThrow(
    /duplicate key/,
  );
});

it("TTL indexes hide and sweep expired documents", () => {
  createIndex(DB, "oauth_states", { createdAt: 1 }, { expireAfterSeconds: 60 });
  insertOne(DB, "oauth_states", {
    id: "old",
    createdAt: { $date: new Date(Date.now() - 120_000).toISOString() },
  });
  insertOne(DB, "oauth_states", { id: "new", createdAt: { $date: new Date().toISOString() } });
  expect(ids(find(DB, "oauth_states", {}))).toEqual(["new"]);
  expect(sweepExpired()).toBe(1);
});

it("dates compare as times", () => {
  insertMany(DB, "d", [
    { id: "1", at: { $date: "2026-01-01T00:00:00.000Z" } },
    { id: "2", at: { $date: "2026-06-01T00:00:00.000Z" } },
  ]);
  expect(ids(find(DB, "d", { at: { $gte: { $date: "2026-03-01T00:00:00Z" } } }))).toEqual(["2"]);
  expect(ids(find(DB, "d", {}, { sort: { at: -1 } }))).toEqual(["2", "1"]);
});

it("text search and the aggregations brainOS uses", () => {
  createIndex(DB, "seg", { text: "text", speaker: "text" });
  insertMany(DB, "seg", [
    { id: "1", orgId: "o", meetingId: "m1", text: "Budget review for Q3", speaker: "Ali" },
    { id: "2", orgId: "o", meetingId: "m1", text: "budget numbers", speaker: "Sara" },
    { id: "3", orgId: "o", meetingId: "m2", text: "hiring plan", speaker: "Ali" },
    { id: "4", orgId: "x", meetingId: "m3", text: "budget", speaker: "Zed" },
  ]);
  expect(ids(find(DB, "seg", { orgId: "o", $text: { $search: "budget" } }))).toEqual(["1", "2"]);
  expect(
    runAggregate(DB, "seg", [
      { $match: { orgId: "o", $text: { $search: "budget hiring" } } },
      { $group: { _id: "$meetingId" } },
      { $limit: 300 },
    ]),
  ).toEqual([{ _id: "m1" }, { _id: "m2" }]);
  insertMany(DB, "rec", [
    { orgId: "o", views: 3 },
    { orgId: "o", views: 4 },
    { orgId: "z", views: 1 },
  ]);
  expect(
    runAggregate(DB, "rec", [
      { $match: { orgId: "o" } },
      { $group: { _id: null, count: { $sum: 1 }, views: { $sum: "$views" } } },
    ]),
  ).toEqual([{ _id: null, count: 2, views: 7 }]);
  expect(
    runAggregate(DB, "rec", [
      { $match: { orgId: { $in: ["o", "z"] } } },
      { $group: { _id: "$orgId", n: { $sum: 1 } } },
    ]),
  ).toEqual([
    { _id: "o", n: 2 },
    { _id: "z", n: 1 },
  ]);
});

it("bulk writes, deletes, separate databases, and the Gateway entry point", () => {
  bulkWrite(DB, "b", [
    { insertOne: { document: { id: "1" } } },
    { insertOne: { document: { id: "2" } } },
    { updateOne: { filter: { id: "1" }, update: { $set: { v: 1 } } } },
    { deleteOne: { filter: { id: "2" } } },
  ]);
  expect(find(DB, "b", {})).toMatchObject([{ id: "1", v: 1 }]);
  insertOne("other", "b", { id: "x" });
  expect(deleteDocs(DB, "b", {}, true).deletedCount).toBe(1);
  expect(listCollections("other")).toEqual([{ name: "b", count: 1 }]);
  dropDatabase("other");
  expect(listCollections("other")).toEqual([]);
  expect(execDocdbOp(DB, "e", "insertOne", { doc: { id: "z" } })).toMatchObject({
    insertedId: expect.any(String),
  });
  expect(
    execDocdbOp(DB, "e", "findOne", { filter: { id: "z" }, options: { projection: { _id: 0 } } }),
  ).toEqual({ id: "z" });
  expect(() => execDocdbOp(DB, "bad name!", "find", {})).toThrow(/Invalid/);
  expect(() => execDocdbOp(DB, "e", "mapReduce", {})).toThrow(/Unsupported/);
});

it("drops the SQL indexes of dropped collections and databases, and heals old leftovers", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = process.env.BRAINOS_DOCDB_PATH!;
  const sqlIndexes = () => {
    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      return (
        raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'dx%'")
          .all() as Array<{ name: string }>
      ).length;
    } finally {
      raw.close();
    }
  };
  createIndex(DB, "a", { userId: 1 });
  createIndex(DB, "a", { email: 1, userId: 1 }); // shares the userId SQL index
  createIndex(DB, "b", { userId: 1 });
  createIndex("other", "a", { userId: 1 });
  expect(sqlIndexes()).toBe(4);

  execDocdbOp(DB, "b", "drop", {});
  expect(sqlIndexes()).toBe(3);
  dropDatabase("other");
  expect(sqlIndexes()).toBe(2);

  insertOne(DB, "a", { id: "1", userId: "u1", email: "x@y" });
  expect(ids(find(DB, "a", { userId: "u1" }))).toEqual(["1"]);

  // An index left by an older build (dropped before drops removed indexes) goes on the next open.
  closeDocdb();
  const raw = new DatabaseSync(file);
  raw.exec('CREATE INDEX "dx_bGVmdG92ZXI" ON docs (db, coll)');
  raw.close();
  expect(sqlIndexes()).toBe(3);
  expect(countDocuments(DB, "a", {})).toBe(1);
  expect(sqlIndexes()).toBe(2);
});
