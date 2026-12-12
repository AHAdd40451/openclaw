/**
 * brainOS bridge plugin: hands chat-channel messages (WhatsApp) to the brainOS backend, which answers
 * as the person whose channel account it is (src/bridge.ts). Bundled so a gateway that runs brainOS
 * always has it: without it OpenClaw's own agents would answer people's WhatsApp themselves.
 *
 * Admin RPC: brainos.bridge.status (brainOS checks it before anyone links their own WhatsApp).
 */
import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { createBridge, resolveBridgeConfig } from "./src/bridge.js";

export default definePluginEntry({
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  configSchema: buildJsonPluginConfigSchema(manifest.configSchema),
  register(api) {
    const bridge = createBridge(resolveBridgeConfig(api.pluginConfig), { logger: api.logger });
    api.on("before_dispatch", (event, ctx) => bridge.beforeDispatch(event, ctx));
    api.registerGatewayMethod("brainos.bridge.status", () => bridge.status(), {
      scope: "operator.admin",
    });
  },
});
