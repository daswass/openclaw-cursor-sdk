import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import { repairCursorSdkNativeBins } from "../src/native-bins.mjs";
import { readdirSync } from "node:fs";

function capturedCursorRgPaths() {
  const root = path.join(homedir(), ".openclaw", "tmp", "plugin-captures");
  const found = [];
  const visit = (dir, depth) => {
    if (depth > 16) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
        continue;
      }
      if (full.endsWith(`${path.sep}@cursor${path.sep}sdk-darwin-arm64${path.sep}bin${path.sep}rg`)) {
        found.push(full);
      }
    }
  };
  visit(root, 0);
  return found;
}

test("repairCursorSdkNativeBins keeps healthy local SDK binaries available", () => {
  const result = repairCursorSdkNativeBins();
  assert.equal(Array.isArray(result.repaired), true);
  assert.equal(Array.isArray(result.healthy), true);
  assert.equal(Array.isArray(result.missing), true);
  if (process.platform === "darwin" && process.arch === "arm64") {
    assert.equal(result.missing.includes("rg"), false);
    assert.equal(result.healthy.includes("rg") || result.repaired.includes("rg"), true);
    for (const captured of capturedCursorRgPaths()) {
      assert.equal(lstatSync(captured).isSymbolicLink(), false, captured);
    }
  }
});
