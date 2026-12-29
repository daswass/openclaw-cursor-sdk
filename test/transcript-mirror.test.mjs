import assert from "node:assert/strict";
import test from "node:test";
import { persistCursorSdkAssistantTranscript } from "../src/transcript-mirror.mjs";
import { buildSuccessResult } from "../src/harness-result.mjs";

test("skips empty assistant text and unit-test params without session identity", async () => {
  assert.deepEqual(await persistCursorSdkAssistantTranscript({}, "hello"), { persisted: false });
  assert.deepEqual(
    await persistCursorSdkAssistantTranscript({ sessionId: "s1", sessionKey: "agent:main:s1" }, "  "),
    { persisted: false },
  );
});

test("persists through sessionManager when the host provides one", async () => {
  const appended = [];
  const result = await persistCursorSdkAssistantTranscript(
    {
      sessionId: "sess-1",
      sessionKey: "agent:main:sess-1",
      runId: "run-1",
      provider: "cursor-sdk",
      modelId: "default",
      sessionManager: {
        async appendMessageAsync(message) {
          appended.push(message);
        },
      },
    },
    "CURSOR_SDK_LIVE_OK",
  );

  assert.equal(result.persisted, true);
  assert.equal(result.assistantTranscriptOwned, true);
  assert.equal(result.assistantTranscriptIdempotencyKey, "cursor-sdk:run-1");
  assert.equal(appended.length, 1);
  assert.equal(appended[0].role, "assistant");
  assert.equal(appended[0].content[0].text, "CURSOR_SDK_LIVE_OK");
});

test("persists through the OpenClaw transcript runtime helper", async () => {
  const calls = [];
  const result = await persistCursorSdkAssistantTranscript(
    {
      agentId: "main",
      sessionId: "sess-2",
      sessionKey: "agent:main:sess-2",
      storePath: "/tmp/sessions.json",
      runId: "run-2",
    },
    "persisted reply",
    {
      async importTranscriptRuntime() {
        return {
          async appendSessionTranscriptMessageByIdentity(args) {
            calls.push(args);
            return { ok: true };
          },
        };
      },
    },
  );

  assert.equal(result.persisted, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agentId, "main");
  assert.equal(calls[0].sessionKey, "agent:main:sess-2");
  assert.equal(calls[0].message.content[0].text, "persisted reply");
});

test("transcript write failures are swallowed", async () => {
  const result = await persistCursorSdkAssistantTranscript(
    {
      agentId: "main",
      sessionKey: "agent:main:sess-3",
      sessionId: "sess-3",
    },
    "still visible",
    {
      async importTranscriptRuntime() {
        throw new Error("store unavailable");
      },
    },
  );
  assert.deepEqual(result, { persisted: false });
});

test("success result advertises transcript ownership when the harness persisted", () => {
  const result = buildSuccessResult(
    { sessionId: "s5", provider: "cursor-sdk", modelId: "default" },
    {
      reasoningText: "",
      toolMetas: [],
      hadPotentialSideEffects: false,
      itemLifecycle: { startedCount: 0, completedCount: 0, activeCount: 0 },
    },
    "agent-5",
    "owned reply",
    {
      persisted: true,
      assistantTranscriptOwned: true,
      assistantTranscriptIdempotencyKey: "cursor-sdk:run-5",
    },
  );

  assert.equal(result.assistantTranscriptOwned, true);
  assert.equal(result.assistantTranscriptIdempotencyKey, "cursor-sdk:run-5");
});
