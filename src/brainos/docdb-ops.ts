import { aggregate } from "./docdb-engine-shape.js";
// brainOS fork (Phase 6.6): the less common document database operations and the Gateway entry point.
import { valuesAt, type Doc, type MatchContext } from "./docdb-engine.js";
import {
  countDocuments,
  createIndex,
  deleteDocs,
  docdbInternals,
  find,
  findOne,
  findOneAndDelete,
  findOneAndUpdate,
  insertMany,
  insertOne,
  replaceOne,
  updateMany,
  updateOne,
} from "./docdb.js";
import type { IndexSpec } from "./docdb.js";

type Filter = Record<string, unknown>;
type Row = { id: string; doc: string };
type FindOptions = Parameters<typeof find>[3];
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const NAME = /^[A-Za-z0-9_.-]{1,120}$/;
const {
  open,
  select,
  load,
  remove,
  inTransaction,
  textIndexOf,
  expired,
  updateDocs,
  checkNames,
  clearIndexCache,
  pruneSqlIndexes,
} = docdbInternals;

export function distinct(db: string, coll: string, field: string, filter: Filter): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const r of select(db, coll, filter ?? {}).rows) {
    for (const v of valuesAt(r.doc, field)) {
      for (const x of Array.isArray(v) ? v : [v]) {
        const key = JSON.stringify(x);
        if (x !== undefined && !seen.has(key)) {
          seen.add(key);
          out.push(x);
        }
      }
    }
  }
  return out;
}

export function runAggregate(
  db: string,
  coll: string,
  pipeline: Array<Record<string, unknown>>,
): Doc[] {
  const first = pipeline[0];
  const match = first && isObject(first.$match) ? (first.$match as Filter) : {};
  const ctx: MatchContext = { textIndex: textIndexOf(db, coll), scores: new Map() };
  return aggregate(
    load(db, coll, match).map((r) => r.doc),
    pipeline,
    ctx,
  );
}

export type BulkOp = Record<string, Record<string, unknown>>;
export function bulkWrite(db: string, coll: string, ops: BulkOp[]) {
  return inTransaction(() => {
    const out = {
      insertedCount: 0,
      matchedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      upsertedCount: 0,
    };
    for (const op of ops) {
      const [kind, a] = Object.entries(op)[0] ?? [];
      const arg = (a ?? {}) as Record<string, unknown>;
      if (kind === "insertOne") {
        insertOne(db, coll, arg.document as Doc);
        out.insertedCount++;
      } else if (kind === "updateOne" || kind === "updateMany") {
        const r = updateDocs(
          db,
          coll,
          arg.filter as Filter,
          arg.update as Record<string, unknown>,
          { upsert: arg.upsert === true },
          kind === "updateMany",
        );
        out.matchedCount += r.matchedCount;
        out.modifiedCount += r.modifiedCount;
        out.upsertedCount += r.upsertedCount;
      } else if (kind === "deleteOne" || kind === "deleteMany") {
        let { rows } = select(db, coll, arg.filter as Filter);
        if (kind === "deleteOne") {
          rows = rows.slice(0, 1);
        }
        rows.forEach((r) => remove(db, coll, r.id));
        out.deletedCount += rows.length;
      } else if (kind === "replaceOne") {
        const r = replaceOne(db, coll, arg.filter as Filter, arg.replacement as Doc, {
          upsert: arg.upsert === true,
        });
        out.matchedCount += r.matchedCount;
        out.modifiedCount += r.modifiedCount;
      } else {
        throw new Error(`Unsupported bulk operation ${String(kind)}`);
      }
    }
    return out;
  });
}

export function dropCollection(db: string, coll: string): boolean {
  checkNames(db, coll);
  open().prepare("DELETE FROM docs WHERE db = ? AND coll = ?").run(db, coll);
  open().prepare("DELETE FROM doc_indexes WHERE db = ? AND coll = ?").run(db, coll);
  clearIndexCache(db, coll);
  pruneSqlIndexes();
  return true;
}

