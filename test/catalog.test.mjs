import assert from "node:assert/strict";
import test from "node:test";
import { Cursor } from "@cursor/sdk";
import { DEFAULT_MODELS, listCursorSdkCatalogModels, mapSdkModel } from "../src/catalog.mjs";

test("maps Grok 4.7 context, reasoning, and display name", () => {
  const mapped = mapSdkModel({
    id: "grok-4.7",
    displayName: "Grok 4.7",
    parameters: [
      { id: "context", values: ["256k", "500k"] },
      { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"] },
    ],
  });
  assert.equal(mapped.name, "Grok 4.7");
  assert.equal(mapped.reasoning, true);
  assert.equal(mapped.contextWindow, 500000);
});

test("maps Gemini 4 advertised 1m context", () => {
  const mapped = mapSdkModel({
    id: "gemini-4-neon",
    displayName: "Gemini Neon",
    parameters: [
      { id: "context", values: ["300k", "1m"] },
      { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"] },
    ],
  });
  assert.equal(mapped.name, "Gemini Neon");
  assert.equal(mapped.reasoning, true);
  assert.equal(mapped.contextWindow, 1048576);
  assert.equal(mapped.maxTokens, 131072);
});

test("keeps SDK Auto display name for default", () => {
  const mapped = mapSdkModel({ id: "default", displayName: "Auto" });
  assert.equal(mapped.name, "Auto");
  assert.equal(mapped.contextWindow, 1048576);
});

test("id-only mapping keeps known Grok and Gemini context windows", () => {
  assert.equal(mapSdkModel({ id: "grok-4.7" }).contextWindow, 500000);
  assert.equal(mapSdkModel({ id: "grok-4.7" }).reasoning, true);
  assert.equal(mapSdkModel({ id: "gemini-4-neon" }).contextWindow, 1048576);
  assert.equal(mapSdkModel({ id: "gemini-helium" }).maxTokens, 131072);
});

test("static fallback includes Auto alias and latest Grok/Gemini ids", async (t) => {
  const oldKey = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => {
    if (oldKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = oldKey;
  });
  const models = await listCursorSdkCatalogModels();
  const ids = models.map((model) => model.id);
  for (const expected of [
    "default",
    "auto",
    "grok-4.7",
    "grok-4.6",
    "grok-4.5",
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-helium",
  ]) {
    assert.ok(ids.includes(expected), expected);
  }
  for (const removed of [
    "composer-2.5",
    "gemini-4-hydrogen",
    "gemini-4-argon",
    "gemini-3.8-flash",
  ]) {
    assert.equal(ids.includes(removed), false, removed);
  }
  assert.equal(models.find((model) => model.id === "default")?.name, "Auto");
  assert.equal(models.find((model) => model.id === "auto")?.name, "Auto");
  assert.equal(DEFAULT_MODELS.some((model) => model.id === "auto-smart"), false);
});

test("live catalog synthesizes auto alias when SDK only advertises default", async (t) => {
  const oldKey = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = "test-catalog-key";
  t.after(() => {
    if (oldKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = oldKey;
  });
  t.mock.method(Cursor.models, "list", async () => [
    { id: "default", displayName: "Auto" },
    {
      id: "grok-4.7",
      displayName: "Grok 4.7",
      parameters: [{ id: "context", values: ["256k", "500k"] }],
    },
  ]);
  const models = await listCursorSdkCatalogModels();
  assert.deepEqual(
    models.map((model) => model.id),
    ["default", "auto", "grok-4.7"],
  );
  assert.equal(models[0].name, "Auto");
  assert.equal(models[1].name, "Auto");
  assert.equal(models[2].contextWindow, 500000);
  assert.equal(models[2].reasoning, true);
});
