# pi-agent-acp

ACP (Agent Client Protocol) adapter for the [Pi coding agent](https://github.com/earendil-works/pi), built on Pi's native `--mode rpc` JSONL protocol.

This is an independent adapter, not a wrapper around `pi-acp`. It uses `@agentclientprotocol/sdk@2.16.1` and speaks **ACP v1** (default) and the **ACP v2 preview** on the same stdio endpoint; the SDK protocol router selects the version the client negotiates. It is verified against Pi **1.12.0**, and targets Pi **1.6.1+** with fallbacks when a newer RPC capability is unavailable.

## Features

- ACP `session/new`, `session/load`, `session/resume`, `session/close`
- Streaming assistant text and thinking updates
- Pi-reported thinking levels (including `max` when the selected model supports it), refreshed when the model changes
- Session title read from Pi and `session/set_title` mapped to Pi's `set_session_name`
- Pi tool execution lifecycle (`bash`, `read`, `write`, `edit`, `grep`, ...) mapped to ACP `tool_call` / `tool_call_update`
- Model and thinking-level session config options
- Pi slash commands/skills advertised as ACP available commands
- Native `_session/steering` mapped to Pi `steer` (delivered after the current tool batch)
- `session/cancel` mapped to Pi `abort`
- Pi extension confirmations/selections mapped to ACP permission requests
- Pi extension `input`/`editor` mapped to ACP form elicitation, `notify` to ACP notices (only when the client advertises those capabilities; otherwise declined/ignored)
- Pi compaction events mapped to ACP `compaction_update` when the client advertises `session.compaction`
- Pi `length` stop reason mapped to ACP `max_tokens`
- Session persistence through Pi's own session files

### ACP v2 preview

- `initialize` with `protocolVersion: 2`, `info`, `capabilities`, `session.prompt.image` / `session.prompt.embeddedContext`, `session.title`, `session.options`, `session.delete`, `session.systemPrompt` (append and override), and `session.fork`
- `session/new`, `session/list`, `session/options`, `session/delete`, `session/resume`, `session/close`, `session/prompt`, `session/cancel`, and `session/fork` (v2 unstable)
- Immediate `session/prompt` acceptance with `messageId`, `user_message` echo, and `state_update` (`running`, `requires_action` while an extension dialog is pending, `idle`)
- `session/new`, `session/resume`, and `session/fork` accept initial `configOptions`; malformed, duplicate, or unsupported-type entries are rejected, while unknown options or values the current session does not accept are ignored without `config_option_update`
- `session/options` previews the model, thinking level, and commands without persisting a session, using Pi's `--no-session` mode
- `systemPrompt` append/override maps to Pi's `--append-system-prompt` / `--system-prompt`; only text content blocks are accepted
- Prompt `embeddedContext` text resources are forwarded as embedded resource text; binary resources are rejected
- ACP v2 message, thought, tool-call, config, title, usage, compaction, notice, and `tool_call_content_chunk` updates
- ACP v2 Plan Operations from structured Pi extension state: `plan-mode` custom entries and `todo` tool result snapshots map to `plan_update` / `plan_removed` items plans; `session/resume` and `session/fork` re-publish current plan state from Pi's `get_entries`
- ACP v2 permission requests (`title` + `subject.tool_call`) and form elicitation
- Prompt `idempotencyKey` handling for the active session
- `session/resume` without replay returns the current `state_update` before the response

## Install

```bash
npm install -g @wujiaming88/pi-agent-acp
```

The adapter launches `pi` from `PATH` (or `PI_ACP_PI_BIN`), using the current working directory and Pi's normal configuration:

```bash
export PI_ACP_PI_BIN=/usr/bin/pi
pi-agent-acp
```

It is an ACP stdio server. Point an ACP client at the `pi-agent-acp` executable; stdout is reserved for ACP JSONL and diagnostics go to stderr.

## Environment

- `PI_ACP_PI_BIN` — Pi executable, default `pi`
- `PI_ACP_SESSION_DIR` — optional `--session-dir`
- `PI_ACP_NO_EXTENSIONS=1` — start Pi with `--no-extensions`
- `PI_ACP_REQUEST_TIMEOUT_MS` — per RPC request timeout, default 30000
- `PI_CODING_AGENT_DIR` — Pi agent directory used to find `sessions/` for ACP v2 `session/list` (default `~/.pi/agent`)

## Boundaries

- Pi has no ACP per-tool permission model. Extension `confirm`/`select` dialogs are surfaced through ACP permission requests; built-in tools execute under Pi's own tool policy.
- ACP MCP servers and `additionalDirectories` are rejected rather than silently ignored. Configure MCP in Pi itself.
- `systemPrompt` supports text blocks in `append` and `override` modes. Other content block types are rejected with `-32602`.
- ACP `session/load` reattaches Pi's session file but does not replay its transcript into the ACP client.
- ACP v2 is in Preview and its wire protocol can change. `session/load` is v1-only; v2 `session/fork` comes from the v2 unstable entrypoint. In v2, `session/resume` with `replayFrom` is rejected with `-32602` rather than silently ignoring replay; `session/list` reads Pi's session files and returns matching sessions without pagination; `session/delete` removes Pi's session file. Pi v2 still does not advertise MCP, `additionalDirectories`, `session/status`, providers/quota/auth, native subagents, per-tool/terminal cancellation, or rewind/archive. Resume without replay synchronizes current state only, and prompt idempotency keys are retained for the active session.
- Embedded binary resources are rejected; images and path/resource links are supported.
- Pi extension `input`/`editor` require a client that advertises ACP form elicitation; otherwise they are declined. `notify` requires the client's `session.notices` capability. Fire-and-forget methods without an ACP equivalent (`setStatus`, `setWidget`, `set_editor_text`) are ignored. Compaction updates require `session.compaction`.
- Pi core has no built-in plan/todo store. ACP v2 Plan Operations are emitted only when a Pi extension reports structured state: the official plan-mode extension's `plan-mode` custom entries (todos with `completed`) or the official todo extension's `todo` tool result details (todos with `done`). Arbitrary plan prose and other tools are not parsed, and the adapter does not inject its own plan tool; with `PI_ACP_NO_EXTENSIONS=1` no plan events are available.

## Test

```bash
npm test
npm run coverage
```

The unit suite uses fake Pi RPC processes and in-process ACP v1/v2 clients. `npm run e2e` and `npm run e2e:v2` are real Pi/model tests and spend tokens; run them on a machine with Pi configured. The v1 E2E also expects the `pi-acp-e2e` extension fixture in the active Pi agent directory (see [e2e/README.md](e2e/README.md)).

```bash
PI_E2E_CWD=/path/to/workspace npm run e2e
PI_E2E_CWD=/path/to/workspace npm run e2e:v2
```

The v1 E2E covers real text streaming, a real bash tool call, native steering during a running turn, thinking-level discovery/change, session title, extension UI input/editor/notify, compaction, fork, `session/load`, and clean process shutdown. The v2 E2E covers v2 initialization, options preview, initial config options, system prompt, embedded context, title, config change, prompt acceptance, text/tool updates, session listing, deletion, close/resume without replay, and clean shutdown.
