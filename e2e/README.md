# Real Pi E2E

`real-pi.js` launches `src/index.js` as a real ACP stdio subprocess, then talks ACP to it using the official SDK. It requires Pi 1.6.1+ configured with a working model and spends model tokens.

It verifies:

1. `initialize` and `session/new`
2. Pi-reported thinking levels and changing the thinking level
3. `session/set_title` and the session title update
4. extension UI `input`/`editor` through ACP elicitation and `notify` through ACP notices
5. streamed assistant text
6. a real `bash` tool call
7. `_session/steering` while a tool is running
8. compaction triggered by the `pi-acp-compact` extension command, reported as ACP `compaction_update`
9. `session/fork`, `session/close` + `session/load`
10. clean adapter shutdown

Run from a checked-out adapter with dependencies installed:

```bash
PI_E2E_CWD="$HOME" PI_E2E_BIN=pi PI_CODING_AGENT_DIR=/path/to/agent-dir npm run e2e
```

The extension UI step needs the `pi-acp-e2e` command from [pi-acp-e2e.ts](pi-acp-e2e.ts). Copy it into the Pi agent directory used for the run, e.g.:

```bash
tmp=$(mktemp -d)
cp -R ~/.pi/agent/. "$tmp/"
cp e2e/pi-acp-e2e.ts "$tmp/extensions/"
node -e 'const fs=require("fs"),p=process.argv[1],j=JSON.parse(fs.readFileSync(p));j.compaction={...(j.compaction||{}),keepRecentTokens:0,reserveTokens:0};fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$tmp/settings.json"
PI_E2E_CWD=/tmp PI_E2E_BIN=pi PI_CODING_AGENT_DIR="$tmp" npm run e2e
rm -rf "$tmp"
```

The compaction step needs the short E2E conversation to be compactable, so the temporary agent directory sets `compaction.keepRecentTokens` and `compaction.reserveTokens` to `0`; Pi's defaults (20000 and 16384) need a much larger session.

## ACP v2 preview

`real-pi-v2.js` launches the same adapter with the ACP v2 preview client from `@agentclientprotocol/sdk/experimental/v2`. It requires a configured Pi and spends model tokens, but does not need the `pi-acp-e2e` extension fixture or the compaction settings. It verifies:

1. v2 `initialize` (`protocolVersion: 2`, `info`, `capabilities`, including `options`, `delete`, `systemPrompt` and `embeddedContext`)
2. `session/options` preview before any session exists
3. `session/new` with initial `configOptions`, an appended `systemPrompt`, v2 `configOptions` and `availableCommands`
4. `session/set_title` and a thinking-level `session/set_config_option`
5. immediate `session/prompt` acceptance with `messageId`, `user_message`, text streaming and idle `state_update`
6. a real prompt using the appended system prompt and a real prompt carrying an embedded text resource
7. a real `bash` tool call reported as `tool_call_update` (the script reports any `tool_call_content_chunk` count)
8. `session/list` with the cwd filter
9. `session/close` + `session/resume` without replay, including the current `state_update`
10. `session/delete` followed by `session/list` confirming the session is gone
11. clean adapter shutdown

ACP v2 Plan Operations from Pi plan-mode/todo extension state are covered by offline unit tests; this real-Pi E2E does not install or exercise a plan extension.

```bash
tmp=$(mktemp -d)
cp -R ~/.pi/agent/. "$tmp/"
PI_E2E_CWD=/tmp PI_E2E_BIN=pi PI_CODING_AGENT_DIR="$tmp" npm run e2e:v2
rm -rf "$tmp"
```

`session/resume` with `replayFrom` is intentionally rejected with `-32602` in this preview; it is covered by unit tests rather than this E2E.
