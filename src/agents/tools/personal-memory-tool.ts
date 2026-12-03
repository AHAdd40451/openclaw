import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  validateUsersPersonalFileGetParams,
  validateUsersPersonalFileSetParams,
  type UsersPersonalFileGetResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isMissingPathError } from "../../infra/errors.js";
import { root as fsRoot } from "../../infra/fs-safe.js";
import { assertAdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { stringEnum } from "../schema/string-enum.js";
import { getAgentWorkspaceAccess } from "../workspace-access.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../workspace-bootstrap-read.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, ToolInputError } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { bindAgentToolGatewayRequest } from "./in-process-gateway.js";

const PersonalMemorySchema = Type.Object(
  {
    action: stringEnum(["get", "set", "search"]),
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    agentId: Type.Optional(Type.String({ minLength: 1 })),
    content: Type.Optional(Type.String({ maxLength: 4_000 })),
    expectedHash: Type.Optional(
      Type.Union([Type.String({ pattern: "^[a-f0-9]{64}$" }), Type.Null()]),
    ),
  },
  { additionalProperties: false },
);

/** Lines of the person's memory that share words with the query, best first. */
export function searchPersonalMemory(content: string, query: string, limit = 10): string[] {
  const words = (text: string) =>
    new Set(
      text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 1),
    );
  const wanted = words(query);
  if (wanted.size === 0) {
    return [];
  }
  return content
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => ({ line, score: [...words(line)].filter((word) => wanted.has(word)).length }))
    .filter((hit) => hit.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((hit) => hit.line);
}

export function createPersonalMemoryTool(agentId: string): AnyAgentTool {
  return {
    name: "personal_memory",
    label: "Personal Memory",
    description:
      "On a multi-user Gateway, read or update the authenticated requesting user's own MEMORY.md: durable facts about this person, their preferences and decisions, kept only for them. Use search with a query to find what you know about something; use get first, keep everything still true, then set the complete content with expectedHash set to the returned hash (null only when missing). One short line per fact. Limit 4,000 characters. Remember what the person asks you to, or what will clearly help them later; never store passwords, card numbers or keys. Never another person's memory; does not grant general filesystem access.",
    parameters: PersonalMemorySchema,
    execute: async (_id, input, signal) => {
      const inputParams = asOptionalObjectRecord(input);
      if (!inputParams) {
        throw new ToolInputError("Personal memory requires an object parameter.");
      }
      const { action, agentId: selectedAgent, content, expectedHash, query } = inputParams;
      const targetAgent = selectedAgent ?? agentId;
      if (action === "search" && (typeof query !== "string" || !query.trim())) {
        throw new ToolInputError("Search needs a query.");
      }
      const params =
        action === "get" || action === "search"
          ? { agentId: targetAgent, file: "MEMORY.md" as const }
          : { agentId: targetAgent, file: "MEMORY.md" as const, content, expectedHash };
      if (
        (action !== "get" && action !== "set" && action !== "search") ||
        !(action !== "set"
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
      const result = await request<UsersPersonalFileGetResult>({
        method: `users.personalFile.${action === "set" ? "set" : "get"}`,
        params,
        signal,
      });
      if (action === "search") {
        const matches = searchPersonalMemory(result.content ?? "", String(query));
        return jsonResult({ agentId: result.agentId, query, matches });
      }
      return jsonResult(result);
    },
  };
}

const PROFILE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

/**
 * brainOS fork: personal_memory inside a per-person pre-compaction flush. The flush is a host
 * maintenance turn with no Gateway user connection, so this copy is bound when the flush is
 * prepared to the one person whose conversation it is (the source session's selected profile)
 * and reads or writes only that person's users/<profileId>/MEMORY.md in the agent workspace.
 */
export function createFlushPersonalMemoryTool(params: {
  config: OpenClawConfig;
  agentId: string;
  profileId: string;
}): AnyAgentTool {
  if (!PROFILE_ID.test(params.profileId)) {
    throw new Error("Per-person memory flush needs a valid profile id.");
  }
  const name = `users/${params.profileId}/MEMORY.md`;
  const base = createPersonalMemoryTool(params.agentId);
  const open = async () => {
    const workspaceDir = resolveAgentWorkspaceDir(params.config, params.agentId);
    if (getAgentWorkspaceAccess(workspaceDir)) {
      throw new Error("Per-person memory flush requires a local agent workspace.");
    }
    return await fsRoot(workspaceDir, {
      symlinks: "reject",
      mutationSymlinks: "reject",
      hardlinks: "reject",
      maxBytes: MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
    });
  };
  const read = async (root: Awaited<ReturnType<typeof open>>) => {
    try {
      const loaded = await root.read(name);
      return {
        content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(loaded.buffer),
        hash: sha256Hex(loaded.buffer) as string | null,
      };
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      return { content: "", hash: null as string | null };
    }
  };
  return {
    ...base,
    execute: async (_id, input) => {
      const inputParams = asOptionalObjectRecord(input) ?? {};
      const { action, content, expectedHash, query } = inputParams;
      const root = await open();
      const current = await read(root);
      const identity = { agentId: params.agentId, missing: current.hash === null };
      if (action === "get") {
        return jsonResult({ ...identity, ...current });
      }
      if (action === "search") {
        if (typeof query !== "string" || !query.trim()) {
          throw new ToolInputError("Search needs a query.");
        }
        return jsonResult({
          agentId: params.agentId,
          query,
          matches: searchPersonalMemory(current.content, query),
        });
      }
      if (action !== "set" || typeof content !== "string") {
        throw new ToolInputError("Use get, search, or set with content and the hash from get.");
      }
      if (content.length > 4_000) {
        throw new ToolInputError("Keep personal memory within 4,000 characters.");
      }
      if ((expectedHash ?? null) !== current.hash) {
        throw new ToolInputError("Personal memory changed since it was read. Call get again.");
      }
      await root.write(name, content, { mkdir: true, overwrite: current.hash !== null });
      return jsonResult({
        agentId: params.agentId,
        missing: false,
        content,
        hash: sha256Hex(content),
      });
    },
  };
}
