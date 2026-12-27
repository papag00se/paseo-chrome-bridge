// Named constants shared by the bridge. Environment variables are reserved for
// per-machine settings (BRIDGE_PORT, BRIDGE_TOKEN).

export const VERSION = "0.4.0";
export const DEFAULT_PORT = 8787;
export const HOST = "127.0.0.1";

// Commands without a session (raw curl callers) share one tab.
export const DEFAULT_SESSION = "shared";

// Google sees every search from the user's real browser, so all agents share one
// spacing window. Each Google search reserves the next slot at
// minimum + random(0, jitter) after its own start, like a person between searches.
export const GOOGLE_SEARCH_MIN_INTERVAL_MS = 25_000;
export const GOOGLE_SEARCH_JITTER_MS = 15_000;

// Clicks in one agent's tab are spaced like a person's: after each click the
// next one waits minimum + random(0, jitter). Callers that click sooner are told
// to wait, never queued, like Google searches.
export const CLICK_MIN_INTERVAL_MS = 1_200;
export const CLICK_JITTER_MS = 2_800;

export const EXTENSION_COMMAND_TIMEOUT_MS = 30_000;

// Every character is typed at a person's pace, with pauses and corrected typos,
// so commands that type need time in proportion to their text. This is the
// allowance per character, well above the average pace.
export const TYPING_MS_PER_CHAR_ALLOWANCE = 600;

export function typingAllowanceMs(text) {
  return typeof text === "string" ? Array.from(text).length * TYPING_MS_PER_CHAR_ALLOWANCE : 0;
}

// The extension's time limit for one command.
export function extensionCommandTimeoutMs(cmd, params = {}) {
  return EXTENSION_COMMAND_TIMEOUT_MS + (cmd === "type" || cmd === "fill" ? typingAllowanceMs(params.text) : 0);
}
export const EXTENSION_PING_INTERVAL_MS = 20_000;
export const MAX_BODY_BYTES = 5_000_000;

// An agent's /session connection drops whenever its MCP server process is
// restarted (host idle shutdowns, reconnects), not only when the agent ends.
// The agent's next MCP process reuses the same session id, so the tab is kept
// for this long after the last connection drops and is adopted on reconnect.
export const SESSION_RELEASE_GRACE_MS = 12 * 60 * 60 * 1000;
