# ADR-001: Cursor SDK OpenClaw plugin

**Status:** Accepted

## Decision

Build **`openclaw-cursor-sdk`** as a **standalone OpenClaw plugin repository**, not a fork of OpenClaw core and not an extension of `openclaw-cursor-cli`.

| Item | Choice |
|------|--------|
| Plugin id | `cursor-sdk` |
| Provider prefix | `cursor-sdk/<model>` |
| Harness id | `cursor-sdk` |
| Integration | `registerAgentHarness` + `registerProvider` (Codex pattern) |
| Runtime | `@cursor/sdk` local (`Agent.create` / `Agent.resume`) |
| Auth | `CURSOR_API_KEY` env var |

## Rationale

- **Harness callbacks:** Channel thinking previews and tool progress require `onReasoningStream` and `onAgentEvent` from a native harness, not a thin CLI subprocess wrapper.
- **SDK typing:** `@cursor/sdk` exposes typed stream events (`SDKThinkingMessage`, `SDKToolUseMessage`) on `run.stream()`.
- **Separation:** This plugin targets full OpenClaw agent turns. One-shot scripts can call `@cursor/sdk` directly.
- **Upstream surface:** Prefer plugin-only delivery; touch OpenClaw core only if harness API gaps appear.

## Runtime split

| Use case | Runtime |
|----------|---------|
| OpenClaw agent harness turns | `cursor-sdk/*` |
| CLI subprocess / one-shot scripts | raw `@cursor/sdk` |

## Session binding

Store Cursor `agent_id` in OpenClaw session state. On each turn:

1. If a bound id exists → `Agent.resume(id)`
2. Else → `Agent.create(...)` and persist id after the first successful turn

Clear binding on `/new`, `/reset`, and harness `reset()`.

## Stream mapping

| SDK event | Harness callback |
|-----------|------------------|
| `thinking` | `onReasoningStream` |
| `assistant` (text blocks) | `onPartialReply` |
| `tool_call` (`running`) | `onAgentEvent` → `stream: "tool"`, `phase: "start"` |
| `tool_call` (`completed` / `error`) | `onAgentEvent` → `stream: "tool"`, `phase: "result"` |
| `status` (`ERROR`) | terminal error metadata |

## Model catalog

The provider catalog live-maps `Cursor.models.list()` when `CURSOR_API_KEY` is set, synthesizes the `auto` alias when the SDK only advertises `default`, and falls back to a static Auto / Grok / Gemini list when discovery is unavailable. `npm run models` remains the operator helper for the live SDK list. OpenClaw allowlists still decide which `cursor-sdk/*` refs are exposed.

## Related

- OpenClaw bundled Codex harness — reference implementation for harness lifecycle
