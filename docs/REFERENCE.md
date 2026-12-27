# chrome-bridge

Let a Paseo agent drive **your real, logged-in Chrome** — the same model as the
Claude/Codex browser extensions. A companion Chrome extension runs *inside* your
existing browser and executes commands sent over a **localhost bridge**. Because
it is your actual browser instance, you get your real profile, cookies, logins,
Chrome user-agent, canvas/WebGL/font fingerprint, and IP — with **no separate
browser launch, no `--remote-debugging-port` relaunch, and no profile lock
conflict**. Keep browsing normally while it works.

> Nothing in this repo contains secrets or personal data. The bridge binds to
> `127.0.0.1` only. An optional `BRIDGE_TOKEN` restricts access to callers that
> know the token.

## Architecture

```
Paseo agent ──HTTP POST /rpc──▶ bridge (Node, 127.0.0.1:8787)
                                   │  ws://127.0.0.1:8787/ext
                                   ▼
                        Chrome extension (MV3, in YOUR Chrome)
                                   │  chrome.debugger (CDP, trusted input)
                                   ▼
                        one background tab per agent
```

- **`bridge/`** — Node server. Agent-facing HTTP (`/health`, `/rpc`) and
  extension-facing WebSocket (`/ext`). Also implements the high-level `search`
  command, Google search spacing and per-agent click spacing.
