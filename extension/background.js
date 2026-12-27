// Chrome Bridge — MV3 background service worker.
//
// Connects out to the localhost bridge (ws://127.0.0.1:8787/ext) and executes
// commands in each agent's own background tab using the Chrome DevTools Protocol
// via chrome.debugger, so input events are trusted and behave like real typing.
//
// Nothing secret lives here. Change BRIDGE_URL/token below if you customize the
// bridge port. Chrome itself shows a "…started debugging this browser" bar while
// the debugger is attached and shifts the page down; launch Chrome with
// --silent-debugger-extension-api to suppress it (see docs/REFERENCE.md).

const BRIDGE_PORT = 8787;
const BRIDGE_TOKEN = ""; // must match BRIDGE_TOKEN on the server ("" = none)
const BRIDGE_URL =
  `ws://127.0.0.1:${BRIDGE_PORT}/ext` + (BRIDGE_TOKEN ? `?token=${encodeURIComponent(BRIDGE_TOKEN)}` : "");

let socket = null;
let backoff = 1000;

// ---------- CDP helpers ----------
const attached = new Set();
const dialogs = new Map();
const fileChoosers = new Map();
const dialogWaiters = new Map(); // tabId -> callbacks fired when a JavaScript dialog opens on that tab

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  if (method === 'Page.javascriptDialogOpening') {
    const dialog = { id: crypto.randomUUID(), type: params.type, message: params.message || '', url: params.url || '' };
    dialogs.set(source.tabId, dialog);
    for (const notify of dialogWaiters.get(source.tabId) || []) notify(dialog);
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(source.tabId);
  } else if (method === 'Page.fileChooserOpened') {
    const chooser = fileChoosers.get(source.tabId);
    if (chooser && !chooser.event) chooser.event = params;
  }
});

function dialogBlockedError({ id, type, message, url }) {
  return new Error(`dialog_blocking ${JSON.stringify({ id, type, message, url })}`);
}

// A page with an open JavaScript dialog (alert, confirm, beforeunload "Leave site?")
// cannot run anything else, so a command would hang until the bridge times out.
// Fail the command with the dialog's details as soon as it opens instead.
function failOnDialog(tabId, work) {
  return new Promise((resolve, reject) => {
    const waiters = dialogWaiters.get(tabId) || new Set();
    dialogWaiters.set(tabId, waiters);
    const notify = (dialog) => reject(dialogBlockedError(dialog));
    waiters.add(notify);
    work().then(resolve, reject).finally(() => {
      waiters.delete(notify);
      if (!waiters.size) dialogWaiters.delete(tabId);
    });
  });
}

function cdp(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
  });
}

// Chromium drops the debugger as soon as another extension embeds a frame (a
// password manager's autofill popup does this on field focus). Keep such frames
// out of the agent tab, but only while the bridge is attached to it.
// Runs in the page's isolated world, so it must be self-contained.
function guardFrames() {
  if (window.bridgeFrameGuard) return;
  const own = chrome.runtime.getURL('');
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') check(record.target);
      else for (const node of record.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) scan(node);
    }
  });
  function check(element) {
    if (element.localName === 'iframe' && /^chrome-extension:/i.test(element.src) && !element.src.startsWith(own)) return element.remove();
    const shadow = element instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(element);
    if (shadow) watch(shadow);
  }
  function scan(node) {
    check(node);
    for (const element of node.querySelectorAll('*')) check(element);
  }
  function watch(root) {
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
    for (const element of root.querySelectorAll('*')) check(element);
  }
  window.bridgeFrameGuard = observer;
  watch(document);
}

function releaseFrames() {
  window.bridgeFrameGuard?.disconnect();
  delete window.bridgeFrameGuard;
}

async function inPage(tabId, func) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:\/\//i.test(tab.url || '')) return;
  // Error pages and browser-protected pages reject scripts. The debugger
  // reports its own error there, so this must not fail the command.
  await chrome.scripting.executeScript({ target: { tabId }, func, injectImmediately: true }).catch(() => {});
}

async function attach(tabId) {
  await detaching.get(tabId);
  await inPage(tabId, guardFrames);
  if (!attached.has(tabId)) {
    await new Promise((resolve, reject) => {
      chrome.debugger.attach({ tabId }, "1.3", () => {
        const err = chrome.runtime.lastError;
        if (err && !/already attached/i.test(err.message)) return reject(new Error(err.message));
        attached.add(tabId);
        resolve();
      });
    });
  }
  // Background tabs can acknowledge Input events without delivering them.
  // Emulate page focus on this CDP target, not by activating the user's window.
  // Reapply even on cached attachments; propagate errors rather than reporting
  // successful input when Chrome cannot prepare the target.
  await cdp(tabId, "Page.enable");
  await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
}

// A navigation replaces the document and the guard with it.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status && attached.has(tabId)) inPage(tabId, guardFrames).catch(() => {});
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId != null) {
    attached.delete(source.tabId);
    dialogs.delete(source.tabId);
  }
});

// Detach from every tab shortly after the last command, so Chrome's
// "started debugging this browser" banner does not linger while idle. Agents
// run commands concurrently in their own tabs, so wait for all of them.
let detachTimer = null;
let inFlight = 0;
function cancelIdleDetach() {
  if (detachTimer) {
    clearTimeout(detachTimer);
    detachTimer = null;
  }
}
function scheduleIdleDetach() {
  cancelIdleDetach();
  if (inFlight === 0) detachTimer = setTimeout(detachAll, 2000);
}
// A command can arrive while this is still detaching: stop as soon as one does,
// and let attach() wait for a detach that has already started.
const detaching = new Map(); // tabId -> pending detach
async function detachAll() {
  for (const id of [...attached]) {
    if (inFlight) return;
    if (dialogs.has(id)) continue;
    await inPage(id, releaseFrames).catch(() => {});
    if (inFlight) return;
    attached.delete(id);
    const done = new Promise((r) =>
      chrome.debugger.detach({ tabId: id }, () => {
        void chrome.runtime.lastError;
        r();
      }),
    );
    detaching.set(id, done);
    await done;
    detaching.delete(id);
  }
}

