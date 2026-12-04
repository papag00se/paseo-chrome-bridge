import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "@playwright/test";
import { inspectPage } from "../browser-tools.mjs";
import { fetchPage } from "../../bridge/page-fetch.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

test("fetch waits after navigation, before extraction, including explicit zero", async () => {
  for (const waitMs of [0, 2000]) {
    const steps = [];
    const result = await fetchPage({ url: "https://example.test", waitMs }, async (method, params) => {
      steps.push([method, params]);
      return { text: "hydrated page" };
    }, async delay => steps.push(["wait", delay]));
    assert.deepEqual(steps, [
      ["navigate", { url: "https://example.test", waitMs: 15000 }],
      ["wait", waitMs],
      ["snapshot", { maxChars: 20000 }],
    ]);
    assert.equal(result.text, "hydrated page");
  }
  await assert.rejects(fetchPage({ url: "https://example.test", waitMs: -1 }, () => assert.fail()), /invalid_waitMs/);
});

test("browser snapshot selectors address real controls and omit hidden controls and input values", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", headless: true, args: ["--disable-gpu"] });
  try {
    const page = await browser.newPage();
    await page.setContent(`<title>Editor</title><main>
      <label for="url">Destination</label><input id="url" value="PRIVATE_VALUE">
      <input type="password" value="PRIVATE_PASSWORD" aria-label="Password">
      <button id="edit:page">Edit</button><button>Preview</button>
      <button disabled>Save</button><button style="display:none">Hidden</button>
      <input type="hidden" value="HIDDEN_VALUE"><a href="https://example.test">Public page</a>
      <input id="checked" type="checkbox" checked><input id="unchecked" type="radio">
      <select id="month"><option value="SECRET_OPTION_VALUE">Choose</option><option selected>February</option><optgroup disabled><option>Locked</option></optgroup></select>
      <div role="option" id="custom-option">Custom choice</div>
      <label id="file-label" for="file">Upload a file</label><input id="file" type="file" style="display:none">
    </main>`);
    const snapshot = await page.evaluate(({ source }) => (0, eval)(`(${source})(20000,150)`), { source: inspectPage.toString() });
    assert.equal(snapshot.title, "Editor");
    assert.equal(snapshot.elements.find(el => el.label === "Destination").selector, "#url");
    assert.equal(snapshot.elements.find(el => el.label === "Save").disabled, true);
    assert.equal(snapshot.elements.some(el => el.label === "Hidden"), false);
    assert.equal(snapshot.elements.find(el => el.selector === '#checked').checked, true);
    assert.equal(snapshot.elements.find(el => el.selector === '#unchecked').checked, false);
    const month = snapshot.elements.find(el => el.selector === '#month');
    assert.deepEqual(month.options, [
      {index: 0, label: 'Choose', selected: false, disabled: false},
      {index: 1, label: 'February', selected: true, disabled: false},
      {index: 2, label: 'Locked', selected: false, disabled: true},
    ]);
    assert.equal(snapshot.elements.find(el => el.selector === '#custom-option').role, 'option');
    assert.equal(snapshot.elements.find(el => el.selector === '#file-label').label, 'Upload a file');
    assert.equal(snapshot.elements.some(el => el.selector === '#file'), false);
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_VALUE|PRIVATE_PASSWORD|HIDDEN_VALUE|SECRET_OPTION_VALUE/);
    for (const element of snapshot.elements) assert.equal(await page.locator(element.selector).count(), 1);
    await page.locator(snapshot.elements.find(el => el.label === "Edit").selector).click();
    const limited = await page.evaluate(({ source }) => (0, eval)(`(${source})(500,1)`), { source: inspectPage.toString() });
    assert.equal(limited.elements.length, 1);
    assert.equal(limited.elementsTruncated, true);
  } finally {
    await browser.close();
  }
});

