# Known issues

## Telegram: reasoning visible but no tool progress

**Symptom:** Live reasoning/thinking previews appear, but no tool progress lines (read, grep, shell, etc.) in Telegram.

**Checklist:**

1. **`/reasoning off` recommended** — Codex-like UX: tool progress on the answer lane, no thinking noise. `/reasoning on` disables tool previews; `/reasoning stream` shows thinking drafts (only if plugin `streamThinkingToChannels: true`).
2. **SDK-native tools only** — Tool progress shows Cursor SDK tools (`read`, `grep`, `shell`, …), **not** OpenClaw plugin tools (Trello, skills, exec approvals). Those run outside the SDK harness.
3. **Prompt must invoke SDK tools** — Try: `Read TOOLS.md and reply with the first heading only.`
4. **Restart gateway** after plugin changes (`plugins.load.paths` loads the local clone).
5. **Event shape** — `stream-bridge.mjs` maps both `tool_call` stream events and `tool_use` blocks inside assistant messages to `onAgentEvent({ stream: "tool" })`.

## Telegram tool-progress drafts may linger (partial streaming mode)

**Symptom:** After a turn that used Cursor-native tools (read, shell, grep, etc.), a Telegram preview bubble showing tool progress may remain visible after the final answer lands. Reasoning previews clear correctly.

**Cause:** OpenClaw Telegram `streaming.mode: partial` stores tool progress in the answer draft lane. Rotating from a tool-only draft to the final answer uses `stop()` + `forceNewMessage()` and can leave the old preview message orphaned.

**Do not fix in local OpenClaw core** unless you explicitly want that maintenance burden. A `stream.clear()` patch deleted final answers on some turns (2026-05-31). Deleting by `messageId` works but belongs upstream (Trello UiIqeg7M), not in the plugin repo.

**Status (2026-06-01):**
- **Plugin** (`stream-bridge.mjs`): Codex harness semantics for **in-turn** tool line replacement — `suppressChannelProgress` on item events; `onAssistantMessageStart` before `tool_use` and after each tool `result`.
- **End-of-turn orphan** (stale `📖 Read: ...` bubble above final answer): OpenClaw Telegram `partial` mode leaves the tool-only preview message when the answer lane rotates. Cursor SDK often streams tools first, then assistant text, so the channel marks the draft as non–tool-only before cleanup runs. Codex frequently interleaves assistant deltas earlier, so the same core path behaves better. **Not fixable from the plugin alone** (no API to delete Telegram messages).

**Workarounds:** Ignore the stale bubble; or set `channels.telegram.streaming.mode` to `progress` in `openclaw.json` and test whether UX is acceptable.

## OpenClaw core patch tracking

If applying a local Telegram fix, track it outside the plugin repo in your own issue tracker. Re-verify after every `npm update openclaw`.

## Cursor SDK: hung turns holding the connection gate

**Symptom:** Telegram / cron sessions sit in `processing` with `active_work_without_progress` for many minutes; other `cursor-sdk` turns feel stuck or time out in the OpenClaw lane (often ~330s cron / ~20m main). Gateway may show many ESTABLISHED HTTPS connections to Cursor/AWS and elevated RSS. Logs can include `Plugin cursor-sdk forced retirement after 5000ms: N still-running call(s)`.

**Root cause:** A single Cursor SDK stream/`run.wait()` that stops emitting events never observes OpenClaw’s `abortSignal` until the SDK itself rejects. Because turns are serialized by `connection-gate.mjs`, that hung turn blocks every other SDK session until the outer command-lane timeout finally fires.

**Plugin mitigations (2026-10-31):**
- Idle watchdog: abort when the event stream makes no progress for `idleTimeoutMs` (default **180s**)
- Hard run watchdog: abort after `runTimeoutMs` (default **600s**)
- Both races also honor `abortSignal` so OpenClaw aborts release the gate promptly
- On watchdog fire: clear the session→agent binding so the next turn uses `Agent.create` instead of resuming a wedged cloud agent

Configure under `plugins.entries.cursor-sdk.config` in `openclaw.json`. Restart the gateway after changing the plugin.

**Operator recovery:**
1. `openclaw gateway call chat.abort --params '{"sessionKey":"..."}'` (no-op if already idle)
2. Delete `~/.openclaw/state/cursor-sdk/<sessionId>.json` for hung sessions (or `node scripts/cleanup-sessions.mjs --apply`)
3. `openclaw gateway restart` to drop zombie HTTPS connections and reclaim RSS