// Each agent session gets its own background tab in the "Paseo" tab group, so
// agents never type into each other's pages, and the tab you are looking at
// (or app/PWA windows like Discord) is never touched. The session -> tab map
// lives in chrome.storage.session so it survives service-worker restarts.
let sessionTabs = null; // Promise<Map<session, tabId>>
function loadSessionTabs() {
  sessionTabs ??= chrome.storage.session
    .get("sessionTabs")
    .then((stored) => new Map(Object.entries(stored.sessionTabs || {})));
  return sessionTabs;
}
async function saveSessionTabs(map) {
  await chrome.storage.session.set({ sessionTabs: Object.fromEntries(map) });
}

chrome.tabs.onRemoved.addListener(async (id) => {
  pointers.delete(id);
  const map = await loadSessionTabs();
  for (const [session, tabId] of map) if (tabId === id) map.delete(session);
  await saveSessionTabs(map);
});

// Serialized so two sessions opening tabs at once share one group.
let groupChain = Promise.resolve();
function addToPaseoGroup(tabId) {
  groupChain = groupChain.then(async () => {
    try {
      const [group] = await chrome.tabGroups.query({ title: "Paseo" });
      if (group) await chrome.tabs.group({ tabIds: tabId, groupId: group.id });
      else {
        const groupId = await chrome.tabs.group({ tabIds: tabId });
        await chrome.tabGroups.update(groupId, { title: "Paseo", color: "blue" });
      }
    } catch {}
  });
  return groupChain;
}

async function tabFor(session) {
  const map = await loadSessionTabs();
  let tabId = map.get(session);
  if (tabId != null) {
    try {
      await chrome.tabs.get(tabId);
    } catch {
      tabId = null;
    }
  }
  if (tabId == null) {
    const tab = await chrome.tabs.create({ url: "about:blank", active: false });
    tabId = tab.id;
    map.set(session, tabId);
    await saveSessionTabs(map);
    await addToPaseoGroup(tabId);
  }
  return tabId;
}

async function closeSessions(sessions) {
  const map = await loadSessionTabs();
  for (const session of sessions) {
    const tabId = map.get(session);
    map.delete(session);
    if (tabId != null) await chrome.tabs.remove(tabId).catch(() => {});
  }
  await saveSessionTabs(map);
  return { closed: sessions.length };
}

async function evaluate(tabId, expression) {
  const r = await cdp(tabId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] || r.exceptionDetails.text || "eval_error");
  return r.result ? r.result.value : undefined;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const jitter = (min, max) => Math.floor(min + Math.random() * Math.max(0, max - min));

// ---------- human-like input ----------
// Everything the bridge does with the mouse and keyboard is paced like a person.
//
// Pointer paths follow ghost-cursor (github.com/Xetera/ghost-cursor): a cubic
// Bézier curve from wherever this tab's pointer is to a random spot inside the
// target, with both control points on the same side of the straight line. Fitts's
// law sets how long a move takes, so far or small targets take longer, and long
// moves sometimes overshoot and come back. Speed is uneven within a move: a quick
// start and a longer, slower arrival (a skewed minimum-jerk profile), a speed that
// wanders from step to step, brief mid-move hesitations, and uneven event timing.
//
// Typing presses real keys (Shift included) with a varying rhythm: slower after
// words and punctuation, the odd pause to think, and occasional slips (a
// neighboring key, swapped or doubled letters) fixed with Backspace.

const rand = (min, max) => min + Math.random() * (max - min);
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const chance = (p) => Math.random() < p;
// A normal deviate (Box–Muller).
const gaussian = (mean = 0, sd = 1) =>
  mean + sd * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());

const MOUSE_STEP_MS = 16; // a pointer event per frame, on average
const MOUSE_OVERSHOOT_PX = 300; // moves longer than this may overshoot
const MOUSE_OVERSHOOT_CHANCE = 0.35;
const MOUSE_HESITATE_CHANCE = 0.03; // per step, mid-move
const AIM_SAMPLES = 40; // random spots tried until one lands on the target
const WHEEL_NOTCH_PX = 100;
const TYPO_CHANCE = 0.025; // per letter or digit
const TYPING_MEDIAN_MS = 115; // between key presses, before pauses

const pointers = new Map(); // tabId -> {x, y}: this tab's pointer, in viewport pixels

function bezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const [a, b, c, d] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

// Two control points on one side of the line, up to `spread` away from it.
function controlPoints(from, to, spread) {
  const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy);
  const side = chance(0.5) ? 1 : -1;
  const nx = (-dy / length) * side, ny = (dx / length) * side;
  const point = () => {
    const along = Math.random(), off = Math.random() * spread;
    return { along, x: from.x + dx * along + nx * off, y: from.y + dy * along + ny * off };
  };
  return [point(), point()].sort((a, b) => a.along - b.along);
}

// How far along the curve the pointer is after each step, ending at 1.
function unevenProgress(steps) {
  const skew = rand(0.65, 0.95); // top speed comes before halfway
  let speed = 1, previous = 0;
  const increments = [];
  for (let i = 1; i <= steps; i++) {
    const t = (i / steps) ** skew;
    const s = 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5;
    // Wanders, but drifts back toward the planned speed.
    speed = clamp(speed ** 0.75 * Math.exp(gaussian(0, 0.3)), 0.3, 2.5);
    increments.push((s - previous) * speed);
    previous = s;
  }
  const total = increments.reduce((a, b) => a + b, 0);
  let sum = 0;
  return increments.map((d) => (sum += d) / total);
}

async function pointerTo(tabId, p, viewport) {
  const at = { x: Math.round(clamp(p.x, 0, viewport.width - 1)), y: Math.round(clamp(p.y, 0, viewport.height - 1)) };
  const current = pointers.get(tabId);
  if (current && current.x === at.x && current.y === at.y) return;
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
  pointers.set(tabId, at);
}

