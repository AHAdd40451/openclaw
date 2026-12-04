// brainOS fork (multi-tenant Phase 6.6): the document database engine.
//
// brainOS's product data (users, agents, messages, meetings, forms, …) moves from MongoDB into
// OpenClaw. This is the query side: the subset of MongoDB's query, update, projection, sort and
// aggregation language that brainOS uses, over plain JSON documents. Dates travel as
// { $date: "<ISO>" } and compare as times. Pure functions: storage lives in docdb.ts.

export type Doc = Record<string, unknown>;
/** MongoDB's document id field. */
export const ID = "_id";
type Filter = Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isDate = (v: unknown): v is { $date: string } =>
  isObject(v) && typeof v.$date === "string" && Object.keys(v).length === 1;
const timeOf = (v: { $date: string }) => Date.parse(v.$date);
const isOperatorObject = (v: unknown): v is Record<string, unknown> =>
  isObject(v) &&
  !isDate(v) &&
  Object.keys(v).length > 0 &&
  Object.keys(v).every((k) => k.startsWith("$"));

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (isDate(a) && isDate(b)) {
    return timeOf(a) === timeOf(b);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

// Type order for sorting (MongoDB-like): missing/null < numbers < strings < objects < arrays < booleans < dates.
function typeRank(v: unknown): number {
  if (v === undefined || v === null) {
    return 0;
  }
  if (typeof v === "number") {
    return 1;
  }
  if (typeof v === "string") {
    return 2;
  }
  if (isDate(v)) {
    return 6;
  }
  if (Array.isArray(v)) {
    return 4;
  }
  if (typeof v === "object") {
    return 3;
  }
  if (typeof v === "boolean") {
    return 5;
  }
  return 7;
}

export function compareValues(a: unknown, b: unknown): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) {
    return ra - rb;
  }
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (isDate(a) && isDate(b)) {
    return timeOf(a) - timeOf(b);
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return Number(a) - Number(b);
  }
  return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
}

/** Comparable only within the same type family (a string is never "greater" than a number). */
function comparable(a: unknown, b: unknown): boolean {
  return (
    a !== undefined && a !== null && b !== undefined && b !== null && typeRank(a) === typeRank(b)
  );
}

/**
 * The values a dotted path reaches, walking into arrays like MongoDB does ("signers.status" reaches
 * every signer's status). Missing paths give [undefined].
 */
export function valuesAt(doc: unknown, path: string): unknown[] {
  const parts = path.split(".");
  let current: unknown[] = [doc];
  for (const part of parts) {
    const next: unknown[] = [];
    for (const value of current) {
      if (Array.isArray(value)) {
        if (/^\d+$/.test(part)) {
          next.push(value[Number(part)]);
        } else {
          for (const el of value) {
            next.push(isObject(el) ? el[part] : undefined);
          }
        }
      } else if (isObject(value)) {
        next.push(value[part]);
      } else {
        next.push(undefined);
      }
    }
    current = next;
  }
  return current;
}

/** Candidates for comparison: each value, plus the elements of array values. */
function candidates(doc: unknown, path: string): unknown[] {
  const out: unknown[] = [];
  for (const v of valuesAt(doc, path)) {
    out.push(v);
    if (Array.isArray(v)) {
      out.push(...v);
    }
  }
  return out;
}

