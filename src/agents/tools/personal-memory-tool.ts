import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  validateUsersPersonalFileGetParams,
  validateUsersPersonalFileSetParams,
  type UsersPersonalFileGetResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { assertAdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { stringEnum } from "../schema/string-enum.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, ToolInputError } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { bindAgentToolGatewayRequest } from "./in-process-gateway.js";

const PersonalMemorySchema = Type.Object(
  {
    action: stringEnum(["get", "set"]),
    agentId: Type.Optional(Type.String({ minLength: 1 })),
    content: Type.Optional(Type.String({ maxLength: 4_000 })),
    expectedHash: Type.Optional(
      Type.Union([Type.String({ pattern: "^[a-f0-9]{64}$" }), Type.Null()]),
    ),
  },
  { additionalProperties: false },
);

export function createPersonalMemoryTool(agentId: string): AnyAgentTool {
  return {
    name: "personal_memory",
    label: "Personal Memory",
    description:
      "On a multi-user Gateway, read or update the authenticated requesting user's own MEMORY.md: durable facts about this person, their preferences and decisions, kept only for them. Use get first, keep everything still true, then set the complete content with expectedHash set to the returned hash (null only when missing). One short line per fact. Limit 4,000 characters. Remember what the person asks you to, or what will clearly help them later; never store passwords, card numbers or keys. Never another person's memory; does not grant general filesystem access.",
    parameters: PersonalMemorySchema,
    execute: async (_id, input, signal) => {
      const inputParams = asOptionalObjectRecord(input);
      if (!inputParams) {
        throw new ToolInputError("Personal memory requires an object parameter.");
      }
      const { action, agentId: selectedAgent, content, expectedHash } = inputParams;
      const targetAgent = selectedAgent ?? agentId;
      const params =
        action === "get"
          ? { agentId: targetAgent, file: "MEMORY.md" as const }
          : { agentId: targetAgent, file: "MEMORY.md" as const, content, expectedHash };
      if (
        (action !== "get" && action !== "set") ||
        !(action === "get"
          ? validateUsersPersonalFileGetParams(params)
          : validateUsersPersonalFileSetParams(params))
      ) {
        throw new ToolInputError("Use get, or set with content and the hash returned by get.");
      }
      // Keep the canonical file owner on the admitted Gateway, independent of the
      // task workspace/sandbox. Never fall back to shell access or another Gateway.
      const caller = getGatewayToolCallerIdentity();
      const authority = caller?.operatorAuthority;
      if (!authority || !caller.operationalRunInstance) {
        throw new Error("Personal memory requires a live authenticated Gateway user turn.");
      }
      assertAdmittedRunOperatorAuthority(authority);
      signal?.throwIfAborted();
      const request = bindAgentToolGatewayRequest({ hostedOnly: true });
      return jsonResult(
        await request<UsersPersonalFileGetResult>({
          method: `users.personalFile.${action}`,
          params,
          signal,
        }),
      );
    },
  };
}
