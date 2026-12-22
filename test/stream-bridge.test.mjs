import assert from "node:assert/strict";
import test from "node:test";
import {
  bridgeSdkStreamEvent,
  createStreamState,
} from "../src/stream-bridge.mjs";

test("native tool names and unknown tools are classified conservatively", async () => {
  for (const name of ["Shell", "StrReplace", "ApplyPatch", "mcp__mail__send", "Task", "FutureTool"]) {
    const state = createStreamState();
    await bridgeSdkStreamEvent({ type: "tool_call", name, call_id: name, status: "error" }, state, {});
    assert.equal(state.hadPotentialSideEffects, true, name);
  }
  for (const name of ["Read", "LS", "Glob", "Grep", "ReadLints", "SemanticSearch"]) {
    const state = createStreamState();
    await bridgeSdkStreamEvent({ type: "tool_call", name, call_id: name, status: "running" }, state, {});
    assert.equal(state.hadPotentialSideEffects, false, name);
  }
});

test("malformed tool events cannot silently declare replay safe", async () => {
  for (const event of [
    { type: "tool_call", name: "Write", status: "completed" },
    { type: "tool_call", call_id: "unknown", status: "running" },
  ]) {
    const state = createStreamState();
    await bridgeSdkStreamEvent(event, state, {});
    assert.equal(state.hadPotentialSideEffects, true);
  }
});

test("assistant tool_use marks risk before a boundary callback throws", async () => {
  const state = createStreamState();
  await assert.rejects(bridgeSdkStreamEvent({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "edit", name: "StrReplace", input: {} }] },
  }, state, { onAssistantMessageStart() { throw new Error("channel failed"); } }), /channel failed/);
  assert.equal(state.hadPotentialSideEffects, true);
});

test("tool_call marks risk before finalizing preamble callbacks", async () => {
  const state = createStreamState();
  state.assistantText = "Updating the file.";
  await assert.rejects(bridgeSdkStreamEvent({
    type: "tool_call", call_id: "edit", name: "Write", status: "running",
  }, state, { onAssistantMessageStart() { throw new Error("channel failed"); } }), /channel failed/);
  assert.equal(state.hadPotentialSideEffects, true);
});

test("tool_call running emits start agent event", async () => {
  // Arrange
  const state = createStreamState();
  const events = [];
  const callbacks = {
    onAgentEvent: async (evt) => {
      events.push(evt);
    },
  };

  // Act
  await bridgeSdkStreamEvent(
    {
      type: "tool_call",
      call_id: "call-1",
      name: "read",
      status: "running",
      args: { path: "README.md" },
    },
    state,
    callbacks,
  );

  // Assert
  assert.equal(events.length, 2);
  assert.equal(events[0].stream, "tool");
  assert.equal(events[0].data.phase, "start");
  assert.equal(events[0].data.name, "read");
  assert.equal(events[0].data.toolCallId, "call-1");
  assert.equal(events[1].stream, "item");
  assert.equal(events[1].data.suppressChannelProgress, true);
  assert.equal(state.itemLifecycle.startedCount, 1);
  assert.equal(state.itemLifecycle.activeCount, 1);
  assert.equal(state.hadPotentialSideEffects, false);
});

test("tool_call completed emits result and records tool meta", async () => {
  // Arrange
  const state = createStreamState();
  const events = [];
  let boundaries = 0;
  const callbacks = {
    onAgentEvent: async (evt) => {
      events.push(evt);
    },
    onAssistantMessageStart: async () => {
      boundaries += 1;
    },
  };

  // Act
  await bridgeSdkStreamEvent(
    {
      type: "tool_call",
      call_id: "call-2",
      name: "shell",
      status: "running",
      args: { command: "echo hi" },
    },
    state,
    callbacks,
  );
  await bridgeSdkStreamEvent(
    {
      type: "tool_call",
      call_id: "call-2",
      name: "shell",
      status: "completed",
      result: "hi\n",
    },
    state,
    callbacks,
  );

  // Assert
  assert.equal(events.length, 4);
  assert.equal(events[2].stream, "tool");
  assert.equal(events[2].data.phase, "result");
  assert.equal(events[2].data.isError, false);
  assert.equal(state.toolMetas.length, 1);
  assert.equal(state.toolMetas[0].toolName, "shell");
  assert.equal(state.itemLifecycle.completedCount, 1);
  assert.equal(state.itemLifecycle.activeCount, 0);
  assert.equal(state.hadPotentialSideEffects, true);
  assert.equal(events[3].data.suppressChannelProgress, true);
  assert.equal(boundaries, 1);
});