- **`extension/`** — MV3 extension. Connects out to the bridge and executes
  commands via the Chrome DevTools Protocol so keystrokes/clicks are *trusted*,
  with human-like pointer movement and typing (see [Human-like input](#human-like-input)).
- **`plugin/`** — Optional Paseo plugin: auto-starts/monitors the bridge and
  shows a status panel (bridge running? extension connected? which UA?).
- **`mcp/`** — Stdio MCP server that presents the bridge to agents as
  **`web_search`** and **`web_fetch`** tools, so agents reach for it without
  prompting.

## Setup

### 1. Local setup

The installer uses the checkout's actual path and the current Node executable,
installs dependencies, generates a systemd user service, and merges the Pi/Paseo
MCP registration into the existing global MCP config without replacing other
servers:

```bash
./install-local.sh
```

It writes only machine-local files under `~/.config`; no credentials are copied
into the repository. To run the bridge manually instead:

```bash
cd bridge
npm install
node server.mjs           # or: BRIDGE_PORT=8787 node server.mjs
```

(If you install the Paseo plugin, it can also start the bridge.)

### 2. Chrome extension (one time)
1. Open `chrome://extensions` and enable **Developer mode**.
2. **Load unpacked** → select this repo's `extension/` folder.
3. Keep a normal tab focused. Chrome itself (not this extension) shows a *"…started
   debugging this browser"* bar whenever an extension attaches `chrome.debugger`, and the
   bar pushes the page down, which throws off click coordinates. Launch Chrome with
   `--silent-debugger-extension-api` (one line in `~/.config/chrome-flags.conf` on Linux)
   to suppress it. Chrome reads the flag only at launch, so restart Chrome once. The bridge checks the actual Chrome process behind each extension connection before sending browser commands; if it cannot verify the flag, it refuses the command. This check currently requires Linux, `ss`, and an inspectable local Chrome network process. Other launchers that bypass the packaged `google-chrome-stable` wrapper must supply the flag themselves.

### 3. Keep the bridge running (pick one)

**A. systemd user service (recommended — zero babysitting).** Auto-starts on
login, auto-restarts on crash, and survives Paseo restarts. `./install-local.sh`
generates and enables the unit using the checkout's actual path. See
`chrome-bridge.service.example` for the sanitized template.

```bash
systemctl --user status chrome-bridge.service
# optional: run even before you log in
# loginctl enable-linger "$USER"
```

**B. Paseo plugin (status panel).** For Paseo 0.14.x:

```bash
cd ~/Work/chrome-bridge/plugin
npm ci --legacy-peer-deps
paseo plugin install "$PWD"
```

Open the plugin panel in Paseo to start and monitor the bridge. Its launcher expects the checkout at `~/Work/chrome-bridge`; the repository is named `paseo-chrome-bridge` on GitHub. The plugin probes the port before starting the bridge, so it can coexist with the systemd service.

## Driving it from the agent

### Option A: MCP tools (`web_search` / `web_fetch`) — recommended

Agents already understand these tool names, so no prompting is needed. One-time
setup:

```bash
cd mcp && npm install
```

Register the server with your agent(s):

```bash
# Claude Code (all projects)
claude mcp add --scope user web -- node /absolute/path/to/chrome-bridge/mcp/server.mjs

# Codex (~/.codex/config.toml)
# [mcp_servers.web]
# command = "node"
# args = ["/absolute/path/to/chrome-bridge/mcp/server.mjs"]
```

Pi/Paseo (`~/.config/mcp/mcp.json`) — `directTools` + `toolPrefix: "none"`
register the tools top-level under their exact names instead of behind the `mcp`
gateway. Use this global path because Paseo supplies its own temporary
`--mcp-config`; Pi merges the global config alongside it:

```json
{
  "mcpServers": {
    "web": {
      "command": "node",
      "args": ["/absolute/path/to/chrome-bridge/mcp/server.mjs"],
      "directTools": true,
      "toolPrefix": "none"
    }
  }
}
```

`./install-local.sh` creates or merges this entry automatically using the
checkout's actual path. Restart the agent session (or `/reload` in Pi) after
editing MCP config—servers are read at session start.

**Pi with pi-web:** Install the public web tools with `pi install npm:@boti-ormandi/pi-web`. To keep the Chrome route available without taking those names, add a `web` entry in `~/.pi/agent/mcp.json` with the same `command` and `args` as above, appending `"--pi-web-companion"` to `args`. The Pi adapter merges it with the shared entry; other clients keep their existing names. In this mode `web_search` and `web_fetch` are public pi-web tools. `chrome_search` and `chrome_fetch` use the real Chrome session, and `web_snapshot` and other interaction tools keep their names. Send private URLs directly to `chrome_fetch`, not to pi-web. Reload Pi after making the change.

The MCP server honors `BRIDGE_PORT` / `BRIDGE_TOKEN` environment variables if
you changed the defaults. `web_search` maps to the bridge `search` method;
`web_fetch` maps to the bridge's atomic `fetch` method (navigate plus rendered
text/link extraction from your logged-in Chrome).

### Uploading files

`web_upload` accepts a visible upload control selector from `web_snapshot` and one absolute local file path. The MCP server resolves the path and requires a regular file; the extension intercepts the chooser from a trusted click in the agent's own tab and supplies that file to Chrome. This may send the file to the site immediately: use only an explicitly authorized file and destination, and never upload secrets. A successful selection does not prove the site received or saved the file. Inspect the resulting page and verify the upload before retrying, especially after an error or timeout. Directory choosers, iframe controls and the File System Access API are not supported. Reload the extension after updating it and reconnect the MCP server to discover the tool.

### Option B: raw HTTP

The agent just makes localhost HTTP calls (e.g. via `bash`/`curl`):

```bash
# is everything connected?
curl -s http://127.0.0.1:8787/health

# search as you, with human pacing
curl -s -X POST http://127.0.0.1:8787/rpc \
  -H 'content-type: application/json' \
  -d '{"method":"search","params":{"query":"best ramen portland","engine":"google"}}'
```

### RPC methods (`POST /rpc  {method, params, session?}`)

`session` names the caller's tab. Calls without it share one tab (`shared`).

| method       | params                                                                 | does |
|--------------|------------------------------------------------------------------------|------|
| `search`     | `query`, `engine` (`google`\|`bing`\|`duckduckgo`), `limit?`, `thinkMinMs?`, `thinkMaxMs?` | navigate → human-type → Enter → parsed `results` |
| `fetch`      | `url`, `waitMs?`, `maxChars?`                                          | atomic navigate + snapshot |
| `navigate`   | `url`, `waitMs?`                                                        | go to URL in the session's tab |
| `type`       | `selector`, `text`, `clearFirst?`                                       | focus + trusted key presses at a person's pace |
| `key`        | `key`, `modifiers?` (`Alt`, `Control`, `Meta`, `Shift`), `repeat?` (1–100) | trusted navigation/editing key or ASCII letter/digit |
| `fill`       | `selector`, `text`                                                      | replace an editable field, typed like `type` |
| `select`     | `selector`, exactly one of `label`, `value`, `index` (zero-based)          | commit and verify a native single-select choice |
| `focus`      | —                                                                      | reveal this session's existing tab/window without navigation |
| `click`      | `selector`, `button?`, `clickCount?` (1–3)                                  | move the pointer along a curve to a random spot in the control and click; never coordinates; spaced per session (HTTP 429) |
| `upload`     | `selector`, `path` (one absolute local file path)                           | click a visible control (spaced like `click`), intercept its file chooser and select the file |
| `scroll`     | `selector?`, `deltaX?`, `deltaY?` (pixels, ±10,000)                         | trusted wheel input on the page or nested list |
| `waitText`   | `text`, `timeoutMs?`                                                    | wait until page contains text |
| `snapshot`   | `maxChars?`                                                            | `{title, url, text, links[]}` |
| `results`    | `limit?`                                                              | Google-aware `{query, count, results:[{rank,title,url,snippet}]}` |
| `openResult` | `n` (1-based), `maxChars?`                                             | human-paced trusted click into the Nth result → `{opened, target, page}`; spaced like `click` |
| `screenshot` | —                                                                      | `{dataUrl}` PNG |
| `eval`       | `expression`                                                          | evaluate JS, return value |

Search pauses to "read" for `thinkMinMs=500` to `thinkMaxMs=1500` (tunable per call). Typing, pointer and wheel pacing are fixed; see [Human-like input](#human-like-input).

## Human-like input

Every mouse, wheel and keyboard action is paced like a person. The constants live at the top of the human-like input section of `extension/background.js`; the click spacing lives in `bridge/constants.mjs`.

- **Pointer paths.** Following [ghost-cursor](https://github.com/Xetera/ghost-cursor), the pointer moves along a cubic Bézier curve from where it last was in that tab to the target. Both control points sit on one side of the straight line, up to 15–50% of the distance (capped at 200 px) away from it. Fitts's law sets the duration, so far or small targets take longer (about 0.4–1 s across a page). Moves over 300 px overshoot about a third of the time and then correct with a short, nearly straight move. The first move in a tab starts from a random spot.
- **Uneven speed.** Within one move, speed follows a skewed minimum-jerk profile (quick start, longer slow arrival), multiplied by a speed factor that wanders from step to step. Some steps hesitate for 40–160 ms, event spacing varies around one frame, and each point carries sub-pixel tremor except the landing point.
- **Click placement.** Clicks take only a selector; coordinates are rejected. The landing spot is random inside the control: a normal distribution around the center of one of its boxes (a wrapped link has several), kept off the outer 12% (at most 8 px) of each edge. Only a spot where the page reports the control itself on top is used. The control is scrolled into view only when less than half of it is showing. If it moves out from under the pointer (layout shift, hover menu), the bridge aims again, up to three times. The button is pressed after a 60–220 ms settle and held 40–170 ms; double and triple clicks are separate presses with rising click counts.
- **Click spacing.** After each click, upload or result click, the bridge reserves the next one for that agent's tab 1.2 s plus a random 0–2.8 s later. A click that comes sooner is not sent: the bridge answers HTTP 429 with `reason: "clicks"`, `retryAfterMs` and `Retry-After`, and the MCP tool tells the agent the clicks are coming in too fast and how many seconds to wait. Other agents' tabs are not affected.
- **Scrolling.** `scroll` moves the pointer onto the target (or near the middle of the page) and turns the wheel in 100 px notches, in bursts of 3–7 notches with a pause between bursts.
- **Typing.** Each character is a real key press on a US layout, with Shift pressed around capitals and symbols; characters no key types (emoji, accents, line breaks, tabs) arrive as one insertion each, as from an input method. The time between presses is log-normal around 115 ms, scaled by a per-command speed of 0.8–1.25×, with extra time when starting a word, after punctuation, and an occasional 0.3–1.1 s pause. About 2.5% of letters and digits get a slip (a neighboring key, sometimes noticed one or two keys later; swapped letters; a doubled letter), fixed with Backspace and retyped. The bridge checks that Backspace restored the field exactly and fails with `typo_correction_not_applied` otherwise. No slips are made where the field fills in suggested text after the caret (`aria-autocomplete` inline/both) or where a slip could reach the field's `maxlength`. `fill` types the same way, so long text takes minutes.
- **Keys.** `key` holds the modifier keys around the key, keeps each key down 35–170 ms, and spaces repetitions 70–190 ms apart. `select` holds the arrow key down (with auto-repeat) to travel more than five options.
- **Time limits.** `type` and `fill` get 600 ms per character on top of the usual 30 s, in both the bridge and the MCP server. During long calls the MCP server sends progress notifications every 15 s, so hosts that time out quiet calls (Pi's MCP adapter) keep waiting. Hosts with a fixed tool timeout (Codex's `tool_timeout_sec`) must allow for long fills.

## Profile forms and editor controls

The MCP surface includes `web_fill`, `web_select`, `web_scroll`, and `web_focus` in addition to search, fetch, snapshot, click, type, key, wait, and screenshot. Examples:

```json
{"name":"web_select","arguments":{"selector":"#start-month","label":"February"}}
{"name":"web_select","arguments":{"selector":"#start-year","value":"2022"}}
{"name":"web_key","arguments":{"key":"ArrowDown","repeat":2}}
{"name":"web_key","arguments":{"key":"Tab","modifiers":["Shift"]}}
{"name":"web_key","arguments":{"key":"a","modifiers":["Control"]}}
{"name":"web_fill","arguments":{"selector":"#work-history","text":"Detailed work history..."}}
{"name":"web_click","arguments":{"selector":"#rating-4","clickCount":2}}
{"name":"web_scroll","arguments":{"selector":"#options-list","deltaY":400}}
{"name":"web_focus","arguments":{}}
```

- Supported named keys: Enter, Tab, Escape, Backspace, Delete, ArrowLeft, ArrowUp, ArrowRight, ArrowDown, Home, End, PageUp, PageDown, Space. ASCII letters and digits are also supported. Modifiers describe shortcuts; literal letters use the casing provided in `key`.
- `web_select` addresses native single selects, including placeholder and disabled options. It rejects ambiguous labels/values, disabled options/controls, multiple selects, and listboxes (`size > 1`). The native popup is opened with Alt+ArrowDown, navigated before committing with Enter, and the resulting selected index is verified. This emits one trusted change, not a series of intermediate autosaves. Custom comboboxes still use click/type/key. Do not click native `<option>` elements: their layout rectangles are not clickable page coordinates.
- `web_fill` replaces up to 20,000 characters in an input, textarea, or contenteditable by typing like a person, without a clipboard; `web_type` is limited to 1,000 characters. Both are paced as described in [Human-like input](#human-like-input). The search workflow independently uses paced per-character input and its Google cooldown. Both replacement paths select only the target editor and check that clearing took effect. If deletion is canceled and text is nonempty, a trusted first-character key event attempts to initialize the editor; the bridge proceeds only if that replaced the entire value. It checks the rendered final value, comparing normalized whitespace for contenteditable; this cannot verify the site's internal state, and rich-text formatting and the resulting behavior must be checked separately. If the site rejects clearing or input, an error is returned, but the field may already have changed or autosaved. An empty replacement cannot initialize an editor this way and may fail if the site retains an editable placeholder. Initialization uses a key event for the first character, then the remainder is typed. Neither path is a clipboard paste or carries rich HTML. Password fields, non-editable fields, and replacements exceeding a field's maxlength are rejected before mutation. Typing or filling a select is an error, never a fake success.
- `web_snapshot` adds `checked` for checkboxes/radios and ARIA check controls. Native selects expose `multiple` and up to 500 `options` with `index`, `label`, `selected`, `disabled`, plus `optionsTruncated`. Option values and ordinary field values are deliberately omitted. ARIA options/checkboxes/radios/menu items and keyboard-focusable controls are discoverable.
- `web_click` takes only a selector. It rejects native options, zero-size/hidden, disabled, and obscured controls before any mouse input. Clicks support left/right/middle buttons and click counts 1–3. The tool never substitutes a DOM click.
- `web_scroll` sends wheel input near the middle of the page or at a random spot inside a visible selector, enabling nested menus and dialog scrolling without desktop control. Positive deltas scroll down/right; inspect afterward because wheel input does not guarantee an element can scroll.
- `web_focus` is the only explicit foreground operation. Routine commands remain on the agent's own background target. Use it when the user needs to see or take over the page. A successful response confirms Chrome accepted the tab/window activation requests, not that the desktop compositor gave the window keyboard focus.
- A JavaScript dialog (alert, confirm, `beforeunload` "Leave site?") that opens during a command, or is already open when one starts, fails that command immediately with `BLOCKED_BY_DIALOG`: the dialog's ID, type, page URL and (untrusted) message, plus the explicit `web_dialog_handle` decision to make. The extension raises it as `dialog_blocking {json}`; the MCP layer formats it. Only dialogs the extension observed are reported this way; anything else still times out as described next.
- When navigation or another browser call times out, call `web_dialog_status` before retrying or making another ordinary call. A JavaScript dialog may be blocking the tab, and the timed-out action might already have succeeded. The status reports an observed dialog's unique ID, type, message and URL; message and URL are untrusted page data. `web_dialog_handle` requires that ID and an explicit `accept` or `cancel`; a stale ID is rejected. For `beforeunload`, cancel stays on the page and preserves unsaved work; accept continues the interrupted navigation only when leaving is authorized and work is known saved. No dialog is automatically accepted or dismissed. These two calls bypass the ordinary per-session queue, so they can resolve a dialog while a navigation is waiting; other calls remain ordered. Dialogs opened before attachment, or lost after an extension restart/detach, cannot be inferred from an empty status. If the tab remains blocked or state is uncertain, ask the user; do not blindly retry. MCP timeout errors also surface this guidance.
- `web_key` Ctrl/Cmd+V dispatches Chrome's native paste command, but an acknowledged key event does not prove the destination received clipboard data. On December 3, 2026, a LinkedIn commentary paste through the bridge was empty even though the same system clipboard content pasted using a native desktop Ctrl+V. Desktop focus was not controlled in that comparison, so the cause is not yet established. Verify the destination before sending or repeating a paste; coordinate any native desktop input with the user. Headless Chromium and isolated headed X11 tests passed and do not reproduce the observed Wayland/LinkedIn failure.

### Activating an update

Reload the unpacked extension from `chrome://extensions`, then refresh/reconnect the agent's MCP server so it discovers the new tools and keyboard schema. Changes to `bridge/server.mjs` also require restarting the shared bridge; coordinate first because that affects other agents. A Chrome or Paseo daemon restart is unnecessary. Existing MCP server processes have already imported their tool definitions and do not hot-reload source edits. Save open forms and coordinate before reloading: Chrome clears `chrome.storage.session` on extension reload, so the bridge can lose its session-to-tab mapping even if the tabs themselves remain open. Ending an agent can also release its tab.

## Configuration

| Setting        | Where | Default |
|----------------|-------|---------|
| Bridge port    | `BRIDGE_PORT` env (server) + `BRIDGE_PORT` in `extension/background.js` | `8787` |
| Shared token   | `BRIDGE_TOKEN` env (server) + `BRIDGE_TOKEN` in `extension/background.js` | none |

If you set a token on the server, set the same value in `background.js` and
send `Authorization: Bearer <token>` on `/rpc` calls.

## Agents, tabs and Google pacing

- **One tab per agent.** The MCP server runs once per agent and tags every call
  with its own session id. The extension keeps a separate background tab for
  each session, so two agents never type into the same page. The session to tab
  map is kept in `chrome.storage.session`, so a sleeping service worker does not
  lose track of tabs.
- **In order within an agent, side by side across agents.** The bridge runs one
  session's ordinary commands strictly in order; dialog status and handling
  bypass the queue to unblock an interrupted command. Different sessions do not wait for each
  other. If a caller disconnects while its command is still queued, the command
  is dropped, never executed. The MCP server also runs tool calls one at a time,
  in the order they arrive, because calls made together could otherwise reach the
  bridge swapped; a call cancelled while waiting never runs.
- **Tabs survive MCP restarts and close after the agent ends.** The MCP server
  holds `GET /session?id=…` open for its whole life. The id comes from the agent
  (`PASEO_AGENT_ID`, then `PI_SESSION_ID` or `CLAUDE_SESSION_ID`; a random id only as
  a fallback), so when a host restarts the MCP process (for example an idle
  shutdown) the new process adopts the same tab. When the last connection
  drops, the bridge keeps the tab for `SESSION_RELEASE_GRACE_MS` (12 h) and
  closes it only if no process for that agent reconnects. When the extension
  reconnects, the bridge sends the list of live and draining sessions and the
  extension closes every other agent tab.
- **Google searches share one cooldown.** All agents search through the same
  real browser, so simultaneous searches would look automated. Every call that
  loads a Google results page (`search` on Google, or `fetch`/`navigate` to
  `google.<tld>/search`) reserves the next slot 25–40 s after its own start. A
  call inside that window is not run. It gets HTTP 429 with `Retry-After`
  (seconds) and `{"ok": false, "error": "RATE_LIMITED", "retryAfterMs": …}`.
  The MCP tool turns that into "RATE_LIMITED — retry in N seconds … call this
  same tool again", so agents wait and retry instead of giving up. The spacing
  values live in `bridge/constants.mjs`.

## Notes & limits

- **Chrome must be running.** The extension lives inside Chrome, so nothing can
  drive (or launch) the browser while it is closed — same as the Claude/Codex
  extensions.
- Agent tabs are **background tabs** in a "Paseo" tab group, created on
  demand. They never hijack the tab you are viewing, and never touch app/PWA
  windows (e.g. Discord installed as a Chrome web app). Use the explicit `focus` command to bring the agent's tab to the front; ordinary commands ignore a `focus` parameter.
- `chrome.debugger` shows a persistent info bar while attached. Harmless.
- A hidden tab does not draw on its own, and until it draws, Chrome holds back input already sent to it and `Page.captureScreenshot` can hang until the bridge times out. This is most reliable when the Chrome window is also off screen. Input commands and `screenshot` therefore run a minimal screencast, which keeps the tab drawing without showing or raising it, and input commands wait for a redraw before reporting success. The screencast's own frames can be out of date and are not used.
- A mouse press on the tab a window is showing makes Chrome ask the desktop to raise that window (`xdg_activation_v1.activate` on Wayland). Compositors that obey, such as Hyprland with `focus_on_activate`, then move the keyboard into the agent's page while the user is typing elsewhere. Before `click`, `upload` and opening a search result, if the agent tab is showing in a window the user is not using, the bridge puts a temporary blank tab in front, so the agent tab briefly flickers out of view.
- Chromium drops the debugger when another extension embeds a `chrome-extension://` frame (for example Bitwarden's autofill popup on field focus). While attached, the bridge removes such frames from the agent-owned HTTP(S) tab, including shadow roots, and stops doing so when it detaches, so the popup works again when you use the tab yourself. A popup that opens mid-command can still cut that command off: `fill`, `type` with `clearFirst`, `snapshot`, `screenshot` and `waitText` are repeated up to twice, since a password manager can open more than one; clicks, key presses, uploads and selects are never repeated. One of those is reported as done when the popup only interrupted the cleanup afterwards, and returns the error when it cut off the input itself, so inspect the page before retrying. Frames inside embedded documents are not covered.
- MV3 service workers sleep when idle; the extension reconnects automatically
  and a `chrome.alarms` keep-alive plus bridge pings keep the socket live.
- CDP `Emulation.setFocusEmulationEnabled` prepares the agent's tab before
  commands, including cached debugger attachments. This does not activate a tab
  or focus a desktop window. Failure is returned before input is dispatched;
  there is no synthetic DOM-click fallback. Reload the unpacked extension after
  changing its source (`chrome://extensions` → Chrome Bridge → Reload).
- Typing uses CDP `Input.dispatchKeyEvent` key presses per character (trusted keydown, input and keyup events), and `Input.insertText` only for characters no key types. A replacement may use a first-character key event to initialize an editor that canceled deletion.
- Regression tests execute the actual extension handlers against isolated
  Chromium CDP targets, checking trusted clicks, typing, keys, target isolation,
  canceled clearing and placeholder initialization, rejected input, and failure
  before input when focus preparation is unavailable. Live editor behavior still
  needs verification after reloading the extension.
- Be a good citizen: this is for automating *your own* activity at a human pace,
  not for scraping or evading rate limits.

## License

MIT
