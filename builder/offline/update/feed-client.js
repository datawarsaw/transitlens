/* Talks to the worker that reads and writes GTFS ZIPs (update-feed.js). Used by the feed update and the route editor. */
window.FeedClient = function (progress) {
  'use strict';

  const STEP_MS = 180000;
  let worker = null, waiting = null, asked = 0;
  function ask(message) {
    if (!worker) {
      const text = (id) => document.getElementById(id).textContent + '\n';
      const url = URL.createObjectURL(new Blob([text('feed-worker'), text('update-core'), text('update-worker')], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onmessage = ({ data: got }) => {
        if (got.progress) { progress(got.progress); return; }
        if (!waiting || got.id !== waiting.id) return;
        const w = waiting; waiting = null; clearTimeout(w.timer);
        if (got.error) w.reject(Error(got.error)); else w.resolve(got.result);
      };
      worker.onerror = (e) => { e.preventDefault(); stop('The feed could not be processed. It may be too large for this device.'); };
    }
    return new Promise((resolve, reject) => {
      const id = ++asked;
      waiting = { id, resolve, reject, timer: setTimeout(() => stop('This step took more than ' + STEP_MS / 1000 + ' seconds and was stopped.'), STEP_MS) };
      worker.postMessage({ id, ...message });
    });
  }
  function stop(reason) {
    if (worker) worker.terminate();
    worker = null;
    const w = waiting; waiting = null;
    if (w) { clearTimeout(w.timer); w.reject(Error(reason)); }
  }
  return { ask, stop };
};