test("duplicate running events emit update", async () => {
  // Arrange
  const state = createStreamState();
  const events = [];
  const callbacks = {
    onAgentEvent: async (evt) => {
      events.push(evt);
    },
  };
  const running = {
    type: "tool_call",
    call_id: "call-3",
    name: "grep",
    status: "running",
    args: { pattern: "foo" },
  };

  // Act
  await bridgeSdkStreamEvent(running, state, callbacks);
  await bridgeSdkStreamEvent(
    {
      ...running,
      args: { pattern: "bar" },
    },
    state,
    callbacks,
  );

  // Assert
  assert.equal(events.length, 4);
  assert.equal(events[0].data.phase, "start");
  assert.equal(events[2].data.phase, "update");
  assert.equal(state.itemLifecycle.startedCount, 1);
});

test("assistant tool_use blocks emit tool start", async () => {
  // Arrange
  const state = createStreamState();
  const events = [];
  let boundaries = 0;
  const callbacks = {
    onAgentEvent: async (evt) => {
      events.push(evt);
    },
    onAssistantMessageStart: async () => {
      boundaries += 1;
    },
  };

  // Act
  await bridgeSdkStreamEvent(
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "call-4", name: "read", input: { path: "README.md" } }],
      },
    },
    state,
    callbacks,
  );

  // Assert
  assert.equal(events.length, 2);
  assert.equal(events[0].stream, "tool");
  assert.equal(events[0].data.phase, "start");
  assert.equal(events[1].stream, "item");
  assert.equal(events[1].data.suppressChannelProgress, true);
  assert.equal(boundaries, 1);
});

test("assistant tool_use before text resets progress boundary first", async () => {
  // Arrange
  const state = createStreamState();
  const order = [];
  const callbacks = {
    onAssistantMessageStart: async () => {
      order.push("boundary");
    },
    onAgentEvent: async (evt) => {
      if (evt.stream === "tool" && evt.data.phase === "start") {
        order.push("tool");
      }
    },
    onPartialReply: async () => {},
  };

  // Act
  await bridgeSdkStreamEvent(
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "call-5", name: "read", input: { path: "README.md" } },
          { type: "text", text: "Done." },
        ],
      },
    },
    state,
    callbacks,
  );

  // Assert
  assert.deepEqual(order, ["boundary", "tool", "boundary"]);
});

test("thinking is suppressed unless streamThinkingToChannels is true", async () => {
  // Arrange
  const state = createStreamState();
  let reasoningCalls = 0;
  const callbacks = {
    streamThinkingToChannels: false,
    onReasoningStream: async () => {
      reasoningCalls += 1;
    },
  };

  // Act
  await bridgeSdkStreamEvent(
    { type: "thinking", text: "internal reasoning" },
    state,
    callbacks,
  );

  // Assert
  assert.equal(reasoningCalls, 0);
  assert.equal(state.reasoningText, "internal reasoning");
});

test("assistant text emits onAssistantMessageStart once", async () => {
  // Arrange
  const state = createStreamState();
  let starts = 0;
  const callbacks = {
    onAssistantMessageStart: async () => {
      starts += 1;
    },
    onPartialReply: async () => {},
  };

  // Act
  await bridgeSdkStreamEvent(
    {
      type: "assistant",
      message: { content: [{ type: "text", text: "Hello" }] },
    },
    state,
    callbacks,
  );
  await bridgeSdkStreamEvent(
    {
      type: "assistant",
      message: { content: [{ type: "text", text: " world" }] },
    },
    state,
    callbacks,
  );

  // Assert
  assert.equal(starts, 1);
  assert.equal(state.assistantText, "Hello world");
});
