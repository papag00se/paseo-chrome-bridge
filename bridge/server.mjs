#!/usr/bin/env node
// chrome-bridge: localhost bridge between agents and a companion Chrome
// extension. Agents POST commands over HTTP; the extension connects over
// WebSocket and executes them inside YOUR real, logged-in Chrome.
//
// Every agent gets its own tab. An agent names itself with a session id on each
// /rpc call and holds GET /session open while it lives; when that connection
// drops (the agent exited for any reason), its tab is closed. Ordinary commands
// within one session run in order; dialog controls bypass that queue. Different sessions run independently, except that
// Google searches from all sessions share one spacing window, and each session's
// clicks are spaced like a person's (both answer HTTP 429 with the wait).
//
// Nothing here is secret. Bind is 127.0.0.1 only. Optional shared token via
// BRIDGE_TOKEN keeps other local users from driving your browser.

import http from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import {
  DEFAULT_PORT,
  DEFAULT_SESSION,
  EXTENSION_PING_INTERVAL_MS,
  HOST,
  MAX_BODY_BYTES,
  SESSION_RELEASE_GRACE_MS,
  VERSION,
  extensionCommandTimeoutMs,
} from "./constants.mjs";
import { createClickCooldown, createGoogleCooldown, isClick, isGoogleSearch } from "./cooldowns.mjs";
import { fetchPage } from "./page-fetch.mjs";
import { requireSilentChrome } from "./chrome-safety.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => Math.floor(min + Math.random() * Math.max(0, max - min));

class RateLimited extends Error {
  constructor(retryAfterMs, reason) {
    super("RATE_LIMITED");
    this.retryAfterMs = retryAfterMs;
    this.reason = reason;
  }
}

const SEARCH_ENGINES = {
  google: { url: "https://www.google.com/", box: "textarea[name=q], input[name=q]" },
  bing: { url: "https://www.bing.com/", box: "textarea[name=q], input[name=q]" },
  duckduckgo: { url: "https://duckduckgo.com/", box: "input[name=q]" },
};

// High-level "search": navigate, type like a human, submit, read results.
async function doSearch(send, params) {
  const {
    query,
    engine = "google",
    thinkMinMs = 500,
    thinkMaxMs = 1500,
    limit = 10,
  } = params || {};
  if (!query || typeof query !== "string") throw new Error("query_required");
  const e = SEARCH_ENGINES[engine] || SEARCH_ENGINES.google;

  await send("navigate", { url: e.url, waitMs: 15000 });
  await sleep(jitter(thinkMinMs, thinkMaxMs));
  await send("type", { selector: e.box, text: query, clearFirst: true });
  await sleep(jitter(200, 700));
  await send("key", { key: "Enter" });
  await send("waitText", { text: "", timeoutMs: 8000 }).catch(() => {});
  await sleep(jitter(thinkMinMs, thinkMaxMs));
  const parsed = await send("results", { limit });
  return { engine, query, ...parsed };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > MAX_BODY_BYTES) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function json(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function sessionName(value) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : DEFAULT_SESSION;
}