function toRegExp(pattern: unknown, options: unknown): RegExp | null {
  if (typeof pattern !== "string") {
    return null;
  }
  const flags = typeof options === "string" ? options.replace(/[^imsu]/g, "") : "";
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

function equalsAny(values: unknown[], target: unknown): boolean {
  if (target === null) {
    return values.some((v) => v === null || v === undefined);
  }
  return values.some((v) => deepEqual(v, target));
}

function matchOperators(
  doc: unknown,
  path: string,
  ops: Record<string, unknown>,
  ctx: MatchContext,
): boolean {
  const values = candidates(doc, path);
  const present = valuesAt(doc, path).some((v) => v !== undefined);
  for (const [op, arg] of Object.entries(ops)) {
    switch (op) {
      case "$eq":
        if (!equalsAny(values, arg)) {
          return false;
        }
        break;
      case "$ne":
        if (equalsAny(values, arg)) {
          return false;
        }
        break;
      case "$gt":
        if (!values.some((v) => comparable(v, arg) && compareValues(v, arg) > 0)) {
          return false;
        }
        break;
      case "$gte":
        if (!values.some((v) => comparable(v, arg) && compareValues(v, arg) >= 0)) {
          return false;
        }
        break;
      case "$lt":
        if (!values.some((v) => comparable(v, arg) && compareValues(v, arg) < 0)) {
          return false;
        }
        break;
      case "$lte":
        if (!values.some((v) => comparable(v, arg) && compareValues(v, arg) <= 0)) {
          return false;
        }
        break;
      case "$in":
        if (
          !Array.isArray(arg) ||
          !arg.some((a) =>
            isObject(a) && typeof a.$regex === "string"
              ? matchRegex(values, a)
              : equalsAny(values, a),
          )
        ) {
          return false;
        }
        break;
      case "$nin":
        if (Array.isArray(arg) && arg.some((a) => equalsAny(values, a))) {
          return false;
        }
        break;
      case "$exists":
        if (Boolean(arg) !== present) {
          return false;
        }
        break;
      case "$regex":
        if (!matchRegex(values, { $regex: arg, $options: ops.$options })) {
          return false;
        }
        break;
      case "$options":
        break;
      case "$size":
        if (!valuesAt(doc, path).some((v) => Array.isArray(v) && v.length === arg)) {
          return false;
        }
        break;
      case "$all":
        if (
          !Array.isArray(arg) ||
          !valuesAt(doc, path).some(
            (v) => Array.isArray(v) && arg.every((a) => v.some((el) => deepEqual(el, a))),
          )
        ) {
          return false;
        }
        break;
      case "$elemMatch": {
        const sub = isObject(arg) ? arg : {};
        const ok = valuesAt(doc, path).some(
          (v) =>
            Array.isArray(v) &&
            v.some((el) =>
              isOperatorObject(sub) && !isObject(el)
                ? matchOperators({ v: el }, "v", sub, ctx)
                : matchFilter(el, sub, ctx),
            ),
        );
        if (!ok) {
          return false;
        }
        break;
      }
      case "$type": {
        const wanted = (Array.isArray(arg) ? arg : [arg]).map(typeAlias);
        const kinds = new Set<string>();
        for (const v of valuesAt(doc, path)) {
          if (v === undefined) {
            continue;
          }
          kinds.add(typeName(v));
          if (Array.isArray(v)) {
            for (const el of v) {
              kinds.add(typeName(el));
            }
          }
        }
        if (
          !wanted.some(
            (t) => kinds.has(t) || (t === "number" && (kinds.has("int") || kinds.has("double"))),
          )
        ) {
          return false;
        }
        break;
      }
      case "$not": {
        const inner = isObject(arg) ? arg : { $eq: arg };
        if (matchOperators(doc, path, inner, ctx)) {
          return false;
        }
        break;
      }
      default:
        throw new Error(`Unsupported query operator ${op}`);
    }
  }
  return true;
}

// $type: BSON type names and numbers, as far as JSON documents have them.
const TYPE_CODES: Record<number, string> = {
  1: "double",
  2: "string",
  3: "object",
  4: "array",
  8: "bool",
  9: "date",
  10: "null",
  16: "int",
  18: "long",
  19: "decimal",
};
function typeAlias(t: unknown): string {
  const name = typeof t === "number" ? (TYPE_CODES[t] ?? "") : String(t);
  return name === "boolean" ? "bool" : name === "long" || name === "decimal" ? "number" : name;
}
function typeName(v: unknown): string {
  if (v === null) {
    return "null";
  }
  if (isDate(v)) {
    return "date";
  }
  if (typeof v === "number") {
    return Number.isInteger(v) ? "int" : "double";
  }
  if (typeof v === "boolean") {
    return "bool";
  }
  if (typeof v === "string") {
    return "string";
  }
  return Array.isArray(v) ? "array" : "object";
}

function matchRegex(values: unknown[], spec: Record<string, unknown>): boolean {
  const re = toRegExp(spec.$regex, spec.$options);
  return Boolean(re) && values.some((v) => typeof v === "string" && re!.test(v));
}

export type TextIndex = { fields: string[] };
export type MatchContext = { textIndex?: TextIndex; scores?: Map<unknown, number> };

const tokenize = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

/** Text search: any search word in any text-indexed field; the score is how many words matched. */
export function textScore(doc: Doc, search: string, index: TextIndex | undefined): number {
  const words = new Set(tokenize(search));
  if (!words.size || !index?.fields.length) {
    return 0;
  }
  const hay = new Set<string>();
  for (const field of index.fields) {
    for (const v of candidates(doc, field)) {
      if (typeof v === "string") {
        for (const w of tokenize(v)) {
          hay.add(w);
        }
      }
    }
  }
  let score = 0;
  for (const w of words) {
    if (hay.has(w)) {
      score++;
    }
  }
  return score;
}

export function matchFilter(doc: unknown, filter: Filter, ctx: MatchContext = {}): boolean {
  for (const [key, cond] of Object.entries(filter ?? {})) {
    if (key === "$and") {
      if (!Array.isArray(cond) || !cond.every((f) => matchFilter(doc, f as Filter, ctx))) {
        return false;
      }
    } else if (key === "$or") {
      if (!Array.isArray(cond) || !cond.some((f) => matchFilter(doc, f as Filter, ctx))) {
        return false;
      }
    } else if (key === "$nor") {
      if (Array.isArray(cond) && cond.some((f) => matchFilter(doc, f as Filter, ctx))) {
        return false;
      }
    } else if (key === "$text") {
      const search = isObject(cond) ? String(cond.$search ?? "") : "";
      const score = isObject(doc) ? textScore(doc, search, ctx.textIndex) : 0;
      if (score <= 0) {
        return false;
      }
      ctx.scores?.set(doc, score);
    } else if (key === "$comment") {
      continue;
    } else if (isOperatorObject(cond)) {
      if (!matchOperators(doc, key, cond, ctx)) {
        return false;
      }
    } else if (isObject(cond) && typeof cond.$regex === "string") {
      if (!matchRegex(candidates(doc, key), cond)) {
        return false;
      }
    } else if (!equalsAny(candidates(doc, key), cond)) {
      return false;
    }
  }
  return true;
}

// ── Updates ──────────────────────────────────────────────────────────

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

/** Index of the first element of `array` matching the filter's conditions on that array. */
function positionalIndex(doc: Doc, arrayPath: string, filter: Filter): number {
  const arr = valuesAt(doc, arrayPath)[0];
  if (!Array.isArray(arr)) {
    return -1;
  }
  const conds: Filter = {};
  let elemMatch: Filter | null = null;
  const collect = (f: Filter) => {
    for (const [k, v] of Object.entries(f ?? {})) {
      if (k === "$and" && Array.isArray(v)) {
        v.forEach((x) => collect(x as Filter));
      } else if (k === arrayPath && isObject(v) && isObject(v.$elemMatch)) {
        elemMatch = v.$elemMatch as Filter;
      } else if (k.startsWith(`${arrayPath}.`)) {
        conds[k.slice(arrayPath.length + 1)] = v;
      }
    }
  };
  collect(filter);
  return arr.findIndex((el) => {
    if (elemMatch && !matchFilter(el, elemMatch)) {
      return false;
    }
    return Object.keys(conds).length ? matchFilter(el, conds) : Boolean(elemMatch);
  });
}

function resolvePath(doc: Doc, path: string, filter: Filter): string {
  if (!path.includes(".$")) {
    return path;
  }
  const parts = path.split(".");
  const i = parts.indexOf("$");
  const arrayPath = parts.slice(0, i).join(".");
  const index = positionalIndex(doc, arrayPath, filter);
  if (index < 0) {
    throw new Error(
      `The positional operator did not find the match needed from the query (${path}).`,
    );
  }
  parts[i] = String(index);
  return parts.join(".");
}

function parentOf(
  doc: Doc,
  path: string,
  create: boolean,
): { parent: Record<string, unknown> | unknown[]; key: string } | null {
  const parts = path.split(".");
  let current: unknown = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    const container = current as Record<string, unknown>;
    let next = Array.isArray(container) ? container[Number(part)] : container[part];
    if (next === undefined || next === null) {
      if (!create) {
        return null;
      }
      next = /^\d+$/.test(parts[i + 1]!) ? [] : {};
      if (Array.isArray(container)) {
        container[Number(part)] = next;
      } else {
        container[part] = next;
      }
    }
    if (typeof next !== "object") {
      if (!create) {
        return null;
      }
      throw new Error(
        `Cannot create field '${parts[i + 1]}' inside a non-object at ${parts.slice(0, i + 1).join(".")}`,
      );
    }
    current = next;
  }
  return { parent: current as Record<string, unknown> | unknown[], key: parts[parts.length - 1]! };
}

