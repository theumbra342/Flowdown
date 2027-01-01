'use strict';
// Opt-in counters only. URLs, identifiers, headers, bodies and arbitrary error text
// never enter this module's journal. The weak sink adds no work when tracing is off.
const failures = require('./capture-failures');
const { debug } = require('./build-identity');
const sinks = new WeakMap();
const EVENTS = new Set([
  'network-request',
  'network-response',
  'network-failed',
  'network-stale',
  'mime-hls',
  'mime-dash',
  'mime-video',
  'mime-audio',
  'mime-binary',
  'mime-text',
  'mime-other',
  'http-success',
  'http-redirect',
  'http-client-error',
  'http-server-error',
  'observation',
  'capture-disabled',
  'known-segment',
  'known-manifest-child',
  'rejected-request',
  'rejected-http-status',
  'rejected-url',
  'rejected-url-length',
  'rejected-fragment-or-range',
  'rejected-media-type',
  'stale-observation',
  'candidate-added',
  'candidate-refreshed',
  'candidate-evicted',
  'candidate-limit',
  'player-report',
  'player-invalid',
  'player-removed',
  'player-limit',
  'player-source-no-candidate',
  'page-report',
  'page-native-rejected',
  'page-document-rejected',
  'navigation',
]);
const VISIBILITY = ['visible', 'invalid', 'manifestChild', 'unmatched'];
const CONNECTIONS = [
  'attached',
  'waiting',
  'starting',
  'observing',
  'stopped',
  'unavailable',
  'detached',
  'disabled',
];
const safeCount = (n) => (Number.isSafeInteger(n) && n >= 0 ? Math.min(n, 1e9) : 0);
const status = (value) => (CONNECTIONS.includes(value) ? value : 'unavailable');
const emit = (state, code, value) => sinks.get(state)?.(code, value);
const listener = (state) => sinks.get(state);
function mimeClass(value) {
  const mime = String(value || '')
    .slice(0, 128)
    .toLowerCase()
    .split(';')[0]
    .trim();
  return /mpegurl/.test(mime)
    ? 'mime-hls'
    : mime === 'application/dash+xml'
      ? 'mime-dash'
      : mime.startsWith('video/')
        ? 'mime-video'
        : mime.startsWith('audio/')
          ? 'mime-audio'
          : mime === 'application/octet-stream'
            ? 'mime-binary'
            : mime.startsWith('text/') || /(?:json|javascript|xml)/.test(mime)
              ? 'mime-text'
              : 'mime-other';
}

function facts(tab, inspect) {
  const media = tab.media;
  let info = {};
  try {
    info = inspect(tab) || {};
  } catch {
    /* A closing native frame is simply unavailable. */
  }
  const players = media.players || [],
    bindings = media.bindings || [];
  return {
    captureEnabled: media.enabled === true,
    evidenceEnabled: media.evidenceEnabled === true,
    extensionlessEnabled: media.allowOpaquePlayer === true,
    sleeping: tab.sleeping === true,
    observers: {
      connection: status(info.connection),
      network: status(info.network),
      frames: safeCount(info.frames),
      workers: safeCount(info.workers),
      pending: safeCount(info.pending),
      limited: safeCount(info.limited),
      pageBlockedRequests: safeCount(info.blocked),
    },
    players: {
      total: players.length,
      playing: players.filter((p) => p.playing).length,
      eligible: players.filter((p) => p.eligible !== false).length,
      protected: players.filter((p) => p.drm).length,
      source: {
        http: players.filter((p) => /^https?:/.test(p.src || '')).length,
        blob: players.filter((p) => p.src?.startsWith('blob:')).length,
        other: players.filter((p) => p.src && !/^(https?:|blob:)/.test(p.src)).length,
        empty: players.filter((p) => !p.src).length,
      },
      matching: {
        verified: players.filter((p) => p.evidence?.status === 'verified').length,
        conflict: players.filter((p) => p.evidence?.status === 'conflict').length,
        hint: players.filter((p) => p.evidence?.status === 'hint').length,
      },
      failureDetails: Object.fromEntries(
        failures.CODES.map((code) => [
          code,
          players.filter((p) => failures.clean(p.evidence?.details).includes(code)).length,
        ]).filter(([, count]) => count > 0),
      ),
      reasons: Object.fromEntries(
        [
          'no-current-player',
          'exact-source',
          'shared-source',
          'source-unobserved',
          'unverified-worker-transfer',
          'untracked-byte-transform',
          'unresolved-byte-origin',
          'byte-origin-and-membership',
          'shared-segment',
          'inconsistent-byte-origins',
          'no-player-proof',
        ].map((reason) => [reason, players.filter((p) => p.evidence?.reason === reason).length]),
      ),
    },
    candidates: {
      total: media.items.length,
      hls: media.items.filter((i) => i.kind === 'HLS').length,
      dash: media.items.filter((i) => i.kind === 'DASH').length,
      direct: media.items.filter((i) => i.kind === 'Dosya').length,
      pageHints: media.items.filter((i) => i.pageSource).length,
    },
    bindings: {
      total: bindings.length,
      incomplete: bindings.filter((b) => b.incomplete).length,
      mse: bindings.filter((b) => b.sourceType === 'mse').length,
      worker: bindings.filter((b) => b.sourceType === 'worker-mse').length,
      blob: bindings.filter((b) => b.sourceType === 'blob').length,
    },
  };
}

