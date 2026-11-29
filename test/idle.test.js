const test = require('node:test');
const assert = require('node:assert/strict');
const { createIdleWatch } = require('../src/core/idle');

const MINUTE = 60000;
function watch() {
  const world = { time: 0, used: false, busy: false, fired: 0 };
  const w = createIdleWatch({
    limitMs: 5 * MINUTE, now: () => world.time, isActive: () => world.used, isBusy: () => world.busy,
    onIdle: () => world.fired++
  });
  // Moves the clock on, looking once a second as the app does.
  world.pass = (ms) => { for (let t = 0; t < ms; t += 1000) { world.time += 1000; w.tick(); } };
  world.watch = w;
  return world;
}

test('five minutes without use logs out once', () => {
  const w = watch();
  w.pass(5 * MINUTE - 1000);
  assert.equal(w.fired, 0);
  w.pass(1000);
  assert.equal(w.fired, 1);
  w.pass(30 * MINUTE);
  assert.equal(w.fired, 1, 'not again until the app is used');
  w.used = true;
  w.pass(1000);
  w.used = false;
  w.pass(5 * MINUTE);
  assert.equal(w.fired, 2);
});

test('using the app starts the five minutes again', () => {
  const w = watch();
  w.pass(4 * MINUTE);
  w.used = true;
  w.pass(1000);
  w.used = false;
  w.pass(4 * MINUTE);
  assert.equal(w.fired, 0);
});

test('a running autopilot is not idle', () => {
  const w = watch();
  w.busy = true;
  w.pass(20 * MINUTE);
  assert.equal(w.fired, 0);
  w.busy = false;
  w.pass(5 * MINUTE - 1000);
  assert.equal(w.fired, 0, 'the five minutes start when it finishes');
  w.pass(1000);
  assert.equal(w.fired, 1);
});

test('a PC that slept logs out at the first look, even if the mouse is already moving', () => {
  const w = watch();
  w.used = true;
  w.time += 60 * MINUTE;
  w.watch.tick();
  assert.equal(w.fired, 1);
});
