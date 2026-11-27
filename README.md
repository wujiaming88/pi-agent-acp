# pi-agent-acp

ACP (Agent Client Protocol) adapter for the [Pi coding agent](https://github.com/earendil-works/pi), built on Pi's native `--mode rpc` JSONL protocol.

This is an independent adapter, not a wrapper around `pi-acp`. It uses the same ACP v1 SDK as the DSH remote-ssh Host (`@agentclientprotocol/sdk@2.9.1`) and targets Pi **1.6.1+**.

## Features

- ACP `session/new`, `session/load`, `session/resume`, `session/close`
- Streaming assistant text and thinking updates
- Pi tool execution lifecycle (`bash`, `read`, `write`, `edit`, `grep`, ...) mapped to ACP `tool_call` / `tool_call_update`
- Model and thinking-level session config options
- Pi slash commands/skills advertised as ACP available commands
- Native `_session/steering` mapped to Pi `steer` (delivered after the current tool batch)
- `session/cancel` mapped to Pi `abort`
- Pi extension confirmations/selections mapped to ACP permission requests
- Session persistence through Pi's own session files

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

## Boundaries

- Pi has no ACP per-tool permission model. Extension `confirm`/`select` dialogs are surfaced through ACP permission requests; built-in tools execute under Pi's own tool policy.
- ACP MCP servers and `additionalDirectories` are rejected rather than silently ignored. Configure MCP in Pi itself.
- `systemPrompt` is rejected; configure Pi's prompt files instead.
- ACP `session/load` reattaches Pi's session file but does not replay its transcript into the ACP client.
- Embedded binary resources are rejected; images and path/resource links are supported.
- Pi extension input/editor dialogs are declined in this version (confirm/select are supported).

## Test

```bash
npm test
npm run coverage
```

The unit suite uses fake Pi RPC processes and an in-process ACP client. `npm run e2e` is a real Pi/model test and spends tokens; run it on a machine with Pi configured.

```bash
PI_E2E_CWD=/path/to/workspace npm run e2e
```

The E2E covers real text streaming, a real bash tool call, native steering during a running turn, `session/load`, and clean process shutdown.
