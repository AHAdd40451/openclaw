import { beforeEach, expect, it } from "vitest";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { deleteUserModelAccount } from "./user-model-account-delete.js";
import {
  connectUserModelAccount,
  listUserModelAccounts,
  listUserProfileAuthLinks,
} from "./user-model-accounts.js";
import { ensureProfileForEmail } from "./user-profiles.js";
import { useUserStateFixture } from "./user-state.test-support.js";

const stateOptions = useUserStateFixture("user-model-account-delete-");
let options: ReturnType<typeof stateOptions>;
beforeEach(() => {
  options = stateOptions();
});

const key = (value: string) =>
  ({ type: "api_key", provider: "anthropic", key: value }) satisfies AuthProfileCredential;
const profile = (email: string) => ensureProfileForEmail(email, options).id;

it("deletes only the person's own account and wipes its secret", () => {
  const alice = profile("alice@example.test");
  const bob = profile("bob@example.test");
  const a = connectUserModelAccount(
    { ownerProfileId: alice, credential: key("alice-secret"), assertCurrent: () => {} },
    options,
  );
  const b = connectUserModelAccount(
    { ownerProfileId: bob, credential: key("bob-secret"), assertCurrent: () => {} },
    options,
  );
  expect(() =>
    deleteUserModelAccount({ profileId: bob, authProfileId: a.authProfileId }, options),
  ).toThrow(/not found/);

  const links = deleteUserModelAccount(
    { profileId: alice, authProfileId: a.authProfileId },
    options,
  );
  expect(links).toEqual([]);
  expect(listUserModelAccounts({ profileId: alice }, options).accounts).toEqual([]);
  expect(listUserProfileAuthLinks(alice, options)).toEqual([]);
  const { db } = openOpenClawStateDatabase(options);
  const row = db
    .prepare(
      "SELECT value, deleted_at_ms FROM secret_store_entries WHERE scope_kind = 'identity' AND scope_id = ? AND name = ?",
    )
    .get(alice, `model-account:${a.authProfileId}`) as { value: string; deleted_at_ms: number };
  expect(row.value).toBe("");
  expect(row.deleted_at_ms).toBeGreaterThan(0);
  expect(
    listUserModelAccounts({ profileId: bob }, options).accounts.map((x) => x.authProfileId),
  ).toEqual([b.authProfileId]);
});
