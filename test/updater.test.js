const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const U = require('../src/main/updater');

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'odwd-upd-'));
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const PREFIX = 'https://github.com/radioactivesago96/odwd-autopilot/releases/download/';
const NEW_EXE = 'the new program';

const release = (version = '1.8.0', asset = {}) => ({
  tag_name: 'v' + version, draft: false, prerelease: false,
  assets: [{
    name: 'ODWD-Autopilot.exe', state: 'uploaded', size: NEW_EXE.length, digest: 'sha256:' + sha(NEW_EXE),
    browser_download_url: PREFIX + 'v' + version + '/ODWD-Autopilot.exe', ...asset
  }]
});

test('versions compare as numbers', () => {
  assert.equal(U.isNewer('1.10.0', '1.9.3'), true);
  assert.equal(U.isNewer('2.0.0', '1.99.99'), true);
  assert.equal(U.isNewer('1.7.0', '1.7.0'), false);
  assert.equal(U.isNewer('1.6.9', '1.7.0'), false);
});

test('only a newer, complete release from this repository is accepted', () => {
  assert.deepEqual(U.parseRelease(release(), '1.7.0'), {
    version: '1.8.0', url: PREFIX + 'v1.8.0/ODWD-Autopilot.exe', size: NEW_EXE.length, sha256: sha(NEW_EXE)
  });
  const refused = [
    release('1.7.0'), release('1.6.0'), { ...release(), draft: true }, { ...release(), prerelease: true },
    { ...release(), tag_name: 'nightly' }, release('1.8.0', { name: 'Other.exe' }), release('1.8.0', { state: 'starter' }),
    release('1.8.0', { digest: null }), release('1.8.0', { digest: 'md5:abc' }), release('1.8.0', { size: 0 }),
    release('1.8.0', { browser_download_url: 'https://github.com/someone-else/odwd-autopilot/releases/download/v1.8.0/ODWD-Autopilot.exe' }),
    release('1.8.0', { browser_download_url: 'http://github.com/radioactivesago96/odwd-autopilot/releases/download/v1.8.0/ODWD-Autopilot.exe' }),
    {}, null
  ];
  for (const bad of refused) assert.equal(U.parseRelease(bad, '1.7.0'), null, JSON.stringify(bad).slice(0, 120));
});

// A pretend network: the release description, then the file.
function network({ latest = release(), body = NEW_EXE, status = 200, breakOff = false } = {}) {
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    const stream = new EventEmitter();
    const text = url.endsWith('.exe') ? body : JSON.stringify(latest);
    setImmediate(() => {
      stream.emit('data', Buffer.from(text.slice(0, 4)));
      if (breakOff && url.endsWith('.exe')) return stream.emit('error', new Error('connection lost'));
      stream.emit('data', Buffer.from(text.slice(4)));
      stream.emit('end');
    });
    return { status, stream };
  };
  return { fetch, asked };
}

const updater = (dir, net, seen = []) => U.createUpdater({
  fetch: net.fetch, dir, currentVersion: '1.7.0', onChange: (state) => seen.push(state.status)
});

test('a newer version is downloaded, checked and kept ready', async () => {
  const dir = temp();
  const seen = [];
  const u = updater(dir, network(), seen);
  assert.equal(u.state().status, 'idle');
  await u.check();
  assert.deepEqual([u.state().status, u.state().version], ['ready', '1.8.0']);
  assert.equal(fs.readFileSync(u.file(), 'utf8'), NEW_EXE);
  assert.deepEqual(fs.readdirSync(dir), [U.UPDATE_NAME]);
  assert.deepEqual([...new Set(seen)], ['checking', 'downloading', 'ready']);
});

test('up to date, a refused answer, or a damaged download leaves nothing behind', async () => {
  const cases = [
    [network({ latest: release('1.7.0') }), 'current'],
    [network({ status: 403 }), 'failed'],
    [network({ body: 'the new progrAm' }), 'failed'],
    [network({ body: 'short' }), 'failed'],
    [network({ body: NEW_EXE + ' and more' }), 'failed'],
    [network({ breakOff: true }), 'failed'],
    [{ fetch: async () => { throw new Error('offline'); } }, 'failed']
  ];
  for (const [net, expected] of cases) {
    const dir = temp();
    const u = updater(dir, net);
    await u.check();
    assert.equal(u.state().status, expected);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('asking twice downloads once, and a ready update is not fetched again', async () => {
  const net = network();
  const u = updater(temp(), net);
  await Promise.all([u.check(), u.check()]);
  await u.check();
  assert.equal(net.asked.length, 2);
});

test('the helper job is accepted only for a program in its own folder', () => {
  const self = path.join('C:\\apps', U.UPDATE_NAME);
  const target = path.join('C:\\apps', 'ODWD-Autopilot.exe');
  const env = { PORTABLE_EXECUTABLE_FILE: self, ODWD_APPLY_TARGET: target, ODWD_APPLY_RELAUNCH: '1' };
  assert.deepEqual(U.applyRequest(['app', '--apply-update'], env), { self, target, relaunch: true });
  assert.equal(U.applyRequest(['app'], env), null);
  for (const bad of [path.join('C:\\other', 'x.exe'), path.join('C:\\apps', 'data.json'), self, '']) {
    assert.equal(U.applyRequest(['app', '--apply-update'], { ...env, ODWD_APPLY_TARGET: bad }), null, bad);
  }
});

function folder() {
  const dir = temp();
  const self = path.join(dir, U.UPDATE_NAME);
  const target = path.join(dir, 'ODWD-Autopilot.exe');
  fs.writeFileSync(self, 'new');
  fs.writeFileSync(target, 'old');
  return { dir, self, target };
}

test('the helper replaces the program once it is free, then starts it', async () => {
  const { dir, self, target } = folder();
  let tries = 0;
  const locked = { ...fs, renameSync: (from, to) => { if (++tries < 4) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); fs.renameSync(from, to); } };
  const started = [];
  const ok = await U.runApply({ self, target, relaunch: true, files: locked, sleep: async () => {},
    env: { A: '1', ODWD_APPLY_TARGET: target, ODWD_APPLY_RELAUNCH: '1', PORTABLE_EXECUTABLE_FILE: self },
    start: (file, env) => started.push([file, env]) });
  assert.equal(ok, true);
  assert.equal(tries, 4);
  assert.equal(fs.readFileSync(target, 'utf8'), 'new');
  assert.deepEqual(started, [[target, { A: '1' }]]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [U.UPDATE_NAME, 'ODWD-Autopilot.exe'].sort());
});

test('if the program never becomes free, the old one stays', async () => {
  const { dir, self, target } = folder();
  const locked = { ...fs, renameSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } };
  let started = 0;
  const ok = await U.runApply({ self, target, relaunch: true, files: locked, sleep: async () => {}, env: {}, start: () => started++, attempts: 5 });
  assert.equal(ok, false);
  assert.equal(started, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.new')));
});

test('without "restart now" the new program is not started', async () => {
  const { self, target } = folder();
  let started = 0;
  await U.runApply({ self, target, relaunch: false, sleep: async () => {}, env: {}, start: () => started++ });
  assert.equal(started, 0);
});

test('leftovers are removed at the next start', () => {
  const { dir, target } = folder();
  fs.writeFileSync(target + '.new', 'x');
  fs.writeFileSync(path.join(dir, U.UPDATE_NAME + '.part'), 'x');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
  U.cleanup(target);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['ODWD-Autopilot.exe', 'keep.txt']);
});
