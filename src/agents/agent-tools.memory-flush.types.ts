/** Provider-owned persistence surface for one tools-arm memory flush run. */
export type MemoryFlushToolRunContext = {
  flushId: string;
  ownerPluginId: string;
  persistenceToolNames: readonly string[];
  lookupToolNames?: readonly string[];
  recordPersistenceToolSuccess: () => void;
  /**
   * brainOS fork, per-person flush only: the person whose conversation is flushed (the source
   * session's selected profile) and the agent whose users/<profileId>/MEMORY.md receives it.
   */
  personal?: { agentId: string; profileId: string };
};

/**
 * brainOS fork: owner id of the per-person flush plan. Its persistence tool is the core
 * personal_memory tool, which carries no plugin metadata.
 */
export const PERSONAL_MEMORY_FLUSH_OWNER = "openclaw:personal-memory";
