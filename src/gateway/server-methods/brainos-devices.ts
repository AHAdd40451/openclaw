// brainOS fork (multi-tenant Phase 6.3): the device bridge (src/brainos/device-bridge.ts) for the
// trusted front end. Admin-only: brainOS's MCP tools reach a person's apps through these until the
// tools themselves live in the Gateway.
import {
  ErrorCodes,
  validateBrainosBridgeDrainParams,
  validateBrainosDevicesCallParams,
  validateBrainosDevicesListParams,
  validateBrainosDevicesNotifyParams,
  validateBrainosDevicesRevokeParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  callDevice,
  disconnectDevice,
  drainBridgeEvents,
  listDevices,
  notifyDevice,
  profileIdForEmail,
} from "../../brainos/device-bridge.js";
import { revokeBrainosDevice } from "../../state/brainos-devices.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

export const brainosDevicesHandlers: GatewayRequestHandlers = {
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
