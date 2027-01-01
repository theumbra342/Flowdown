'use strict';
// Rollout default changes only after the recorded qualification gates pass.
const DEFAULT_MODE = 'selected';
const { debug } = require('./build-identity');
function capturePolicy(args, { testing = false } = {}) {
  testing = debug && testing;
  const has = (flag) => args.includes('--' + flag);
  const value = (name) => args.find((arg) => arg.startsWith('--' + name + '='))?.split('=')[1];
  let mode = value('capture-mode') || (testing ? 'legacy' : DEFAULT_MODE);
  if (debug && has('cdp-load-test'))
    mode = { off: 'legacy', basic: 'observe', detail: 'selected' }[value('load-tier')];
  if (!['legacy', 'observe', 'selected'].includes(mode))
    throw Error('Geçersiz medya yakalama kipi.');
  if (has('cdp-off'))
    return {
      mode: 'legacy',
      evidence: false,
      manifests: false,
      frames: false,
      shadow: false,
      scripts: false,
    };
  const test = (name) => testing && has(name + '-test');
  const scripts = has('cdp-script-hints') || test('cdp-script');
  const evidence =
    mode === 'selected' ||
    has('cdp-media-evidence') ||
    [
      'cdp-evidence',
      'media-selection',
      'cdp-transfer',
      'cdp-privacy',
      'cdp-resilience',
      'cdp-public',
      'cdp-comparison',
      'cdp-cleanup',
      'blob-lifecycle',
      'mse-timeline',
      'worker-transfer',
      'worker-matrix',
      'worker-handle',
      'byte-recording',
      'worker-manifest',
      'byte-mux',
      'capture-trace',
      'extensionless',
    ].some(test);
  const manifests = evidence || has('cdp-manifests') || test('cdp-manifest');
  const frames =
    manifests ||
    scripts ||
    has('cdp-frame-map') ||
    ['cdp-frame', 'cdp-context', 'cdp-oopif', 'cdp-worker'].some(test);
  const shadow =
    mode === 'observe' ||
    frames ||
    has('cdp-network-shadow') ||
    ['cdp-network', 'cdp-chain'].some(test);
  return {
    mode: evidence ? 'selected' : shadow ? 'observe' : 'legacy',
    evidence,
    manifests,
    frames,
    shadow,
    scripts,
  };
}
module.exports = { capturePolicy, DEFAULT_MODE };
