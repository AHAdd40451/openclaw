import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { DB } from "./openclaw-state-db.generated.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabaseOptions,
} from "./openclaw-state-db.js";
import { personalCredentialPublication } from "./user-model-account-authority.js";
import {
  accountLinks,
  readLinks,
  readProfile,
  requireOwner,
  writeLinks,
  type UserProfileAuthLink,
} from "./user-model-accounts.js";

/**
 * brainOS fork: deletes one of the person's own saved model accounts. The secret value is wiped
 * and the row tombstoned (deleted_at_ms), links that pointed at it are cleared, and the cached
 * credential is withdrawn, so no later turn can use it. Sessions pinned to it then report the
 * account as unavailable instead of falling back to someone else's credential.
 */
export function deleteUserModelAccount(
  params: {
    profileId: string;
    authProfileId: string;
    assertCurrent?: (stage: "transaction" | "commit") => void;
  },
  options: OpenClawStateDatabaseOptions = {},
): UserProfileAuthLink[] {
  params.assertCurrent?.("transaction");
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const owner = requireOwner(db, params.profileId);
      if (!readProfile(db, owner, params.authProfileId)) {
        throw new Error("That model account was not found.");
      }
      const now = Date.now();
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db)
          .updateTable("secret_store_entries")
          .set({ value: "", deleted_at_ms: now, updated_at_ms: now })
          .where("scope_kind", "=", "identity")
          .where("scope_id", "=", owner)
          .where("name", "=", `model-account:${params.authProfileId}`),
      );
      personalCredentialPublication.stageDeletions(db, [params.authProfileId]);
      const record = readLinks(db, owner);
      for (const [provider, link] of Object.entries(record.links)) {
        if (link?.authProfileId === params.authProfileId) {
          record.links[provider] = null;
        }
      }
      writeLinks(db, owner, record);
      params.assertCurrent?.("commit");
      return accountLinks(record);
    },
    options,
    { operationLabel: "users.model-accounts.delete" },
  );
}
