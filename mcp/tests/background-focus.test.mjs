import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, writeFile, readFile, cp, readdir, rm } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from '../../bridge/node_modules/ws/wrapper.mjs';
import { chromium } from '@playwright/test';

// Real extension and browser on a separate headless Wayland compositor. Neither
// the user's desktop, Chrome profile, input devices nor download directory is used.
for (const silent of [true, false]) test(`background actions and downloads preserve focus with ${silent ? 'silent' : 'visible'} debugging; explicit focus activates the agent tab`, { timeout: 45000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bridge-focus-'));
  let sway, server, wss, context, otherBrowser;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    await chmod(dir, 0o700);
    await writeFile(path.join(dir, 'sway.conf'), 'output * resolution 1280x720\n');
    const env = { ...process.env, HOME: dir, XDG_RUNTIME_DIR: dir, WLR_BACKENDS: 'headless', WLR_RENDERER: 'pixman', WLR_LIBINPUT_NO_DEVICES: '1' };
    delete env.WAYLAND_DISPLAY; delete env.SWAYSOCK; delete env.DISPLAY; delete env.DBUS_SESSION_BUS_ADDRESS;
    sway = spawn('sway', ['-c', path.join(dir, 'sway.conf')], { env, stdio: 'ignore' });
    let ipc, wayland;
    for (let i = 0; i < 100; i++) {
      const entries = await readdir(dir);
      ipc = entries.find(name => /^sway-ipc\..*\.sock$/.test(name));
      wayland = entries.find(name => /^wayland-\d+$/.test(name));
      if (ipc && wayland) break;
      if (sway.exitCode !== null) throw new Error('isolated compositor exited');
      await pause(100);
    }
    assert.ok(ipc && wayland, 'isolated compositor started');
    Object.assign(env, { SWAYSOCK: path.join(dir, ipc), WAYLAND_DISPLAY: wayland, XDG_SESSION_TYPE: 'wayland' });
    const swaymsg = (...args) => execFileSync('swaymsg', ['-s', env.SWAYSOCK, ...args], { env, encoding: 'utf8' });
    const focused = () => {
      const walk = node => node.focused ? node : [...(node.nodes || []), ...(node.floating_nodes || [])].map(walk).find(Boolean);
      const node = walk(JSON.parse(swaymsg('-t', 'get_tree')));
      return { id: node?.id, name: node?.name };
    };
    let downloaded = false;
    server = http.createServer((req, res) => {
      if (req.url === '/download') {
        downloaded = true;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="probe.txt"' });
        res.end('focus test');
      } else {
        res.end(`<title>AgentTarget</title><button id="button" onclick="document.querySelector('#input').value='clicked'">Click</button><input id="input"><div id="editor" contenteditable="true"></div><button id="send" onclick="document.querySelector('#sent').textContent='sent'">Send</button><span id="sent"></span><button id="viewer" onclick="document.querySelector('#viewer-dialog').hidden=false">View image</button><div id="viewer-dialog" hidden><button id="blob-download" onclick="try { const a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob(['image data'],{type:'image/png'}));a.download='image.png';window.blobDownloaded=true;a.click() } catch(e) { window.blobError=String(e) }">Download image</button></div><a id="download" href="/download">Download</a>`);
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    wss = new WebSocketServer({ server, path: '/ext' });
    let socket, sequence = 0;
    const pending = new Map();
    const connected = new Promise(resolve => wss.on('connection', ws => {
      socket = ws;
      ws.on('message', raw => {
        const message = JSON.parse(raw);
        if (message.type === 'ping') return ws.send(JSON.stringify({ type: 'pong' }));
        pending.get(message.id)?.(message);
      });
      resolve();
    }));
    const extension = path.join(dir, 'extension');
    await cp(new URL('../../extension', import.meta.url), extension, { recursive: true });
    const background = path.join(extension, 'background.js');
    const source = await readFile(background, 'utf8');
    assert.ok(source.includes('const BRIDGE_PORT = 8787;'));
    await writeFile(background, source.replace('const BRIDGE_PORT = 8787;', `const BRIDGE_PORT = ${port};`));
    const browserArgs = ['--ozone-platform=wayland', '--no-sandbox'];
    context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: false, env,
      downloadsPath: path.join(dir, 'downloads'),
      args: [...browserArgs, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, ...(silent ? ['--silent-debugger-extension-api'] : [])],
    });
    await Promise.race([connected, pause(10000).then(() => { throw new Error('extension did not connect'); })]);
    const command = (cmd, params = {}, session = 'focus-test') => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`extension timeout: ${cmd}`)); }, 10000);
      pending.set(id, message => {
        pending.delete(id); clearTimeout(timer);
        if (message.ok) resolve(message.result); else reject(new Error(message.error));
      });
      socket.send(JSON.stringify({ id, cmd, params, session }));
    });
    await command('navigate', { url: `http://127.0.0.1:${port}/`, waitMs: 500 });
    const agentPage = (await Promise.all(context.pages().map(async page => [page, await page.title()]))).find(([, title]) => title === 'AgentTarget')?.[0];
    assert.ok(agentPage, 'agent page exists');
    const downloads = [];
    agentPage.on('download', download => downloads.push(download));
    const foreground = await context.newPage();
    await foreground.setContent('<title>FocusKeeperUnique</title><input autofocus value="untouched">');
    await foreground.bringToFront();
    await pause(300);
    const before = focused();
    assert.match(before.name, /FocusKeeperUnique/);
    await command('navigate', { url: `http://127.0.0.1:${port}/`, waitMs: 500 }, 'second-agent');
    await pause(150);
    assert.deepEqual(focused(), before, 'creating and grouping another agent tab must not activate it');
    for (const [cmd, params] of [
      ['snapshot', { focus: true }], ['click', { selector: '#button' }],
      ['type', { selector: '#input', text: 'hello', perCharMinMs: 0, perCharMaxMs: 0 }],
      ['fill', { selector: '#editor', text: 'image request' }], ['click', { selector: '#send' }],
      ['click', { selector: '#viewer' }], ['screenshot', {}], ['click', { selector: '#blob-download' }],
      ['click', { selector: '#download' }],
    ]) {
      await command(cmd, params);
      await pause(150);
      assert.deepEqual(focused(), before, `${cmd} must not activate the agent tab`);
    }
    assert.equal(downloaded, true, 'download reached the server');
    assert.equal(downloads.length, 2, 'both downloads were received by the browser');
    for (const download of downloads) assert.equal(await download.failure(), null);
    assert.deepEqual(await Promise.all(downloads.map(async download => (await readFile(await download.path(), 'utf8')))), ['image data', 'focus test']);
    assert.equal(await agentPage.locator('#sent').textContent(), 'sent');
    assert.equal(await agentPage.evaluate(() => window.blobDownloaded), true, `image download was initiated: ${await agentPage.evaluate(() => window.blobError)}`);
    assert.equal(await foreground.locator('input').inputValue(), 'untouched');
    await command('focus');
    await pause(200);
    assert.match(focused().name, /AgentTarget/, 'explicit focus activates the agent tab');

    otherBrowser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: false, env, args: browserArgs });
    const other = await otherBrowser.newPage();
    await other.setContent('<title>OtherApplicationUnique</title>');
    await pause(300);
    swaymsg('[title="OtherApplicationUnique"]', 'focus');
    await pause(100);
    const otherFocus = focused();
    assert.match(otherFocus.name, /OtherApplicationUnique/);
    for (const [cmd, params] of [
      ['navigate', { url: `http://127.0.0.1:${port}/`, waitMs: 500 }],
      ['click', { selector: '#button' }],
      ['fill', { selector: '#editor', text: 'background message' }],
      ['click', { selector: '#viewer' }],
      ['click', { selector: '#blob-download' }],
      ['click', { selector: '#download' }],
      ['screenshot', {}],
    ]) {
      await command(cmd, params);
      await pause(150);
      assert.deepEqual(focused(), otherFocus, `${cmd} must not focus Chrome from another window`);
    }
  } finally {
    if (otherBrowser) await otherBrowser.close();
    if (context) await context.close();
    if (wss) wss.close();
    if (server) await new Promise(resolve => server.close(resolve));
    if (sway && sway.exitCode === null) { sway.kill(); await new Promise(resolve => sway.once('exit', resolve)); }
    await rm(dir, { recursive: true, force: true });
  }
});
