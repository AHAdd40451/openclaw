// brainOS fork (multi-tenant Phase 6.3): the device bridge (src/brainos/device-bridge.ts) for the
// trusted front end. Admin-only: brainOS's MCP tools reach a person's apps through these until the
// tools themselves live in the Gateway.
import {
  ErrorCodes,
  validateBrainosBridgeDrainParams,
  validateBrainosDevicesCallParams,
  validateBrainosDevicesListParams,
  validateBrainosDevicesMineCallParams,
  validateBrainosDevicesNotifyParams,
  validateBrainosDevicesRevokeParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { assertAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  callDevice,
  disconnectDevice,
  drainBridgeEvents,
  listDevices,
  notifyDevice,
  profileIdForEmail,
} from "../../brainos/device-bridge.js";
import { revokeBrainosDevice } from "../../state/brainos-devices.js";
import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

/**
 * The person asking: inside an agent turn, the exact admitted requester of that run (never a
 * profile named by the tool or the session); otherwise the signed-in person of this connection.
 */
function requestingProfileId(options: GatewayRequestHandlerOptions): string {
  const { client } = options;
  const operatorAuthority = client?.internal?.operatorRunAuthority;
  let id: string | undefined;
  if (operatorAuthority) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
    const toolCaller = getGatewayToolCallerIdentity();
    const requester = toolCaller?.operatorAuthority;
    if (
      client?.internal?.syntheticClient !== true ||
      !requester?.source ||
      requester.source !== operatorAuthority.source ||
      requester.profileId !== operatorAuthority.profileId ||
      !toolCaller?.operationalRunInstance
    ) {
      throw new Error("Your devices are reachable only from your own turn.");
    }
    assertAdmittedRunOperatorAuthority(requester);
    id = operatorAuthority.profileId;
  } else {
    id = client?.authenticatedUserProfile?.profileId;
  }
  const canonical = id ? readResidentUserProfileId(id) : undefined;
  if (!canonical) {
    throw new Error("Sign in to use your own devices.");
  }
  return canonical;
}

export const brainosDevicesHandlers: GatewayRequestHandlers = {
  "brainos.devices.mine.call": defineValidatedGatewayMethod(
    "brainos.devices.mine.call",
    validateBrainosDevicesMineCallParams,
    async (options) => {
      const { params, respond } = options;
      try {
        const result = await callDevice(
          requestingProfileId(options),
          params.client,
          params.action,
          params.params ?? {},
          params.timeoutMs,
        );
        respond(true, { result: result ?? null });
      } catch (error) {
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  ),
  "brainos.devices.call": defineValidatedGatewayMethod(
    "brainos.devices.call",
    validateBrainosDevicesCallParams,
    async ({ params, respond }) => {
      try {
        const result = await callDevice(
          profileIdForEmail(params.email),
          params.client,
          params.action,
          params.params ?? {},
          params.timeoutMs,
        );
        respond(true, { result: result ?? null });
      } catch (error) {
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  ),
  "brainos.devices.list": defineValidatedGatewayMethod(
    "brainos.devices.list",
    validateBrainosDevicesListParams,
    ({ params, respond }) => {
      respond(true, { devices: listDevices(profileIdForEmail(params.email)) });
    },
  ),
  "brainos.devices.notify": defineValidatedGatewayMethod(
    "brainos.devices.notify",
    validateBrainosDevicesNotifyParams,
    ({ params, respond }) => {
      respond(true, {
        delivered: notifyDevice(profileIdForEmail(params.email), params.client, params.message),
      });
    },
  ),
  "brainos.devices.revoke": defineValidatedGatewayMethod(
    "brainos.devices.revoke",
    validateBrainosDevicesRevokeParams,
    ({ params, respond }) => {
      const profileId = profileIdForEmail(params.email);
      revokeBrainosDevice(profileId, params.deviceId);
      respond(true, { closed: disconnectDevice(profileId, params.deviceId) });
    },
  ),
  "brainos.bridge.drain": defineValidatedGatewayMethod(
    "brainos.bridge.drain",
    validateBrainosBridgeDrainParams,
    ({ respond }) => {
      respond(true, { events: drainBridgeEvents() });
    },
  ),
};