export function dropDatabase(db: string): boolean {
  if (!NAME.test(db)) {
    throw new Error("Invalid database name.");
  }
  open().prepare("DELETE FROM docs WHERE db = ?").run(db);
  open().prepare("DELETE FROM doc_indexes WHERE db = ?").run(db);
  clearIndexCache();
  pruneSqlIndexes();
  return true;
}

export function listCollections(db: string): Array<{ name: string; count: number }> {
  return (
    open()
      .prepare(
        "SELECT coll AS name, COUNT(*) AS count FROM docs WHERE db = ? GROUP BY coll ORDER BY coll",
      )
      .all(db) as Array<{ name: string; count: number }>
  ).map((r) => ({ name: r.name, count: Number(r.count) }));
}

/** Removes documents past their TTL index (expireAfterSeconds). */
export function sweepExpired(now = Date.now()): number {
  const conn = open();
  const specs = conn.prepare("SELECT db, coll, spec FROM doc_indexes").all() as Array<{
    db: string;
    coll: string;
    spec: string;
  }>;
  let removed = 0;
  for (const s of specs) {
    const spec = JSON.parse(s.spec) as IndexSpec;
    if (spec.expireAfterSeconds === undefined) {
      continue;
    }
    const rows = conn
      .prepare("SELECT id, doc FROM docs WHERE db = ? AND coll = ?")
      .all(s.db, s.coll) as Row[];
    for (const r of rows) {
      if (expired(JSON.parse(r.doc) as Doc, [spec], now)) {
        remove(s.db, s.coll, r.id);
        removed++;
      }
    }
  }
  return removed;
}

/** One brainOS database call (the Gateway method brainos.db.exec). */
export function execDocdbOp(
  db: string,
  coll: string,
  op: string,
  args: Record<string, unknown>,
): unknown {
  const filter = (isObject(args.filter) ? args.filter : {}) as Filter;
  const options = (isObject(args.options) ? args.options : {}) as Record<string, unknown>;
  switch (op) {
    case "find":
      return find(db, coll, filter, options as FindOptions);
    case "findOne":
      return findOne(db, coll, filter, options as FindOptions);
    case "countDocuments":
      return countDocuments(db, coll, filter, options as { skip?: number; limit?: number });
    case "insertOne":
      return insertOne(db, coll, args.doc as Doc);
    case "insertMany":
      return insertMany(db, coll, (args.docs as Doc[]) ?? []);
    case "updateOne":
      return updateOne(db, coll, filter, args.update as Record<string, unknown>, options);
    case "updateMany":
      return updateMany(db, coll, filter, args.update as Record<string, unknown>, options);
    case "replaceOne":
      return replaceOne(db, coll, filter, args.doc as Doc, options);
    case "findOneAndUpdate":
      return findOneAndUpdate(db, coll, filter, args.update as Record<string, unknown>, options);
    case "findOneAndDelete":
      return findOneAndDelete(db, coll, filter, options);
    case "deleteOne":
      return deleteDocs(db, coll, filter, false);
    case "deleteMany":
      return deleteDocs(db, coll, filter, true);
    case "distinct":
      return distinct(db, coll, String(args.field ?? ""), filter);
    case "aggregate":
      return runAggregate(db, coll, (args.pipeline as Array<Record<string, unknown>>) ?? []);
    case "bulkWrite":
      return bulkWrite(db, coll, (args.ops as BulkOp[]) ?? []);
    case "createIndex":
      return createIndex(db, coll, args.keys as Record<string, unknown>, options);
    case "drop":
      return dropCollection(db, coll);
    case "dropDatabase":
      return dropDatabase(db);
    case "listCollections":
      return listCollections(db);
    default:
      throw new Error(`Unsupported database operation ${op}`);
  }
}

let sweeper: NodeJS.Timeout | undefined;
/** Starts the TTL sweep (once). */
export function startDocdbSweeper(): void {
  if (sweeper) {
    return;
  }
  sweeper = setInterval(() => {
    try {
      sweepExpired();
    } catch {
      // next minute
    }
  }, 60_000);
  sweeper.unref?.();
}
