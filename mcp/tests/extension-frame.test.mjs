import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, cp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from '../../bridge/node_modules/ws/wrapper.mjs';
import { chromium } from '@playwright/test';

test('foreign extension frames do not prevent agent input or erase a draft', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bridge-extension-frame-'));
  let context, server, wss;
  try {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Bridge fixture</title><input id="draft"><iframe id="ordinary" src="about:blank"></iframe>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    wss = new WebSocketServer({ server, path: '/ext' });
    let socket;
    const connected = new Promise(resolve => wss.on('connection', ws => { socket = ws; resolve(); }));
    const bridge = path.join(dir, 'bridge');
    const fixture = path.join(dir, 'fixture');
    await cp(process.env.BRIDGE_TEST_EXTENSION_PATH || new URL('../../extension', import.meta.url), bridge, { recursive: true });
    await mkdir(fixture);
    const background = path.join(bridge, 'background.js');
    const source = await readFile(background, 'utf8');
    await writeFile(background, source.replace('const BRIDGE_PORT = 8787;', `const BRIDGE_PORT = ${port};`));
    await writeFile(path.join(fixture, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Frame Fixture', version: '1.0', background: { service_worker: 'background.js' }, web_accessible_resources: [{ resources: ['frame.html'], matches: ['<all_urls>'] }] }));
    await writeFile(path.join(fixture, 'background.js'), '');
    await writeFile(path.join(fixture, 'frame.html'), '<p>Other extension</p>');
    context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true,
      args: ['--no-sandbox', `--disable-extensions-except=${bridge},${fixture}`, `--load-extension=${bridge},${fixture}`],
    });
    await Promise.race([connected, new Promise((_, reject) => setTimeout(() => reject(new Error('extension did not connect')), 10000).unref())]);
    let fixtureId;
    for (const worker of context.serviceWorkers()) {
      if (await worker.evaluate(() => chrome.runtime.getManifest().name) === 'Frame Fixture') fixtureId = new URL(worker.url()).host;
    }
    assert.ok(fixtureId, 'fixture extension started');
    let sequence = 0;
    const command = (cmd, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { socket.off('message', onMessage); reject(new Error(`extension timeout: ${cmd}`)); }, 8000);
      function onMessage(raw) {
        const message = JSON.parse(raw);
        if (message.id !== id) return;
        clearTimeout(timer);
        socket.off('message', onMessage);
        if (message.ok) resolve(message.result); else reject(new Error(`${cmd}: ${message.error}`));
      }
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, cmd, params, session: 'frame-test' }));
    });
    await command('navigate', { url: `http://127.0.0.1:${port}/`, waitMs: 500 });
    const page = context.pages().find(p => p.url() === `http://127.0.0.1:${port}/`);
    assert.ok(page);
    await command('fill', { selector: '#draft', text: 'unsent draft' });
    await page.waitForTimeout(2500); // Let the bridge detach before reproducing the next attach.
    await page.evaluate(id => {
      const host = document.createElement('div');
      host.id = 'other-extension-host';
      const shadow = host.attachShadow({ mode: 'closed' });
      const frame = document.createElement('iframe');
      frame.src = `chrome-extension://${id}/frame.html`;
      shadow.append(frame);
      document.body.append(host);
    }, fixtureId);
    const otherPage = await context.newPage();
    await otherPage.goto(`http://127.0.0.1:${port}/`);
    await otherPage.evaluate(id => {
      const frame = document.createElement('iframe');
      frame.id = 'other-tab-extension-frame';
      frame.src = `chrome-extension://${id}/frame.html`;
      document.body.append(frame);
    }, fixtureId);
    await page.waitForTimeout(300);
    await command('snapshot');
    assert.equal(await page.locator('#draft').inputValue(), 'unsent draft');
    assert.equal(await page.locator('#ordinary').count(), 1, 'ordinary page iframe is preserved');
    assert.equal(await page.locator('#other-extension-host').count(), 1, 'only the conflicting frame is removed');
    assert.equal(await otherPage.locator('#other-tab-extension-frame').count(), 1, 'another tab is untouched');
    await command('fill', { selector: '#draft', text: 'updated draft' });
    assert.equal(await page.locator('#draft').inputValue(), 'updated draft');

    // A password-manager style popup that opens on focus, while the command runs.
    await page.evaluate(id => {
      const field = document.querySelector('#draft');
      field.blur();
      field.addEventListener('focus', () => {
        const frame = document.createElement('iframe');
        frame.id = 'focus-popup';
        frame.src = `chrome-extension://${id}/frame.html`;
        document.body.append(frame);
      }, { once: true });
    }, fixtureId);
    await command('fill', { selector: '#draft', text: 'typed despite the popup' });
    assert.equal(await page.locator('#draft').inputValue(), 'typed despite the popup');
    assert.equal(await page.locator('#focus-popup').count(), 0);

    // Bitwarden builds its menu button and its menu list as separate frames,
    // each the first time it is needed, so one command can be cut off twice.
    const popupOn = (selector, type, delay) => page.evaluate(([id, selector, type, delay]) => {
      const field = document.querySelector(selector);
      field.blur();
      const open = () => {
        const frame = document.createElement('iframe');
        frame.src = `chrome-extension://${id}/frame.html`;
        document.body.append(frame);
      };
      field.addEventListener(type, () => delay ? setTimeout(open, delay) : open(), { once: true });
    }, [fixtureId, selector, type, delay]);
    await popupOn('#draft', 'focus');
    await popupOn('#draft', 'input');
    await command('fill', { selector: '#draft', text: 'typed despite both' });
    assert.equal(await page.locator('#draft').inputValue(), 'typed despite both');

    // A popup that opens just after a click cuts the connection once the click
    // has happened: it must be reported as done, not failed.
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'once';
      button.textContent = 'Once';
      window.presses = 0;
      button.addEventListener('click', () => { window.presses++; });
      document.body.append(button);
    });
    await popupOn('#once', 'click', 20);
    await command('click', { selector: '#once' });
    assert.equal(await page.evaluate(() => window.presses), 1);

    // The same for a file the page has already taken.
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<button id="attach">Attach</button><input type="file" id="file" hidden>');
      document.querySelector('#attach').onclick = () => document.querySelector('#file').click();
    });
    await popupOn('#file', 'change', 20);
    await command('upload', { selector: '#attach', path: background });
    assert.equal(await page.locator('#file').evaluate(input => input.files.length), 1);
  } finally {
    if (context) await context.close();
    if (wss) wss.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
