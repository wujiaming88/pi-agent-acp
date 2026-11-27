# Real Pi E2E

`real-pi.js` launches `src/index.js` as a real ACP stdio subprocess, then talks ACP to it using the official SDK. It requires Pi 1.6.1+ configured with a working model and spends model tokens.

It verifies:

1. `initialize` and `session/new`
2. streamed assistant text
3. a real `bash` tool call
4. `_session/steering` while a tool is running
5. `session/close` + `session/load`
6. clean adapter shutdown

Run from a checked-out adapter with dependencies installed:

```bash
PI_E2E_CWD="$HOME" PI_E2E_BIN=pi npm run e2e
```
