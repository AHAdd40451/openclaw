// brainOS fork (multi-tenant Phase 6.1): sign-in accounts on Gateway profiles.
//
// A person's account is their Gateway profile (found by email, the same profile a trusted-proxy
// connection for that email gets). Its password is kept only as an scrypt hash, in the profile's
// identity-scoped secret store row "account-password". Only the trusted front end (an admin
// connection) calls these through the accounts.* methods; the plain password never leaves memory.
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { ensureSecretStoreSchema } from "./openclaw-state-db-schema-additive.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabaseOptions,
} from "./openclaw-state-db.js";
import { normalizeProfileEmail } from "./user-profile-email.kernel.js";
import {
  requireResolvedUserProfileMetadataById,
  selectUserProfileEmailAlias,
} from "./user-profiles-internal.js";
import { ensureUserProfilesSchema } from "./user-profiles-schema.js";
import { ensureProfileForEmail } from "./user-profiles.js";

const RECORD = "account-password";
const KEY_LENGTH = 64;
// N=2^15, r=8, p=1: ~50 ms per check, 32 MiB of memory.
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

export class AccountExistsError extends Error {
  constructor() {
    super("An account with this email already exists.");
    this.name = "AccountExistsError";
  }
}

function scrypt(password: string, salt: Buffer, cost: typeof COST): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password.normalize("NFKC"), salt, KEY_LENGTH, cost, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

function assertPassword(password: string): void {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new TypeError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new TypeError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters.`);
  }
}

/** "scrypt$N$r$p$salt$key", base64url parts. */
export async function hashAccountPassword(password: string): Promise<string> {
  assertPassword(password);
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, COST);
  return [
    "scrypt",
    COST.N,
    COST.r,
    COST.p,
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$");
}

export async function verifyAccountPasswordHash(
  password: string,
  encoded: string,
): Promise<boolean> {
  const [kind, n, r, p, saltText, keyText] = encoded.split("$");
  if (kind !== "scrypt" || !saltText || !keyText || typeof password !== "string") {
    return false;
  }
  const cost = { N: Number(n), r: Number(r), p: Number(p), maxmem: COST.maxmem };
  if (![cost.N, cost.r, cost.p].every((value) => Number.isInteger(value) && value > 0)) {
    return false;
  }
  const expected = Buffer.from(keyText, "base64url");
  const actual = await scrypt(
    password.slice(0, MAX_PASSWORD_LENGTH + 1),
    Buffer.from(saltText, "base64url"),
    cost,
  );
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function readHash(db: EngineConnection, profileId: string): string | undefined {
  if (!tableExists(db, "secret_store_entries")) {
    return undefined;
  }
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db)
      .selectFrom("secret_store_entries")
      .select(["value"])
      .where("scope_kind", "=", "identity")
      .where("scope_id", "=", profileId)
      .where("name", "=", RECORD)
      .where("deleted_at_ms", "is", null),
  );
  return row?.value || undefined;
}

function writeHash(db: EngineConnection, profileId: string, value: string): void {
  ensureSecretStoreSchema(db);
  const now = Date.now();
  const mutable = {
    value,
    kind: "secret",
    allowed_hosts: null,
    deleted_at_ms: null,
    updated_at_ms: now,
    updated_by: null,
  };
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db)
      .insertInto("secret_store_entries")
      .values({
        scope_kind: "identity",
        scope_id: profileId,
        name: RECORD,
        created_at_ms: now,
        ...mutable,
      })
      .onConflict((conflict) =>
        conflict.columns(["scope_kind", "scope_id", "name"]).doUpdateSet(mutable),
      ),
  );
}

/** The canonical profile for an email, without creating one. */
export function findAccountProfileId(
  email: string,
  options: OpenClawStateDatabaseOptions = {},
): string | undefined {
  const normalized = normalizeProfileEmail(email);
  ensureUserProfilesSchema(options);
  const { db } = openOpenClawStateDatabase(options);
  const alias = selectUserProfileEmailAlias(db, normalized);
  return alias ? requireResolvedUserProfileMetadataById(db, alias.profile_id).id : undefined;
}

/** Creates the account: the email's profile (existing or new) gets its first password. */
export async function registerAccount(
  params: { email: string; password: string },
  options: OpenClawStateDatabaseOptions = {},
): Promise<{ profileId: string }> {
  const hash = await hashAccountPassword(params.password);
  const profileId = ensureProfileForEmail(params.email, options).id;
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      if (readHash(db, profileId)) {
        throw new AccountExistsError();
      }
      writeHash(db, profileId, hash);
    },
    options,
    { operationLabel: "user-accounts.register" },
  );
  return { profileId };
}

export type AccountVerification =
  | { status: "ok"; profileId: string }
  | { status: "no-account" | "no-password" | "wrong-password"; profileId?: string };

export async function verifyAccount(
  params: { email: string; password: string },
  options: OpenClawStateDatabaseOptions = {},
): Promise<AccountVerification> {
  const profileId = findAccountProfileId(params.email, options);
  if (!profileId) {
    return { status: "no-account" };
  }
  const { db } = openOpenClawStateDatabase(options);
  const hash = readHash(db, profileId);
  if (!hash) {
    return { status: "no-password", profileId };
  }
  return (await verifyAccountPasswordHash(params.password, hash))
    ? { status: "ok", profileId }
    : { status: "wrong-password", profileId };
}

/** Sets or replaces the password of an existing profile (reset, change, or first password). */
export async function setAccountPassword(
  params: { profileId: string; password: string },
  options: OpenClawStateDatabaseOptions = {},
): Promise<void> {
  const hash = await hashAccountPassword(params.password);
  ensureUserProfilesSchema(options);
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      const profileId = requireResolvedUserProfileMetadataById(db, params.profileId).id;
      writeHash(db, profileId, hash);
    },
    options,
    { operationLabel: "user-accounts.set-password" },
  );
}
