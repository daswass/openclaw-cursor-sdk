import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "@cursor/sdk";
import { createCursorSdkHarness } from "../src/harness.mjs";

const transportError = () => Object.assign(new Error("[internal] write ECANCELED"), { name: "ConnectError" });
const tool = (name = "Shell", status = "running") => ({
  type: "tool_call", call_id: "tool-1", name, status, args: { command: "echo test" },
});
const success = { status: "completed", result: "Done." };
const failure = { status: "error", id: "test-run", error: { code: "connection_stalled" } };

async function runHarness(t, makeRun, params = {}, config = {}, dispose = async () => {}) {
  const oldKey = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = "test-key-not-used";
  t.after(() => {
    if (oldKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = oldKey;
  });
  let sends = 0;
  let disposals = 0;
  const create = t.mock.method(Agent, "create", async () => ({
    // No agentId/sessionId: these tests never touch real session bindings.
    async send() { sends += 1; return makeRun(sends); },
    async [Symbol.asyncDispose]() { disposals += 1; await dispose(); },
  }));
  const result = await createCursorSdkHarness(config).runAttempt({
    provider: "cursor-sdk", modelId: "test", prompt: "test", ...params,
  });
  return { result, sends, disposals, creates: create.mock.callCount() };
}

function assertUnsafeSingleAttempt(out) {
  assert.equal(out.sends, 1);
  assert.equal(out.creates, 1);
  assert.equal(out.disposals, 1);
  assert.ok(out.result.promptError);
  assert.deepEqual(out.result.replayMetadata, { hadPotentialSideEffects: true, replaySafe: false });
}

for (const name of ["Shell", "Write", "StrReplace", "mcp__service__send", "FutureTool"]) {
  test(`terminal failure after ${name} does not replay`, async (t) => {
    assertUnsafeSingleAttempt(await runHarness(t, () => ({
      async *stream() { yield tool(name, "completed"); },
      async wait() { return failure; },
    })));
  });
}

test("stream transport exception after mutation does not replay", async (t) => {
  const out = await runHarness(t, () => ({
    async *stream() { yield tool(); throw transportError(); },
    async wait() { return success; },
  }));
  assertUnsafeSingleAttempt(out);
  assert.equal(out.result.itemLifecycle.startedCount, 1);
});

test("wait rejection during live stream retains observed mutation", async (t) => {
  let rejectWait;
  let releaseStream;
  const wait = new Promise((_, reject) => { rejectWait = reject; });
  const hold = new Promise((resolve) => { releaseStream = resolve; });
  const out = await runHarness(t, () => ({
    async *stream() { yield tool(); rejectWait(transportError()); await hold; },
    wait() { return wait; },
  }));
  releaseStream();
  assertUnsafeSingleAttempt(out);
  assert.equal(out.result.itemLifecycle.startedCount, 1);
});

test("wait rejection before any stream event is conservatively unsafe", async (t) => {
  let releaseStream;
  const hold = new Promise((resolve) => { releaseStream = resolve; });
  const out = await runHarness(t, () => ({
    async *stream() { await hold; },
    async wait() { throw transportError(); },
  }));
  releaseStream();
  assertUnsafeSingleAttempt(out);
});

test("final reply callback failure retains mutation and does not replay", async (t) => {
  assertUnsafeSingleAttempt(await runHarness(t, () => ({
    async *stream() { yield tool(); },
    async wait() { return success; },
  }), { onPartialReply() { throw transportError(); } }));
});

test("early tool execution callback failure is already unsafe", async (t) => {
  assertUnsafeSingleAttempt(await runHarness(t, () => ({
    async *stream() { yield tool(); },
    async wait() { return success; },
  }), { onExecutionPhase(info) { if (info.phase === "tool_execution_started") throw transportError(); } }));
});

test("ambiguous send rejection is not replayed", async (t) => {
  assertUnsafeSingleAttempt(await runHarness(t, () => { throw transportError(); }));
});

test("synchronous stream setup failure is not replayed", async (t) => {
  assertUnsafeSingleAttempt(await runHarness(t, () => ({ stream() { throw transportError(); } })));
});

for (const mode of ["terminal", "stream"]) {
  test(`read-only ${mode} failure still retries safely`, async (t) => {
    const out = await runHarness(t, (attempt) => ({
      async *stream() {
        yield tool("Read", "completed");
        if (attempt === 1 && mode === "stream") throw transportError();
      },
      async wait() { return attempt === 1 && mode === "terminal" ? failure : success; },
    }));
    assert.equal(out.sends, 2);
    assert.equal(out.disposals, 2);
    assert.equal(out.result.promptError, null);
    assert.equal(out.result.replayMetadata.replaySafe, true);
  });
}

test("abort during live mutating run retains replay risk", async (t) => {
  const controller = new AbortController();
  const out = await runHarness(t, () => ({
    async *stream() { yield tool(); controller.abort(); },
    wait() { return new Promise(() => {}); },
  }), { abortSignal: controller.signal });
  assertUnsafeSingleAttempt(out);
  assert.equal(out.result.externalAbort, true);
});

test("hard timeout while wait is pending retains tool side effects", async (t) => {
  // Watchdog timers are unrefed; keep the test process alive independently.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const out = await runHarness(t, () => ({
    async *stream() { yield tool(); },
    wait() { return new Promise(() => {}); },
  }), {}, { runTimeoutMs: 20 });
  assertUnsafeSingleAttempt(out);
  assert.equal(out.result.timedOut, true);
});

test("restricted tool policy opens the SDK agent with no native tools", async (t) => {
  const oldKey = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = "test-key-not-used";
  t.after(() => {
    if (oldKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = oldKey;
  });
  let created;
  t.mock.method(Agent, "create", async (options) => {
    created = options;
    return {
      async send() {
        return {
          async *stream() {},
          async wait() { return success; },
        };
      },
      async [Symbol.asyncDispose]() {},
    };
  });
  const result = await createCursorSdkHarness().runAttempt({
    provider: "cursor-sdk",
    modelId: "test",
    prompt: "test",
    pluginHarnessToolPolicyRestricted: true,
  });
  assert.deepEqual(created.tools, []);
  assert.equal(result.promptError, null);
});

test("successful turns persist the assistant reply when a session manager is present", async (t) => {
  const appended = [];
  const out = await runHarness(t, () => ({
    async *stream() {},
    async wait() { return success; },
  }), {
    sessionId: "sess-persist",
    sessionKey: "agent:main:sess-persist",
    runId: "run-persist",
    sessionManager: {
      async appendMessageAsync(message) {
        appended.push(message);
      },
    },
  });
  assert.equal(out.result.promptError, null);
  assert.equal(out.result.assistantTranscriptOwned, true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].content[0].text, "Done.");
});

test("missing environment auth fails without opening an SDK agent", async (t) => {
  const oldKey = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (oldKey !== undefined) process.env.CURSOR_API_KEY = oldKey; });
  const create = t.mock.method(Agent, "create", async () => { throw new Error("must not open"); });
  const result = await createCursorSdkHarness().runAttempt({ prompt: "test" });
  assert.match(result.promptError, /gateway process environment/);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(result.replayMetadata.replaySafe, true);
});

test("disposal failure cannot erase replay risk after a mutating turn", async (t) => {
  const out = await runHarness(t, () => ({
    async *stream() { yield tool(); },
    async wait() { return failure; },
  }), {}, {}, async () => { throw transportError(); });
  assertUnsafeSingleAttempt(out);
});
