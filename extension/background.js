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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => Math.floor(min + Math.random() * Math.max(0, max - min));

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
      const keyCode = /^[a-zA-Z0-9]$/.test(first) ? first.toUpperCase().charCodeAt(0) : 0;
      const key = { key: first, code: keyCode ? (/^[0-9]$/.test(first) ? 'Digit' : 'Key') + first.toUpperCase() : 'Unidentified', windowsVirtualKeyCode: keyCode };
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: first, unmodifiedText: first });
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      const initialized = await evaluate(tabId, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el || document.activeElement !== el) throw new Error('field_changed_during_clear');
        return (el.isContentEditable ? el.textContent : el.value) === ${JSON.stringify(first)};
      })()`);
      if (!initialized) throw new Error('field_clear_not_applied');
      remainder = text.slice(first.length);
    }
  }
  const min = p.perCharMinMs ?? 55;
  const max = p.perCharMaxMs ?? 180;
  for (const chunk of p.instant ? [remainder] : remainder) {
    if (chunk) await cdp(tabId, "Input.insertText", { text: chunk });
    if (!p.instant) await sleep(jitter(min, max));
  }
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
  const base = { windowsVirtualKeyCode: k.keyCode, key: k.key, code: k.code, modifiers };
  // Google and other JS-heavy forms may ignore rawKeyDown for Enter. A normal
  // keyDown is the browser event path that triggers the focused form's submit.
  // Only a bare Control or Meta chord is an edit shortcut (Shift/Alt variants are different commands).
  const command = modifiers === MODIFIERS.Control || modifiers === MODIFIERS.Meta ? EDIT_COMMANDS[String(p.key).toLowerCase()] : undefined;
  for (let i = 0; i < repeat; i++) {
    await cdp(tabId, "Input.dispatchKeyEvent", {
      type: "keyDown", ...base,
      ...(k.text && !(modifiers & 7) ? { text: k.text, unmodifiedText: k.text } : {}),
      ...(command ? { commands: [command] } : {}),
    });
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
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
    await cmdKey(tabId, { key: 'Home' });
    for (let i = 0; i < target.steps; i++) await cmdKey(tabId, { key: 'ArrowDown' });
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
  return cmdType(tabId, { ...p, clearFirst: true, instant: true });
}

async function cmdFocus(tabId) {
  const tab = await chrome.tabs.get(tabId);
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { focused: true };
}

async function pointerTarget(tabId, p) {
  const coordinates = p.x !== undefined || p.y !== undefined;
  if ((p.selector !== undefined) === coordinates) throw new Error('provide_selector_or_coordinates');
  if (coordinates) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error('invalid_coordinates');
    const inside = await evaluate(tabId, `${p.x} >= 0 && ${p.y} >= 0 && ${p.x} < innerWidth && ${p.y} < innerHeight`);
    if (!inside) throw new Error('coordinates_outside_viewport');
    return {x: p.x, y: p.y};
  }
  const rect = await evaluate(
    tabId,
    `(() => { const el = document.querySelector(${JSON.stringify(
      p.selector,
    )}); if (!el) return null;
      if (el instanceof HTMLOptionElement) throw new Error('use_web_select_for_native_options');
      if (el.matches(':disabled,[aria-disabled="true"]')) throw new Error('control_disabled');
      el.scrollIntoView({block:'center', behavior:'instant'});
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === 'hidden') throw new Error('control_not_visible');
      const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
      const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(hit === el || el.contains(hit))) throw new Error('control_obscured');
      return {x, y}; })()`,
  );
  if (!rect) throw new Error("selector_not_found");
  return rect;
}

async function cmdClick(tabId, p) {
  const button = p.button ?? 'left';
  const clickCount = p.clickCount ?? 1;
  if (!['left', 'right', 'middle'].includes(button) || !Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) throw new Error('invalid_click');
  const rect = await pointerTarget(tabId, p);
  const opts = { x: rect.x, y: rect.y, button, clickCount };
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", ...opts });
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...opts });
  return p.selector !== undefined ? { clicked: p.selector } : {clicked: rect};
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
  const rect = p.selector !== undefined ? await pointerTarget(tabId, {selector: p.selector})
    : await evaluate(tabId, '({x: innerWidth / 2, y: innerHeight / 2})');
  await cdp(tabId, 'Input.dispatchMouseEvent', {type: 'mouseWheel', ...rect, deltaX, deltaY});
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
  const info = await evaluate(
    tabId,
    `(() => {
      const seen = new Set();
      const uniq = [];
      for (const a of Array.from(document.querySelectorAll('a'))) {
        if (!a.querySelector('h3') || !/^https?:/.test(a.href) || seen.has(a.href)) continue;
        seen.add(a.href); uniq.push(a);
      }
      const a = uniq[${idx}];
      if (!a) return null;
      a.scrollIntoView({ block: 'center' });
      const r = a.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 12), href: a.href, title: (a.querySelector('h3') || {}).innerText || '' };
    })()`,
  );
  if (!info) throw new Error('result_not_found');

  await sleep(jitter(300, 900));
  const opts = { x: info.x, y: info.y, button: 'left', clickCount: 1 };
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: info.x, y: info.y });
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...opts });
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...opts });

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
