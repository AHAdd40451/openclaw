// brainOS fork (multi-tenant Phase 6.1): sign-in accounts on Gateway profiles.
// Admin-only (operator.admin): the trusted front end (brainOS) asks; people never call these
// directly. A wrong password is answered like any other refusal and failures are rate-limited
// per email.
import {
  ErrorCodes,
  errorShape,
  validateAccountsLoginParams,
  validateAccountsRegisterParams,
  validateAccountsSetPasswordParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  AccountExistsError,
  registerAccount,
  setAccountPassword,
  verifyAccount,
} from "../../state/user-accounts.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

const MAX_FAILURES = 8;
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; since: number }>();

function attemptKey(email: string): string {
  return email.trim().toLowerCase();
}
function isLocked(email: string, now = Date.now()): boolean {
  const entry = failures.get(attemptKey(email));
  if (!entry) {
    return false;
  }
  if (now - entry.since > WINDOW_MS) {
    failures.delete(attemptKey(email));
    return false;
  }
  return entry.count >= MAX_FAILURES;
}
function recordFailure(email: string, now = Date.now()): void {
  const key = attemptKey(email);
  const entry = failures.get(key);
  if (!entry || now - entry.since > WINDOW_MS) {
    failures.set(key, { count: 1, since: now });
  } else {
    entry.count++;
  }
  if (failures.size > 10_000) {
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) {
      failures.delete(oldest);
    }
  }
}

export const accountsHandlers: GatewayRequestHandlers = {
  "accounts.register": defineValidatedGatewayMethod(
    "accounts.register",
    validateAccountsRegisterParams,
    async ({ params, respond }) => {
      try {
        respond(true, await registerAccount({ email: params.email, password: params.password }));
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            error instanceof Error ? error.message : "Could not create the account.",
            error instanceof AccountExistsError
              ? { details: { type: "account_exists" } }
              : undefined,
          ),
        );
      }
    },
  ),
  "accounts.login": defineValidatedGatewayMethod(
    "accounts.login",
    validateAccountsLoginParams,
    async ({ params, respond }) => {
      if (isLocked(params.email)) {
        respond(true, { status: "locked" });
        return;
      }
      const result = await verifyAccount({ email: params.email, password: params.password });
      if (result.status === "wrong-password") {
        recordFailure(params.email);
      } else if (result.status === "ok") {
        failures.delete(attemptKey(params.email));
      }
      respond(
        true,
        result.profileId
          ? { status: result.status, profileId: result.profileId }
          : { status: result.status },
      );
    },
  ),
  "accounts.setPassword": defineValidatedGatewayMethod(
    "accounts.setPassword",
    validateAccountsSetPasswordParams,
    async ({ params, respond }) => {
      try {
        await setAccountPassword({ profileId: params.profileId, password: params.password });
        respond(true, { profileId: params.profileId });
      } catch (error) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          error instanceof Error ? error.message : "Could not set the password.",
        );
      }
    },
  ),
};
