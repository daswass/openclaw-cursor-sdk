# openclaw-cursor-sdk

OpenClaw plugin that runs agent turns through the **Cursor SDK** (`@cursor/sdk`) using a **Codex-style agent harness**. Streams tool progress to OpenClaw channels (for example Telegram live previews). SDK thinking is kept internal by default (Codex-like UX).

## Features

- **Agent harness** — `registerAgentHarness` integration with session resume via `Agent.resume`
- **Thinking stream** — optional; maps `SDKThinkingMessage` to `onReasoningStream` when `streamThinkingToChannels: true`
- **Tool progress** — maps `tool_call` events to OpenClaw `stream: "tool"` for channel progress lines
- **Provider** — registers `cursor-sdk/*` model refs
- **Live catalog** — maps `Cursor.models.list()` when `CURSOR_API_KEY` is set; falls back to a static Auto / Grok / Gemini list
- **Transcript mirror** — persists the assistant reply into the OpenClaw session transcript
- **Native-bin repair** — restores captured `rg` / `cursorsandbox` copies after plugin capture cleanup
- **Exact tool policy** — isolates or narrows SDK native tools for restricted OpenClaw conversations
- **Transport retry** — retries key-exchange / `fetch failed` errors and classifies them as `unavailable`

## Architecture

- **Plugin id:** `cursor-sdk`
- **Model refs:** `cursor-sdk/default` (SDK Auto), `cursor-sdk/auto` (alias of `default`), `cursor-sdk/grok-4.7`, `cursor-sdk/gemini-4-neon`, …
- **Harness id:** `cursor-sdk`
- **Auth:** `CURSOR_API_KEY` environment variable in the gateway process
- **Session resume:** Cursor `agent_id` persisted under the OpenClaw state directory

See [docs/ADR-001-repo-and-architecture.md](./docs/ADR-001-repo-and-architecture.md).

## Requirements

- Node.js 24.16.0 or newer on 24.x, or 26.1.0 or newer (matches current OpenClaw; Node 25 is unsupported)
- OpenClaw plugin API 2026.5.7+ (devDependency 2026.5.12). Transcript mirroring was verified on OpenClaw 2026.12.3.
- A Cursor API key with SDK access

## Install

From a git checkout:

```bash
git clone https://github.com/daswass/openclaw-cursor-sdk.git
cd openclaw-cursor-sdk
npm install
openclaw plugins install .
openclaw plugins doctor
```

Or install directly from GitHub:

```bash
openclaw plugins install https://github.com/daswass/openclaw-cursor-sdk.git
```

For local development, add the checkout to `plugins.load.paths` in `openclaw.json` and restart the gateway after plugin changes.

## Configuration

Enable the plugin and wire model refs with the SDK harness runtime:

```json5
{
  plugins: {
    allow: ["cursor-sdk"],
    entries: {
      "cursor-sdk": {
        enabled: true,
        config: {
          defaultModel: "default",
          routerMode: "balanced",
          idleTimeoutMs: 180000,
          runTimeoutMs: 600000
        }
      }
    }
  },
  agents: {
    defaults: {
      reasoningDefault: "off",
      model: {
        primary: "cursor-sdk/default"
      },
      models: {
        "cursor-sdk/default": {
          agentRuntime: { id: "cursor-sdk" }
        },
        "cursor-sdk/auto": {
          agentRuntime: { id: "cursor-sdk" }
        },
        "cursor-sdk/grok-4.7": {
          agentRuntime: { id: "cursor-sdk" }
        },
        "cursor-sdk/gemini-4-neon": {
          agentRuntime: { id: "cursor-sdk" }
        }
      }
    }
  },
  channels: {
    telegram: {
      streaming: { mode: "partial" }
    }
  }
}
```

Set `CURSOR_API_KEY` in the environment of the process running the OpenClaw gateway, then restart that process to pick up changes. This harness reads `process.env.CURSOR_API_KEY` directly; OpenClaw provider auth profiles and Cursor CLI login are not used by the harness.

OpenClaw still gates which `cursor-sdk/*` refs appear in `openclaw models list` through `agents.defaults.models` and any model allowlists. The plugin catalog can advertise a model that OpenClaw does not expose until that allowlist includes it.

### Telegram live previews (Codex-like)

Codex shows **tool progress** on the answer draft lane, not thinking text. Match that UX:

| Setting | Thinking in Telegram | Tool progress lines |
|---------|----------------------|---------------------|
| **`/reasoning off`** (recommended) | Hidden | Live (read, grep, shell, …) |
| `/reasoning stream` + plugin `streamThinkingToChannels: true` | Live reasoning draft | Live |
| `/reasoning on` | In final answer only | **Disabled** (answer draft lane off) |