function getAt(doc: Doc, path: string): unknown {
  const p = parentOf(doc, path, false);
  if (!p) {
    return undefined;
  }
  return Array.isArray(p.parent) ? p.parent[Number(p.key)] : p.parent[p.key];
}

function setAt(doc: Doc, path: string, value: unknown): void {
  const p = parentOf(doc, path, true)!;
  if (Array.isArray(p.parent)) {
    p.parent[Number(p.key)] = value;
  } else {
    p.parent[p.key] = value;
  }
}

function unsetAt(doc: Doc, path: string): void {
  const p = parentOf(doc, path, false);
  if (!p) {
    return;
  }
  if (Array.isArray(p.parent)) {
    p.parent[Number(p.key)] = null;
  } else {
    delete p.parent[p.key];
  }
}

const ADDS = new Set([
  "$set",
  "$unset",
  "$inc",
  "$min",
  "$max",
  "$push",
  "$addToSet",
  "$pull",
  "$pop",
  "$rename",
  "$currentDate",
  "$setOnInsert",
  "$mul",
]);

export function isUpdateDocument(update: unknown): boolean {
  return (
    isObject(update) &&
    Object.keys(update).length > 0 &&
    Object.keys(update).every((k) => k.startsWith("$"))
  );
}

/** Applies an update document; returns whether anything changed. */
export function applyUpdate(
  doc: Doc,
  update: Record<string, unknown>,
  filter: Filter,
  inserting: boolean,
  now = new Date(),
): boolean {
  const before = JSON.stringify(doc);
  for (const [op, fields] of Object.entries(update)) {
    if (!ADDS.has(op)) {
      throw new Error(`Unsupported update operator ${op}`);
    }
    if (!isObject(fields)) {
      continue;
    }
    if (op === "$setOnInsert" && !inserting) {
      continue;
    }
    for (const [rawPath, arg] of Object.entries(fields)) {
      const path = resolvePath(doc, rawPath, filter);
      switch (op) {
        case "$set":
        case "$setOnInsert":
          setAt(doc, path, clone(arg));
          break;
        case "$unset":
          unsetAt(doc, path);
          break;
        case "$inc":
        case "$mul": {
          const cur = getAt(doc, path);
          const n = typeof cur === "number" ? cur : 0;
          setAt(doc, path, op === "$inc" ? n + Number(arg) : n * Number(arg));
          break;
        }
        case "$min":
        case "$max": {
          const cur = getAt(doc, path);
          if (
            cur === undefined ||
            (op === "$min" ? compareValues(arg, cur) < 0 : compareValues(arg, cur) > 0)
          ) {
            setAt(doc, path, clone(arg));
          }
          break;
        }
        case "$currentDate":
          setAt(doc, path, { $date: now.toISOString() });
          break;
        case "$rename": {
          const cur = getAt(doc, path);
          if (cur !== undefined) {
            unsetAt(doc, path);
            setAt(doc, String(arg), cur);
          }
          break;
        }
        case "$push":
        case "$addToSet": {
          let arr = getAt(doc, path);
          if (arr === undefined || arr === null) {
            arr = [];
            setAt(doc, path, arr);
          }
          if (!Array.isArray(arr)) {
            throw new Error(`Cannot ${op} to a non-array field ${path}`);
          }
          const spec = isObject(arg) && Array.isArray(arg.$each) ? arg : null;
          const items = clone(spec ? (spec.$each as unknown[]) : [arg]);
          const list = arr;
          if (op === "$addToSet") {
            for (const item of items) {
              if (!list.some((el) => deepEqual(el, item))) {
                list.push(item);
              }
            }
          } else {
            const pos = spec && typeof spec.$position === "number" ? spec.$position : list.length;
            list.splice(pos < 0 ? Math.max(0, list.length + pos) : pos, 0, ...items);
            if (spec && typeof spec.$slice === "number") {
              const n = spec.$slice;
              const kept = n >= 0 ? list.slice(0, n) : list.slice(n);
              list.splice(0, list.length, ...kept);
            }
          }
          break;
        }
        case "$pull": {
          const arr = getAt(doc, path);
          if (Array.isArray(arr)) {
            const keep = arr.filter((el) =>
              isObject(arg) && !isDate(arg)
                ? isOperatorObject(arg)
                  ? !matchOperators({ v: el }, "v", arg, {})
                  : !(isObject(el) && matchFilter(el, arg))
                : !deepEqual(el, arg),
            );
            arr.splice(0, arr.length, ...keep);
          }
          break;
        }
        case "$pop": {
          const arr = getAt(doc, path);
          if (Array.isArray(arr) && arr.length) {
            if (Number(arg) < 0) {
              arr.shift();
            } else {
              arr.pop();
            }
          }
          break;
        }
      }
    }
  }
  return JSON.stringify(doc) !== before;
}

/** The document an upsert starts from: the query's plain equality fields. */
export function upsertSeed(filter: Filter): Doc {
  const doc: Doc = {};
  const add = (f: Filter) => {
    for (const [k, v] of Object.entries(f ?? {})) {
      if (k === "$and" && Array.isArray(v)) {
        v.forEach((x) => add(x as Filter));
      } else if (!k.startsWith("$")) {
        if (isOperatorObject(v)) {
          if ("$eq" in v) {
            setAt(doc, k, clone(v.$eq));
          }
        } else if (!(isObject(v) && typeof v.$regex === "string")) {
          setAt(doc, k, clone(v));
        }
      }
    }
  };
  add(filter);
  return doc;
}
