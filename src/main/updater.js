'use strict';
// Updates the portable program from this project's GitHub releases. A running portable exe
// cannot be replaced, so the new version is downloaded beside it and checked against the size
// and SHA-256 that GitHub reports. After the app closes, the downloaded program is started once
// to copy itself over the old one.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPOSITORY = 'radioactivesago96/odwd-autopilot';
const LATEST = 'https://api.github.com/repos/' + REPOSITORY + '/releases/latest';
const PREFIX = 'https://github.com/' + REPOSITORY + '/releases/download/';
const ASSET = 'ODWD-Autopilot.exe';
const UPDATE_NAME = 'ODWD-Autopilot-update.exe';
const STALL_MS = 60000;
const LONGEST_ANSWER = 1024 * 1024;

const versionOf = (release) => {
  const match = /^v?(\d+\.\d+\.\d+)$/.exec((release && release.tag_name) || '');
  return match ? match[1] : '';
};

function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// What to download, or null when the release is not a newer, complete one from this project.
function parseRelease(release, current, prefix = PREFIX) {
  const version = versionOf(release);
  if (!version || release.draft || release.prerelease || !isNewer(version, current)) return null;
  const asset = (release.assets || []).find((a) => a.name === ASSET);
  const digest = asset && /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '');
  if (!digest || asset.state !== 'uploaded' || !(asset.size > 0)) return null;
  if (!String(asset.browser_download_url).startsWith(prefix)) return null;
  return { version, url: asset.browser_download_url, size: asset.size, sha256: digest[1].toLowerCase() };
}

// Passes each piece of an answer to `take`; gives up if nothing arrives for a minute.
function receive(stream, take) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const end = (settle, value) => { clearTimeout(timer); settle(value); };
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => end(reject, new Error('The download stopped.')), STALL_MS);
    };
    stream.on('data', (chunk) => {
      try {
        wait();
        take(chunk);
      } catch (error) {
        end(reject, error);
      }
    });
    stream.on('end', () => end(resolve));
    stream.on('error', (error) => end(reject, error));
    stream.on('aborted', () => end(reject, new Error('The download was cut off.')));
    wait();
  });
}

const remove = (file) => {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    return error.code === 'ENOENT';
  }
};

// fetch(url) resolves to { status, stream }.
function createUpdater({ fetch, dir, currentVersion, onChange = () => {}, latest = LATEST, prefix = PREFIX }) {
  let state = { status: 'idle', version: '', percent: 0 };
  let running = null;
  const set = (change) => { state = { ...state, ...change }; onChange(state); };
  const file = () => path.join(dir, UPDATE_NAME);
  const part = () => file() + '.part';

  async function answer(url) {
    const response = await fetch(url);
    if (response.status !== 200) throw new Error('GitHub answered ' + response.status + '.');
    return response.stream;
  }

  async function download(found) {
    const stream = await answer(found.url);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(part());
    const closed = new Promise((resolve, reject) => { out.on('close', resolve); out.on('error', reject); });
    closed.catch(() => {}); // awaited below; this only stops an early failure being reported twice
    let size = 0;
    try {
      await receive(stream, (chunk) => {
        size += chunk.length;
        if (size > found.size) throw new Error('The download is larger than expected.');
        hash.update(chunk);
        out.write(chunk);
        const percent = Math.floor((size * 100) / found.size);
        if (percent !== state.percent) set({ percent });
      });
    } finally {
      out.end();
      await closed;
    }
    if (size !== found.size || hash.digest('hex') !== found.sha256) throw new Error('The download is damaged.');
    fs.renameSync(part(), file());
  }

  async function work() {
    set({ status: 'checking', percent: 0 });
    try {
      const pieces = [];
      let length = 0;
      await receive(await answer(latest), (chunk) => {
        length += chunk.length;
        if (length > LONGEST_ANSWER) throw new Error('The answer from GitHub is too long.');
        pieces.push(chunk);
      });
      const release = JSON.parse(Buffer.concat(pieces).toString('utf8'));
      const found = parseRelease(release, currentVersion, prefix);
      if (found) {
        set({ status: 'downloading', version: found.version });
        await download(found);
        set({ status: 'ready', percent: 100 });
      } else if (versionOf(release) && !isNewer(versionOf(release), currentVersion)) {
        set({ status: 'current' });
      } else {
        throw new Error('The newest release cannot be used.');
      }
    } catch (error) {
      remove(part());
      set({ status: 'failed' });
    }
    return state;
  }

  return {
    file,
    state: () => state,
    check() {
      if (state.status === 'ready') return Promise.resolve(state);
      if (!running) running = work().finally(() => { running = null; });
      return running;
    }
  };
}

// The job given to a downloaded program: copy itself over `target`. Only a program in the same
// folder can be replaced.
function applyRequest(argv, env) {
  if (!argv.includes('--apply-update')) return null;
  const self = env.PORTABLE_EXECUTABLE_FILE;
  const target = env.ODWD_APPLY_TARGET;
  if (!self || !target || target === self) return null;
  if (path.dirname(target) !== path.dirname(self) || path.extname(target).toLowerCase() !== '.exe') return null;
  return { self, target, relaunch: env.ODWD_APPLY_RELAUNCH === '1' };
}

// The old program stays locked until it has fully closed, so replacing it is retried. The new
// copy is written beside it first: the old program is replaced in one step or not at all.
async function runApply({ self, target, relaunch, env, start, sleep, files = fs, attempts = 240 }) {
  const staged = target + '.new';
  try {
    files.copyFileSync(self, staged);
  } catch (error) {
    remove(staged);
    return false;
  }
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      files.renameSync(staged, target);
    } catch (error) {
      await sleep(500);
      continue;
    }
    if (relaunch) {
      const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(ODWD_APPLY_|PORTABLE_EXECUTABLE_)/.test(key)));
      start(target, clean);
    }
    return true;
  }
  remove(staged);
  return false;
}

// Removes what an earlier update left behind. A file still in use is left for next time.
function cleanup(target) {
  const update = path.join(path.dirname(target), UPDATE_NAME);
  return [update, update + '.part', target + '.new'].map(remove).every(Boolean);
}

module.exports = { UPDATE_NAME, isNewer, parseRelease, createUpdater, applyRequest, runApply, cleanup };
