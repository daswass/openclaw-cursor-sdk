import { Cursor } from "@cursor/sdk";

const ROUTER_MODES = ["cost", "balanced", "intelligence"];

// Unlike the display catalog's static fallback, Router authorization must use
// fresh account discovery. Never cache or substitute a different selection.
export async function resolveCursorSdkModel(params, pluginConfig, apiKey) {
  const requested = params.modelId?.trim() || pluginConfig.defaultModel?.trim() || "default";
  // Preserve the plugin's historical auto -> default alias (not SDK Router).
  const id = requested === "auto" ? "default" : requested;
  if (id !== "auto-smart") return { id };

  const mode = pluginConfig.routerMode ?? "balanced";
  if (!ROUTER_MODES.includes(mode)) {
    throw new Error(`Invalid cursor-sdk routerMode ${JSON.stringify(mode)}. Use cost, balanced, or intelligence.`);
  }

  let models;
  try {
    models = await Cursor.models.list({ apiKey });
    if (!Array.isArray(models)) throw new Error("invalid model catalog response");
  } catch (cause) {
    // Do not expose SDK error details that may contain authentication data.
    throw new Error("Cursor SDK Router discovery failed: could not verify auto-smart against Cursor.models.list(). No request was dispatched; check account access and retry.", { cause });
  }
  const router = models.find((model) => model?.id === "auto-smart");
  const optimizeFor = router?.parameters?.find((parameter) => parameter?.id === "optimize_for");
  if (!router || !optimizeFor || !Array.isArray(optimizeFor.values)) {
    throw new Error("Cursor SDK Router (auto-smart with optimize_for) is not available for this API key. Verify Router is enabled for the key's team and check team model-access policy. No model was substituted.");
  }
  if (!optimizeFor.values.some((entry) => entry?.value === mode)) {
    throw new Error(`Cursor SDK Router mode "${mode}" is not enabled for this API key's team. Check optimize_for values in Cursor.models.list(). No model was substituted.`);
  }
  return { id: router.id, params: [{ id: optimizeFor.id, value: mode }] };
}