## Cursor SDK: HTTP/2 transport failures (`NGHTTP2_ENHANCE_YOUR_CALM`)

**Symptom:** Telegram (or other channels) show `Agent failed before reply: Cursor SDK run failed (run-…)` after ~1–3 seconds. Gateway logs may include `ConnectError: Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM`, `write ECANCELED`, or `NGHTTP2_INTERNAL_ERROR`.

**Root cause:** The local `@cursor/sdk` runtime opens HTTP/2 streams to Cursor's API. Too many concurrent lifecycles (multiple sessions, resume bindings, rapid retries, stale local `agent` CLI processes) trigger server-side rate limiting. Retries that reconnect immediately make this worse.

**Plugin mitigations (2026-06-03 + 2026-10-31):**
- Serialize SDK turns per gateway process (`connection-gate.mjs`)
- On transport failure: clear session binding and `Agent.create` fresh instead of `Agent.resume`
- Longer exponential backoff (2s base, 5 attempts) before retry
- Connect-guard suppresses benign background transport rejections so the gateway does not crash-loop
- `@cursor/sdk` **1.2.0** includes idle HTTP/2 close + `connection_stalled` retries; plugin treats that code as retryable and maps `AgentBusyError` / `RunResult.error` for clearer failover

**OpenClaw failover caveat:** When a session has an explicit model override (Control UI → `cursor-sdk/…`), OpenClaw sets `fallbackConfigured: false` and will **not** auto-failover along the configured model fallback chain. Clear the session override or switch model back to defaults to allow fallback.

**Failover classification (2026-09-19):** The provider now registers `classifyFailoverReason` so generic `Cursor SDK run failed (run-…)` errors classify as `unavailable` and advance the configured model fallback chain. Restart the gateway after upgrading the plugin.

**Terra → cursor-sdk auto-failover may show Done with no UI reply:** When primary `openai/gpt-5.6-terra` (or similar) hits a usage limit and OpenClaw fails over to `cursor-sdk/*`, Control UI can mark the turn **done** while the transcript still has no SDK reply. OpenClaw 2026.12.3 persists CLI assistant rows itself; plugin-harness turns must mirror the assistant reply into the OpenClaw transcript. Cross-runtime settlement can still drop a failover reply even after that mirror. Clear session model overrides when you want global fallbacks again.

**Plugin hardenings (delivery when the harness does run):** End-of-turn `flushFinalPartialReply` re-emits the final answer with `replace: true`; the harness now also persists the assistant reply into the OpenClaw transcript and sets `assistantTranscriptOwned`; model-fallback attempts force a fresh `Agent.create` (no stale resume); empty/failure results set `agentHarnessResultClassification: "empty"`.

## Cursor SDK: captured `rg` / `cursorsandbox` ENOENT after plugin capture

**Symptom:** Gateway logs `spawn .../plugin-captures/.../bin/rg ENOENT` on cursor-sdk turns. The captured path is a dangling symlink into a cleaned native-admission directory.

**Plugin mitigation (2026-12-29):** On register and at the start of each turn, replace captured `rg` / `cursorsandbox` symlinks with a real local copy from the live plugin checkout, `plugins.load.paths`, or PATH. A healthy symlink into another capture is not left in place, because later capture cleanup can dangle it.

## Cursor SDK: restricted conversation tool policy

**Symptom:** Cron or other restricted conversations fail with `Cursor SDK cannot enforce this conversation's tool policy`.

**Plugin mitigation (2026-12-29):** The harness declares `conversationToolPolicySupport: "exact"` and isolates or narrows native SDK tools (`tools: []` when the host marks the turn restricted). Declared native tool names must be real OpenClaw profile tools; unknown names such as `grep` make core isolate the SDK surface on ordinary coding sessions. Restart the gateway after upgrading the plugin.

## Cursor SDK: API key-exchange `fetch failed`

**Symptom:** Startup fails with `Failed to connect to API key exchange endpoint: fetch failed`.

**Plugin mitigation (2026-12-29):** Treat key-exchange / `fetch failed` transport errors as retryable and classify them as `unavailable` so model fallback can continue.

**Hygiene:**
- `node scripts/cleanup-sessions.mjs --apply` — prune stale bindings
- Kill orphaned `agent --use-system-ca` processes if they accumulate
- Restart the OpenClaw gateway after plugin changes

**Status:** Under active hardening. If failures persist after gateway restart, inspect SDK/API transport and the configured OpenClaw fallback chain.
