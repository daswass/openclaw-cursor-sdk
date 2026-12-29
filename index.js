import { definePluginEntry } from "openclaw/plugin-sdk/core";
import { installCursorConnectTransportGuard } from "./src/connect-guard.mjs";
import { createCursorSdkHarness } from "./src/harness.mjs";
import { listCursorSdkCatalogModels, mapSdkModel } from "./src/catalog.mjs";
import { classifyCursorSdkFailoverReason } from "./src/failover.mjs";
import { repairCursorSdkNativeBins } from "./src/native-bins.mjs";

const PROVIDER_ID = "cursor-sdk";

export default definePluginEntry({
  id: "cursor-sdk",
  name: "Cursor SDK",
  description:
    "OpenClaw agent harness that runs turns through the local Cursor SDK (@cursor/sdk) with native thinking stream support.",
  register(api) {
    installCursorConnectTransportGuard();
    repairCursorSdkNativeBins();
    const pluginConfig = api?.pluginConfig ?? {};
    const harness = createCursorSdkHarness(pluginConfig);

    if (typeof api.registerAgentHarness === "function") {
      api.registerAgentHarness(harness);
    }

    if (typeof api.registerProvider === "function") {
      api.registerProvider({
        id: PROVIDER_ID,
        label: "Cursor (SDK)",
        envVars: ["CURSOR_API_KEY"],
        docsPath: "/providers/cursor-sdk",
        catalog: {
          order: "simple",
          run: async () => listCursorSdkCatalogModels(),
        },
        resolveDynamicModel: (ctx) => {
          const mapped = mapSdkModel({ id: ctx.modelId });
          if (!mapped) {
            return null;
          }
          return {
            ...mapped,
            api: "openai-completions",
          };
        },
        classifyFailoverReason: classifyCursorSdkFailoverReason,
      });
    }
  },
});
