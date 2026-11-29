'use strict';
// Calls onIdle once after limitMs without use. isBusy (a running autopilot) counts as use.
function createIdleWatch({ limitMs, now, isActive, isBusy, onIdle }) {
  let last = now();
  let fired = false;
  return {
    tick() {
      const time = now();
      const busy = isBusy();
      // Looked at before this moment's activity: after sleep, the first mouse move may already
      // be the next person's.
      if (!fired && !busy && time - last >= limitMs) {
        fired = true;
        onIdle();
      }
      if (busy || isActive()) {
        last = time;
        fired = false;
      }
    }
  };
}

module.exports = { createIdleWatch };
