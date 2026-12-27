import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocket } from "ws";
import { createBridge } from "../server.mjs";
import { createCooldown, createGoogleCooldown, isGoogleSearch } from "../cooldowns.mjs";
import { createChromeVerifier, requireSilentChrome } from "../chrome-safety.mjs";

function chromeVerifier({ flagged = true, failure = null } = {}) {
  const files = {
    '/proc/42/cmdline': '/opt/google/chrome/chrome --type=utility --utility-sub-type=network.mojom.NetworkService',
    '/proc/42/stat': '42 (chrome) S 10 0 0',
    '/proc/10/cmdline': `/opt/google/chrome/chrome${flagged ? ' --silent-debugger-extension-api' : ''}`,
  };
  return createChromeVerifier({
    platform: 'linux', uid: 1000,
    exec: () => { if (failure === 'peer') throw new Error('ss failed'); return '0 0 127.0.0.1:1234 127.0.0.1:8787 users:(("chrome",pid=42,fd=5))'; },
    read: path => { if (failure === 'process') throw new Error('process inaccessible'); if (!(path in files)) throw new Error('missing process'); return files[path]; },
    readlink: () => '/opt/google/chrome/chrome',
    stat: () => ({uid: 1000}),
  });
}

// Starts a real bridge plus a stand-in extension on a real WebSocket. The
// stand-in records every command and answers after `delayMs`.
// Clicks are not spaced unless a test asks for it.
const unspacedClicks = () => createCooldown({ minIntervalMs: 0, jitterMs: 0 });
async function start({ cooldown, clickCooldown = unspacedClicks, delayMs = 0, releaseGraceMs = 0, verifyChrome = chromeVerifier() } = {}) {
  const bridge = createBridge({ cooldown, clickCooldown, releaseGraceMs, verifyChrome, log: () => {} });
  await new Promise((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${bridge.server.address().port}`;
  const received = [];
  let active = new Map(); // session -> running commands
  const overlaps = [];
  const ext = new WebSocket(`${base.replace("http", "ws")}/ext`);
  await new Promise((resolve) => ext.on("open", resolve));
  ext.on("message", async (raw) => {
    const msg = JSON.parse(raw);
    if (typeof msg.id !== "number") return;
    received.push(msg);
    const running = (active.get(msg.session) || 0) + 1;
    active.set(msg.session, running);
    overlaps.push({ session: msg.session, running, total: [...active.values()].reduce((a, b) => a + b, 0) });
    await new Promise((r) => setTimeout(r, delayMs));
    active.set(msg.session, active.get(msg.session) - 1);
    ext.send(JSON.stringify({ id: msg.id, ok: true, result: { cmd: msg.cmd, results: [] } }));
  });
  const rpc = async (session, method, params = {}) => {
    const res = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params, session }),
    });
    return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() };
  };
  const close = async () => {
    ext.close();
    await bridge.close();
  };
  return { base, ext, received, overlaps, rpc, close };
}

const until = async (check, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('browser commands reach only a verified flagged Chrome connection', async () => {
  for (const [name, verify, allowed] of [
    ['flagged', chromeVerifier(), true],
    ['unflagged', chromeVerifier({flagged: false}), false],
    ['unidentifiable connection', chromeVerifier({failure: 'peer'}), false],
    ['unreadable process', chromeVerifier({failure: 'process'}), false],
    ['real non-Chrome peer', requireSilentChrome, false],
  ]) {
    const b = await start({verifyChrome: verify});
    try {
      const result = await b.rpc('agent-a', 'click', {selector: '#go'});
      assert.equal(result.body.ok, allowed, name);
      assert.equal(b.received.some(m => m.cmd === 'click'), allowed, name);
      if (!allowed) assert.match(result.body.error, /cannot verify/);
    } finally { await b.close(); }
  }
  let flagged = true;
  const allowed = chromeVerifier();
  const blocked = chromeVerifier({ flagged: false });
  const b = await start({ verifyChrome: socket => (flagged ? allowed : blocked)(socket) });
  try {
    assert.equal((await b.rpc('agent-a', 'snapshot')).body.ok, true);
    flagged = false;
    assert.equal((await b.rpc('agent-a', 'click', {selector: '#go'})).body.ok, false);
    assert.ok(!b.received.some(m => m.cmd === 'click'), 'verification is repeated before each command');
  } finally { await b.close(); }
});

test("each agent's commands run in order in its own session; agents run side by side", async () => {
  const b = await start({ delayMs: 60 });
  try {
    const results = await Promise.all([
      b.rpc("agent-a", "click", { selector: "#one" }),
      b.rpc("agent-a", "click", { selector: "#two" }),
      b.rpc("agent-b", "click", { selector: "#three" }),
    ]);
    assert.ok(results.every((r) => r.status === 200 && r.body.ok));
    const bySession = (s) => b.received.filter((m) => m.session === s).map((m) => m.params.selector);
    assert.deepEqual(bySession("agent-a"), ["#one", "#two"]);
    assert.deepEqual(bySession("agent-b"), ["#three"]);
    // Never two commands at once inside one agent's tab...
    assert.ok(b.overlaps.every((o) => o.running === 1));
    // ...but different agents do not wait for each other.
    assert.ok(b.overlaps.some((o) => o.total === 2));
    // Raw callers without a session share one tab.
    await b.rpc(undefined, "snapshot", { focus: true });
    assert.equal(b.received.at(-1).session, "shared");
    assert.equal('focus' in b.received.at(-1).params, false, 'ordinary commands cannot request foreground activation');
    await b.rpc('agent-a', 'focus');
    assert.equal(b.received.at(-1).cmd, 'focus', 'the explicit focus command is preserved');
  } finally {
    await b.close();
  }
});

test('dialog controls bypass a blocked session command without reordering ordinary commands', async () => {
  const b = await start({delayMs: 150});
  try {
    const navigation = b.rpc('agent-a', 'navigate', {url: 'https://example.test'});
    await until(() => b.received.some(m => m.cmd === 'navigate'));
    const click = b.rpc('agent-a', 'click', {selector: '#later'});
    const status = b.rpc('agent-a', 'dialog_status');
    const handle = b.rpc('agent-a', 'dialog_handle', {id: '1', decision: 'cancel'});
    await until(() => b.received.some(m => m.cmd === 'dialog_handle'));
    assert.ok(b.received.some(m => m.cmd === 'dialog_status'));
    assert.ok(!b.received.some(m => m.cmd === 'click'));
    assert.ok((await Promise.all([navigation, click, status, handle])).every(r => r.body.ok));
    assert.deepEqual(b.received.filter(m => m.cmd === 'navigate' || m.cmd === 'click').map(m => m.cmd), ['navigate', 'click']);
  } finally { await b.close(); }
});

test("Google searches share one cooldown across agents and answer 429 with the wait", async () => {
  let now = 1_000_000;
  const cooldown = createGoogleCooldown({ minIntervalMs: 30_000, jitterMs: 0, now: () => now });
  const b = await start({ cooldown });
  const googleFetch = { url: "https://www.google.com/search?q=ramen", waitMs: 0 };
  try {
    assert.equal((await b.rpc("agent-a", "fetch", googleFetch)).status, 200);

    now += 12_000;
    const limited = await b.rpc("agent-b", "search", { query: "ramen", engine: "google" });
    assert.equal(limited.status, 429);
    assert.equal(limited.retryAfter, "18");
    assert.equal(limited.body.error, "RATE_LIMITED");
    assert.equal(limited.body.retryAfterMs, 18_000);
    // The limited call never reached the browser.
    assert.ok(!b.received.some((m) => m.session === "agent-b"));

    // Other engines and ordinary pages are not held back.
    assert.equal((await b.rpc("agent-b", "fetch", { url: "https://example.test", waitMs: 0 })).status, 200);
    assert.equal((await b.rpc("agent-b", "navigate", { url: "https://www.bing.com/search?q=x" })).status, 200);

    now += 18_000;
    assert.equal((await b.rpc("agent-b", "fetch", googleFetch)).status, 200);
  } finally {
    await b.close();
  }
});

test("an agent's tab is released when its process connection drops, and only live tabs survive a reconnect", async () => {
  const b = await start();
  try {
    const held = http.get(`${b.base}/session?id=agent-a`);
    const kept = http.get(`${b.base}/session?id=agent-b`);
    await new Promise((resolve) => kept.on("response", resolve));
    held.destroy();
    await until(() => b.received.some((m) => m.cmd === "release"));
    const release = b.received.find((m) => m.cmd === "release");
    assert.equal(release.session, "agent-a");

    // The extension (re)connects: the bridge lists the sessions still alive.
    b.ext.send(JSON.stringify({ type: "hello", info: { userAgent: "test" } }));
    await until(() => b.received.some((m) => m.cmd === "retain"));
    assert.deepEqual(b.received.find((m) => m.cmd === "retain").params.sessions.sort(), ["agent-b", "shared"]);
    kept.destroy();
  } finally {
    await b.close();
  }
});

test("a restarted agent process reconnecting within the grace period keeps its tab", async () => {
  const b = await start({ releaseGraceMs: 300 });
  try {
    const first = http.get(`${b.base}/session?id=agent-a`);
    await new Promise((resolve) => first.on("response", resolve));
    first.destroy(); // MCP process shut down (e.g. host idle timeout)
    await new Promise((r) => setTimeout(r, 100));
    const second = http.get(`${b.base}/session?id=agent-a`); // restarted process, same agent
    await new Promise((resolve) => second.on("response", resolve));
    // While draining, a reconnecting extension must not close the tab either.
    b.ext.send(JSON.stringify({ type: "hello", info: { userAgent: "test" } }));
    await until(() => b.received.some((m) => m.cmd === "retain"));
    assert.ok(b.received.find((m) => m.cmd === "retain").params.sessions.includes("agent-a"));
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!b.received.some((m) => m.cmd === "release"), "tab released despite reconnect");
    second.destroy();
    await until(() => b.received.some((m) => m.cmd === "release"));
  } finally {
    await b.close();
  }
});

test("a freshly restarted bridge does not prune agent tabs before agents can reconnect", async () => {
  const b = await start({ releaseGraceMs: 300 });
  try {
    b.ext.send(JSON.stringify({ type: "hello", info: { userAgent: "test" } }));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!b.received.some((m) => m.cmd === "retain"), "pruned before agents reconnected");
    const held = http.get(`${b.base}/session?id=agent-a`);
    await new Promise((resolve) => held.on("response", resolve));
    await until(() => b.received.some((m) => m.cmd === "retain"));
    assert.ok(b.received.find((m) => m.cmd === "retain").params.sessions.includes("agent-a"));
    held.destroy();
  } finally {
    await b.close();
  }
});

test("only Google results pages count as Google searches", () => {
  assert.equal(isGoogleSearch("search", {}), true);
  assert.equal(isGoogleSearch("search", { engine: "bing" }), false);
  assert.equal(isGoogleSearch("fetch", { url: "https://www.google.co.uk/search?q=x" }), true);
  assert.equal(isGoogleSearch("navigate", { url: "https://google.com/search?q=x" }), true);
  assert.equal(isGoogleSearch("fetch", { url: "https://www.google.com/maps" }), false);
  assert.equal(isGoogleSearch("fetch", { url: "https://notgoogle.com/search" }), false);
  assert.equal(isGoogleSearch("click", { url: "https://www.google.com/search" }), false);
});