async function glide(tabId, from, to, { width, spread, viewport }) {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 2) return pointerTo(tabId, to, viewport);
  const [c1, c2] = controlPoints(from, to, spread ?? clamp(distance * rand(0.15, 0.5), 2, 200));
  const duration = rand(0.85, 1.3) * (rand(60, 130) + 140 * Math.log2(distance / Math.max(width, 8) + 1));
  const steps = Math.max(5, Math.round(duration / MOUSE_STEP_MS));
  const progress = unevenProgress(steps);
  const start = Date.now();
  let due = 0;
  for (let i = 0; i < steps; i++) {
    const last = i === steps - 1;
    due += clamp(gaussian(duration / steps, (duration / steps) * 0.4), 3, 60);
    if (!last && i > steps * 0.2 && i < steps * 0.8 && chance(MOUSE_HESITATE_CHANCE)) due += rand(40, 160);
    await sleep(start + due - Date.now());
    const p = bezier(from, c1, c2, to, progress[i]);
    // A hand is never perfectly steady, except where it lands.
    await pointerTo(tabId, last ? to : { x: p.x + gaussian(0, 0.6), y: p.y + gaussian(0, 0.6) }, viewport);
  }
}

async function moveTo(tabId, target) {
  const { viewport } = target;
  const from = pointers.get(tabId) ?? { x: viewport.width * rand(0.2, 0.8), y: viewport.height * rand(0.2, 0.8) };
  const dx = target.x - from.x, dy = target.y - from.y, distance = Math.hypot(dx, dy);
  if (distance > MOUSE_OVERSHOOT_PX && chance(MOUSE_OVERSHOOT_CHANCE)) {
    const reach = Math.min(distance * rand(0.04, 0.12), 80);
    const angle = Math.random() * 2 * Math.PI, off = 18 * Math.sqrt(Math.random());
    const past = { x: target.x + (dx / distance) * reach + Math.cos(angle) * off, y: target.y + (dy / distance) * reach + Math.sin(angle) * off };
    await glide(tabId, from, past, { width: 100, viewport });
    await sleep(rand(40, 140));
    return glide(tabId, pointers.get(tabId), target, { width: target.width, spread: rand(2, 10), viewport });
  }
  return glide(tabId, from, target, { width: target.width, viewport });
}

// Runs in the page, so it must be self-contained. Brings the element into view
// when less than half of it shows, then returns the first of the extension's
// random samples that lands on the element itself. A sample is [u, zx, zy]: u
// picks one of the element's boxes by area (a link can wrap onto two lines), and
// zx, zy are normal deviates around that box's center.
function aimInPage(el, samples) {
  if (!el) throw new Error('selector_not_found');
  if (el instanceof HTMLOptionElement) throw new Error('use_web_select_for_native_options');
  if (el.matches(':disabled,[aria-disabled="true"]')) throw new Error('control_disabled');
  const rects = () => [...el.getClientRects()].filter((r) => r.width && r.height);
  if (!rects().length || getComputedStyle(el).visibility === 'hidden') throw new Error('control_not_visible');
  const showing = () => rects()
    .map((r) => ({ left: Math.max(0, r.left), top: Math.max(0, r.top), right: Math.min(innerWidth, r.right), bottom: Math.min(innerHeight, r.bottom) }))
    .filter((b) => b.right - b.left >= 1 && b.bottom - b.top >= 1);
  const area = (boxes) => boxes.reduce((sum, b) => sum + (b.right - b.left) * (b.bottom - b.top), 0);
  const whole = Math.min(area(rects()), innerWidth * innerHeight);
  if (area(showing()) < whole / 2) el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const boxes = showing();
  const total = area(boxes);
  for (const [u, zx, zy] of boxes.length ? samples : []) {
    let pick = u * total, box = boxes[boxes.length - 1];
    for (const b of boxes) {
      const a = (b.right - b.left) * (b.bottom - b.top);
      if (pick < a) { box = b; break; }
      pick -= a;
    }
    const w = box.right - box.left, h = box.bottom - box.top;
    const x = Math.round(box.left + w / 2 + (zx * w) / 5), y = Math.round(box.top + h / 2 + (zy * h) / 5);
    // Off the very edge, where borders and rounded corners are.
    const insetX = Math.min(w * 0.12, 8), insetY = Math.min(h * 0.12, 8);
    if (x < box.left + insetX || x > box.right - insetX || y < box.top + insetY || y > box.bottom - insetY) continue;
    const hit = document.elementFromPoint(x, y);
    if (hit && (hit === el || el.contains(hit))) return { x, y, width: Math.min(w, h), viewport: { width: innerWidth, height: innerHeight } };
  }
  throw new Error('control_obscured');
}

// `find` is a page expression for the element.
function aim(tabId, find) {
  const samples = Array.from({ length: AIM_SAMPLES }, () => [Math.random(), gaussian(), gaussian()]);
  return evaluate(tabId, `(${aimInPage})(${find}, ${JSON.stringify(samples)})`);
}

// Moves the pointer onto the element. The element can move meanwhile (a layout
// shift, a menu opening on hover), so aim again if it left the pointer.
async function pointAt(tabId, find) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const target = await aim(tabId, find);
    await moveTo(tabId, target);
    const still = await evaluate(tabId, `((el) => { const hit = document.elementFromPoint(${target.x}, ${target.y}); return !!el && !!hit && (hit === el || el.contains(hit)); })(${find})`);
    if (still) return target;
  }
  throw new Error('control_moved_away_from_pointer');
}

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

async function clickElement(tabId, find, button = 'left', clickCount = 1) {
  const { x, y } = await pointAt(tabId, find);
  await sleep(rand(60, 220)); // settle on the target before pressing
  for (let n = 1; n <= clickCount; n++) {
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: BUTTON_BITS[button], clickCount: n });
    await sleep(clamp(gaussian(85, 25), 40, 170));
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: n });
    if (n < clickCount) await sleep(rand(70, 150));
  }
}

