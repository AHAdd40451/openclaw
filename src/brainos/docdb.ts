// brainOS fork (multi-tenant Phase 6.6): brainOS's product data, kept by OpenClaw.
//
// One SQLite file in the Gateway state dir (<state>/brainos/docdb.sqlite, WAL) holds every brainOS
// "collection" as JSON documents: docs(db, coll, id, doc). Indexes that brainOS declares become
// SQLite expression indexes on json_extract(doc, '$.field'), and equality on those fields narrows
// each query in SQL before the engine (docdb-engine.ts) matches the rest. TTL indexes
// (expireAfterSeconds) are enforced on read and swept every minute. Every operation runs
// synchronously on the Gateway thread, so a read-modify-write (findOneAndUpdate, a claim) is atomic.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/state-dir.js";
import { project, sortDocs } from "./docdb-engine-shape.js";
import {
  applyUpdate,
  ID,
  isUpdateDocument,
  matchFilter,
  upsertSeed,
  valuesAt,
  type Doc,
  type MatchContext,
  type TextIndex,
} from "./docdb-engine.js";

type Filter = Record<string, unknown>;
type IndexSpec = {
  name: string;
  keys: Record<string, unknown>;
  unique: boolean;
  sparse?: boolean;
  partial?: Record<string, unknown>;
  expireAfterSeconds?: number;
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const NAME = /^[A-Za-z0-9_.-]{1,120}$/;
const FIELD = /^[A-Za-z0-9_]{1,120}$/;

let database: DatabaseSync | undefined;
let databasePath: string | undefined;
const indexCache = new Map<string, IndexSpec[]>(); // `${db}\0${coll}`

export function docdbPath(): string {
  return (
    process.env.BRAINOS_DOCDB_PATH?.trim() ||
    path.join(resolveStateDir(), "brainos", "docdb.sqlite")
  );
}

function open(): DatabaseSync {
  const file = docdbPath();
  if (database && databasePath === file) {
    return database;
  }
  database?.close();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS docs (
      db TEXT NOT NULL, coll TEXT NOT NULL, id TEXT NOT NULL, doc TEXT NOT NULL,
      UNIQUE (db, coll, id)
    );
    CREATE TABLE IF NOT EXISTS doc_indexes (
      db TEXT NOT NULL, coll TEXT NOT NULL, name TEXT NOT NULL, spec TEXT NOT NULL,
      PRIMARY KEY (db, coll, name)
    ) WITHOUT ROWID;
  `);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort
  }
  database = db;
  databasePath = file;
  indexCache.clear();
  // Clears SQL indexes left by collections and databases dropped before drops removed them.
  pruneSqlIndexes(db);
  return db;
}

/**
 * Drops the SQL indexes (`dx_…`) that no index in doc_indexes needs any more. Every SQL index covers the
 * whole docs table, so one left by a dropped collection or database would still cost every write.
 */
function pruneSqlIndexes(conn: DatabaseSync): number {
  const wanted = new Set<string>();
  const specs = conn.prepare("SELECT db, coll, spec FROM doc_indexes").all() as Array<{
    db: string;
    coll: string;
    spec: string;
  }>;
  for (const row of specs) {
    let keys: unknown;
    try {
      keys = (JSON.parse(row.spec) as IndexSpec).keys;
    } catch {
      return 0; // unreadable spec: keep everything rather than guess
    }
    for (const [field, dir] of Object.entries(isObject(keys) ? keys : {})) {
      if (dir !== "text" && FIELD.test(field)) {
        wanted.add(sqlIndexName(row.db, row.coll, field));
      }
    }
  }
  const stale = (
    conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'docs'")
      .all() as Array<{ name: string }>
  )
    .map((r) => r.name)
    .filter((name) => /^dx_[A-Za-z0-9_]+$/.test(name) && !wanted.has(name));
  if (!stale.length) {
    return 0;
  }
  // A savepoint works inside and outside a running transaction.
  conn.exec("SAVEPOINT docdb_prune");
  try {
    for (const name of stale) {
      conn.exec(`DROP INDEX IF EXISTS "${name}"`);
    }
    conn.exec("RELEASE docdb_prune");
  } catch (err) {
    conn.exec("ROLLBACK TO docdb_prune");
    conn.exec("RELEASE docdb_prune");
    throw err;
  }
  return stale.length;
}

export function closeDocdb(): void {
  database?.close();
  database = undefined;
  databasePath = undefined;
  indexCache.clear();
}

function checkNames(db: string, coll: string): void {
  if (!NAME.test(db) || !NAME.test(coll)) {
    throw new Error("Invalid database or collection name.");
  }
}

function indexesOf(db: string, coll: string): IndexSpec[] {
  const key = `${db}\0${coll}`;
  let list = indexCache.get(key);
  if (!list) {
    const rows = open()
      .prepare("SELECT spec FROM doc_indexes WHERE db = ? AND coll = ?")
      .all(db, coll) as Array<{ spec: string }>;
    list = rows.map((r) => JSON.parse(r.spec) as IndexSpec);
    indexCache.set(key, list);
  }
  return list;
}

function textIndexOf(db: string, coll: string): TextIndex | undefined {
  const fields = indexesOf(db, coll).flatMap((ix) =>
    Object.entries(ix.keys)
      .filter(([, v]) => v === "text")
      .map(([k]) => k),
  );
  return fields.length ? { fields } : undefined;
}

/** Top-level scalar fields that some declared index starts with or contains (for SQL narrowing). */
function indexedFields(db: string, coll: string): Set<string> {
  const out = new Set<string>(["_id"]);
  for (const ix of indexesOf(db, coll)) {
    for (const [k, v] of Object.entries(ix.keys)) {
      if (v !== "text" && FIELD.test(k)) {
        out.add(k);
      }
    }
  }
  return out;
}

function sqlIndexName(db: string, coll: string, field: string): string {
  return `dx_${Buffer.from(`${db}\0${coll}\0${field}`)
    .toString("base64url")
    .replace(/[^A-Za-z0-9_]/g, "_")}`;
}

export function createIndex(
  db: string,
  coll: string,
  keys: Record<string, unknown>,
  options: Record<string, unknown> = {},
): string {
  checkNames(db, coll);
  if (!isObject(keys) || !Object.keys(keys).length) {
    throw new Error("createIndex needs keys.");
  }
  const name =
    typeof options.name === "string"
      ? options.name
      : Object.entries(keys)
          .map(([k, v]) => `${k}_${String(v)}`)
          .join("_");
  const spec: IndexSpec = {
    name,
    keys,
    unique: options.unique === true,
    ...(options.sparse === true ? { sparse: true } : {}),
    ...(isObject(options.partialFilterExpression)
      ? { partial: options.partialFilterExpression }
      : {}),
    ...(typeof options.expireAfterSeconds === "number"
      ? { expireAfterSeconds: options.expireAfterSeconds }
      : {}),
  };
  const conn = open();
  conn
    .prepare(
      "INSERT INTO doc_indexes (db, coll, name, spec) VALUES (?, ?, ?, ?) ON CONFLICT(db, coll, name) DO UPDATE SET spec = excluded.spec",
    )
    .run(db, coll, name, JSON.stringify(spec));
  for (const [field, dir] of Object.entries(keys)) {
    if (dir !== "text" && FIELD.test(field)) {
      conn.exec(
        `CREATE INDEX IF NOT EXISTS ${sqlIndexName(db, coll, field)} ON docs (db, coll, json_extract(doc, '$.${field}'))`,
      );
    }
  }
  indexCache.delete(`${db}\0${coll}`);
  return name;
}

function expired(doc: Doc, specs: IndexSpec[], now: number): boolean {
  for (const ix of specs) {
    if (ix.expireAfterSeconds === undefined) {
      continue;
    }
    const field = Object.keys(ix.keys)[0]!;
    const v = valuesAt(doc, field)[0];
    const t =
      isObject(v) && typeof v.$date === "string"
        ? Date.parse(v.$date)
        : typeof v === "string"
          ? Date.parse(v)
          : Number.NaN;
    if (Number.isFinite(t) && t + ix.expireAfterSeconds * 1000 <= now) {
      return true;
    }
  }
  return false;
}

type Row = { id: string; doc: string };

/** Candidate documents: SQL narrows by equality on indexed top-level fields; the engine does the rest. */
function load(db: string, coll: string, filter: Filter): Array<{ id: string; doc: Doc }> {
  checkNames(db, coll);
  const fields = indexedFields(db, coll);
  const where = ["db = ?", "coll = ?"];
  const params: Array<string | number> = [db, coll];
  for (const [k, v] of Object.entries(filter ?? {})) {
    if (!fields.has(k)) {
      continue;
    }
    const expr = k === "_id" ? "id" : `json_extract(doc, '$.${k}')`;
    if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) {
      where.push(`${expr} = ?`);
      params.push(v);
    } else if (
      isObject(v) &&
      Array.isArray(v.$in) &&
      v.$in.length &&
      v.$in.length <= 500 &&
      v.$in.every((x) => typeof x === "string")
    ) {
      where.push(`${expr} IN (${v.$in.map(() => "?").join(",")})`);
      params.push(...(v.$in as string[]));
    }
  }
  const rows = open()
    .prepare(`SELECT id, doc FROM docs WHERE ${where.join(" AND ")} ORDER BY rowid`)
    .all(...params) as Row[];
  const specs = indexesOf(db, coll);
  const now = Date.now();
  const ttl = specs.some((s) => s.expireAfterSeconds !== undefined);
  const out: Array<{ id: string; doc: Doc }> = [];
  for (const r of rows) {
    const doc = JSON.parse(r.doc) as Doc;
    if (ttl && expired(doc, specs, now)) {
      continue;
    }
    out.push({ id: r.id, doc });
  }
  return out;
}

function select(db: string, coll: string, filter: Filter) {
  const ctx: MatchContext = { textIndex: textIndexOf(db, coll), scores: new Map() };
  const rows = load(db, coll, filter).filter((r) => matchFilter(r.doc, filter ?? {}, ctx));
  return { rows, ctx };
}

const newId = () => randomBytes(12).toString("hex");

function assertUnique(db: string, coll: string, doc: Doc, selfId: string | null): void {
  for (const ix of indexesOf(db, coll)) {
    if (!ix.unique) {
      continue;
    }
    const keys = Object.keys(ix.keys);
    const values = keys.map((k) => valuesAt(doc, k)[0]);
    if (ix.partial && !matchFilter(doc, ix.partial)) {
      continue;
    }
    if (ix.sparse && values.every((v) => v === undefined)) {
      continue;
    }
    const filter: Filter = Object.fromEntries(keys.map((k, i) => [k, values[i] ?? null]));
    const clash = load(db, coll, filter).find(
      (r) =>
        r.id !== selfId &&
        matchFilter(r.doc, filter) &&
        (!ix.partial || matchFilter(r.doc, ix.partial)),
    );
    if (clash) {
      const err = new Error(
        `E11000 duplicate key error collection: ${db}.${coll} index: ${ix.name}`,
      );
      (err as Error & { code?: number }).code = 11000;
      throw err;
    }
  }
}

function write(db: string, coll: string, id: string, doc: Doc): void {
  open()
    .prepare(
      "INSERT INTO docs (db, coll, id, doc) VALUES (?, ?, ?, ?) ON CONFLICT(db, coll, id) DO UPDATE SET doc = excluded.doc",
    )
    .run(db, coll, id, JSON.stringify(doc));
}
function remove(db: string, coll: string, id: string): void {
  open().prepare("DELETE FROM docs WHERE db = ? AND coll = ? AND id = ?").run(db, coll, id);
}

export function insertOne(db: string, coll: string, input: Doc): { insertedId: string } {
  checkNames(db, coll);
  const doc = { ...input };
  const id = typeof doc[ID] === "string" && doc[ID] ? doc[ID] : newId();
  doc[ID] = id;
  if (open().prepare("SELECT 1 FROM docs WHERE db = ? AND coll = ? AND id = ?").get(db, coll, id)) {
    const err = new Error(`E11000 duplicate key error collection: ${db}.${coll} index: _id_`);
    (err as Error & { code?: number }).code = 11000;
    throw err;
  }
  assertUnique(db, coll, doc, null);
  write(db, coll, id, doc);
  return { insertedId: id };
}

let txDepth = 0;
function inTransaction<T>(fn: () => T): T {
  const conn = open();
  if (txDepth > 0) {
    txDepth++;
    try {
      return fn();
    } finally {
      txDepth--;
    }
  }
  conn.exec("BEGIN IMMEDIATE");
  txDepth = 1;
  try {
    const out = fn();
    conn.exec("COMMIT");
    return out;
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  } finally {
    txDepth = 0;
  }
}

export function insertMany(
  db: string,
  coll: string,
  docs: Doc[],
): { insertedCount: number; insertedIds: string[] } {
  return inTransaction(() => {
    const ids = docs.map((d) => insertOne(db, coll, d).insertedId);
    return { insertedCount: ids.length, insertedIds: ids };
  });
}

type FindOptions = {
  projection?: Record<string, unknown>;
  sort?: Record<string, unknown>;
  skip?: number;
  limit?: number;
};

export function find(db: string, coll: string, filter: Filter, options: FindOptions = {}): Doc[] {
  const { rows, ctx } = select(db, coll, filter);
  let docs = sortDocs(
    rows.map((r) => r.doc),
    options.sort,
    ctx.scores,
  );
  if (options.skip) {
    docs = docs.slice(options.skip);
  }
  if (options.limit) {
    docs = docs.slice(0, Math.abs(options.limit));
  }
  return docs.map((d) => project(d, options.projection, ctx.scores?.get(d)));
}

export function findOne(
  db: string,
  coll: string,
  filter: Filter,
  options: FindOptions = {},
): Doc | null {
  return find(db, coll, filter, { ...options, limit: 1 })[0] ?? null;
}

export function countDocuments(
  db: string,
  coll: string,
  filter: Filter,
  options: { skip?: number; limit?: number } = {},
): number {
  let n = select(db, coll, filter).rows.length;
  n = Math.max(0, n - (options.skip ?? 0));
  return options.limit ? Math.min(n, options.limit) : n;
}

type UpdateResult = {
  matchedCount: number;
  modifiedCount: number;
  upsertedCount: number;
  upsertedId: string | null;
};

function updateDocs(
  db: string,
  coll: string,
  filter: Filter,
  update: Record<string, unknown>,
  options: { upsert?: boolean; sort?: Record<string, unknown> },
  many: boolean,
): UpdateResult & { before: Doc | null; after: Doc | null } {
  if (!isUpdateDocument(update)) {
    throw new Error("Update document requires atomic operators");
  }
  return inTransaction(() => {
    const { rows, ctx } = select(db, coll, filter);
    let targets = rows;
    if (options.sort) {
      const order = sortDocs(
        rows.map((r) => r.doc),
        options.sort,
        ctx.scores,
      );
      targets = order.map((d) => rows.find((r) => r.doc === d)!);
    }
    if (!many) {
      targets = targets.slice(0, 1);
    }
    if (!targets.length) {
      if (!options.upsert) {
        return {
          matchedCount: 0,
          modifiedCount: 0,
          upsertedCount: 0,
          upsertedId: null,
          before: null,
          after: null,
        };
      }
      const doc = upsertSeed(filter);
      applyUpdate(doc, update, filter, true);
      const id = typeof doc[ID] === "string" && doc[ID] ? doc[ID] : newId();
      doc[ID] = id;
      assertUnique(db, coll, doc, null);
      write(db, coll, id, doc);
      return {
        matchedCount: 0,
        modifiedCount: 0,
        upsertedCount: 1,
        upsertedId: id,
        before: null,
        after: doc,
      };
    }
    let modified = 0;
    let before: Doc | null = null;
    let after: Doc | null = null;
    for (const t of targets) {
      const copy = structuredClone(t.doc);
      before ??= t.doc;
      if (applyUpdate(copy, update, filter, false)) {
        copy[ID] = t.id;
        assertUnique(db, coll, copy, t.id);
        write(db, coll, t.id, copy);
        modified++;
      }
      after ??= copy;
    }
    return {
      matchedCount: targets.length,
      modifiedCount: modified,
      upsertedCount: 0,
      upsertedId: null,
      before,
      after,
    };
  });
}

export function updateOne(
  db: string,
  coll: string,
  filter: Filter,
  update: Record<string, unknown>,
  options: { upsert?: boolean } = {},
): UpdateResult {
  const { before: _b, after: _a, ...r } = updateDocs(db, coll, filter, update, options, false);
  return r;
}
export function updateMany(
  db: string,
  coll: string,
  filter: Filter,
  update: Record<string, unknown>,
  options: { upsert?: boolean } = {},
): UpdateResult {
  const { before: _b, after: _a, ...r } = updateDocs(db, coll, filter, update, options, true);
  return r;
}

export function replaceOne(
  db: string,
  coll: string,
  filter: Filter,
  replacement: Doc,
  options: { upsert?: boolean } = {},
): UpdateResult {
  return inTransaction(() => {
    const { rows } = select(db, coll, filter);
    const target = rows[0];
    if (!target) {
      if (!options.upsert) {
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
      }
      const { insertedId } = insertOne(db, coll, { ...upsertSeed(filter), ...replacement });
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: insertedId };
    }
    const doc = { ...replacement, [ID]: target.id };
    assertUnique(db, coll, doc, target.id);
    write(db, coll, target.id, doc);
    return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
  });
}

export function findOneAndUpdate(
  db: string,
  coll: string,
  filter: Filter,
  update: Record<string, unknown>,
  options: {
    upsert?: boolean;
    sort?: Record<string, unknown>;
    returnDocument?: "before" | "after";
    projection?: Record<string, unknown>;
  } = {},
): Doc | null {
  const r = updateDocs(db, coll, filter, update, options, false);
  const doc = options.returnDocument === "after" ? r.after : r.before;
  return doc ? project(doc, options.projection) : null;
}

export function deleteDocs(
  db: string,
  coll: string,
  filter: Filter,
  many: boolean,
): { deletedCount: number } {
  return inTransaction(() => {
    let { rows } = select(db, coll, filter);
    if (!many) {
      rows = rows.slice(0, 1);
    }
    for (const r of rows) {
      remove(db, coll, r.id);
    }
    return { deletedCount: rows.length };
  });
}

export function findOneAndDelete(
  db: string,
  coll: string,
  filter: Filter,
  options: { sort?: Record<string, unknown>; projection?: Record<string, unknown> } = {},
): Doc | null {
  return inTransaction(() => {
    const { rows, ctx } = select(db, coll, filter);
    const order = sortDocs(
      rows.map((r) => r.doc),
      options.sort,
      ctx.scores,
    );
    const doc = order[0];
    if (!doc) {
      return null;
    }
    remove(db, coll, rows.find((r) => r.doc === doc)!.id);
    return project(doc, options.projection);
  });
}

/** Internals shared with docdb-ops.ts (the less common operations). */
export const docdbInternals = {
  open,
  select,
  load,
  remove,
  inTransaction,
  textIndexOf,
  expired,
  updateDocs,
  checkNames,
  indexesOf,
  pruneSqlIndexes: () => pruneSqlIndexes(open()),
  clearIndexCache: (db?: string, coll?: string) => {
    if (db !== undefined && coll !== undefined) {
      indexCache.delete(`${db}\0${coll}`);
    } else {
      indexCache.clear();
    }
  },
};
export type { IndexSpec };
