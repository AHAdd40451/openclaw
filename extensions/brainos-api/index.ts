/**
 * brainOS API plugin (multi-tenant Phase 6, "one backend"). With plugins.entries.brainos-api enabled and
 * config.backendDir set, the gateway runs the brainOS backend as its child process and serves it on the
 * gateway port under config.httpPath (default /brainos-api): one service to run, deploy and back up,
 * with the brainOS data already in the gateway's document database (BRAINOS_DB=openclaw).
 *
 * Admin RPC: brainos.api.status, brainos.api.restart (a new backend release without restarting the gateway),
 * brainos.api.stop / brainos.api.start (maintenance, e.g. while moving the data).
 *
 * The backend outlives gateway restarts (keepAcrossRestarts, default on): the apps keep working while
 * the gateway restarts, and the new gateway takes the running backend back (src/supervisor.ts).
 */
import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { resolveBrainosApiConfig } from "./src/config.js";
import { createApiProxy } from "./src/proxy.js";
import { createSupervisor, type Supervisor } from "./src/supervisor.js";

export default definePluginEntry({
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  configSchema: buildJsonPluginConfigSchema(manifest.configSchema),
  register(api) {
    const cfg = resolveBrainosApiConfig(api.pluginConfig);
    if (!cfg) {
      api.logger.warn("brainos-api is enabled but config.backendDir is not set; nothing to run");
      return;
    }
    let supervisor: Supervisor | null = null;
    api.registerService({
      id: "brainos-api",
      start(ctx) {
        supervisor = createSupervisor(cfg, { stateDir: ctx.stateDir, logger: ctx.logger });
        supervisor.start();
      },
      // The gateway is stopping or restarting: the backend keeps serving the apps meanwhile
      // (keepAcrossRestarts) and the next gateway takes it back (supervisor.ts).
      async stop() {
        await supervisor?.release();
        supervisor = null;
      },
    });
    if (cfg.serveHttp) {
      const proxy = createApiProxy({ prefix: cfg.httpPath, host: cfg.host, port: cfg.port });
      api.registerHttpRoute({
        path: cfg.httpPath,
        match: "prefix",
        // The brainOS API checks its own sign-in tokens; gateway auth would refuse the apps.
        auth: "plugin",
        handler: proxy.handleRequest,
        handleUpgrade: proxy.handleUpgrade,
      });
    }
    api.registerGatewayMethod(
      "brainos.api.status",
      () => ({
        httpPath: cfg.serveHttp ? cfg.httpPath : null,
        ...(supervisor?.status() ?? { state: "stopped" }),
      }),
      { scope: "operator.admin" },
    );
    const running = (): Supervisor => {
      if (!supervisor) {
        throw new Error("brainOS API is not running in this gateway");
      }
      return supervisor;
    };
    api.registerGatewayMethod("brainos.api.restart", async () => await running().restart(), {
      scope: "operator.admin",
    });
    // Maintenance (e.g. moving the data): stop keeps the backend down until start or the next gateway start.
    api.registerGatewayMethod(
      "brainos.api.stop",
      async () => {
        const sup = running();
        await sup.stop();
        return sup.status();
      },
      { scope: "operator.admin" },
    );
    api.registerGatewayMethod(
      "brainos.api.start",
      () => {
        const sup = running();
        sup.start();
        return sup.status();
      },
      { scope: "operator.admin" },
    );
  },
});