// US layout. A shifted character names the key it shares.
const SHIFTED = { '~': '`', '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/' };
const PUNCTUATION_KEYS = { '`': ['Backquote', 192], '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191] };
// Keys a finger slips onto. Digits slip only to digits, so a number field accepts the slip.
const NEARBY_KEYS = {
  q: 'wa', w: 'qeas', e: 'wrsd', r: 'etdf', t: 'ryfg', y: 'tugh', u: 'yihj', i: 'uojk', o: 'ipkl', p: 'ol',
  a: 'qwsz', s: 'weadzx', d: 'erfsxc', f: 'rtgdcv', g: 'tyhfvb', h: 'yujgbn', j: 'uikhnm', k: 'iojlm', l: 'opk',
  z: 'asx', x: 'zsdc', c: 'xdfv', v: 'cfgb', b: 'vghn', n: 'bhjm', m: 'njk',
  1: '2', 2: '13', 3: '24', 4: '35', 5: '46', 6: '57', 7: '68', 8: '79', 9: '80', 0: '9',
};
const MODIFIER_KEYS = { Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18 }, Control: { key: 'Control', code: 'ControlLeft', keyCode: 17 }, Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91 }, Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } };

// The key that types `ch`, or null when no key on the layout does.
function keyFor(ch) {
  if (ch === ' ') return { key: ' ', code: 'Space', keyCode: 32, text: ' ', shift: false };
  if (/^[a-zA-Z]$/.test(ch)) return { key: ch, code: 'Key' + ch.toUpperCase(), keyCode: ch.toUpperCase().charCodeAt(0), text: ch, shift: ch !== ch.toLowerCase() };
  const base = SHIFTED[ch] ?? ch;
  const [code, keyCode] = /^[0-9]$/.test(base) ? ['Digit' + base, base.charCodeAt(0)] : PUNCTUATION_KEYS[base] || [];
  return code ? { key: ch, code, keyCode, text: ch, shift: base !== ch } : null;
}

const dwell = () => clamp(gaussian(80, 22), 35, 170); // how long a key stays down

// Presses and releases one key, holding the modifiers it needs around it.
async function tap(tabId, k, modifierNames = [], command) {
  const names = [...new Set([...modifierNames, ...(k.shift ? ['Shift'] : [])])];
  let modifiers = 0;
  for (const name of names) {
    modifiers |= MODIFIERS[name];
    const m = MODIFIER_KEYS[name];
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers });
    await sleep(rand(25, 70));
  }
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers };
  // Ctrl, Alt and Meta chords type nothing.
  const typed = k.text && !(modifiers & 7) ? { text: k.text, unmodifiedText: k.text } : {};
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...base, ...typed, ...(command ? { commands: [command] } : {}) });
  await sleep(dwell());
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
  for (const name of names.reverse()) {
    await sleep(rand(10, 50));
    modifiers &= ~MODIFIERS[name];
    const m = MODIFIER_KEYS[name];
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers });
  }
}

// Holding a key down: one press, then the keyboard's own repeats.
async function hold(tabId, k, presses) {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode };
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...base });
  for (let i = 1; i < presses; i++) {
    await sleep(i === 1 ? rand(250, 450) : rand(28, 42));
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...base, autoRepeat: true });
  }
  await sleep(dwell());
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

// Characters no key types (emoji, accents, line breaks) arrive as one insertion,
// as from an input method.
async function typeChar(tabId, ch) {
  const k = keyFor(ch);
  if (k) await tap(tabId, k);
  else await cdp(tabId, "Input.insertText", { text: ch });
}

// The time from one key press to the next.
function keyGap(previous, pace) {
  let ms = Math.exp(gaussian(Math.log(TYPING_MEDIAN_MS), 0.35)) * pace;
  if (previous === ' ') ms += rand(0, 90); // starting a word
  if (/[.,;:!?]/.test(previous)) ms += rand(80, 350);
  if (chance(0.02)) ms += rand(300, 1100); // a moment to think
  return clamp(ms, 30, 2500);
}

// The wrong keys a person might hit at position i before noticing, or null.
function slipAt(chars, i) {
  const ch = chars[i], next = chars[i + 1];
  const nearby = NEARBY_KEYS[ch.toLowerCase()];
  if (!nearby) return null;
  const kind = Math.random();
  if (kind < 0.2 && next && /^[a-zA-Z]$/.test(next) && next !== ch) return [next, ch]; // swapped
  if (kind < 0.3) return [ch, ch]; // doubled
  let wrong = nearby[Math.floor(Math.random() * nearby.length)];
  if (ch !== ch.toLowerCase()) wrong = wrong.toUpperCase();
  // Sometimes noticed only a key or two later.
  const slip = [wrong];
  for (let k = 1; k <= 2 && chars[i + k] && keyFor(chars[i + k]) && chance(0.4); k++) slip.push(chars[i + k]);
  return slip;
}

const fieldTextExpression = (sel) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el || document.activeElement !== el) throw new Error('field_changed_during_input');
  return el.isContentEditable ? el.innerText.replace(/\u00a0/g, ' ') : el.value;
})()`;

// Slips are made only where Backspace reliably undoes them: not where the field
// fills in suggested text after the caret (Backspace would remove that instead),
// and not where a slip could hit the field's length limit.
const slipsSafeExpression = (sel, length) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el || document.activeElement !== el) throw new Error('field_changed_during_input');
  if (/^(inline|both)$/i.test(el.getAttribute('aria-autocomplete') || '')) return false;
  if (el.isContentEditable) return true;
  const selected = (el.selectionEnd ?? 0) - (el.selectionStart ?? 0);
  return el.maxLength < 0 || el.value.length - selected + ${length} + 3 <= el.maxLength;
})()`;

async function typeLikeAPerson(tabId, sel, text) {
  const chars = Array.from(text);
  if (!chars.length) return;
  const pace = rand(0.8, 1.25); // some days are faster than others
  const slips = chars.length >= 4 && (await evaluate(tabId, slipsSafeExpression(sel, chars.length)));
  let last = Date.now(), previous = '';
  const press = async (gap, action) => {
    await sleep(last + gap - Date.now());
    last = Date.now();
    await action();
  };
  for (let i = 0; i < chars.length; i++) {
    const slip = slips && i > 0 && chance(TYPO_CHANCE) && slipAt(chars, i);
    if (slip) {
      const before = await evaluate(tabId, fieldTextExpression(sel));
      for (const ch of slip) await press(keyGap(previous, pace), () => typeChar(tabId, ch));
      await sleep(rand(250, 700)); // noticing
      for (const _ of slip) await press(rand(70, 150), () => tap(tabId, KEYMAP.Backspace));
      if ((await evaluate(tabId, fieldTextExpression(sel))) !== before) throw new Error('typo_correction_not_applied');
      await sleep(rand(80, 250));
      last = Date.now();
    }
    await press(keyGap(previous, pace), () => typeChar(tabId, chars[i]));
    previous = chars[i];
  }
}

