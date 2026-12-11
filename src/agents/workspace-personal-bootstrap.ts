import path from "node:path";
import { isRootFileMissingFailure } from "../infra/boundary-file-read.js";
import {
  hasMultipleSessionSharingIdentities,
  isUserProfileCatalogReady,
  prepareUserProfileCatalog,
  readUserProfileIdentity,
} from "../state/user-profile-list.js";
import { resolveUserPath } from "../utils.js";
import {
  createLoadedWorkspaceBootstrapFile,
  readWorkspaceFileWithGuards,
} from "./workspace-file-read.js";
import {
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_USER_FILENAME,
  type WorkspaceBootstrapFile,
} from "./workspace.js";

/** Optional personal overlay; the caller supplies the session-selected human profile. */
export async function loadPersonalUserBootstrapFile(
  dir: string,
  profileId?: string,
  warn?: (message: string) => void,
): Promise<WorkspaceBootstrapFile | undefined> {
  return loadPersonalBootstrapFile(dir, DEFAULT_USER_FILENAME, profileId, warn);
}

/**
 * brainOS fork: agents that serve many people (OPENCLAW_PERSONAL_MEMORY_AGENTS, comma separated,
 * "*" for all) keep memory per person in users/<profileId>/MEMORY.md instead of the shared root
 * MEMORY.md, which such agents never load.
 */
export function isPersonalMemoryAgent(agentId?: string): boolean {
  const raw = process.env.OPENCLAW_PERSONAL_MEMORY_AGENTS?.trim();
  if (!raw || !agentId) {
    return false;
  }
  const agents = new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  if (agents.has("*") || agents.has(agentId)) {
    return true;
  }
  // "lib-*": every agent whose id starts with "lib-" (the brainOS library agents).
  for (const entry of agents) {
    if (entry.length > 1 && entry.endsWith("*") && agentId.startsWith(entry.slice(0, -1))) {
      return true;
    }
  }
  return false;
}

/** The requesting person's own MEMORY.md on a personal-memory agent. */
export async function loadPersonalMemoryBootstrapFile(
  dir: string,
  profileId?: string,
  warn?: (message: string) => void,
): Promise<WorkspaceBootstrapFile | undefined> {
  return loadPersonalBootstrapFile(dir, DEFAULT_MEMORY_FILENAME, profileId, warn);
}

async function loadPersonalBootstrapFile(
  dir: string,
  fileName: WorkspaceBootstrapFile["name"],
  profileId?: string,
  warn?: (message: string) => void,
): Promise<WorkspaceBootstrapFile | undefined> {
  if (!profileId) {
    return undefined;
  }
  const catalog = isUserProfileCatalogReady() ? undefined : await prepareUserProfileCatalog();
  try {
    if (!hasMultipleSessionSharingIdentities()) {
      return undefined;
    }
    const canonicalId = readUserProfileIdentity(profileId)?.profileId;
    // IDs are opaque, single path segments, not display names or caller-selected paths.
    if (!canonicalId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(canonicalId)) {
      return undefined;
    }
    const workspaceDir = resolveUserPath(dir);
    const filePath = path.join(workspaceDir, "users", canonicalId, fileName);
    const loaded = await readWorkspaceFileWithGuards({
      filePath,
      workspaceDir,
      rejectAliases: true,
    });
    if (!loaded.ok) {
      if (!isRootFileMissingFailure(loaded)) {
        warn?.(`Personal ${fileName} could not be read safely; using shared defaults.`);
      }
      return undefined;
    }
    // A merge while the file was being read must not inject a retired profile's overlay.
    if (
      !hasMultipleSessionSharingIdentities() ||
      readUserProfileIdentity(profileId)?.profileId !== canonicalId
    ) {
      return undefined;
    }
    const file = createLoadedWorkspaceBootstrapFile(fileName, filePath, loaded, true);
    file.origin = { kind: "personal", rootPath: path.dirname(filePath) };
    return file;
  } finally {
    catalog?.release();
  }
}