Default plugin config keeps SDK thinking **off channels** (`streamThinkingToChannels: false`). Set `agents.defaults.reasoningDefault: "off"` and use `/reasoning off` in Telegram.

Tool progress shows **Cursor SDK native tools only**, not OpenClaw plugin tools (Trello, skills, etc.).

### Tool and security boundary

The harness creates a local Cursor SDK agent with `local: { cwd }`. It declares `conversationToolPolicySupport: "exact"` and maps OpenClaw allow/deny lists onto SDK native tools. Restricted OpenClaw conversations isolate or narrow that surface (`tools: []` when core marks the turn restricted). Declared native tool names are real OpenClaw profile tools: `exec`, `process`, `read`, `write`, `edit`, `apply_patch`, `ls`, `web_search`, `web_fetch`. Unknown names such as `grep` make core isolate the SDK surface on ordinary coding sessions.

Stream callbacks report SDK tool activity; they do **not** authorize or intercept execution. Native SDK file/shell tools execute under Cursor SDK behavior and the gateway process’s OS permissions. `cwd` selects a working directory, not a filesystem or shell sandbox.

Internal turn retries stop after a potentially mutating tool is observed, including shell, edits, MCP/delegation, and unknown tool names. Only known read-only tools are considered replay-safe. Uncertain dispatch and failures while the stream is still active are also marked unsafe. Failure results expose `replayMetadata.replaySafe: false`; upstream fallback/replay must honor it. This is duplicate-execution risk reduction, not transactional execution or an exactly-once guarantee.

### Reliability

On register and at the start of each turn the plugin repairs captured `rg` / `cursorsandbox` binaries by writing a real local copy from the live checkout, `plugins.load.paths`, or PATH. After a successful turn it mirrors the assistant reply into the OpenClaw transcript and sets `assistantTranscriptOwned`. Key-exchange and `fetch failed` transport errors are retried and classified as `unavailable` so OpenClaw can continue the configured model fallback chain. Idle and hard-run watchdogs abort hung streams (`idleTimeoutMs` default 180000, `runTimeoutMs` default 600000) and clear the session binding.

Cross-runtime failover settlement can still drop a reply even after the transcript mirror. See [docs/KNOWN_ISSUES.md](./docs/KNOWN_ISSUES.md).

## Models

When `CURSOR_API_KEY` is set, the provider catalog live-maps `Cursor.models.list()`. Mapping uses SDK `displayName`, reasoning parameters, and advertised context windows. If the SDK advertises `default` and not `auto`, the plugin synthesizes `auto` as Auto. If discovery fails or the key is unset, the catalog falls back to this static list:

| Id | Display name | Reasoning | Context |
|----|--------------|-----------|---------|
| `default` | Auto | no | 1048576 |
| `auto` | Auto | no | 1048576 |
| `grok-4.7` | Grok 4.7 | yes | 500000 |
| `grok-4.6` | Grok 4.6 | yes | 200000 |
| `grok-4.5` | Grok 4.5 | yes | 200000 |
| `gemini-4-neon` | Gemini Neon | yes | 1048576 |
| `gemini-4-carbon` | Gemini Carbon | yes | 1048576 |
| `gemini-helium` | Gemini Helium | yes | 1048576 |

Known id defaults also apply when OpenClaw resolves a model by id alone: `grok-4.7` is 500000; Gemini Neon, Carbon, and Helium are 1048576. Fixed model ids are passed through to the SDK unchanged.

## Development

```bash
export CURSOR_API_KEY=your_key_here
npm install
npm test
npm run spike
npm run models -- grok-4.7
```

Spike examples:

```bash
# Thinking stream
npm run spike -- --prompt "Before answering, reason step by step. What is 17*23? Reply with the number only."

# Tool call stream
npm run spike -- --prompt "Read package.json and reply with the name field only."
```

Optional plugin config:

| Key | Description |
|-----|-------------|
| `cwd` | Default working directory for local SDK agents (defaults to agent workspace) |
| `defaultModel` | Model id used only when none is supplied (default: `default`); not an unavailable-model fallback |
| `routerMode` | Optimization for `auto-smart` only: `cost` (Cost), `balanced` (Balance, default), `intelligence` (Intelligence) |
| `streamThinkingToChannels` | Forward SDK `thinking` events to Telegram reasoning drafts (default: `false`) |
| `idleTimeoutMs` | Abort a turn when the event stream makes no progress (default: `180000`) |
| `runTimeoutMs` | Hard wall-clock timeout for a single turn (default: `600000`) |

## Router and legacy Auto