test("MCP stdio end-to-end: discovery, typed commands, image output, errors, session and rate limits", async () => {
  const calls = [];
  const sessionLinks = [];
  let rateLimited = false;
  let timedOut = false;
  const bridge = http.createServer(async (req, res) => {
    if (req.url.startsWith("/session")) {
      sessionLinks.push(new URL(req.url, "http://x").searchParams.get("id"));
      res.writeHead(200);
      res.write("open\n");
      return; // held open, like the real bridge
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    calls.push(request);
    if (rateLimited) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "23" });
      return res.end(JSON.stringify({ ok: false, error: "RATE_LIMITED", retryAfterMs: 22_400 }));
    }
    if (timedOut) {
      res.writeHead(504, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "extension_timeout" }));
    }
    let result = { received: request.method };
    if (request.method === "profiles") result = { profiles: ["papa.goose@koralabs.io", "other@example.com"], selected: null };
    if (request.method === "selectProfile") result = { selected: request.params.profile };
    if (request.method === "eval") result = { value: { title: "Authenticated editor", elements: [] } };
    if (request.method === "screenshot") result = { dataUrl: `data:image/png;base64,${png}` };
    if (request.method === "waitText") result = { found: false };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(request.params?.selector === "#missing"
      ? { ok: false, error: "selector_not_found" }
      : request.method === "selectProfile" && request.params.profile === "missing@example.com"
        ? { ok: false, error: "profile_not_connected" } : { ok: true, result }));
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../server.mjs", import.meta.url))],
    env: { ...process.env, BRIDGE_PORT: String(bridge.address().port), BRIDGE_TOKEN: "" },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ["web_search", "web_fetch", "web_snapshot", "web_click", "web_upload", "web_type", "web_fill", "web_select", "web_focus", "web_scroll", "web_key", "web_wait", "web_screenshot", "web_profile", "web_dialog_status", "web_dialog_handle"].sort());
    const profiles = await client.callTool({ name: "web_profile", arguments: {} });
    assert.deepEqual(JSON.parse(profiles.content[0].text), { profiles: ["papa.goose@koralabs.io", "other@example.com"], selected: null });
    const selected = await client.callTool({ name: "web_profile", arguments: { profile: "papa.goose@koralabs.io" } });
    assert.deepEqual(JSON.parse(selected.content[0].text), { selected: "papa.goose@koralabs.io" });
    const missingProfile = await client.callTool({ name: "web_profile", arguments: { profile: "missing@example.com" } });
    assert.equal(missingProfile.isError, true);
    assert.match(missingProfile.content[0].text, /profile_not_connected/);
    const snapshot = await client.callTool({ name: "web_snapshot", arguments: {} });
    assert.equal(JSON.parse(snapshot.content[0].text).title, "Authenticated editor");
    assert.equal(calls.at(-1).method, "eval");
    assert.match(calls.at(-1).params.expression, /20000,150/);
    const session = calls.at(-1).session;
    assert.match(session, /^[0-9a-f-]{36}$/);
    assert.deepEqual(sessionLinks, [session]);
    await client.callTool({ name: "web_click", arguments: { selector: "#edit" } });
    assert.deepEqual(calls.at(-1), { method: "click", params: { selector: "#edit" }, session });
    await client.callTool({name: 'web_click', arguments: {x: 10, y: 20, clickCount: 2}});
    assert.deepEqual(calls.at(-1).params, {x: 10, y: 20, clickCount: 2});
    const beforeInvalidClick = calls.length;
    for (const choice of [{}, {x: 10}, {selector: '#edit', x: 10, y: 20}]) {
      const invalid = await client.callTool({name: 'web_click', arguments: choice});
      assert.equal(invalid.isError, true);
    }
    assert.equal(calls.length, beforeInvalidClick);
    const fixture = fileURLToPath(new URL('./browser-tools.test.mjs', import.meta.url));
    await client.callTool({name: 'web_upload', arguments: {selector: '#upload', path: fixture}});
    assert.deepEqual(calls.at(-1), {method: 'upload', params: {selector: '#upload', path: fixture}, session});
    const beforeInvalidUpload = calls.length;
    for (const invalidPath of ['relative.txt', '/definitely-not-a-real-file', '/']) {
      const invalid = await client.callTool({name: 'web_upload', arguments: {selector: '#upload', path: invalidPath}});
      assert.equal(invalid.isError, true);
    }
    assert.equal(calls.length, beforeInvalidUpload);
    await client.callTool({name: 'web_scroll', arguments: {selector: '#list', deltaY: 200}});
    assert.equal(calls.at(-1).method, 'scroll');
    assert.deepEqual(calls.at(-1).params, {selector: '#list', deltaX: 0, deltaY: 200});
    await client.callTool({ name: "web_type", arguments: { selector: "#url", text: "hello", clearFirst: true } });
    assert.deepEqual(calls.at(-1).params, { selector: "#url", text: "hello", clearFirst: true, perCharMinMs: 10, perCharMaxMs: 25 });
    await client.callTool({ name: 'web_fill', arguments: {selector: '#history', text: 'Long work history. '.repeat(200)} });
    assert.deepEqual(calls.at(-1).params, {selector: '#history', text: 'Long work history. '.repeat(200)});
    assert.equal(calls.at(-1).method, 'fill');
    for (const choice of [{label: 'February'}, {value: '2'}, {index: 2}]) {
      await client.callTool({name: 'web_select', arguments: {selector: '#month', ...choice}});
      assert.equal(calls.at(-1).method, 'select');
      assert.deepEqual(calls.at(-1).params, {selector: '#month', ...choice});
    }
    const beforeInvalidSelect = calls.length;
    for (const choice of [{}, {label: 'February', index: 2}, {index: -1}]) {
      const invalid = await client.callTool({name: 'web_select', arguments: {selector: '#month', ...choice}});
      assert.equal(invalid.isError, true);
    }
    assert.equal(calls.length, beforeInvalidSelect);
    await client.callTool({name: 'web_key', arguments: {key: 'ArrowDown', repeat: 3}});
    assert.deepEqual(calls.at(-1).params, {key: 'ArrowDown', modifiers: [], repeat: 3});
    await client.callTool({name: 'web_key', arguments: {key: 'a', modifiers: ['Control']}});
    assert.deepEqual(calls.at(-1).params, {key: 'a', modifiers: ['Control'], repeat: 1});
    await client.callTool({name: 'web_focus', arguments: {}});
    assert.equal(calls.at(-1).method, 'focus');
    await client.callTool({name: 'web_dialog_status', arguments: {}});
    assert.equal(calls.at(-1).method, 'dialog_status');
    await client.callTool({name: 'web_dialog_handle', arguments: {id: '1', decision: 'cancel'}});
    assert.deepEqual(calls.at(-1), {method: 'dialog_handle', params: {id: '1', decision: 'cancel'}, session});
    const beforeInvalidDialog = calls.length;
    for (const args of [{id: '1'}, {id: '1', decision: 'leave'}, {decision: 'accept'}]) {
      assert.equal((await client.callTool({name: 'web_dialog_handle', arguments: args})).isError, true);
    }
    assert.equal(calls.length, beforeInvalidDialog);
    const image = await client.callTool({ name: "web_screenshot", arguments: {} });
    assert.deepEqual(image.content[0], { type: "image", mimeType: "image/png", data: png });
    const wait = await client.callTool({ name: "web_wait", arguments: { text: "Ready", timeoutMs: 10 } });
    assert.equal(JSON.parse(wait.content[0].text).found, false);
    const missing = await client.callTool({ name: "web_click", arguments: { selector: "#missing" } });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /selector_not_found/);
    timedOut = true;
    for (const call of [{name: 'web_fetch', arguments: {url: 'https://example.test'}}, {name: 'web_snapshot', arguments: {}}]) {
      const timeout = await client.callTool(call);
      assert.equal(timeout.isError, true);
      assert.match(timeout.content[0].text, /extension_timeout/);
      assert.match(timeout.content[0].text, /web_dialog_status/);
      assert.match(timeout.content[0].text, /web_dialog_handle/);
      assert.match(timeout.content[0].text, /cancel preserves the page/);
      assert.match(timeout.content[0].text, /null status does not rule out/);
      assert.match(timeout.content[0].text, /verify before repeating/);
    }
    timedOut = false;
    await client.callTool({name: 'web_dialog_status', arguments: {}});
    assert.equal(calls.at(-1).method, 'dialog_status');
    assert.ok(calls.every(call => call.session === session));
    assert.deepEqual(sessionLinks, [session]); // one held connection for the agent's lifetime
    rateLimited = true;
    const limited = await client.callTool({ name: "web_search", arguments: { query: "ramen" } });
    assert.equal(limited.isError, true);
    assert.match(limited.content[0].text, /^RATE_LIMITED — retry in 23 seconds/);
    assert.match(limited.content[0].text, /call this same tool again with the same arguments/);
    rateLimited = false;
    const count = calls.length;
    const invalid = await client.callTool({ name: "web_click", arguments: { selector: "" } });
    assert.equal(invalid.isError, true);
    assert.equal(calls.length, count);
  } finally {
    await client.close();
    await new Promise(resolve => bridge.close(resolve));
  }
});
