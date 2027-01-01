'use strict';
const path = require('node:path');
// Keep observation order and coverage identical in normal and private sessions.
const MEDIA_PRELOADS = Object.freeze([
  'blob-provenance.js',
  'hls-provenance.js',
  'vhs-provenance.js',
  'media-init.js',
  'mse-observer.js',
  'worker-transport.js',
  'worker-mse.js',
  'byte-recorder.js',
  'network-probe.js',
]);
function installMediaPreloads(session, directory, page = path.join(directory, 'page-preload.js')) {
  for (const name of ['youtube-preload.js', 'manifest-links.js', ...MEDIA_PRELOADS])
    session.registerPreloadScript({ type: 'frame', filePath: path.join(directory, name) });
  session.registerPreloadScript({ type: 'frame', filePath: page });
}
module.exports = { MEDIA_PRELOADS, installMediaPreloads };
