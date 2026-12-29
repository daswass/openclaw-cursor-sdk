import { Cursor } from "@cursor/sdk";

const AUTO_CONTEXT = 1048576;
const AUTO_MAX_TOKENS = 131072;
const DEFAULT_CONTEXT = 200000;
const DEFAULT_MAX_TOKENS = 32768;
const AUTO_IDS = new Set(["auto", "default", "auto-smart"]);
const REASONING_PARAM_IDS = new Set(["reasoning", "reasoning_effort", "effort", "thinking"]);
const KNOWN_CONTEXT = {
  "grok-4.7": 500000,
  "gemini-4-neon": AUTO_CONTEXT,
  "gemini-4-carbon": AUTO_CONTEXT,
  "gemini-helium": AUTO_CONTEXT,
};

export const DEFAULT_MODELS = [
  {
    id: "default",
    name: "Auto",
    reasoning: false,
    contextWindow: AUTO_CONTEXT,
    maxTokens: AUTO_MAX_TOKENS,
  },
  {
    id: "auto",
    name: "Auto",
    reasoning: false,
    contextWindow: AUTO_CONTEXT,
    maxTokens: AUTO_MAX_TOKENS,
  },
  {
    id: "grok-4.7",
    name: "Grok 4.7",
    reasoning: true,
    contextWindow: 500000,
    maxTokens: DEFAULT_MAX_TOKENS,
  },
  {
    id: "grok-4.6",
    name: "Grok 4.6",
    reasoning: true,
    contextWindow: DEFAULT_CONTEXT,
    maxTokens: DEFAULT_MAX_TOKENS,
  },
  {
    id: "grok-4.5",
    name: "Grok 4.5",
    reasoning: true,
    contextWindow: DEFAULT_CONTEXT,
    maxTokens: DEFAULT_MAX_TOKENS,
  },
  {
    id: "gemini-4-neon",
    name: "Gemini Neon",
    reasoning: true,
    contextWindow: AUTO_CONTEXT,
    maxTokens: AUTO_MAX_TOKENS,
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini Carbon",
    reasoning: true,
    contextWindow: AUTO_CONTEXT,
    maxTokens: AUTO_MAX_TOKENS,
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    reasoning: true,
    contextWindow: AUTO_CONTEXT,
    maxTokens: AUTO_MAX_TOKENS,
  },
];

function parseContextValue(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) {
    return null;
  }
  const match = raw.match(/^(\d+(?:\.\d+)?)([km])$/);
  if (!match) {
    const numeric = Number(raw);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  if (match[2] === "m") {
    return amount === 1 ? AUTO_CONTEXT : Math.round(amount * 1_000_000);
  }
  return Math.round(amount * 1000);
}

function parameterValues(model, parameterId) {
  const parameters = Array.isArray(model?.parameters) ? model.parameters : [];
  const parameter = parameters.find((entry) => entry?.id === parameterId);
  return Array.isArray(parameter?.values) ? parameter.values : [];
}

function maxAdvertisedContext(model) {
  const parsed = parameterValues(model, "context")
    .map((entry) => parseContextValue(typeof entry === "string" ? entry : entry?.value ?? entry))
    .filter((value) => Number.isFinite(value));
  return parsed.length > 0 ? Math.max(...parsed) : null;
}

function modelHasReasoning(model, id) {
  if (typeof model?.reasoning === "boolean") {
    return model.reasoning;
  }
  if (id === "composer-2.5" || id.includes("thinking") || id.includes("opus")) {
    return true;
  }
  if (id.startsWith("grok-") || id.startsWith("gemini-")) {
    return true;
  }
  const parameters = Array.isArray(model?.parameters) ? model.parameters : [];
  return parameters.some((parameter) => REASONING_PARAM_IDS.has(String(parameter?.id ?? "")));
}

export function mapSdkModel(model) {
  const id = String(model?.id ?? "").trim();
  if (!id) {
    return null;
  }
  // SDKModel / ModelListItem uses displayName; keep name as a fallback for
  // static DEFAULT_MODELS and older SDK shapes.
  const name = String(model?.displayName ?? model?.name ?? id).trim() || id;
  const advertisedContext = maxAdvertisedContext(model);
  const contextWindow = Number.isFinite(model?.contextWindow)
    ? model.contextWindow
    : AUTO_IDS.has(id)
      ? AUTO_CONTEXT
      : advertisedContext ?? KNOWN_CONTEXT[id] ?? DEFAULT_CONTEXT;
  const maxTokens = Number.isFinite(model?.maxTokens)
    ? model.maxTokens
    : AUTO_IDS.has(id) || contextWindow >= AUTO_CONTEXT
      ? AUTO_MAX_TOKENS
      : DEFAULT_MAX_TOKENS;
  return {
    id,
    name,
    provider: "cursor-sdk",
    reasoning: modelHasReasoning(model, id),
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  };
}

function withAutoAlias(models) {
  const ids = new Set(models.map((model) => model.id));
  if (ids.has("auto") || !ids.has("default")) {
    return models;
  }
  const alias = mapSdkModel({ id: "auto", displayName: "Auto", name: "Auto" });
  const next = [...models];
  const defaultIndex = next.findIndex((model) => model.id === "default");
  next.splice(defaultIndex + 1, 0, alias);
  return next;
}

function mapCatalog(models) {
  return withAutoAlias(models.map(mapSdkModel).filter(Boolean));
}

export async function listCursorSdkCatalogModels() {
  const apiKey = process.env.CURSOR_API_KEY?.trim();
  if (!apiKey) {
    return mapCatalog(DEFAULT_MODELS);
  }

  try {
    const models = await Cursor.models.list({ apiKey });
    const mapped = mapCatalog(Array.isArray(models) ? models : []);
    if (mapped.length > 0) {
      return mapped;
    }
  } catch {
    // fall through to static defaults
  }

  return mapCatalog(DEFAULT_MODELS);
}
