import type { Result } from "@openclaw/normalization-core/result";
import type { ErrorShape, SessionVisibility } from "../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { CreateGatewaySessionParams } from "./session-create-service.types.js";
import { invalidSessionRequest } from "./session-request-error.js";
import {
  defaultSessionVisibility,
  isSessionVisibilityAllowed,
  resolveSessionVisibility,
} from "./session-sharing-policy.js";

export function resolveSessionCreateVisibility(
  params: Pick<
    CreateGatewaySessionParams,
    "cfg" | "getCurrentConfig" | "visibility" | "defaultVisibility" | "fork" | "creation"
  >,
  existingEntry: SessionEntry | undefined,
  parentEntry?: SessionEntry,
): Result<SessionVisibility | undefined, ErrorShape> {
  const inheritedDraft =
    parentEntry?.visibility === "draft" &&
    (params.creation?.via === "spawn" ||
      (params.fork === true && params.creation?.via === "operator"));
  // A configured non-shared default is written on the new entry, so it survives a later
  // change of the environment default.
  const configuredDefault = defaultSessionVisibility();
  const visibility =
    params.visibility ??
    (existingEntry
      ? undefined
      : inheritedDraft
        ? "draft"
        : (params.defaultVisibility ??
          (configuredDefault === "shared" ? undefined : configuredDefault)));
  const cfg = params.getCurrentConfig?.() ?? params.cfg;
  if (visibility && !existingEntry && !isSessionVisibilityAllowed(cfg, visibility)) {
    const guidance =
      visibility === "draft"
        ? ". Continue in the existing Draft or ask an administrator to enable Draft creation."
        : "";
    return invalidSessionRequest(`session visibility is disabled: ${visibility}${guidance}`, {
      details: { code: "SESSION_VISIBILITY_DISABLED", visibility },
    });
  }
  if (
    params.visibility &&
    existingEntry &&
    resolveSessionVisibility(existingEntry) !== params.visibility
  ) {
    return invalidSessionRequest("sessions.create visibility requires a new session");
  }
  return { ok: true, value: visibility };
}