// ---------- command implementations ----------
async function cmdNavigate(tabId, p) {
  await cdp(tabId, "Page.enable");
  await cdp(tabId, "Page.navigate", { url: p.url });
  const deadline = Date.now() + (p.waitMs || 15000);
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(tabId, "document.readyState");
      if (state === "complete" || state === "interactive") break;
    } catch {}
    await sleep(150);
  }
  return { url: await evaluate(tabId, "location.href") };
}

async function cmdWaitText(tabId, p) {
  const text = p.text || "";
  const deadline = Date.now() + (p.timeoutMs || 8000);
  while (Date.now() < deadline) {
    const ok = await evaluate(
      tabId,
      `(() => { const t = document.body ? document.body.innerText : ""; return ${JSON.stringify(
        text,
      )} === "" ? t.length > 0 : t.includes(${JSON.stringify(text)}); })()`,
    );
    if (ok) return { found: true };
    await sleep(200);
  }
  return { found: false };
}

async function cmdType(tabId, p) {
  const sel = p.selector;
  // Select only this editing host, never the whole page. Input.insertText does
  // not operate native selects; those must use the dedicated select command.
  await evaluate(tabId, `(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) throw new Error('selector_not_found');
    if (el.matches('input[type="password"]')) throw new Error('password_field_not_allowed');
    if (!(el.matches('textarea,input:not([type]),input[type="text"],input[type="search"],input[type="email"],input[type="url"],input[type="tel"],input[type="number"]') || el.isContentEditable)) throw new Error('field_not_editable_use_web_select_for_selects');
    if (el.matches(':disabled') || el.readOnly || !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') throw new Error('field_not_editable');
    if (el.maxLength >= 0 && ${JSON.stringify(String(p.text || ''))}.length > el.maxLength && ${!!p.clearFirst}) throw new Error('text_exceeds_field_maxlength');
    el.focus();
    if (document.activeElement !== el) throw new Error('field_focus_failed');
    if (${!!p.clearFirst}) {
      if (el.isContentEditable) {
        const range = document.createRange(); range.selectNodeContents(el);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      } else el.select();
    }
  })()`);
  const text = String(p.text || "");
  let remainder = text;
  if (p.clearFirst) {
    await cmdKey(tabId, { key: 'Backspace' });
    const empty = await evaluate(tabId, `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el || document.activeElement !== el) throw new Error('field_changed_during_clear');
      return el.isContentEditable ? el.textContent === '' : el.value === '';
    })()`);
    if (!empty) {
      // Some editors cancel deletion to manage their own placeholder. A real
      // printable key can initialize them, but must replace the entire value.
      const first = Array.from(text)[0];
      if (!first || /[\r\n\t\x00-\x1f\x7f]/.test(first)) throw new Error('field_clear_not_applied');
      await evaluate(tabId, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el || document.activeElement !== el) throw new Error('field_changed_during_clear');
        if (el.isContentEditable) {
          const selection = getSelection();
          if (!selection.isCollapsed || !el.contains(selection.anchorNode)) throw new Error('field_clear_not_applied');
        }
      })()`);
      await tap(tabId, keyFor(first) || { key: first, code: 'Unidentified', keyCode: 0, text: first });
      const initialized = await evaluate(tabId, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el || document.activeElement !== el) throw new Error('field_changed_during_clear');
        return (el.isContentEditable ? el.textContent : el.value) === ${JSON.stringify(first)};
      })()`);
      if (!initialized) throw new Error('field_clear_not_applied');
      remainder = text.slice(first.length);
    }
  }
  await typeLikeAPerson(tabId, sel, remainder);
  if (p.clearFirst) {
    const applied = await evaluate(tabId, `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el || document.activeElement !== el) throw new Error('field_changed_during_input');
      const expected = ${JSON.stringify(text)};
      // Rich text commonly turns newlines into blocks and collapses whitespace.
      const comparable = value => value.replace(/\\s+/g, ' ').trim().normalize('NFC');
      return el.isContentEditable ? comparable(el.innerText) === comparable(expected) : el.value === expected.replace(/\\r\\n/g, '\\n');
    })()`);
    if (!applied) throw new Error('field_input_not_applied');
  }
  return { typed: text.length };
}

const KEYMAP = {
  Enter: { keyCode: 13, key: "Enter", code: "Enter", text: "\r" },
  Tab: { keyCode: 9, key: "Tab", code: "Tab" },
  Escape: { keyCode: 27, key: "Escape", code: "Escape" },
  Backspace: { keyCode: 8, key: "Backspace", code: "Backspace" },
  Delete: { keyCode: 46, key: "Delete", code: "Delete" },
  ArrowLeft: { keyCode: 37, key: "ArrowLeft", code: "ArrowLeft" },
  ArrowUp: { keyCode: 38, key: "ArrowUp", code: "ArrowUp" },
  ArrowRight: { keyCode: 39, key: "ArrowRight", code: "ArrowRight" },
  ArrowDown: { keyCode: 40, key: "ArrowDown", code: "ArrowDown" },
  Home: { keyCode: 36, key: "Home", code: "Home" },
  End: { keyCode: 35, key: "End", code: "End" },
  PageUp: { keyCode: 33, key: "PageUp", code: "PageUp" },
  PageDown: { keyCode: 34, key: "PageDown", code: "PageDown" },
  Space: { keyCode: 32, key: " ", code: "Space", text: " " },
};
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
// CDP-synthesized key events never run the browser's own editing commands.
// Ctrl/Cmd+A, C, V, X, Z and Y need the matching `commands` entry or they are
// silently ignored by editors that rely on native clipboard handling.
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };

