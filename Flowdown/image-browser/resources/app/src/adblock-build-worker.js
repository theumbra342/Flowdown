'use strict';
const { parentPort, workerData } = require('node:worker_threads'),
  { BraveEngine } = require('./adblock-engine'),
  { popupFilters } = require('./adblock-rules');
try {
  const engine = new BraveEngine(),
    popup = new BraveEngine();
  parentPort.postMessage({
    bytes: engine.build(workerData),
    popupBytes: popup.build(popupFilters(workerData)),
  });
} catch (e) {
  parentPort.postMessage({ error: e.message });
}