function createCaptureTrace({
  inspect = () => ({}),
  update = () => {},
  pickOutput,
  writeFile,
  now = () => performance.now(),
  intervalMs = 1000,
  durationMs = 600000,
  limit = 120,
} = {}) {
  if (
    !Number.isInteger(limit) ||
    limit < 2 ||
    limit > 120 ||
    intervalMs < 100 ||
    durationMs > 600000 ||
    durationMs < 100
  )
    throw TypeError('Invalid trace limits');
  const ownership = new WeakMap();
  let active = null,
    last = null,
    lastOwner = null,
    saving = false;
  function receive(record, code, value) {
    if (code === 'visibility') {
      record.visibility = Object.fromEntries(VISIBILITY.map((k) => [k, safeCount(value?.[k])]));
    } else if (EVENTS.has(code)) record.counts[code] = safeCount(record.counts[code] + 1);
  }
  function bind(tab) {
    if (!active || active.tab !== tab || active.state === tab.media) return;
    if (active.state) sinks.delete(active.state);
    active.state = tab.media;
    active.record.visibility = Object.fromEntries(VISIBILITY.map((code) => [code, 0]));
    const current = active;
    sinks.set(tab.media, (code, value) => {
      if (active === current) receive(current.record, code, value);
    });
  }
  function sample() {
    if (!active) return;
    const { tab, record } = active;
    bind(tab);
    record.elapsedMs = Math.max(0, Math.round(now() - active.started));
    const snapshot = {
      elapsedMs: record.elapsedMs,
      ...facts(tab, inspect),
      visibility: { ...record.visibility },
    };
    record.samples.push(snapshot);
    if (record.samples.length > limit) {
      record.samples.shift();
      record.samplesDropped++;
    }
    if (record.elapsedMs >= durationMs) stop('time-limit');
  }
  function stop(reason = 'user') {
    if (!active) return info();
    if (!['user', 'time-limit', 'view-released', 'tab-closed'].includes(reason)) reason = 'user';
    const current = active;
    if (reason !== 'time-limit') sample();
    // sample may have reached the time limit and already stopped this collector.
    if (active !== current) return info();
    clearInterval(current.timer);
    sinks.delete(current.state);
    current.record.stopReason = reason;
    last = current.record;
    lastOwner = {};
    ownership.set(current.tab, lastOwner);
    active = null;
    update();
    return info();
  }
  function info(tab) {
    const record = active?.record || last;
    return {
      state: active ? 'recording' : last ? 'ready' : 'idle',
      currentTab: active ? active.tab === tab : !!last && ownership.get(tab) === lastOwner,
      elapsedMs: record?.elapsedMs || 0,
      samples: record?.samples.length || 0,
      saving,
      canExport: !!last && !active && !saving,
    };
  }
  return Object.freeze({
    start(tab) {
      if (!debug) throw Error('Medya tanısı yalnız DEBUG sürümünde kullanılabilir.');
      if (saving) throw Error('Tanı raporu kaydediliyor.');
      if (active) throw Error('Zaten bir sekmede tanı kaydı sürüyor. Önce durdur.');
      if (!tab || tab.home || tab.internal || tab.sleeping)
        throw Error('Önce tanı koymak istediğin web sayfasını aç.');
      last = null;
      lastOwner = null;
      const record = {
        schema: 'akis.capture-trace',
        version: 1,
        private: tab.private === true,
        elapsedMs: 0,
        samplesDropped: 0,
        counts: Object.fromEntries([...EVENTS].map((code) => [code, 0])),
        visibility: Object.fromEntries(VISIBILITY.map((code) => [code, 0])),
        samples: [],
        notes: [
          'counts-are-events-not-unique-resources',
          'http-counts-use-webrequest',
          'no-urls-headers-cookies-tokens-titles-or-media-bytes',
          'not-a-downloadability-verdict',
        ],
      };
      active = { tab, record, state: null, started: now(), timer: null };
      bind(tab);
      sample();
      active.timer = setInterval(() => {
        sample();
        update();
      }, intervalMs);
      active.timer.unref?.();
      update();
      return info(tab);
    },
    bind,
    sample,
    stop,
    info,
    released(tab) {
      if (active?.tab === tab) stop('view-released');
    },
    closed(tab) {
      if (active?.tab === tab) stop('tab-closed');
      if (tab.private && ownership.get(tab) === lastOwner) {
        last = null;
        lastOwner = null;
      }
      ownership.delete(tab);
      update();
    },
    discard() {
      if (active) {
        clearInterval(active.timer);
        sinks.delete(active.state);
        active = null;
      }
      last = null;
      lastOwner = null;
      update();
    },
    async export() {
      if (active || !last || saving) throw Error('Önce tanı kaydını durdur.');
      const record = last;
      const text = JSON.stringify(record, null, 2) + '\n';
      if (Buffer.byteLength(text) > 262144) throw Error('Tanı raporu boyut sınırını aştı.');
      saving = true;
      update();
      try {
        const file = await pickOutput();
        if (!file) return { saved: false };
        if (record !== last) throw Error('Tanı kaydı değişti veya gizli sekme kapatıldı.');
        await writeFile(file, text);
        return { saved: true };
      } finally {
        saving = false;
        update();
      }
    },
  });
}
module.exports = { createCaptureTrace, emit, listener, mimeClass };
