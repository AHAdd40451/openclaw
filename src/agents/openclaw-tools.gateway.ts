import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { createBrainosBrowserTool, createBrainosCodeTool } from "./tools/brainos-device-tools.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createGatewayTool } from "./tools/gateway-tool.js";
import { createOpenClawDelegateToolsForRun } from "./tools/openclaw-delegate-tool.js";
import { createPersonalInstructionsTool } from "./tools/personal-instructions-tool.js";
import { createPersonalMemoryTool } from "./tools/personal-memory-tool.js";
import { createPluginsTool } from "./tools/plugins-tool.js";
import { createPresenceTool } from "./tools/presence-tool.js";

/** Gateway-owned operations are not standalone embedded-host capabilities. */
export function createHostedGatewayTools(
  embedded: boolean,
  sessionAgentId: string,
  options?: OpenClawToolsOptions,
  preparedDelegateTools?: AnyAgentTool[],
  personalInstructionsEnabled = false,
): AnyAgentTool[] {
  if (embedded) {
    return [];
  }
  return [
    createPresenceTool({ runId: options?.runId }),
    createGatewayTool({
      allowManagementActions: options?.gatewayManagementActionsAllowed === true,
      senderIsOwner: options?.senderIsOwner,
      operatorAuthority: options?.pluginExecutionAuthority,
      requesterSenderId: options?.requesterSenderId,
    }),
    createPluginsTool({
      sessionId: options?.sessionId,
      runId: options?.runId,
      onYield: options?.onYield,
      senderIsOwner: options?.senderIsOwner,
    }),
    ...(preparedDelegateTools ?? createOpenClawDelegateToolsForRun({ ...options, sessionAgentId })),
    ...(personalInstructionsEnabled
      ? [createPersonalInstructionsTool(sessionAgentId), createPersonalMemoryTool(sessionAgentId)]
      : []),
    // brainOS fork (Phase 6.3): the person's own apps, reached through the Gateway's device bridge.
    ...(process.env.BRAINOS_DEVICE_TOOLS === "1"
      ? [
          createBrainosBrowserTool(options?.toolBindings?.brainos_browser),
          createBrainosCodeTool(options?.toolBindings?.brainos_code),
        ]
      : []),
  ];
}
