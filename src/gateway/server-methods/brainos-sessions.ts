// brainOS fork: bring people's existing sessions under their role's sandbox.
//
// A role with `sandbox: "required"` refuses sessions that were created before the
// role applied ("create a new session instead"). brainOS turns roles on for a running
// server, so its people already have sessions. This admin method stamps those
// sessions `sandbox: "required"` in place: the key and history stay, and from the next
// run on they run in the creator's own sandbox. It only ever adds the stamp (the write
// policy refuses to remove one), only for the listed creators, never for the Gateway
// owner, and skips a session while a run is using it (call again later).
import {
  ErrorCodes,
  validateBrainosSessionsRequireSandboxParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { sessionIsolationProfileId } from "../../config/sessions/session-entry-provenance.js";
import { readSessionEntrySummariesInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { listConfiguredSessionStoreAgentIds } from "../../config/sessions/targets.js";
import {
  hasAgentRunContextExecutionOwner,
  listAgentRunsForSession,
} from "../../infra/agent-run-registry.js";
import { isSessionControllerWorkActive } from "../../sessions/session-controller.lifecycle.js";
import { respondError } from "./response.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

type SessionRef = { agentId: string; key: string };

function sessionBusy(
  context: GatewayRequestContext,
  agentId: string,
  storePath: string,
  sessionKey: string,
  sessionId: string | undefined,
): boolean {
  const placement = sessionId
    ? context.workerSessionPlacementService?.getMany([sessionId]).get(sessionId)
    : undefined;
  return (
    isSessionControllerWorkActive(storePath, [sessionKey, sessionId], agentId) ||
    listAgentRunsForSession({ sessionKey, sessionId }).some(({ runId }) =>
      hasAgentRunContextExecutionOwner(runId),
    ) ||
    Boolean(placement?.executionMode === "worker-turn" && placement.turnClaim)
  );
}

export const brainosSessionsHandlers: GatewayRequestHandlers = {
  "brainos.sessions.requireSandbox": defineValidatedGatewayMethod(
    "brainos.sessions.requireSandbox",
    validateBrainosSessionsRequireSandboxParams,
    async ({ params, respond, context }) => {
      const cfg = context.getRuntimeConfig();
      const creators = new Set(
        params.profileIds
          .map((id) => id.trim())
          .filter((id) => id && id !== GATEWAY_OWNER_PROFILE_ID),
      );
      const configured = listConfiguredSessionStoreAgentIds(cfg);
      const wanted = params.agentIds ? new Set(params.agentIds.map((id) => id.trim())) : null;
      const agentIds = wanted ? configured.filter((id) => wanted.has(id)) : configured;
      const stamped: Array<SessionRef & { profileId: string }> = [];
      const busy: SessionRef[] = [];
      const failed: Array<{ agentId: string; key?: string; error: string }> = [];
      let scanned = 0;
      try {
        for (const agentId of agentIds) {
          if (creators.size === 0) {
            break;
          }
          const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
          let rows: Awaited<ReturnType<typeof readSessionEntrySummariesInWorker>>;
          try {
            rows = await readSessionEntrySummariesInWorker({ agentId, storePath });
          } catch (error) {
            failed.push({ agentId, error: error instanceof Error ? error.message : String(error) });
            continue;
          }
          for (const { sessionKey, entry } of rows) {
            scanned += 1;
            if (entry.sandbox === "required") {
              continue;
            }
            const profileId = sessionIsolationProfileId(entry.createdActor)?.trim();
            if (!profileId || !creators.has(profileId)) {
              continue;
            }
            if (sessionBusy(context, agentId, storePath, sessionKey, entry.sessionId)) {
              busy.push({ agentId, key: sessionKey });
              continue;
            }
            let changed = false;
            let raced = false;
            try {
              // The ordinary merge never adds a sandbox stamp to an existing node, so this
              // replaces the whole current row; the write policy still forbids removing one.
              await patchSessionEntryCore(
                { agentId, sessionKey, storePath },
                (current) => {
                  if (
                    current.sandbox === "required" ||
                    sessionIsolationProfileId(current.createdActor)?.trim() !== profileId
                  ) {
                    return null;
                  }
                  if (sessionBusy(context, agentId, storePath, sessionKey, current.sessionId)) {
                    raced = true;
                    return null;
                  }
                  changed = true;
                  return { ...current, sandbox: "required" };
                },
                { replaceEntry: true, skipMaintenance: true },
              );
            } catch (error) {
              failed.push({
                agentId,
                key: sessionKey,
                error: error instanceof Error ? error.message : String(error),
              });
              continue;
            }
            if (changed) {
              stamped.push({ agentId, key: sessionKey, profileId });
            } else if (raced) {
              busy.push({ agentId, key: sessionKey });
            }
          }
        }
      } catch (error) {
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          error instanceof Error ? error.message : String(error),
        );
        return;
      }
      respond(true, { scanned, stamped, busy, failed });
    },
  ),
};
