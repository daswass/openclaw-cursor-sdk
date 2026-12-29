/**
 * Mirror the visible Cursor SDK assistant reply into the OpenClaw transcript.
 *
 * Plugin harnesses own native sessions. OpenClaw 2026.12.3 persists CLI/ACP
 * assistant rows itself, but embedded plugin-harness turns keep only the user
 * message unless the harness writes the assistant reply. Without that mirror,
 * CLI can print the answer while Control UI / Telegram / later turns see an
 * empty completed run.
 */

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

function resolveAgentId(params) {
  for (const value of [params?.agentId, params?.sessionAgentId]) {
    const explicit = typeof value === "string" ? value.trim() : "";
    if (explicit) {
      return explicit;
    }
  }
  const sessionKey = typeof params?.sessionKey === "string" ? params.sessionKey.trim() : "";
  const match = /^agent:([^:]+):/.exec(sessionKey);
  return match?.[1];
}

function buildAssistantTranscriptMessage(params, text, idempotencyKey) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "cursor-sdk",
    provider: params.provider ?? "cursor-sdk",
    model: params.modelId ?? "default",
    stopReason: "stop",
    timestamp: Date.now(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

function transcriptRuntimeCandidates() {
  const candidates = ["openclaw/plugin-sdk/session-transcript-runtime"];
  const require = createRequire(import.meta.url);
  const roots = [
    process.env.OPENCLAW_PACKAGE_ROOT,
    "/opt/homebrew/lib/node_modules/openclaw",
    "/usr/local/lib/node_modules/openclaw",
  ];
  try {
    roots.unshift(require.resolve("openclaw/package.json"));
  } catch {
    // Nested or host resolution may fail independently of the fallbacks below.
  }
  for (const root of roots) {
    if (!root) {
      continue;
    }
    const packageRoot = root.endsWith("package.json")
      ? root.slice(0, -"package.json".length)
      : root;
    candidates.push(
      pathToFileURL(`${packageRoot.replace(/\/$/, "")}/dist/plugin-sdk/session-transcript-runtime.js`)
        .href,
    );
  }
  return candidates;
}

async function loadTranscriptRuntime(importer) {
  if (typeof importer === "function") {
    return importer();
  }
  let lastError;
  for (const candidate of transcriptRuntimeCandidates()) {
    try {
      const runtime = await import(candidate);
      if (typeof runtime.appendSessionTranscriptMessageByIdentity === "function") {
        return runtime;
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("session transcript append helper is unavailable");
}

/**
 * Persist one assistant reply. Returns ownership metadata for the harness result.
 * Failures are logged and swallowed so a transcript write cannot hide a live reply.
 */
export async function persistCursorSdkAssistantTranscript(params, text, deps = {}) {
  const assistantText = typeof text === "string" ? text.trim() : "";
  if (!assistantText) {
    return { persisted: false };
  }

  const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
  const sessionKey = typeof params?.sessionKey === "string" ? params.sessionKey.trim() : "";
  if (!sessionId && !sessionKey && typeof params?.sessionManager?.appendMessageAsync !== "function") {
    return { persisted: false };
  }

  const idempotencyKey = params?.runId
    ? `cursor-sdk:${params.runId}`
    : sessionId
      ? `cursor-sdk:${sessionId}:${assistantText.length}`
      : undefined;
  const message = buildAssistantTranscriptMessage(params, assistantText, idempotencyKey);

  try {
    params?.assertCurrent?.();

    if (typeof params?.sessionManager?.appendMessageAsync === "function") {
      await params.sessionManager.appendMessageAsync(message);
      return {
        persisted: true,
        assistantTranscriptOwned: true,
        assistantTranscriptIdempotencyKey: idempotencyKey,
      };
    }

    const agentId = resolveAgentId(params);
    if (!agentId || !sessionKey) {
      return { persisted: false };
    }

    const runtime = await loadTranscriptRuntime(deps.importTranscriptRuntime);
    const append = runtime.appendSessionTranscriptMessageByIdentity;
    if (typeof append !== "function") {
      throw new Error("session transcript append helper is unavailable");
    }

    const result = await append({
      agentId,
      sessionKey,
      ...(sessionId ? { sessionId } : {}),
      ...(params.storePath ? { storePath: params.storePath } : {}),
      ...(params.config ? { config: params.config } : {}),
      ...(params.runId ? { runId: params.runId } : {}),
      idempotencyLookup: "scan-assistant",
      message,
    });

    if (result?.kind === "rejected" || result?.ok === false) {
      throw new Error(result.reason ?? result.error ?? "transcript append rejected");
    }

    return {
      persisted: true,
      assistantTranscriptOwned: true,
      assistantTranscriptIdempotencyKey: idempotencyKey,
    };
  } catch (err) {
    console.warn(
      `[cursor-sdk] failed to persist assistant transcript: ${String(err?.message ?? err)}`,
    );
    return { persisted: false };
  }
}
