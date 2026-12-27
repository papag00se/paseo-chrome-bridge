import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, writeFile, readFile, cp, readdir, rm } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from '../../bridge/node_modules/ws/wrapper.mjs';

// Plain Chromium, not Playwright: Playwright attaches to every page and keeps
// hidden tabs drawing, which hides the hang this covers.
test('a hidden tab in an off-screen window screenshots what it shows now and takes input at once', { timeout: 60000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bridge-shot-'));
  let sway, browser, server, wss;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    await chmod(dir, 0o700);
    await writeFile(path.join(dir, 'sway.conf'), 'output * resolution 1280x720\n');
    const env = { ...process.env, HOME: dir, XDG_RUNTIME_DIR: dir, WLR_BACKENDS: 'headless', WLR_RENDERER: 'pixman', WLR_LIBINPUT_NO_DEVICES: '1' };
    for (const name of ['WAYLAND_DISPLAY', 'SWAYSOCK', 'DISPLAY', 'DBUS_SESSION_BUS_ADDRESS']) delete env[name];
    sway = spawn('sway', ['-c', path.join(dir, 'sway.conf')], { env, stdio: 'ignore' });
    let ipc, wayland;
    for (let i = 0; i < 100 && !(ipc && wayland); i++) {
      await pause(100);
      const entries = await readdir(dir);
      ipc = entries.find(name => /^sway-ipc\..*\.sock$/.test(name));
      wayland = entries.find(name => /^wayland-\d+$/.test(name));
    }
    assert.ok(ipc && wayland, 'isolated compositor started');
    env.WAYLAND_DISPLAY = wayland;
    server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>${req.url}</title>`); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    wss = new WebSocketServer({ server, path: '/ext' });
    let socket, sequence = 0;
    const connected = new Promise(resolve => wss.on('connection', ws => { socket = ws; resolve(); }));
    const extension = path.join(dir, 'extension');
    await cp(process.env.BRIDGE_TEST_EXTENSION_PATH || new URL('../../extension', import.meta.url), extension, { recursive: true });
    const background = path.join(extension, 'background.js');
    await writeFile(background, (await readFile(background, 'utf8')).replace('const BRIDGE_PORT = 8787;', `const BRIDGE_PORT = ${server.address().port};`));
    browser = spawn(process.env.CHROMIUM_PATH || '/usr/bin/chromium', ['--ozone-platform=wayland', '--silent-debugger-extension-api', '--no-sandbox', '--no-first-run',
      `--user-data-dir=${path.join(dir, 'profile')}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`, 'about:blank'], { env, stdio: 'ignore' });
    await Promise.race([connected, pause(15000).then(() => { throw new Error('extension did not connect'); })]);
    const command = (cmd, params = {}, session = 'agent') => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { socket.off('message', onMessage); reject(new Error(`extension timeout: ${cmd}`)); }, 8000);
      function onMessage(raw) {
        const message = JSON.parse(raw);
        if (message.id !== id) return;
        clearTimeout(timer);
        socket.off('message', onMessage);
        if (message.ok) resolve(message.result); else reject(new Error(message.error));
      }
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, cmd, params, session }));
    });
    const evaluate = async expression => (await command('eval', { expression })).value;

    await command('navigate', { url: `${url}agent` });
    await command('navigate', { url: `${url}front` }, 'front');
    await command('focus', {}, 'front'); // the agent tab is now behind this one
    execFileSync('swaymsg', ['-s', path.join(dir, ipc), 'workspace', '9'], { env, stdio: 'ignore' }); // and nothing is on screen
    await pause(2500);
    for (const colour of [[255, 0, 0], [0, 255, 0], [0, 0, 255]]) {
      await evaluate(`(document.body.innerHTML = '<div style="position:fixed;inset:0;background:rgb(${colour})"></div>', true)`);
      const { dataUrl } = await command('screenshot');
      const shot = await evaluate(`new Promise(done => { const image = new Image(); image.onload = () => {
        const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        done({ pixel: [...context.getImageData(image.width >> 1, image.height >> 1, 1, 1).data.slice(0, 3)],
          size: [image.width, image.height], view: [innerWidth * devicePixelRatio, innerHeight * devicePixelRatio] });
      }; image.src = '${dataUrl}'; })`);
      assert.deepEqual(shot.pixel, colour, 'the screenshot shows the page as it is now');
      assert.deepEqual(shot.size, shot.view, 'screenshot pixels match the viewport, which coordinate clicks rely on');
    }

    // Mouse, wheel and key input must have happened by the time the command returns.
    await evaluate(`(() => { window.seen = [];
      document.body.innerHTML = '<input type="checkbox" id="box"><button id="open">open</button><input id="text"><div id="list" style="height:100px;overflow:auto"><div style="height:2000px"></div></div>';
      document.querySelector('#open').onmousedown = () => seen.push('mousedown');
      document.querySelector('#text').onkeydown = event => seen.push('key:' + event.key);
      return true; })()`);
    const now = () => evaluate(`({ seen: seen.splice(0), checked: document.querySelector('#box').checked, scrolled: document.querySelector('#list').scrollTop > 0 })`);
    await command('click', { selector: '#box' });
    assert.equal((await now()).checked, true, 'a click has landed');
    await command('click', { selector: '#open' });
    assert.deepEqual((await now()).seen, ['mousedown'], 'a mouse press has landed');
    await command('click', { selector: '#text' });
    await command('key', { key: 'ArrowDown' });
    assert.deepEqual((await now()).seen, ['key:ArrowDown'], 'a key press has landed');
    await command('scroll', { selector: '#list', deltaY: 300 });
    assert.equal((await now()).scrolled, true, 'a wheel scroll has landed');
  } finally {
    if (browser && browser.exitCode === null) { browser.kill(); await new Promise(resolve => browser.once('exit', resolve)); }
    if (wss) wss.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (sway && sway.exitCode === null) { sway.kill(); await new Promise(resolve => sway.once('exit', resolve)); }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
