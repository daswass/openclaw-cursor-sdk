/**
 * Map OpenClaw conversation tool policy onto Cursor SDK native tools.
 *
 * Declaring `conversationToolPolicySupport: "exact"` is only honest if every
 * restricted turn actually isolates or narrows the SDK tool surface. Native
 * Cursor tools are not OpenClaw tools, so a restricted conversation must not
 * keep the default SDK toolset.
 */

// Core marks the native surface restricted when any declared name is missing
// from the effective profile. Keep this list to real OpenClaw coding-profile
// tools. Cursor SDK grep/glob/ls still run on unrestricted turns; they are
// mapped below for allow/deny lists, but declaring unknown names such as
// `grep`/`find` would disable every SDK tool on a normal coding session.
export const CURSOR_SDK_NATIVE_OPENCLAW_TOOLS = [
  "exec",
  "process",
  "read",
  "write",
  "edit",
  "apply_patch",
  "ls",
  "web_search",
  "web_fetch",
];

const OPENCLAW_TO_SDK_TOOL = {
  exec: "shell",
  bash: "shell",
  shell: "shell",
  process: "shell",
  read: "read",
  write: "edit",
  edit: "edit",
  apply_patch: "edit",
  grep: "grep",
  glob: "glob",
  find: "glob",
  ls: "ls",
  web_search: "webSearch",
  web_fetch: "webFetch",
  delete: "delete",
};

function normalizeToolName(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function mapOpenClawToolsToSdk(names) {
  const mapped = [];
  const seen = new Set();
  for (const name of names ?? []) {
    const sdkName = OPENCLAW_TO_SDK_TOOL[normalizeToolName(name)];
    if (sdkName && !seen.has(sdkName)) {
      seen.add(sdkName);
      mapped.push(sdkName);
    }
  }
  return mapped;
}

/**
 * Resolve Agent.create / Agent.resume tool options for this attempt.
 * Empty `tools` means no built-in SDK tools.
 */
export function resolveCursorSdkToolRestriction(params = {}) {
  if (params.disableTools === true || params.pluginHarnessToolPolicyRestricted === true) {
    return { tools: [] };
  }

  const denied = mapOpenClawToolsToSdk(params.pluginHarnessToolPolicySafeDeniedTools);
  const allow = Array.isArray(params.toolsAllow) ? params.toolsAllow : undefined;

  if (allow) {
    const tools = mapOpenClawToolsToSdk(allow).filter((name) => !denied.includes(name));
    return denied.length > 0 ? { tools, disallowedTools: denied } : { tools };
  }

  if (denied.length > 0) {
    return { disallowedTools: denied };
  }

  return {};
}
