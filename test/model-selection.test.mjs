import assert from "node:assert/strict";
import test from "node:test";
import { Agent, Cursor } from "@cursor/sdk";
import { randomUUID } from "node:crypto";
import { createCursorSdkHarness } from "../src/harness.mjs";
import { resolveCursorSdkModel } from "../src/model-selection.mjs";
import { clearCursorSdkAgentId, writeCursorSdkAgentId } from "../src/session-binding.mjs";

const modes = ["cost", "balanced", "intelligence"];
const catalog = (values = modes) => [{ id: "auto-smart", parameters: [
  { id: "optimize_for", values: values.map((value) => ({ value })) },
] }];
const selection = (value) => ({ id: "auto-smart", params: [{ id: "optimize_for", value }] });

function mocks(t, models = catalog(), busy = false) {
  const oldKey = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = "test-router-key";
  t.after(() => {
    if (oldKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = oldKey;
  });
  const list = t.mock.method(Cursor.models, "list", async () => {
    if (models instanceof Error) throw models;
    return models;
  });
  let sends = 0;
  const send = t.mock.fn(async () => {
    if (busy && sends++ === 0) throw new Error("already has active run");
    return { async *stream() {}, async wait() { return { status: "completed", result: "Done." }; } };
  });
  const agent = { send, async [Symbol.asyncDispose]() {} };
  const create = t.mock.method(Agent, "create", async () => agent);
  const resume = t.mock.method(Agent, "resume", async () => agent);
  return { list, send, create, resume };
}
const run = (config = {}, params = {}) => createCursorSdkHarness(config).runAttempt({
  provider: "cursor-sdk", prompt: "test", modelId: "auto-smart", ...params,
});

for (const mode of modes) {
  for (const resumed of [false, true]) {
    test("Router " + mode + (resumed ? " resumes" : " creates") + " with explicit params", async (t) => {
      const m = mocks(t);
      const sessionId = resumed ? "router-test-" + randomUUID() : undefined;
      if (resumed) {
        await writeCursorSdkAgentId(sessionId, "test-bound-agent");
        t.after(() => clearCursorSdkAgentId(sessionId));
      }
      const result = await run({ routerMode: mode }, { sessionId });
      assert.equal(result.promptError, null);
      assert.deepEqual(m.list.mock.calls[0].arguments, [{ apiKey: "test-router-key" }]);
      assert.equal(m.list.mock.callCount(), 1);
      assert.equal(m.create.mock.callCount(), resumed ? 0 : 1);
      assert.equal(m.resume.mock.callCount(), resumed ? 1 : 0);
      const options = resumed ? m.resume.mock.calls[0].arguments[1] : m.create.mock.calls[0].arguments[0];
      assert.deepEqual(options.model, selection(mode));
      assert.deepEqual(m.send.mock.calls[0].arguments[1], { model: selection(mode) });
    });
  }
}

test("Router defaults to Balance and preserves selection on busy recovery", async (t) => {
  const m = mocks(t, catalog(), true);
  assert.equal((await run()).promptError, null);
  assert.deepEqual(m.create.mock.calls[0].arguments[0].model, selection("balanced"));
  assert.deepEqual(m.send.mock.calls.map((call) => call.arguments[1]), [
    { model: selection("balanced") }, { model: selection("balanced"), local: { force: true } },
  ]);
});

for (const [name, models, config, message] of [
  ["missing Router", [], {}, /not available/],
  ["unrelated catalog", [{ id: "composer-2.5" }], {}, /not available/],
  ["missing parameter", [{ id: "auto-smart" }], {}, /not available/],
  ["malformed parameter", [{ id: "auto-smart", parameters: [{ id: "optimize_for" }] }], {}, /not available/],
  ["restricted mode", catalog(["cost"]), {}, /balanced.*not enabled/],
  ["failed discovery", new Error("discovery secret"), {}, /discovery failed/],
  ["invalid discovery", null, {}, /discovery failed/],
  ["legacy default mode", catalog(), { routerMode: "default" }, /Invalid.*routerMode/],
  ["invalid mode", catalog(), { routerMode: "Balance" }, /Invalid.*routerMode/],
]) {
  test(name + " fails before create/resume/send without substitution", async (t) => {
    const m = mocks(t, models);
    const result = await run(config);
    assert.match(result.promptError, message);
    assert.doesNotMatch(result.promptError, /discovery secret/);
    assert.equal(m.create.mock.callCount(), 0);
    assert.equal(m.resume.mock.callCount(), 0);
    assert.equal(m.send.mock.callCount(), 0);
    assert.equal(result.replayMetadata.replaySafe, true);
    assert.ok(m.list.mock.callCount() <= 1);
  });
}

for (const [modelId, config, expected] of [
  ["default", {}, "default"], ["auto", {}, "default"],
  ["composer-2.5", {}, "composer-2.5"], ["custom-model", { defaultModel: "default" }, "custom-model"],
  [undefined, {}, "default"], ["  ", { defaultModel: "auto" }, "default"],
  [undefined, { defaultModel: "composer-2.5" }, "composer-2.5"],
]) {
  test("legacy/fixed selection " + String(modelId) + " -> " + expected, async (t) => {
    const m = mocks(t, new Error("must not discover"));
    assert.equal((await run({ ...config, routerMode: "intelligence" }, { modelId })).promptError, null);
    assert.deepEqual(m.create.mock.calls[0].arguments[0].model, { id: expected });
    assert.deepEqual(m.send.mock.calls[0].arguments[1], { model: { id: expected } });
    assert.equal(m.list.mock.callCount(), 0);
  });
}

test("defaultModel may explicitly opt into Router", async (t) => {
  const m = mocks(t);
  assert.equal((await run({ defaultModel: "auto-smart", routerMode: "cost" }, { modelId: undefined })).promptError, null);
  assert.deepEqual(m.send.mock.calls[0].arguments[1], { model: selection("cost") });
});

test("catalog access is refreshed for each Router selection", async (t) => {
  const m = mocks(t);
  assert.deepEqual(await resolveCursorSdkModel({ modelId: "auto-smart" }, {}, "key"), selection("balanced"));
  m.list.mock.mockImplementation(async () => []);
  await assert.rejects(resolveCursorSdkModel({ modelId: "auto-smart" }, {}, "key"), /not available/);
  assert.equal(m.list.mock.callCount(), 2);
});

test("resumed turns switch Router modes and back to fixed/legacy selections", async (t) => {
  const m = mocks(t);
  const sessionId = "router-switch-test-" + randomUUID();
  await writeCursorSdkAgentId(sessionId, "test-bound-agent");
  t.after(() => clearCursorSdkAgentId(sessionId));
  for (const mode of modes) assert.equal((await run({ routerMode: mode }, { sessionId })).promptError, null);
  for (const modelId of ["composer-2.5", "auto", "default"]) {
    assert.equal((await run({}, { sessionId, modelId })).promptError, null);
  }
  assert.deepEqual(m.send.mock.calls.map((call) => call.arguments[1].model), [
    ...modes.map(selection), { id: "composer-2.5" }, { id: "default" }, { id: "default" },
  ]);
  assert.equal(m.resume.mock.callCount(), 6);
  assert.equal(m.create.mock.callCount(), 0);
  assert.equal(m.list.mock.callCount(), 3);
});
