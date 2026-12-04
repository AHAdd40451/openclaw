import { beforeEach, expect, it } from "vitest";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import {
  AccountExistsError,
  findAccountProfileId,
  registerAccount,
  setAccountPassword,
  verifyAccount,
} from "./user-accounts.js";
import { ensureProfileForEmail } from "./user-profiles.js";
import { useUserStateFixture } from "./user-state.test-support.js";

const stateOptions = useUserStateFixture("user-accounts-");
let options: ReturnType<typeof stateOptions>;
beforeEach(() => {
  options = stateOptions();
});

it("registers an account on the email's profile and keeps only a hash", async () => {
  const { profileId } = await registerAccount(
    { email: " Alice@Example.test ", password: "correct horse" },
    options,
  );
  expect(findAccountProfileId("alice@example.test", options)).toBe(profileId);
  expect(ensureProfileForEmail("alice@example.test", options).id).toBe(profileId);
  const { db } = openOpenClawStateDatabase(options);
  const row = db
    .prepare(
      "SELECT value FROM secret_store_entries WHERE scope_kind = 'identity' AND scope_id = ? AND name = 'account-password'",
    )
    .get(profileId) as { value: string };
  expect(row.value.startsWith("scrypt$")).toBe(true);
  expect(row.value).not.toContain("correct horse");
});

it("verifies passwords and tells missing accounts apart", async () => {
  const { profileId } = await registerAccount(
    { email: "bob@example.test", password: "s3cret-pass" },
    options,
  );
  await expect(
    verifyAccount({ email: "BOB@example.test", password: "s3cret-pass" }, options),
  ).resolves.toEqual({ status: "ok", profileId });
  await expect(
    verifyAccount({ email: "bob@example.test", password: "wrong-pass" }, options),
  ).resolves.toMatchObject({ status: "wrong-password" });
  await expect(
    verifyAccount({ email: "nobody@example.test", password: "whatever1" }, options),
  ).resolves.toEqual({ status: "no-account" });
  expect(findAccountProfileId("nobody@example.test", options)).toBeUndefined();
  const carol = ensureProfileForEmail("carol@example.test", options).id;
  await expect(
    verifyAccount({ email: "carol@example.test", password: "whatever1" }, options),
  ).resolves.toEqual({ status: "no-password", profileId: carol });
});

it("refuses a second registration and short passwords; set-password replaces", async () => {
  const { profileId } = await registerAccount(
    { email: "dan@example.test", password: "first-pass" },
    options,
  );
  await expect(
    registerAccount({ email: "dan@example.test", password: "other-pass" }, options),
  ).rejects.toBeInstanceOf(AccountExistsError);
  await expect(
    registerAccount({ email: "eve@example.test", password: "short" }, options),
  ).rejects.toThrow(/at least 8/);
  await setAccountPassword({ profileId, password: "second-pass" }, options);
  await expect(
    verifyAccount({ email: "dan@example.test", password: "first-pass" }, options),
  ).resolves.toMatchObject({ status: "wrong-password" });
  await expect(
    verifyAccount({ email: "dan@example.test", password: "second-pass" }, options),
  ).resolves.toMatchObject({ status: "ok" });
});
