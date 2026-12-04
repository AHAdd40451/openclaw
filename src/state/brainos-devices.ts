// brainOS fork (multi-tenant Phase 6.3): desktop sign-ins that were signed out.
// A row per revoked device in the person's identity-scoped secret store ("brainos-device-revoked:<id>"),
// checked when a desktop app opens the device bridge.
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { ensureSecretStoreSchema } from "./openclaw-state-db-schema-additive.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabaseOptions,
} from "./openclaw-state-db.js";

const nameOf = (device: string) => `brainos-device-revoked:${device}`;

export function isBrainosDeviceRevoked(
  profileId: string,
  device: string,
  options: OpenClawStateDatabaseOptions = {},
): boolean {
  const { db } = openOpenClawStateDatabase(options);
  if (!tableExists(db, "secret_store_entries")) {
    return false;
  }
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db)
        .selectFrom("secret_store_entries")
        .select(["name"])
        .where("scope_kind", "=", "identity")
        .where("scope_id", "=", profileId)
        .where("name", "=", nameOf(device))
        .where("deleted_at_ms", "is", null),
    ),
  );
}

export function revokeBrainosDevice(
  profileId: string,
  device: string,
  options: OpenClawStateDatabaseOptions = {},
): void {
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      ensureSecretStoreSchema(db);
      const now = Date.now();
      const mutable = {
        value: String(now),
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
            name: nameOf(device),
            created_at_ms: now,
            ...mutable,
          })
          .onConflict((conflict) =>
            conflict.columns(["scope_kind", "scope_id", "name"]).doUpdateSet(mutable),
          ),
      );
    },
    options,
    { operationLabel: "brainos-devices.revoke" },
  );
}