Select `cursor-sdk/auto-smart` for [Grok Build Router](https://docs.grok.com/build/agents-window/sdk/typescript#grok-build-router).
The plugin always sends an explicit SDK selection:

```js
{ id: "auto-smart", params: [{ id: "optimize_for", value: "balanced" }] }
```

Set `plugins.entries["cursor-sdk"].config.routerMode` to `cost`,
`balanced`, or `intelligence`. This setting only applies when the requested
model is `auto-smart`; it does not change your account or OpenClaw default model.
The product label is **Balance**; its SDK wire value is `balanced`, not `default`.

Before creating or resuming each Router turn (and each startup retry), the harness
calls `Cursor.models.list({ apiKey })` using the same key as the agent. It requires
`auto-smart`, an `optimize_for` parameter, and the selected mode in its allowed
values. Missing Router, restricted modes, and discovery failures fail clearly
**before dispatch**, with no silent substitution or static-catalog authorization.
The provider's display catalog may fall back to legacy static entries when discovery
fails; those entries do not grant Router availability.

Router is available on Teams and Enterprise; Enterprise admins must enable it.
If unavailable, check the API key's team context and team model-access policy.
The account check reported on 2026-12-22 (`npm run models -- auto`) returned
no matching models, so Router availability for that account is **not established**.
This implementation does not enable it or change account settings.

Compatibility is deliberate:

- `cursor-sdk/default` still sends `{ id: "default" }` (legacy server selection).
- `cursor-sdk/auto` remains this plugin's historical alias for `default`.
  It does **not** send the SDK's literal `{ id: "auto" }` server-selected Auto fallback,
  and neither legacy selection promises Router optimization modes.
- Fixed/custom model ids are passed through unchanged, without new catalog checks.
- `auto-smart` previously normalized silently to `default`; it now means real Router
  and fails when unavailable. Choose `default` or `auto` explicitly to keep legacy behavior.
- A supplied model id takes precedence over `defaultModel`. The latter is only
  used when no model id is supplied, never to recover from unavailable Router.

SDK 1.6.1 accepts model selections on both `Agent.create()` and `Agent.resume()`.
Per-run `agent.send(prompt, { model })` overrides are sticky: later sends without
an override retain that selection. The harness therefore supplies the full selected
model on create/resume **and every send**, including active-run recovery. Resumed
sessions can change Router modes or switch back to a fixed/legacy model without
inheriting a previous turn's mode. Account checks are not cached across turns.

## Scripts

| Script | Purpose |
|--------|---------|
| `npm test` | Harness retry, stream bridge, catalog, tool policy, transcript, and supporting unit tests |
| `npm run spike` | SDK stream smoke test (thinking, assistant, tool_call) |
| `npm run models -- <filter>` | List models from `Cursor.models.list()` |
| `npm run refresh-models` | Print the provider catalog (live when `CURSOR_API_KEY` is set) |
| `npm run cleanup-sessions` | Dry-run orphan/stale session bindings (add `-- --apply` to delete) |

Session retention policy: [docs/SESSION_RETENTION.md](./docs/SESSION_RETENTION.md).

## Known issues

See [docs/KNOWN_ISSUES.md](./docs/KNOWN_ISSUES.md) — notably Telegram tool-progress preview cleanup (needs upstream OpenClaw fix).

## One-shot scripts

OpenClaw agent turns use `cursor-sdk/*`. One-shot CLI scripts and subprocess integrations can call `@cursor/sdk` directly; they do not need a second OpenClaw Cursor provider.

## License

MIT — see [LICENSE](./LICENSE).

### Headroom compression spike

Headroom (`headroom-ai`) is wired as an **off-by-default** experiment for compressing oversized prompts before sending them to the Cursor SDK agent:

```json
{
  "headroom": {
    "enabled": false,
    "baseUrl": "http://localhost:8787",
    "minInputChars": 12000,
    "timeoutMs": 15000,
    "fallback": true
  }
}
```

Environment shortcut: `CURSOR_SDK_HEADROOM_ENABLED=true`.

Current scope is deliberately narrow: only the initial prompt passed through this harness can be compressed. Cursor SDK does not currently expose a clean middleware hook for rewriting internal tool results before they are fed back to Cursor's model, so true large tool-output/log compression remains blocked on a lower-level SDK/OpenClaw interception point. Keep cross-agent memory, output shaping, and `headroom learn` disabled until replay/eval proves they preserve behavior.

Rollback: leave `headroom.enabled` false or unset `CURSOR_SDK_HEADROOM_ENABLED`. To remove the spike entirely, revert commit `8ddd50b`. If testing Headroom as an OpenClaw ContextEngine, keep that rollout separate and restore `plugins.slots.contextEngine` to `legacy` to back out.
