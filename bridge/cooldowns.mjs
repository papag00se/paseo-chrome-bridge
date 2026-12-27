import {
  CLICK_JITTER_MS,
  CLICK_MIN_INTERVAL_MS,
  GOOGLE_SEARCH_JITTER_MS,
  GOOGLE_SEARCH_MIN_INTERVAL_MS,
} from "./constants.mjs";

// True when an /rpc call would load a Google results page: the high-level search
// on Google, or any navigation/fetch straight to a google.<tld>/search URL.
export function isGoogleSearch(method, params = {}) {
  if (method === "search") return (params.engine ?? "google") === "google";
  if (method !== "fetch" && method !== "navigate") return false;
  try {
    const url = new URL(params.url);
    return /(^|\.)google\.[a-z.]+$/i.test(url.hostname) && url.pathname.startsWith("/search");
  } catch {
    return false;
  }
}

// Commands that press a mouse button in the page.
export function isClick(method) {
  return method === "click" || method === "upload" || method === "openResult";
}

// A spacing window. waitMs() reports how long a caller must still wait;
// reserve() starts the next window, minimum + random(0, jitter) from now.
// Nothing here sleeps, so a rate-limited caller gets an immediate answer.
export function createCooldown({ minIntervalMs, jitterMs, now = Date.now, random = Math.random }) {
  let nextAllowedAt = 0;
  return {
    waitMs: () => Math.max(0, nextAllowedAt - now()),
    reserve() {
      nextAllowedAt = now() + minIntervalMs + Math.floor(random() * jitterMs);
    },
    // Check and reserve in one step: the window counts from the call's start.
    acquire() {
      const wait = this.waitMs();
      if (wait) return { ok: false, retryAfterMs: wait };
      this.reserve();
      return { ok: true };
    },
  };
}

// One shared window for Google searches from every agent: Google sees them all
// coming from the user's one browser.
export function createGoogleCooldown(options = {}) {
  return createCooldown({ minIntervalMs: GOOGLE_SEARCH_MIN_INTERVAL_MS, jitterMs: GOOGLE_SEARCH_JITTER_MS, ...options });
}

// One window per agent tab, counted from the end of its last click.
export function createClickCooldown(options = {}) {
  return createCooldown({ minIntervalMs: CLICK_MIN_INTERVAL_MS, jitterMs: CLICK_JITTER_MS, ...options });
}
