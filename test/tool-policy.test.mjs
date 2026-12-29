import assert from "node:assert/strict";
import test from "node:test";
import {
  CURSOR_SDK_NATIVE_OPENCLAW_TOOLS,
  resolveCursorSdkToolRestriction,
} from "../src/tool-policy.mjs";
import { createCursorSdkHarness } from "../src/harness.mjs";

test("restricted conversations isolate the native SDK tool surface", () => {
  assert.deepEqual(resolveCursorSdkToolRestriction({ disableTools: true }), { tools: [] });
  assert.deepEqual(
    resolveCursorSdkToolRestriction({ pluginHarnessToolPolicyRestricted: true }),
    { tools: [] },
  );
});

test("toolsAllow maps OpenClaw names onto Cursor SDK tools", () => {
  assert.deepEqual(
    resolveCursorSdkToolRestriction({ toolsAllow: ["read", "exec", "web_search"] }),
    { tools: ["read", "shell", "webSearch"] },
  );
});

test("safe denied tools become SDK disallowedTools", () => {
  assert.deepEqual(
    resolveCursorSdkToolRestriction({
      pluginHarnessToolPolicySafeDeniedTools: ["exec", "write"],
    }),
    { disallowedTools: ["shell", "edit"] },
  );
});

test("unrestricted turns leave the SDK default toolset unchanged", () => {
  assert.deepEqual(resolveCursorSdkToolRestriction({}), {});
});

test("harness declares exact conversation tool-policy support", () => {
  const harness = createCursorSdkHarness();
  assert.equal(harness.conversationToolPolicySupport, "exact");
  assert.deepEqual(harness.conversationToolPolicyNativeTools, CURSOR_SDK_NATIVE_OPENCLAW_TOOLS);
  assert.deepEqual(harness.conversationToolPolicySafeDenyTools, CURSOR_SDK_NATIVE_OPENCLAW_TOOLS);
});

test("declared native tools stay within OpenClaw coding-profile names", () => {
  for (const name of ["grep", "find", "glob", "shell"]) {
    assert.equal(CURSOR_SDK_NATIVE_OPENCLAW_TOOLS.includes(name), false);
  }
  for (const name of ["exec", "read", "write", "edit", "ls", "web_search"]) {
    assert.equal(CURSOR_SDK_NATIVE_OPENCLAW_TOOLS.includes(name), true);
  }
});
