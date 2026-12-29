import { Agent, AgentBusyError, CursorAgentError } from "@cursor/sdk";
import { resolveCursorSdkModel } from "./model-selection.mjs";
import { withCursorSdkConnectionGate } from "./connection-gate.mjs";
import {
  DEFAULT_MAX_ATTEMPTS,
  isRetryableCursorSdkError,
  isRetryableCursorSdkRunFailure,
  retryDelayMs,
  sleep,
} from "./retry.mjs";
import { createStreamState, drainSdkStream, resolveStreamedFinalText } from "./stream-bridge.mjs";
import { flushFinalPartialReply } from "./final-partial.mjs";
import {
  buildFailureResult,
  buildSuccessResult,
  isModelFallbackAttempt,
} from "./harness-result.mjs";
import { maybeCompressPromptWithHeadroom } from "./headroom.mjs";
import {
  clearCursorSdkAgentId,
  readCursorSdkAgentId,
  writeCursorSdkAgentId,
} from "./session-binding.mjs";
import {
  CursorSdkWatchdogError,
  raceWithIdleAndAbort,
  raceWithRunTimeoutAndAbort,
  resolveWatchdogConfig,
} from "./run-watchdog.mjs";
import { repairCursorSdkNativeBins } from "./native-bins.mjs";
import {
  CURSOR_SDK_NATIVE_OPENCLAW_TOOLS,
  resolveCursorSdkToolRestriction,
} from "./tool-policy.mjs";
import { persistCursorSdkAssistantTranscript } from "./transcript-mirror.mjs";

const HARNESS_ID = "cursor-sdk";
const PROVIDER_ID = "cursor-sdk";

function resolveApiKey() {
  const key = process.env.CURSOR_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "CURSOR_API_KEY is not set. Export CURSOR_API_KEY in the gateway process environment.",
    );
  }
  return key;
}

function resolveCwd(params, pluginConfig) {
  const configured = pluginConfig?.cwd?.trim();
  return configured || params.workspaceDir || process.cwd();
}

function isActiveRunError(err) {
  if (err instanceof AgentBusyError) {
    return true;
  }
  const message = String(err?.message ?? err ?? "");
  return message.includes("already has active run");
}

/** Normalize a captured stream/run error into a short human-readable reason. */
function formatCursorSdkError(err) {
  if (err == null) {
    return undefined;
  }
  if (typeof err === "string") {
    return err.trim() || undefined;
  }
  const message = err?.message ?? String(err);
  const text = String(message).trim();
  return text || undefined;
}

async function sendPrompt(agent, prompt, model) {
  // SDK send overrides are sticky. Explicitly select each turn after resume
  // so a previous Router mode cannot leak into the current selection.
  try {
    return await agent.send(prompt, { model });
  } catch (err) {
    if (!isActiveRunError(err)) {
      throw err;
    }
    // Recovery for local agents left wedged after gateway restart or crash.
    return await agent.send(prompt, { model, local: { force: true } });
  }
}

async function prepareCursorSdkRetry(params) {
  if (params.sessionId) {
    await clearCursorSdkAgentId(params.sessionId);
  }
}

async function openAgent(params, pluginConfig, { forceFresh = false } = {}) {
  const apiKey = resolveApiKey();
  const model = await resolveCursorSdkModel(params, pluginConfig, apiKey);
  const cwd = resolveCwd(params, pluginConfig);
  const boundAgentId = forceFresh
    ? undefined
    : await readCursorSdkAgentId(params.sessionId);

  const baseOptions = {
    apiKey,
    model,
    local: { cwd },
    ...resolveCursorSdkToolRestriction(params),
  };

  if (boundAgentId) {
    return {
      agent: await Agent.resume(boundAgentId, baseOptions),
      agentId: boundAgentId,
      model,
      resumed: true,
    };
  }

  const agent = await Agent.create(baseOptions);
  return {
    agent,
    agentId: agent.agentId,
    model,
    resumed: false,
  };
}

function failureFlagsFromError(err, params) {
  if (err instanceof CursorSdkWatchdogError) {
    return {
      aborted: err.aborted === true,
      externalAbort: err.aborted === true && params.abortSignal?.aborted === true,
      timedOut: err.timedOut === true,
      idleTimedOut: err.idleTimedOut === true,
    };
  }
  if (params.abortSignal?.aborted) {
    return { aborted: true, externalAbort: true };
  }
  return {};
}

