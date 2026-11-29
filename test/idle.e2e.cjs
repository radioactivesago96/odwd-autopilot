// The whole app: logging out when idle, and fetching an update. The diary and GitHub are both
// imitated on this PC; nothing leaves it. The window is placed off screen.
const { app } = require('electron');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const mock = require('./mock-site/server');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(label, check, limit = 20000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error('Timed out waiting for: ' + label);
}

const shots = process.env.ODWD_SHOTS;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'odwd-idle-'));
const programs = fs.mkdtempSync(path.join(os.tmpdir(), 'odwd-program-'));
const deadline = setTimeout(() => { console.error('idle e2e: timed out'); app.exit(1); }, 150000);

// A pretend GitHub: the newest release and its file.
function releases(file) {
  const server = http.createServer((req, res) => {
    const origin = 'http://127.0.0.1:' + server.address().port;
    if (req.url === '/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        tag_name: 'v9.9.9', draft: false, prerelease: false, assets: [{
          name: 'ODWD-Autopilot.exe', state: 'uploaded', size: file.length,
          digest: 'sha256:' + crypto.createHash('sha256').update(file).digest('hex'),
          browser_download_url: origin + '/moved'
        }]
      }));
    }
    // GitHub sends downloads on to another address.
    if (req.url === '/moved') { res.writeHead(302, { location: origin + '/file' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(file);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  const server = await mock.start();
  const newFile = crypto.randomBytes(3 * 1024 * 1024);
  const github = await releases(newFile);
  fs.writeFileSync(path.join(programs, 'ODWD-Autopilot.exe'), 'the old program');
  process.env.ODWD_URL = server.url + '/odwd/index.php';
  process.env.ODWD_DATA = data;
  process.env.ODWD_OFFSCREEN = '1';
  process.env.ODWD_IDLE_MS = '2500';
  process.env.ODWD_UPDATE_URL = 'http://127.0.0.1:' + github.address().port + '/latest';
  process.env.ODWD_UPDATE_EXE = path.join(programs, 'ODWD-Autopilot.exe');
  global.odwdTestUsing = true;
  const created = new Promise((resolve) => app.once('browser-window-created', (event, win) => resolve(win)));
  require('../src/main/main');
  const win = await created;
  const panel = win.webContents;
  const errors = [];
  panel.on('console-message', (event, level, message) => { if (level >= 3) errors.push(message); });
  const ui = (code) => panel.executeJavaScript('(() => {' + code + '})()', true);
  const count = (selector) => ui('return document.querySelectorAll(' + JSON.stringify(selector) + ').length');
  const click = (selector) => ui('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const text = (selector) => ui('const el = document.querySelector(' + JSON.stringify(selector) + '); return el ? el.textContent : ""');
  const key = (code) => { panel.sendInputEvent({ type: 'keyDown', keyCode: code }); panel.sendInputEvent({ type: 'keyUp', keyCode: code }); };
  const shot = async (name) => { if (shots) { await sleep(400); fs.writeFileSync(path.join(shots, name), (await panel.capturePage()).toPNG()); } };

  console.log('start screen');
  await until('panel', async () => !panel.isLoading() && (await ui('return !!window.keygenFont').catch(() => false)));
  key('Space');
  await until('reminder', () => ui('return !document.querySelector("#agree").disabled'), 5000);
  await click('#agree');
  await until('section', () => ui('return !document.querySelector("#chooser button").disabled'), 3000);
  await click('#chooser button[data-section="lab"]');
  await until('site view', async () => win.getBrowserViews().length === 1);
  const view = win.getBrowserViews()[0].webContents;
  const onLogin = () => view.executeJavaScript('!!document.querySelector("#password")').catch(() => false);
  async function logIn() {
    await until('login page', onLogin);
    await view.executeJavaScript('document.querySelector("form").submit()');
    await until('logged in', async () => /ready/i.test(await text('#site')));
  }
  // The app is left alone until it has logged out, then used again.
  async function leaveAlone(expected) {
    global.odwdTestUsing = false;
    await until('logged out (' + expected + ')', async () => server.logouts() === expected && (await onLogin()) &&
      /Logged out after 1 minute without use/.test(await text('#notice')), 15000);
  }

  console.log('an update is downloaded');
  await until('update ready', async () => /Version 9\.9\.9 is ready/.test(await text('#update')), 20000);
  assert.ok(fs.readFileSync(path.join(programs, 'ODWD-Autopilot-update.exe')).equals(newFile));
  assert.equal(fs.readFileSync(path.join(programs, 'ODWD-Autopilot.exe'), 'utf8'), 'the old program', 'replaced only after closing');
  assert.equal(await ui('return document.querySelector("#update-restart").hidden'), false);
  await shot('u1-update-ready.png');
  await click('#about');
  assert.match(await text('#update-status'), /9\.9\.9 is ready/);
  assert.equal(await ui('return document.querySelector("#check-update").disabled'), true);
  await shot('u2-about.png');
  await click('#about-close');

  console.log('idle: logs out and unticks the duties');
  await logIn();
  await click('#add');
  await ui('document.querySelector("#f-date").value = "2026-11-02"; document.querySelector("#f-shift").value = "7-3"; document.querySelector("#f-hema").value = "2";');
  await click('#form-save');
  await until('a duty', async () => (await count('.duty input.pick:checked')) === 1);
  await leaveAlone(1);
  assert.equal(await count('.duty input.pick:checked'), 0);
  await shot('i1-logged-out.png');
  await view.loadURL(server.url + '/odwd/index.php');
  assert.equal(await onLogin(), true, 'the login is forgotten');

  console.log('use keeps the login');
  global.odwdTestUsing = true;
  await logIn();
  await sleep(5000);
  assert.equal(server.logouts(), 1);
  assert.equal(await onLogin(), false);

  console.log('idle with the preview open');
  await click('#select-all');
  await until('ticked', async () => (await count('.duty input.pick:checked')) === 1);
  key('F8');
  await until('preview', async () => (await count('#preview:not([hidden])')) === 1);
  await leaveAlone(2);
  await until('preview closed', async () => (await count('#preview:not([hidden])')) === 0 && win.getBrowserViews().length === 1);
  assert.equal(server.saved().length, 0);

  console.log('a running autopilot is not idle');
  global.odwdTestUsing = true;
  await logIn();
  await click('.speed button[data-speed="slow"]');
  await click('#select-all');
  await until('ticked', async () => (await count('.duty input.pick:checked')) === 1);
  key('F8');
  await until('preview', async () => (await count('#preview:not([hidden])')) === 1);
  await click('#preview-start');
  await until('running', () => ui('return !document.querySelector("#stop").disabled'));
  global.odwdTestUsing = false;
  const began = Date.now();
  await until('all saved', async () => server.saved().length === 5, 90000);
  assert.ok(Date.now() - began > 5000, 'the run was longer than the idle limit');
  assert.equal(server.logouts(), 2, 'not logged out while saving');
  await leaveAlone(3);

  console.log('idle while waiting for Save');
  global.odwdTestUsing = true;
  await logIn();
  await click('#add');
  await ui('document.querySelector("#f-date").value = "2026-11-04"; document.querySelector("#f-shift").value = "7-3"; document.querySelector("#f-hema").value = "3";');
  await click('#form-save');
  await until('ticked', async () => (await count('.duty input.pick:checked')) >= 1);
  await click('#select-none');
  await until('none', async () => (await count('.duty input.pick:checked')) === 0);
  await ui('document.querySelectorAll(".duty input.pick")[1].click()');
  await until('one', async () => (await count('.duty input.pick:checked')) === 1);
  key('F6');
  await until('waiting for Save', async () => /click Save Task/i.test(await text('#progress')), 20000);
  await leaveAlone(4);
  assert.equal(server.saved().length, 5, 'nothing was sent');
  await until('stopped', () => ui('return document.querySelector("#stop").disabled'));
  assert.doesNotMatch(await ui('return document.querySelector("#duties").textContent'), /NOT CONFIRMED/);

  assert.deepEqual(errors, []);
  server.close();
  github.close();
}

app.whenReady().then(main).then(
  () => { clearTimeout(deadline); console.log('idle e2e: OK'); app.exit(0); },
  (error) => { console.error(error); app.exit(1); }
);