export function createBridge({
  token = "",
  releaseGraceMs = SESSION_RELEASE_GRACE_MS,
  cooldown = createGoogleCooldown(),
  clickCooldown = createClickCooldown,
  verifyChrome = requireSilentChrome,
  log = (...a) => console.log(new Date().toISOString(), ...a),
} = {}) {
  // ---- extension connection ------------------------------------------------
  let extSocket = null;
  let extInfo = null;
  const extensions = new Map(); // socket -> profile information
  const selectedProfiles = new Map(); // agent session -> profile email
  const sessionSockets = new Map(); // legacy unnamed profiles stay bound to their socket
  let seq = 0;
  const pending = new Map(); // id -> { resolve, reject, timer }

  // Two browser processes can share one profile directory (e.g. a windowless background Chrome
  // plus the one with windows), so the same account email registers twice. Treat that as one
  // profile and use the most recently connected socket (Map keeps insertion order).
  function profileMatches(profile) {
    const all = [...extensions].filter(([socket, info]) => socket.readyState === socket.OPEN && info?.profile === profile);
    return all.reverse(); // newest first
  }

  // A windowless duplicate browser answers "No current window"; fall through to the next one.
  async function sendToExtension(cmd, params, session, timeoutMs = extensionCommandTimeoutMs(cmd, params)) {
    const profile = selectedProfiles.get(session);
    const candidates = profile ? profileMatches(profile) : [null];
    let lastErr;
    for (const candidate of candidates) {
      try { return await sendToSocket(candidate && candidate[0], cmd, params, session, timeoutMs); }
      catch (err) {
        lastErr = err;
        if (!/No current window/.test(String(err && err.message))) throw err;
      }
    }
    throw lastErr || new Error("profile_not_connected");
  }

  function sendToSocket(forced, cmd, params, session, timeoutMs) {
    return new Promise((resolve, reject) => {
      const profile = selectedProfiles.get(session);
      if (profile && !forced) return reject(new Error("profile_not_connected"));
      const socket = profile ? forced : (sessionSockets.get(session) || extSocket);
      if (!socket || socket.readyState !== socket.OPEN) {
        return reject(new Error("extension_not_connected"));
      }
      try { verifyChrome(socket); }
      catch (error) { return reject(error); }
      if (session && !profile) {
        const name = extensions.get(socket)?.profile;
        if (name) selectedProfiles.set(session, name);
        else sessionSockets.set(session, socket);
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("extension_timeout"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, socket });
      // Only the dedicated focus command may activate a tab/window. Older
      // extensions interpreted this parameter on every ordinary command.
      const safeParams = { ...params };
      delete safeParams.focus;
      socket.send(JSON.stringify({ id, cmd, params: safeParams, session }));
    });
  }

  // ---- sessions ----------------------------------------------------------------
  // Ordinary commands for one session run in order (one agent, one tab).
  // Tasks whose caller disconnected while waiting are skipped, never executed:
  // an abandoned command must not type into the tab a minute later.
  const chains = new Map(); // session -> promise tail
  const live = new Map(); // session -> open /session connections
  const draining = new Map(); // session -> pending release timer (tab kept for reconnect)
  const clickCooldowns = new Map(); // session -> spacing between its clicks

  function inSession(session, task, isAbandoned = () => false) {
    const result = (chains.get(session) || Promise.resolve()).then(() => {
      if (isAbandoned()) {
        log(`skipping queued command for ${session}: caller disconnected`);
        throw new Error("CALLER_GONE");
      }
      return task();
    });
    const tail = result.catch(() => {});
    chains.set(session, tail);
    tail.then(() => {
      if (chains.get(session) === tail) chains.delete(session);
    });
    return result;
  }

  function release(session) {
    log(`releasing tab for session ${session}`);
    inSession(session, () => {
      for (const socket of extensions.keys()) {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ id: ++seq, cmd: "release", params: {}, session }));
      }
      selectedProfiles.delete(session);
      sessionSockets.delete(session);
      clickCooldowns.delete(session);
    }).catch(() => {});
  }

  // After a bridge restart no agent has reconnected yet, so pruning right away
  // would close every agent tab. Defer the first prune until agents have had the
  // release grace period to reconnect.
  const startedAt = Date.now();
  let deferredRetain = null;
  function retainWhenSafe() {
    const wait = startedAt + releaseGraceMs - Date.now();
    if (wait <= 0) return retainLiveSessions();
    if (deferredRetain) return;
    deferredRetain = setTimeout(() => {
      deferredRetain = null;
      retainLiveSessions();
    }, wait);
    deferredRetain.unref();
  }

  function retainLiveSessions() {
    const sessions = [DEFAULT_SESSION, ...live.keys(), ...draining.keys()];
    for (const socket of extensions.keys()) {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ id: ++seq, cmd: "retain", params: { sessions }, session: null }));
    }
  }

  function run(method, params, session) {
    if (method === "profiles") return { profiles: [...new Set([...extensions].filter(([socket]) => socket.readyState === socket.OPEN).map(([, info]) => info?.profile || null))], selected: selectedProfiles.get(session) || null };
    if (method === "selectProfile") {
      const profile = params.profile;
      if (typeof profile !== "string" || !profile.trim()) throw new Error("profile_required");
      if (!profileMatches(profile).length) throw new Error("profile_not_connected");
      selectedProfiles.set(session, profile);
      sessionSockets.delete(session);
      return { selected: profile };
    }
    if (isGoogleSearch(method, params)) {
      const slot = cooldown.acquire();
      if (!slot.ok) throw new RateLimited(slot.retryAfterMs, "google_search");
    }
    const send = (cmd, p) => sendToExtension(cmd, p, session);
    if (method === "search") return doSearch(send, params);
    if (method === "fetch") return fetchPage(params, send);
    if (isClick(method)) return click(method, params, session, send);
    return send(method, params);
  }

  // The next click waits from the end of this one, which itself takes a moment
  // of pointer movement. A failed attempt counts too: the pointer still moved.
  async function click(method, params, session, send) {
    if (!clickCooldowns.has(session)) clickCooldowns.set(session, clickCooldown());
    const spacing = clickCooldowns.get(session);
    const wait = spacing.waitMs();
    if (wait) throw new RateLimited(wait, "clicks");
    try {
      return await send(method, params);
    } finally {
      spacing.reserve();
    }
  }

  // ---- HTTP control server (agent-facing) ------------------------------------
  const server = http.createServer(async (req, res) => {
    try {
      if (token && req.headers["authorization"] !== `Bearer ${token}`) {
        return json(res, 401, { ok: false, error: "unauthorized" });
      }
      const url = new URL(req.url, "http://localhost");

      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, {
          ok: true,
          version: VERSION,
          extensionConnected: !!(extSocket && extSocket.readyState === extSocket.OPEN),
          extension: extInfo,
          liveSessions: live.size,
        });
      }

      // Held open by the agent's MCP process. When the last connection drops the
      // tab is kept for releaseGraceMs so a restarted process for the same agent
      // (same session id) adopts it; only then is the tab closed.
      if (req.method === "GET" && url.pathname === "/session") {
        const session = sessionName(url.searchParams.get("id"));
        if (session === DEFAULT_SESSION) return json(res, 400, { ok: false, error: "session_id_required" });
        clearTimeout(draining.get(session));
        draining.delete(session);
        live.set(session, (live.get(session) || 0) + 1);
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
        res.write("open\n");
        req.on("close", () => {
          const left = (live.get(session) || 1) - 1;
          if (left > 0) return live.set(session, left);
          live.delete(session);
          const timer = setTimeout(() => {
            draining.delete(session);
            release(session);
          }, releaseGraceMs);
          timer.unref();
          draining.set(session, timer);
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/rpc") {
        let msg;
        try {
          msg = JSON.parse((await readBody(req)) || "{}");
        } catch {
          return json(res, 400, { ok: false, error: "invalid_json" });
        }
        const { method, params } = msg || {};
        if (!method) return json(res, 400, { ok: false, error: "method_required" });
        const session = sessionName(msg.session);
        let callerGone = false;
        res.on("close", () => {
          if (!res.writableEnded) callerGone = true;
        });
        try {
          // Dialog controls must reach the extension while a navigation in this
          // session is waiting for that very dialog; all other calls stay ordered.
          const result = ['dialog_status', 'dialog_handle'].includes(method)
            ? await run(method, params || {}, session)
            : await inSession(session, () => run(method, params || {}, session), () => callerGone);
          if (!callerGone) json(res, 200, { ok: true, result });
        } catch (err) {
          if (callerGone) return;
          if (err instanceof RateLimited) {
            const seconds = Math.ceil(err.retryAfterMs / 1000);
            return json(
              res,
              429,
              {
                ok: false,
                error: "RATE_LIMITED",
                reason: err.reason,
                retryAfterMs: err.retryAfterMs,
                message: err.reason === "clicks"
                  ? `Clicks are coming in faster than a person clicks. Retry after ${seconds}s.`
                  : `Google searches from all agents are spaced out. Retry after ${seconds}s.`,
              },
              { "retry-after": String(seconds) },
            );
          }
          json(res, 200, { ok: false, error: String(err && err.message ? err.message : err) });
        }
        return;
      }

      return json(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      return json(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
    }
  });

  // ---- WebSocket server (extension-facing) -----------------------------------
  const wss = new WebSocketServer({ server, path: "/ext" });

  wss.on("connection", (ws, req) => {
    const ra = req.socket.remoteAddress || "";
    if (!ra.includes("127.0.0.1") && ra !== "::1" && !ra.includes("::ffff:127.0.0.1")) {
      ws.close();
      return;
    }
    if (token && new URL(req.url, "http://localhost").searchParams.get("token") !== token) {
      ws.close();
      return;
    }

    log("extension connected");
    extensions.set(ws, null);
    extSocket = ws;

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "hello") {
        extensions.set(ws, msg.info || null);
        if (extSocket === ws) extInfo = msg.info || null;
        log("extension hello", msg.info && msg.info.userAgent);
        // Close tabs of agents that ended while the extension or bridge was away.
        retainWhenSafe();
        return;
      }
      if (msg.type === "pong") return;
      if (typeof msg.id === "number" && pending.has(msg.id) && pending.get(msg.id).socket === ws) {
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.ok) resolve(msg.result);
        else reject(new Error(msg.error || "extension_error"));
      }
    });

    ws.on("close", () => {
      log("extension disconnected");
      extensions.delete(ws);
      // An extension reload or crash never answers what it was running, so
      // fail those commands now instead of at their time limit.
      for (const [id, entry] of pending) {
        if (entry.socket !== ws) continue;
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(new Error("extension_disconnected_during_command: the browser extension restarted or was reloaded; the command may have partly run, so inspect the page before repeating it"));
      }
      for (const [session, socket] of sessionSockets) if (socket === ws) sessionSockets.delete(session);
      if (extSocket === ws) {
        extSocket = [...extensions.keys()].at(-1) || null;
        extInfo = extSocket ? extensions.get(extSocket) : null;
      }
    });
    ws.on("error", () => {});
  });

  // keep the MV3 service worker alive with periodic app-level pings
  const pinger = setInterval(() => {
    for (const socket of extensions.keys()) {
      if (socket.readyState === socket.OPEN) {
        try { socket.send(JSON.stringify({ type: "ping" })); } catch {}
      }
    }
  }, EXTENSION_PING_INTERVAL_MS);
  pinger.unref();

  function close() {
    clearTimeout(deferredRetain);
    for (const timer of draining.values()) clearTimeout(timer);
    draining.clear();
    clearInterval(pinger);
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.BRIDGE_PORT || DEFAULT_PORT);
  const token = process.env.BRIDGE_TOKEN || "";
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const { server } = createBridge({ token, log });
  server.on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      log(`port ${port} already in use — another bridge is running; exiting cleanly`);
      process.exit(0);
    }
    log("server error", err && err.message ? err.message : err);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    log(`chrome-bridge v${VERSION} listening on http://${HOST}:${port}`);
    log(`  agent:      POST http://${HOST}:${port}/rpc   {method, params, session}`);
    log(`  extension:  ws://${HOST}:${port}/ext`);
    if (token) log("  token auth: ENABLED");
  });
}