async function cmdKey(tabId, p) {
  const k = (Object.hasOwn(KEYMAP, p.key) ? KEYMAP[p.key] : null) || (/^[a-zA-Z0-9]$/.test(p.key || '') ? {
    keyCode: p.key.toUpperCase().charCodeAt(0), key: p.key,
    code: (/^[0-9]$/.test(p.key) ? 'Digit' : 'Key') + p.key.toUpperCase(), text: p.key,
  } : null);
  if (!k) throw new Error("unsupported_key");
  if (!Array.isArray(p.modifiers ?? []) || (p.modifiers ?? []).some(m => !Object.hasOwn(MODIFIERS, m))) throw new Error('unsupported_modifier');
  const modifiers = (p.modifiers ?? []).reduce((bits, m) => bits | MODIFIERS[m], 0);
  const repeat = p.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) throw new Error('invalid_repeat');
  // Google and other JS-heavy forms may ignore rawKeyDown for Enter. A normal
  // keyDown is the browser event path that triggers the focused form's submit.
  // Only a bare Control or Meta chord is an edit shortcut (Shift/Alt variants are different commands).
  const command = modifiers === MODIFIERS.Control || modifiers === MODIFIERS.Meta ? EDIT_COMMANDS[String(p.key).toLowerCase()] : undefined;
  for (let i = 0; i < repeat; i++) {
    if (i) await sleep(rand(70, 190));
    await tap(tabId, k, p.modifiers ?? [], command);
  }
  return { key: p.key, modifiers: p.modifiers ?? [], repeat };
}

async function cmdSelect(tabId, p) {
  if (['label', 'value', 'index'].filter(k => p[k] !== undefined).length !== 1) throw new Error('select_requires_exactly_one_label_value_or_index');
  const target = await evaluate(tabId, `(() => {
    const el = document.querySelector(${JSON.stringify(p.selector)});
    if (!el) throw new Error('selector_not_found');
    if (!(el instanceof HTMLSelectElement) || el.multiple || el.size > 1) throw new Error('single_dropdown_required');
    if (el.matches(':disabled') || !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') throw new Error('select_not_interactive');
    const options = [...el.options];
    const matches = options.filter((o, i) => ${JSON.stringify(p.index !== undefined ? 'index' : p.label !== undefined ? 'label' : 'value')} === 'index'
      ? i === ${JSON.stringify(p.index ?? null)} : ${p.label !== undefined ? `o.label === ${JSON.stringify(p.label)}` : `o.value === ${JSON.stringify(p.value ?? null)}`});
    if (matches.length !== 1) throw new Error('select_option_missing_or_ambiguous');
    const option = matches[0];
    const enabled = options.filter(o => !o.disabled && !o.hidden && !o.closest('optgroup[disabled],optgroup[hidden]') && getComputedStyle(o).display !== 'none');
    if (!enabled.includes(option)) throw new Error('select_option_disabled_or_hidden');
    el.focus();
    if (document.activeElement !== el) throw new Error('field_focus_failed');
    return { index: options.indexOf(option), value: option.value, label: option.label, steps: enabled.indexOf(option), unchanged: el.selectedIndex === options.indexOf(option) };
  })()`);
  if (!target.unchanged) {
    // Keep selection in the native popup until Enter, so controlled forms see
    // one committed change, not every intermediate option (and autosave).
    await cmdKey(tabId, { key: 'ArrowDown', modifiers: ['Alt'] });
    await sleep(rand(150, 400));
    await cmdKey(tabId, { key: 'Home' });
    // A person holds the arrow down to go far through a long list.
    if (target.steps > 5) await hold(tabId, KEYMAP.ArrowDown, target.steps);
    else for (let i = 0; i < target.steps; i++) await cmdKey(tabId, { key: 'ArrowDown' });
    await sleep(rand(150, 400));
    await cmdKey(tabId, { key: 'Enter' });
  }
  const selected = await evaluate(tabId, `(() => {
    const el = document.querySelector(${JSON.stringify(p.selector)});
    if (!(el instanceof HTMLSelectElement)) throw new Error('select_removed_after_change');
    return { index: el.selectedIndex, value: el.selectedOptions[0]?.value, label: el.selectedOptions[0]?.label };
  })()`);
  if (selected.index !== target.index || selected.value !== target.value || selected.label !== target.label) throw new Error('select_not_applied');
  return { selected: p.selector, index: selected.index, label: selected.label };
}

async function cmdFill(tabId, p) {
  return cmdType(tabId, { ...p, clearFirst: true });
}

async function cmdFocus(tabId) {
  const tab = await chrome.tabs.get(tabId);
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { focused: true };
}

const bySelector = (selector) => `document.querySelector(${JSON.stringify(selector)})`;

// Clicks always aim at an element, never at coordinates.
async function cmdClick(tabId, p) {
  const button = p.button ?? 'left';
  const clickCount = p.clickCount ?? 1;
  if (typeof p.selector !== 'string' || !p.selector) throw new Error('selector_required');
  if (!['left', 'right', 'middle'].includes(button) || !Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) throw new Error('invalid_click');
  await clickElement(tabId, bySelector(p.selector), button, clickCount);
  return { clicked: p.selector };
}

async function cmdUpload(tabId, p) {
  if (typeof p.selector !== 'string' || !p.selector || typeof p.path !== 'string' || !p.path.startsWith('/') || p.path.includes('\0')) throw new Error('upload_requires_selector_and_absolute_path');
  if (fileChoosers.has(tabId)) throw new Error('file_chooser_already_pending');
  const chooser = {};
  fileChoosers.set(tabId, chooser);
  try {
    await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
    await cmdClick(tabId, { selector: p.selector });
    const deadline = Date.now() + 8000;
    while (!chooser.event && Date.now() < deadline) await sleep(50);
    if (!chooser.event) throw new Error('file_chooser_not_opened');
    if (!chooser.event.backendNodeId) throw new Error('file_chooser_has_no_input');
    await cdp(tabId, 'DOM.setFileInputFiles', { files: [p.path], backendNodeId: chooser.event.backendNodeId });
    // The site can start uploading or remove the input during its change event.
    // A successful CDP command is not proof of a completed site upload.
    return { selected: true, mode: chooser.event.mode };
  } finally {
    fileChoosers.delete(tabId);
    await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(unlessDropped);
  }
}