export function createCursorSdkHarness(pluginConfig = {}) {
  const watchdog = resolveWatchdogConfig(pluginConfig);

  return {
    id: HARNESS_ID,
    label: "Cursor SDK",
    conversationToolPolicySupport: "exact",
    conversationToolPolicyNativeTools: CURSOR_SDK_NATIVE_OPENCLAW_TOOLS,
    conversationToolPolicySafeDenyTools: CURSOR_SDK_NATIVE_OPENCLAW_TOOLS,

    supports(ctx) {
      if (ctx.provider !== PROVIDER_ID) {
        return { supported: false, reason: "provider mismatch" };
      }
      return { supported: true, priority: 100 };
    },

    async runAttempt(params) {
      return withCursorSdkConnectionGate(async () => {
      repairCursorSdkNativeBins();
      params.onExecutionStarted?.();
      params.onExecutionPhase?.({
        phase: "attempt_dispatch",
        provider: params.provider,
        model: params.modelId,
        backend: HARNESS_ID,
      });

      // Model-fallback into this harness should not resume a prior Cursor agent
      // binding from an unrelated primary-model attempt on the same session.
      let forceFresh = isModelFallbackAttempt(params);
      for (let attempt = 1; attempt <= DEFAULT_MAX_ATTEMPTS; attempt += 1) {
        if (attempt > 1) {
          const delayMs = retryDelayMs(attempt - 1);
          console.warn(
            `[cursor-sdk] retrying turn (${attempt}/${DEFAULT_MAX_ATTEMPTS}) after ${delayMs}ms`,
          );
          await sleep(delayMs);
        }

        const startedAt = Date.now();
        let agent;
        let agentId;
        let model;
        try {
          ({ agent, agentId, model } = await openAgent(params, pluginConfig, { forceFresh }));
          forceFresh = false;
        } catch (err) {
          if (attempt < DEFAULT_MAX_ATTEMPTS && isRetryableCursorSdkError(err)) {
            await prepareCursorSdkRetry(params);
            forceFresh = true;
            continue;
          }
          const message =
            err instanceof CursorAgentError
              ? `Cursor SDK startup failed: ${err.message}`
              : String(err?.message ?? err);
          return buildFailureResult(params, message);
        }

        // Keep live state even when wait() rejects before stream drain or a
        // final callback/persistence operation fails after tools executed.
        const state = createStreamState();
        let dispatchUncertain = false;
        let streamSettled = false;

        try {
          params.onExecutionPhase?.({
            phase: "turn_accepted",
            provider: params.provider,
            model: params.modelId,
            backend: HARNESS_ID,
          });

          const headroom = await maybeCompressPromptWithHeadroom(params.prompt, pluginConfig, {
            modelId: params.modelId,
          });
          if (headroom.applied || headroom.error) {
            params.onExecutionPhase?.({
              phase: "headroom_compression",
              provider: params.provider,
              model: params.modelId,
              backend: HARNESS_ID,
              applied: headroom.applied,
              reason: headroom.reason,
              ...(headroom.stats ? { stats: headroom.stats } : {}),
              ...(headroom.error ? { error: headroom.error } : {}),
            });
          }

          dispatchUncertain = true;
          const run = await sendPrompt(agent, headroom.prompt, model);
          const stream = run.stream();

          // Drain the stream and await the terminal result together. Attach inert
          // catches first so that if one path rejects, the other's rejection never
          // escapes as an unhandled rejection (which would crash the gateway).
          const streamPromise = drainSdkStream(stream, {
            onPartialReply: params.onPartialReply,
            onReasoningStream: params.onReasoningStream,
            onReasoningEnd: params.onReasoningEnd,
            onAssistantMessageStart: params.onAssistantMessageStart,
            onAgentEvent: params.onAgentEvent,
            toolProgressDetail: params.toolProgressDetail,
            streamThinkingToChannels: pluginConfig.streamThinkingToChannels === true,
            onExecutionPhase: (info) =>
              params.onExecutionPhase?.({
                provider: params.provider,
                model: params.modelId,
                backend: HARNESS_ID,
                ...info,
              }),
            raceNext: (nextPromise) =>
              raceWithIdleAndAbort(nextPromise, {
                idleTimeoutMs: watchdog.idleTimeoutMs,
                abortSignal: params.abortSignal,
              }),
          }, state);
          streamPromise.then(
            () => { streamSettled = true; },
            () => { streamSettled = true; },
          );
          const waitPromise = run.wait();
          streamPromise.catch(() => {});
          waitPromise.catch(() => {});

          let result;
          try {
            [, result] = await raceWithRunTimeoutAndAbort(
              Promise.all([streamPromise, waitPromise]),
              {
                runTimeoutMs: watchdog.runTimeoutMs,
                abortSignal: params.abortSignal,
              },
            );
            dispatchUncertain = false;
          } catch (err) {
            const partialState = state;
            // Tools may still execute before their events have been observed.
            if (!streamSettled) partialState.hadPotentialSideEffects = true;
            if (err instanceof CursorSdkWatchdogError) {
              console.warn(
                `[cursor-sdk] ${err.message} (model=${params.modelId ?? "auto"}, session=${
                  params.sessionId ?? "unknown"
                })`,
              );
              await prepareCursorSdkRetry(params);
              return buildFailureResult(
                params,
                err.message,
                partialState,
                failureFlagsFromError(err, params),
              );
            }
            if (params.abortSignal?.aborted) {
              throw err;
            }
            if (
              attempt < DEFAULT_MAX_ATTEMPTS &&
              !state.hadPotentialSideEffects &&
              isRetryableCursorSdkError(err)
            ) {
              await prepareCursorSdkRetry(params);
              forceFresh = true;
              continue;
            }
            const message =
              err instanceof CursorAgentError
                ? `Cursor SDK error: ${err.message}`
                : String(err?.message ?? err);
            return buildFailureResult(params, message, partialState);
          }
          if (result.status === "error") {
            const elapsedMs = Date.now() - startedAt;
            const terminalError =
              result.error?.message ??
              result.error?.code ??
              state.lastError;
            if (
              attempt < DEFAULT_MAX_ATTEMPTS &&
              !state.hadPotentialSideEffects &&
              isRetryableCursorSdkRunFailure({
                elapsedMs,
                lastError: terminalError,
              })
            ) {
              await prepareCursorSdkRetry(params);
              forceFresh = true;
              continue;
            }
            // Surface the underlying SDK reason (rate limit, unavailable, auth,
            // expired agent, etc.) instead of an opaque run id so recurring
            // failures are diagnosable from the gateway log and failover message.
            const reason =
              formatCursorSdkError(terminalError) ||
              (result.error?.code ? String(result.error.code) : undefined);
            const message = `Cursor SDK run failed (${result.id ?? "unknown"})${
              reason ? `: ${reason}` : ""
            }`;
            console.warn(
              `[cursor-sdk] ${message} (model=${params.modelId ?? "auto"}, session=${
                params.sessionId ?? "unknown"
              })`,
            );
            return buildFailureResult(params, message, state);
          }

          if (agentId) {
            await writeCursorSdkAgentId(params.sessionId, agentId);
          }

          // Authoritative final answer from the run result (SDK's finalAssistantText);
          // fall back to the trailing streamed segment if the result text is empty.
          const resultText =
            typeof result.result === "string" && result.result.trim()
              ? result.result
              : resolveStreamedFinalText(state);

          await flushFinalPartialReply(
            {
              onPartialReply: params.onPartialReply,
              onAssistantMessageStart: params.onAssistantMessageStart,
            },
            resultText,
          );

          const transcript = await persistCursorSdkAssistantTranscript(params, resultText);
          return buildSuccessResult(params, state, agentId, resultText, transcript);
        } catch (err) {
          const partialState = state;
          if (dispatchUncertain) partialState.hadPotentialSideEffects = true;
          if (err instanceof CursorSdkWatchdogError) {
            console.warn(
              `[cursor-sdk] ${err.message} (model=${params.modelId ?? "auto"}, session=${
                params.sessionId ?? "unknown"
              })`,
            );
            await prepareCursorSdkRetry(params);
            return buildFailureResult(
              params,
              err.message,
              partialState,
              failureFlagsFromError(err, params),
            );
          }
          if (params.abortSignal?.aborted) {
            return buildFailureResult(params, "Cursor SDK run aborted", partialState, {
              aborted: true,
              externalAbort: true,
            });
          }
          if (
            attempt < DEFAULT_MAX_ATTEMPTS &&
            !state.hadPotentialSideEffects &&
            isRetryableCursorSdkError(err)
          ) {
            await prepareCursorSdkRetry(params);
            forceFresh = true;
            continue;
          }
          const message =
            err instanceof CursorAgentError
              ? `Cursor SDK error: ${err.message}`
              : String(err?.message ?? err);
          return buildFailureResult(params, message, partialState);
        } finally {
          // Node 22.13 supports the disposal symbol, but not await using syntax.
          // Cleanup must not override the turn outcome or discard replay safety.
          try {
            await agent[Symbol.asyncDispose]();
          } catch {
            console.warn("[cursor-sdk] SDK agent disposal failed after turn attempt");
          }
        }
      }

      return buildFailureResult(params, "Cursor SDK run failed after retries");
      });
    },

    async reset(params) {
      if (params.sessionId) {
        await clearCursorSdkAgentId(params.sessionId);
      }
    },
  };
}
