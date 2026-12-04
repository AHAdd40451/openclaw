// brainOS fork (Phase 6.6): sorting, projection and aggregation for the document database.
import {
  compareValues,
  deepEqual,
  ID,
  matchFilter,
  valuesAt,
  type Doc,
  type MatchContext,
} from "./docdb-engine.js";

type Filter = Record<string, unknown>;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isDate = (v: unknown): v is { $date: string } =>
  isObject(v) && typeof v.$date === "string" && Object.keys(v).length === 1;
const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

function unsetPath(doc: Doc, path: string): void {
  const parts = path.split(".");
  let current: unknown = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isObject(current)) {
      return;
    }
    current = current[parts[i]!];
  }
  if (isObject(current)) {
    delete current[parts[parts.length - 1]!];
  }
}

// ── Projection, sort ─────────────────────────────────────────────────

export function sortDocs(
  docs: Doc[],
  sort: Record<string, unknown> | undefined,
  scores?: Map<unknown, number>,
): Doc[] {
  const keys = Object.entries(sort ?? {});
  if (!keys.length) {
    return docs;
  }
  return docs
    .map((d, i) => ({ d, i }))
    .toSorted((a, b) => {
      for (const [path, dir] of keys) {
        let c: number;
        if (isObject(dir) && dir.$meta === "textScore") {
          c = (scores?.get(b.d) ?? 0) - (scores?.get(a.d) ?? 0);
        } else {
          const va = valuesAt(a.d, path)[0];
          const vb = valuesAt(b.d, path)[0];
          c = compareValues(va, vb) * (Number(dir) < 0 ? -1 : 1);
        }
        if (c !== 0) {
          return c;
        }
      }
      return a.i - b.i;
    })
    .map(({ d }) => d);
}

/** The part of a document a dotted path names, as a nested object ({ a: { b: … } }); arrays map. */
function pick(source: unknown, parts: string[]): unknown {
  if (Array.isArray(source)) {
    return source.map((el) => pick(el, parts)).filter((v) => v !== undefined);
  }
  if (!isObject(source)) {
    return undefined;
  }
  const [key = "", ...rest] = parts;
  if (!(key in source)) {
    return undefined;
  }
  const value = rest.length ? pick(source[key], rest) : clone(source[key]);
  return value === undefined ? undefined : { [key]: value };
}

function mergeInto(target: Record<string, unknown>, value: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(value)) {
    if (isObject(v) && isObject(target[k])) {
      mergeInto(target[k] as Record<string, unknown>, v);
    } else if (Array.isArray(v) && Array.isArray(target[k])) {
      const t = target[k] as unknown[];
      v.forEach((el, i) => {
        if (isObject(el) && isObject(t[i])) {
          mergeInto(t[i] as Record<string, unknown>, el);
        } else {
          t[i] = el;
        }
      });
    } else {
      target[k] = v;
    }
  }
}

export function project(
  doc: Doc,
  projection: Record<string, unknown> | undefined,
  score?: number,
): Doc {
  if (!projection || !Object.keys(projection).length) {
    return clone(doc);
  }
  const entries = Object.entries(projection);
  const metas = entries.filter(
    ([, v]) => isObject(v) && (v as Record<string, unknown>).$meta === "textScore",
  );
  const plain = entries.filter(([, v]) => !(isObject(v) && (v as Record<string, unknown>).$meta));
  const includes = plain.filter(([k, v]) => k !== "_id" && Boolean(v));
  const idFlag = projection[ID];
  let out: Doc;
  if (includes.length) {
    out = {};
    if (idFlag === undefined || Boolean(idFlag)) {
      if (doc[ID] !== undefined) {
        out[ID] = doc[ID];
      }
    }
    for (const [path] of includes) {
      const value = pick(doc, path.split("."));
      if (isObject(value)) {
        mergeInto(out, value);
      }
    }
  } else {
    out = clone(doc);
    for (const [path, v] of plain) {
      if (!v) {
        unsetPath(out, path);
      }
    }
  }
  for (const [k] of metas) {
    out[k] = score ?? 0;
  }
  return out;
}

// ── Aggregation (the stages brainOS uses) ────────────────────────────

function evalExpr(doc: Doc, expr: unknown): unknown {
  if (typeof expr === "string" && expr.startsWith("$")) {
    return valuesAt(doc, expr.slice(1))[0];
  }
  if (isObject(expr) && !isDate(expr)) {
    return Object.fromEntries(Object.entries(expr).map(([k, v]) => [k, evalExpr(doc, v)]));
  }
  return expr;
}

export function aggregate(
  docs: Doc[],
  pipeline: Array<Record<string, unknown>>,
  context: MatchContext,
): Doc[] {
  const ctx: MatchContext = { ...context, scores: context.scores ?? new Map() };
  let rows = docs;
  for (const stage of pipeline) {
    const [name, arg] = Object.entries(stage)[0] ?? [];
    switch (name) {
      case "$match":
        rows = rows.filter((d) => matchFilter(d, arg as Filter, ctx));
        break;
      case "$group": {
        const spec = arg as Record<string, unknown>;
        const groups = new Map<string, { [ID]: unknown; rows: Doc[] }>();
        for (const d of rows) {
          const id = evalExpr(d, spec[ID]);
          const key = JSON.stringify(id ?? null);
          if (!groups.has(key)) {
            groups.set(key, { [ID]: id ?? null, rows: [] });
          }
          groups.get(key)!.rows.push(d);
        }
        rows = [...groups.values()].map((g) => {
          const out: Doc = { [ID]: g[ID] };
          for (const [field, acc] of Object.entries(spec)) {
            if (field === "_id" || !isObject(acc)) {
              continue;
            }
            const [op, expr] = Object.entries(acc)[0] ?? [];
            const vals = g.rows.map((d) => evalExpr(d, expr));
            const nums = vals.filter((v): v is number => typeof v === "number");
            if (op === "$sum") {
              out[field] =
                typeof expr === "number" ? expr * g.rows.length : nums.reduce((a, b) => a + b, 0);
            } else if (op === "$avg") {
              out[field] = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
            } else if (op === "$min" || op === "$max") {
              const present = vals.filter((v) => v !== undefined && v !== null);
              out[field] = present.length
                ? present.reduce((a, b) =>
                    (op === "$min" ? compareValues(b, a) < 0 : compareValues(b, a) > 0) ? b : a,
                  )
                : null;
            } else if (op === "$first") {
              out[field] = vals[0] ?? null;
            } else if (op === "$last") {
              out[field] = vals[vals.length - 1] ?? null;
            } else if (op === "$push") {
              out[field] = vals;
            } else if (op === "$addToSet") {
              out[field] = vals.filter((v, i) => vals.findIndex((x) => deepEqual(x, v)) === i);
            } else {
              throw new Error(`Unsupported group accumulator ${String(op)}`);
            }
          }
          return out;
        });
        break;
      }
      case "$sort":
        rows = sortDocs(rows, arg as Record<string, unknown>, ctx.scores);
        break;
      case "$limit":
        rows = rows.slice(0, Number(arg));
        break;
      case "$skip":
        rows = rows.slice(Number(arg));
        break;
      case "$project":
        rows = rows.map((d) => project(d, arg as Record<string, unknown>, ctx.scores?.get(d)));
        break;
      case "$count":
        rows = [{ [String(arg)]: rows.length }];
        break;
      default:
        throw new Error(`Unsupported aggregation stage ${String(name)}`);
    }
  }
  return rows;
}
