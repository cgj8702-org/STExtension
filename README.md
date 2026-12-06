# Lovense Toy Integration for SillyTavern

This extension integrates Lovense adult toys with SillyTavern, allowing for physical haptic feedback driven by the narrative.

## Features

- **Three Connection Modes:**
    - **Local PC/Mac Connect:** Direct communication via the Lovense Connect app (Recommended). No tokens required.
    - **Server Cloud API:** Remote connection via Lovense's cloud servers using a developer token and User ID.
    - **Mock (Testing):** Built-in simulated device with simulated command latency for safe testing without real hardware or network calls.
- **Manual Control:** Use `/lovense` and `/lovense-stop` slash commands (or the panel's **Stop All** button) directly from chat.
- **AI-Driven Haptics:** Integrates with SillyTavern's native function calling (`control_lovense_toy`) plus a fallback live-response parser for text-based tool formats.
- **Safety Caps & Opt-In Extras:** Hard strength cap (`0–3`) calibrated for Ferri, opt-in delayed commands (`delay` 1–300 s), opt-in `<redacted>` haptic unlock secrets, and opt-in correlated session logging (`lovense-integration.log`).

## Installation

1. Ensure you have the Lovense Connect app running on your computer (for Local Mode).
2. Place this folder, named `STExtension`, into your SillyTavern extensions directory:
   `public/scripts/extensions/third-party/` (or install it from the repo URL in SillyTavern's *Install extension* dialog).
3. Restart SillyTavern or reload the page.

## Configuration

1. Open the **Extensions** menu in SillyTavern.
2. Locate **Lovense Toy Integration**.
3. Select your **Connection Mode**:
    - **Local:** Ensure the port is set to `30010` (default) and domain matches Lovense Connect (`127-0-0-1.lovense.club` by default).
    - **Server:** Enter your Lovense Developer Token and User ID.
    - **Mock:** Simulated mode for testing; returns a simulated Ferri device locally without real hardware or network calls.
4. Click **Test Connection** to verify the setup.

## Usage

### Slash Commands

- `/lovense [action] [strength] [duration] [loop]`
    - **Action:** `Vibrate`, `Pulse`, `Wave`, `Fireworks`, `Earthquake`, `Stop` (other Lovense functions such as `Rotate`/`Pump` are passed through)
    - **Strength:** `0` to `3` ONLY, default `1` (Ferri max — even 4 is too much)
    - **Duration:** Seconds (e.g., `5`); each command fires **once** by default
    - **Loop:** add `true` as 4th arg to repeat until `/lovense-stop`
    - *Example:* `/lovense Vibrate 1 5` (once) / `/lovense Vibrate 1 5 true` (loop)
- `/lovense-stop`
    - Immediately stops the toy **and** cancels loops, pending delayed commands and running haptic unlocks.

### AI Integration

- **Native Function Calling:** Enable "Function Calling" in SillyTavern's AI Response Configuration with a compatible model. The extension registers `control_lovense_toy` with schema actions `Vibrate`, `Pulse`, `Wave`, `Fireworks`, `Earthquake`, and `Stop`, `strength` hard-capped at `0–3` (default `1`), `duration` `1–60` seconds (`0` → 60 s hold, default `5`), optional `loop` (`false` by default), optional `delay` (`0–300` s, only honoured when enabled in Settings), and optional `toyId`.
- **Clean Tool Responses:** Tool invocations return factual JSON (`status`, `action`, `strength`, `duration`, and `delay_seconds` when scheduled, or `status: "error"`) without embedded behavioral instructions, preventing reasoning models from looping extra tool calls instead of writing their reply.
- **System-Prompt Placement:** Dynamic device capabilities and behavioral rules (`[LOVENSE SYSTEM INSTRUCTION: ...]`) are injected at SillyTavern's `IN_PROMPT` level (falling back to `IN_CHAT` only on older builds) rather than inside recent chat turns, and can be edited under **Custom AI Guidelines** in Settings. Legacy narration-rule defaults are auto-migrated cleanly.
- **Fallback Text Parser:** For models or endpoints without native function calling, live generations are also scanned for haptic commands inside fenced ` ```json` / ` ```lovense` blocks, XML tags (`<call:control_lovense_toy .../>` or `<call:control_lovense_toy{...}>`), and inline pseudo-calls (`control_lovense_toy(...)`).

### Optional features (both OFF by default)

Enable these in the settings panel. When off, the AI is not told about them and they do nothing.

- **Allow delayed commands.** The AI may pass `delay` (1-300 s) to `control_lovense_toy` to schedule a command that fires later, while you keep reading.
  Same 0-3 strength cap, at most 3 pending, and **Stop**, `/lovense-stop`, *Stop All*, turning the option off, or switching chats cancels everything pending.
  If the AI sends `delay` while the option is off, the delay is ignored and the command fires immediately like any normal one.
- **Enable haptic unlock secrets.** The AI may hide text as
  `<redacted haptic_unlock="true" action="Pulse" strength="1" duration="20">secret</redacted>`.
  The extension rewrites the tag into a blurred span with a **Begin Haptic Unlock Test** button. Nothing fires until *you* tap it; the toy runs the cycle with a visible countdown and the text is revealed when it completes.
  Tap again at any time (or use Stop All) to stop the toy and keep the text locked. Attribute values are whitelisted and clamped (action from a fixed list, strength 0-3, duration 1-60 s).
  The blur is cosmetic: the secret is still in the chat log and the page source.

### Notifications and log file

- **Notification duration** (settings panel, default 10 s): how long toasts stay on screen. `0` keeps them until you dismiss them with the X; the maximum is 120 s. Toasts also get a close button, and clicking the body no longer dismisses them.
- **Save notifications and commands to a log file** (off by default): records extension lifecycle, settings changes, prompt updates, toy cache checks, generation start/end/stop transitions, native tool invocations and JSON return payloads, transport latency/errors, fallback parser matches, delayed commands, loop iterations, haptic unlocks, slash commands, and UI toasts as timestamped single lines correlated by generation and command IDs (`[gen=<n> cmd=c<m>]`), e.g.:
  - `2026-12-05T17:19:49.946Z [INFO] ToolCall: [gen=1 cmd=c1] control_lovense_toy invoked: action=Pulse strength=1 duration=5s loop=false delay=0s toyId=all`
  - `2026-12-05T17:19:50.258Z [INFO] ToolCall: [gen=1 cmd=c1] mode=mock Pulse @ 1 for 5s -> ok (312ms, type=mock)`
  - `2026-12-05T17:19:50.259Z [INFO] ToolReturn: [gen=1 cmd=c1] control_lovense_toy returning (313ms): {"status":"success","action":"Pulse","strength":1,"duration":5}`

  Server credentials are not logged in plaintext: tokens are omitted and User IDs are masked (`uid: '***'`), while activation logs only boolean presence flags (`hasDevToken`, `hasUserId`).
  The file is `lovense-integration.log` in your SillyTavern user files folder (`data/<user>/user/files/`, e.g. `data/default-user/user/files/`). It is flushed ~2 seconds after the last event (and with `keepalive` on `pagehide`, tab hide, or disable/delete), keeps history across reloads, and is capped at **1 MB** (`1,048,576` characters; oldest whole lines are dropped).
  If your SillyTavern refuses the `.log` extension it automatically falls back to `lovense-integration.txt`.
- **Download log** saves the current log from the browser even if file saving is off; **Clear log** empties it (and the file, if saving is on).
- The log records timestamps of device activity, which is why it is opt-in. A browser extension can't append to a file directly, so the whole file is re-uploaded through SillyTavern's own files API; if that upload fails, commands are unaffected and the next event retries.

### Behaviour notes

- Commands from the AI's *text* (fallback parser) and `<redacted>` conversions only run for messages produced by a live generation. Re-rendering history (opening a chat, browsing swipes) never replays old commands.
- The `control_lovense_toy` tool is registered at startup regardless of whether function calling is currently enabled; SillyTavern only sends it when function calling is actually available, so turning that on or switching API later works without a reload.
- Prompt injection uses `IN_PROMPT` when supported and is refreshed on `CHAT_CHANGED` and non-`dryRun` `GENERATION_STARTED` events so SillyTavern's `clearChat()` never wipes it between chats or `/newchat`.
- Token-counting `dryRun` `GENERATION_STARTED` events are ignored, and `TOOL_CALLS_PERFORMED` preserves the active generation ID and loop command queue across tool-call recursion turns until the final reply completes.
- Commands target all connected toys (`toyId` omitted) unless the model explicitly names a specific `toyId` or `device_id`.
- SillyTavern's own "tool is running" toast is suppressed (`formatMessage` returns an empty string); the extension shows its own toast instead, which follows your notification-duration setting.
- Startup is kept fast: the toy list (with 30 s polling in `local` mode) and saved log are loaded after `APP_READY`, so an unresponsive Lovense Connect no longer holds up the loading screen.
- Disabling or deleting the extension stops the toy, cancels pending delayed commands and unlocks, stops polling, flushes pending logs, unregisters the tool, and clears the prompt injection.
- The log is never overwritten by a session that hasn't read it: saving waits until the existing file is read, and if it can't be read (anything other than "not found") saving stays off for that session and you get an error toast.
- A fire-once command is **not** stopped when the AI's reply finishes; it runs for its `duration`. Only an explicit Stop, or replacing a running `loop=true` replay, sends a device Stop.

## RemoteMCP (standalone MCP server)

`RemoteMCP.py` is a **standalone** MCP server for external hosts
(Claude Desktop, etc.). It is **not** loaded by SillyTavern — the
in-browser extension (`index.js` + `lovense-client.js`) handles ST
function calling natively.

It now mirrors the extension exactly: `local` / `server` / `mock`
modes, all Function actions + Preset patterns, strength/duration
sanitising, `toyId` targeting, `GetToys`, and opt-in `delay` commands (off unless `ALLOW_DELAYED_COMMANDS=true`; `Stop` cancels them).

### Tools

| Tool | Mirrors | Args |
|---|---|---|
| `control_lovense_toy` | ST native tool | `action, strength (0-3 Ferri max, default 1), duration (1-60s), toy_id, loop (accepted, never loops here), delay (0-300s, needs ALLOW_DELAYED_COMMANDS=true)` |
| `SendStopFunction` | `/lovense-stop` | `toy_id` (also cancels pending delayed commands) |
| `SendFunctions` | legacy back-compat | `python_expression ("Vibrate:2"), duration, toy_id` |
| `get_toys` | `client.getToys()` | — |
| `get_status` | settings panel | — |

Actions: `Vibrate, Rotate, Pump, Thrusting, Fingering, Suction,
Oscillate, Pulse, Wave, Fireworks, Earthquake, Stop`
(Ferri HARD CAP 0-3 for ALL actions; legacy 1-20 / 1-100 rescaled;
`duration 0` → 60s hold — same as `index.js`).

> **Native tool vs. slash command actions:** All 12 actions work via
> slash commands (`/lovense`), RemoteMCP, and the fallback parser
> (JSON/XML blocks in AI text). However, the native function-calling
> tool UI only exposes 6 preset actions in its schema:
> `Vibrate`, `Pulse`, `Wave`, `Fireworks`, `Earthquake`, `Stop`.
> The remaining actions (`Rotate`, `Pump`, `Thrusting`, `Fingering`,
> `Suction`, `Oscillate`) are device-specific and are passed through
> directly to the Lovense API when used via slash command or parser.

### Run

```bash
cd public/scripts/extensions/third-party/STExtension
uv venv --python 3.14
uv pip install --python ./.venv/bin/python -r requirements.txt

# local (Lovense Connect app)
./.venv/bin/python RemoteMCP.py CONNECTION_MODE=local \
  GAME_MODE_IP=192.168.1.100 GAME_MODE_PORT=30010

# or explicit domain (== ST localDomain/localPort settings)
./.venv/bin/python RemoteMCP.py CONNECTION_MODE=local \
  LOCAL_DOMAIN=127-0-0-1.lovense.club LOCAL_PORT=30010

# server cloud API
./.venv/bin/python RemoteMCP.py CONNECTION_MODE=server \
  DEVELOPER_TOKEN=... USER_ID=...

# mock (no toy, for testing)
./.venv/bin/python RemoteMCP.py CONNECTION_MODE=mock

# HTTP transports for hosts that need them
./.venv/bin/python RemoteMCP.py CONNECTION_MODE=mock \
  MCP_TRANSPORT=sse MCP_PORT=8899            # -> http://127.0.0.1:8899/sse
./.venv/bin/python RemoteMCP.py CONNECTION_MODE=mock \
  MCP_TRANSPORT=streamable-http MCP_PORT=8899 # -> http://127.0.0.1:8899/mcp
```

All options also work as env vars (`CONNECTION_MODE`,
`GAME_MODE_IP`, …). CLI `KEY=VALUE` wins. See `mcp.example.json`
for Claude Desktop configs.

Notes:

- Local HTTPS uses Lovense's self-signed cert → `verify=False` by
  default (same as the browser's first-use cert exception). Set
  `VERIFY_SSL=true` only if you installed the cert.
- `stdio` logs to **stderr** so stdout stays clean for the protocol.
- Server-mode token is never logged.
- Nothing is written to stdout except MCP protocol frames (all logging goes to stderr).

## Development

```bash
npm install              # dev dependencies (jsdom, jquery, express, playwright-core)
npm test                 # unit tests + JSDOM integration tests against fake SillyTavern
npm run test:e2e         # real headless Chrome + real SillyTavern server + mock OpenAI/Lovense E2E test
python3 -m pip install -r requirements.txt -r requirements-dev.txt
python3 -m pytest test   # RemoteMCP tests (mock mode, no network)
npm run callback-server  # optional: small Express server for Lovense callbacks
```

For repeatable headless end-to-end runs against your own configured LLM (`auto_connect`) without touching your real chats:

```bash
# Clones your settings, secrets, and characters into a temp --dataRoot on a fresh port (Mock Lovense by default):
node scripts/e2e-run.mjs --live --character "Lovense Operator" --message "Pls"
# Or via npm script:
npm run test:e2e:live -- --character "Lovense Operator" --message "Pls"

# Or attach headless Chrome directly to an already-running SillyTavern port:
node scripts/e2e-run.mjs --url http://127.0.0.1:8000 --character "Lovense Operator" --new-chat --message "Pls"
```

`manifest.json` and the `?v=` query strings (currently `23`) on the imports in `index.js` act as cache-busters. Bump them together when you ship a change, or browsers may keep serving old scripts.

## Security Note

Developer tokens used in Server Mode are stored in plain text within the extension settings. For enhanced privacy and security, we recommend using **Local PC/Mac Connect** mode.