async function cmdScroll(tabId, p) {
  const deltaX = p.deltaX ?? 0, deltaY = p.deltaY ?? 0;
  if (![deltaX, deltaY].every(n => Number.isFinite(n) && Math.abs(n) <= 10000)) throw new Error('invalid_scroll_delta');
  // Over the control, or anywhere around the middle of the page.
  const { x, y } = await pointAt(tabId, p.selector !== undefined ? bySelector(p.selector) : 'document.documentElement');
  // A wheel turns in notches, in short bursts with a pause to reposition the finger.
  const notches = Math.max(1, Math.ceil(Math.max(Math.abs(deltaX), Math.abs(deltaY)) / WHEEL_NOTCH_PX));
  let burst = jitter(3, 8);
  for (let i = 0; i < notches; i++) {
    if (i) await sleep(--burst ? rand(25, 80) : rand(180, 450));
    if (!burst) burst = jitter(3, 8);
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: deltaX / notches, deltaY: deltaY / notches });
  }
  return {scrolled: p.selector ?? 'viewport', deltaX, deltaY};
}

async function cmdSnapshot(tabId, p) {
  const max = p.maxChars || 4000;
  return evaluate(
    tabId,
    `(() => ({
      title: document.title,
      url: location.href,
      text: (document.body ? document.body.innerText : "").slice(0, ${max}),
      links: Array.from(document.querySelectorAll('a[href]')).slice(0, 40).map(a => ({ text: (a.innerText||'').trim().slice(0,120), href: a.href }))
    }))()`,
  );
}

async function cmdScreenshot(tabId) {
  const r = await cdp(tabId, "Page.captureScreenshot", { format: "png" });
  return { dataUrl: "data:image/png;base64," + r.data };
}

async function cmdEval(tabId, p) {
  return { value: await evaluate(tabId, `(${p.expression})`) };
}

// Google-aware organic result extraction: clean {rank, title, url, snippet}.
function resultsExpr(limit) {
  return `(() => {
    const out = [];
    const seen = new Set();
    const anchors = Array.from(document.querySelectorAll('a')).filter((a) => a.querySelector('h3') && /^https?:/.test(a.href));
    for (const a of anchors) {
      if (seen.has(a.href)) continue;
      seen.add(a.href);
      const h3 = a.querySelector('h3');
      let snippet = '';
      let el = a;
      for (let i = 0; i < 6 && el; i++) {
        el = el.parentElement;
        if (!el) break;
        const s = el.querySelector('.VwiC3b, div[data-sncf], .yXK7lf, .lyLwlc');
        if (s && s.innerText) { snippet = s.innerText.trim(); break; }
      }
      out.push({ rank: out.length + 1, title: (h3.innerText || '').trim(), url: a.href, snippet: snippet.slice(0, 300) });
      if (out.length >= ${limit}) break;
    }
    const box = document.querySelector('textarea[name=q], input[name=q]');
    return { query: box ? box.value : '', count: out.length, results: out };
  })()`;
}

async function cmdResults(tabId, p) {
  return evaluate(tabId, resultsExpr(p.limit || 10));
}

// Click into the Nth organic result at a human pace (trusted click, with a
// navigate fallback if the click is intercepted).
async function cmdOpenResult(tabId, p) {
  const idx = Math.max(1, p.n || 1) - 1;
  const result = `(() => {
    const seen = new Set();
    const uniq = [];
    for (const a of Array.from(document.querySelectorAll('a'))) {
      if (!a.querySelector('h3') || !/^https?:/.test(a.href) || seen.has(a.href)) continue;
      seen.add(a.href); uniq.push(a);
    }
    return uniq[${idx}] || null;
  })()`;
  const info = await evaluate(tabId, `((a) => a && { href: a.href, title: a.querySelector('h3').innerText || '' })(${result})`);
  if (!info) throw new Error('result_not_found');

  await sleep(jitter(300, 900)); // reading the results
  await clickElement(tabId, `${result}.querySelector('h3')`);

  const deadline = Date.now() + (p.waitMs || 15000);
  let navigated = false;
  while (Date.now() < deadline) {
    try {
      const st = await evaluate(tabId, 'document.readyState');
      const url = await evaluate(tabId, 'location.href');
      if ((st === 'complete' || st === 'interactive') && url && !/[.\/]google\.[^/]+\/search/.test(url)) {
        navigated = true;
        break;
      }
    } catch {}
    await sleep(200);
  }
  if (!navigated) {
    // fallback: the click was intercepted; go straight to the href
    await cdp(tabId, 'Page.enable');
    await cdp(tabId, 'Page.navigate', { url: info.href });
    const d2 = Date.now() + (p.waitMs || 15000);
    while (Date.now() < d2) {
      try {
        const st = await evaluate(tabId, 'document.readyState');
        if (st === 'complete' || st === 'interactive') break;
      } catch {}
      await sleep(150);
    }
  }
  const snap = await evaluate(
    tabId,
    `(() => ({ title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').slice(0, ${p.maxChars || 4000}) }))()`,
  );
  return { opened: info.title, target: info.href, viaFallback: !navigated, page: snap };
}

// A mouse press on the tab a window is showing makes Chrome ask the desktop to
// bring that window forward, which takes the keyboard away from whatever the
// user is typing in. Hidden tabs never ask, so put a blank tab in front while
// pressing. A window the user is already in needs nothing.
async function unseen(tabId, work) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active || (await chrome.windows.get(tab.windowId)).focused) return work();
  // Creating a tab as active asks for the window too; switching to it does not.
  const cover = await chrome.tabs.create({ windowId: tab.windowId, url: "about:blank", active: false });
  try {
    await chrome.tabs.update(cover.id, { active: true });
    return await work();
  } finally {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    await chrome.tabs.remove(cover.id).catch(() => {});
  }
}

// A hidden tab does not draw on its own, and until it draws Chrome holds back
// input already sent to it and never finishes a screenshot. A screencast keeps
// it drawing. Its own frames can be out of date and are not used, hence the
// smallest size.
async function drawing(tabId, work) {
  await cdp(tabId, "Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1 });
  try {
    return await work();
  } finally {
    await cdp(tabId, "Page.stopScreencast").catch(unlessDropped);
  }
}

// Input is handled on the tab's next redraw, so wait for one before reporting
// the command done. The timer covers a page that never redraws, and a failure
// means the input already navigated away from the page.
async function landed(tabId, result) {
  await evaluate(tabId, "new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done(true))); setTimeout(done, 2000, false); })").catch(() => {});
  return result;
}

const input = (command) => (tabId, p) => drawing(tabId, async () => landed(tabId, await command(tabId, p)));

const HANDLERS = {
  navigate: cmdNavigate,
  waitText: cmdWaitText,
  type: input(cmdType),
  fill: input(cmdFill),
  select: input(cmdSelect),
  focus: cmdFocus,
  key: input(cmdKey),
  click: (tabId, p) => unseen(tabId, () => input(cmdClick)(tabId, p)),
  upload: (tabId, p) => unseen(tabId, () => input(cmdUpload)(tabId, p)),
  scroll: input(cmdScroll),
  snapshot: cmdSnapshot,
  results: cmdResults,
  openResult: (tabId, p) => unseen(tabId, () => input(cmdOpenResult)(tabId, p)),
  screenshot: (tabId) => drawing(tabId, () => cmdScreenshot(tabId)),
  eval: cmdEval,
};

const DROPPED = /Detached while handling command|Debugger is not attached|Cannot access a chrome-extension:\/\/ URL/i;
// For cleanup after a command: a dropped debugger has nothing left to undo, and
// its error must not turn a click that landed into a failure.
const unlessDropped = (err) => { if (!DROPPED.test(err.message)) throw err; };
const repeatable = (cmd, params) =>
  ['fill', 'snapshot', 'screenshot', 'waitText'].includes(cmd) || (cmd === 'type' && params.clearFirst === true);

async function dispatch(cmd, params = {}, session = "shared") {
  // Session lifecycle from the bridge: an agent ended, or the bridge lists the
  // sessions still alive after a reconnect.
  if (cmd === "release") return closeSessions([session]);
  if (cmd === "retain") {
    const keep = new Set(params.sessions || []);
    return closeSessions([...(await loadSessionTabs()).keys()].filter((s) => !keep.has(s)));
  }
  if (cmd === 'dialog_status' || cmd === 'dialog_handle') {
    const tabId = (await loadSessionTabs()).get(session);
    const dialog = dialogs.get(tabId);
    if (cmd === 'dialog_status') return { dialog: dialog || null };
    if (!dialog || dialog.id !== params.id) throw new Error('dialog_missing_or_changed');
    if (!['accept', 'cancel'].includes(params.decision)) throw new Error('dialog_decision_required');
    if (dialog.handling) throw new Error('dialog_already_handling');
    dialog.handling = true;
    try {
      await cdp(tabId, 'Page.handleJavaScriptDialog', { accept: params.decision === 'accept' });
      if (dialogs.get(tabId)?.id === dialog.id) dialogs.delete(tabId);
      return { handled: dialog.id, decision: params.decision };
    } finally { delete dialog.handling; }
  }
  const h = HANDLERS[cmd];
  if (!h) throw new Error("unknown_command:" + cmd);
  const tabId = await tabFor(session);
  if (dialogs.has(tabId)) throw dialogBlockedError(dialogs.get(tabId));
  const run = async () => {
    await attach(tabId);
    return failOnDialog(tabId, () => h(tabId, params));
  };
  // A popup another extension opens mid-command makes Chromium drop the
  // debugger. The guard removes it on reattach. A password manager can open more
  // than one (a button, then a list), so allow for two. Only commands that are
  // safe to run again are repeated: a click or key press may already have landed.
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt === 3 || !DROPPED.test(err.message) || !repeatable(cmd, params)) throw err;
      attached.delete(tabId);
    }
  }
}

// ---------- bridge connection ----------
// Race-safe: every handler is bound to its own socket instance (`ws`) and only
// sends when that socket is OPEN and still current, so overlapping reconnects
// can never send on a socket that is still CONNECTING.
let reconnectTimer = null;

function connect() {
  if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) return;
  let ws;
  try {
    ws = new WebSocket(BRIDGE_URL);
  } catch {
    scheduleReconnect();
    return;
  }
  socket = ws;

  const send = (obj) => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(obj));
      } catch {}
    }
  };

  ws.onopen = async () => {
    if (socket !== ws) return;
    backoff = 1000;
    const ua = (self.navigator && self.navigator.userAgent) || "";
    const profile = chrome.identity ? await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' }) : {};
    if (socket !== ws) return;
    send({ type: "hello", info: { userAgent: ua, ext: `chrome-bridge ${chrome.runtime.getManifest().version}`, profile: profile.email || null } });
  };

  ws.onmessage = async (event) => {
    if (socket !== ws) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === "ping") {
      send({ type: "pong" });
      return;
    }
    if (typeof msg.id === "number") {
      cancelIdleDetach();
      inFlight++;
      try {
        const result = await dispatch(msg.cmd, msg.params, msg.session || "shared");
        send({ id: msg.id, ok: true, result });
      } catch (err) {
        send({ id: msg.id, ok: false, error: String(err && err.message ? err.message : err) });
      } finally {
        inFlight--;
        scheduleIdleDetach();
      }
    }
  };

  ws.onclose = () => {
    if (socket === ws) socket = null;
    scheduleReconnect();
  };
  ws.onerror = () => {
    try {
      ws.close();
    } catch {}
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  backoff = Math.min(backoff * 2, 15000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, backoff);
}

// keep the SW alive / ensure a live socket
chrome.alarms.create("keepalive", { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener(() => {
  if (!socket || socket.readyState === WebSocket.CLOSED) connect();
});

connect();
