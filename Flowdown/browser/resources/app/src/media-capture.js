'use strict';
const crypto = require('node:crypto');
const trace = require('./capture-trace');
const failures = require('./capture-failures');
const { candidate, preferred, publicItems, evictionIndex, MEDIA_LIMIT } = require('./media-model');
const { matcher, matches } = require('./manifest-match');
const http = (value) => {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 16384;
  } catch {
    return false;
  }
};
function state({ evidenceEnabled = false } = {}) {
  return {
    items: [],
    players: [],
    enabled: true,
    bindings: [],
    segments: [],
    evidenceEnabled,
    started: Date.now(),
  };
}
function observe(s, details, extra = {}) {
  const record = trace.listener(s);
  record?.('observation');
  if (typeof details.method === 'string') extra = { ...extra, requestMethod: details.method };
  if (!s.enabled) {
    record?.('capture-disabled');
    return null;
  }
  if (s.segments.some((e) => e.url === details.url && e.frameId === extra.frameId)) {
    record?.('known-segment');
    return null;
  }
  if (s.items.some((i) => i.frameId === extra.frameId && matches(i, details.url))) {
    record?.('known-manifest-child');
    return null;
  }
  const c = candidate(
    { ...details, tabId: 0 },
    record,
    s.allowOpaquePlayer === true && extra.opaquePlayer === true,
    extra.nativePlayer === true,
  );
  if (!c) return null;
  const existing = s.items.find((i) => i.url === c.url && i.frameId === extra.frameId);
  if (existing) {
    if (existing.invalidAt && (!extra.observedAt || extra.observedAt <= existing.invalidAt)) {
      record?.('stale-observation');
      return null;
    }
    if (extra.observedAt && existing.observedAt >= extra.observedAt) return existing;
    Object.assign(
      existing,
      {
        ...(c.mime ? { mime: c.mime } : {}),
        ...(c.etag ? { etag: c.etag } : {}),
        ...(c.modified ? { modified: c.modified } : {}),
        ...(c.size ? { size: c.size } : {}),
      },
      extra,
      { seen: Date.now(), invalidAt: 0 },
    );
    record?.('candidate-refreshed');
    return existing;
  }
  if (s.items.length >= MEDIA_LIMIT) {
    const index = evictionIndex(s);
    if (index < 0) {
      record?.('candidate-limit');
      return null;
    }
    s.items.splice(index, 1);
    record?.('candidate-evicted');
  }
  const item = {
    ...c,
    ...extra,
    id: crypto.randomUUID(),
    seen: Date.now(),
    children: [],
    analysis: null,
  };
  s.items.push(item);
  record?.('candidate-added');
  return item;
}
function player(s, value, frameId, pageURL = '', documentId = '') {
  trace.emit(s, 'player-report');
  if (!value || typeof value.id !== 'string' || value.id.length > 100) {
    trace.emit(s, 'player-invalid');
    return;
  }
  if (value.removed) trace.emit(s, 'player-removed');
  else if (s.players.length >= 120) trace.emit(s, 'player-limit');
  const previous = s.players.find((p) => p.id === value.id && p.frameId === frameId);
  s.players = s.players.filter((p) => !(p.id === value.id && p.frameId === frameId));
  if (
    previous &&
    (value.removed || previous.src !== value.src) &&
    !s.players.some((p) => p.frameId === frameId && p.src === previous.src)
  ) {
    s.bindings = s.bindings.filter(
      (row) => row.frameId !== frameId || row.playerSrc !== previous.src,
    );
  }
  if (!value.removed && s.players.length < 120) {
    const selectedSource = previous?.strict === true && previous.src === value.src;
    const p = {
      id: value.id,
      frameId,
      documentId,
      strict: selectedSource,
      playerType: String(value.playerType || 'HTML medya oynatıcısı').slice(0, 80),
      targeted: value.targeted === true,
      eligible: value.eligible !== false || (s.evidenceEnabled && selectedSource && !!value.src),
      firstSeen: previous && previous.src === value.src ? previous.firstSeen : Date.now(),
      pageURL,
      mediaId: previous?.src === value.src ? previous?.mediaId || '' : '',
      src: typeof value.src === 'string' && value.src.length <= 16384 ? value.src : '',
      title: String(value.title || 'Video').slice(0, 300),
      live: value.live === true,
      duration: Number.isFinite(value.duration) && value.duration >= 0 ? value.duration : null,
      height: Number.isFinite(value.height) ? Math.max(0, Math.min(16384, value.height)) : 0,
      width: Number.isFinite(value.width) ? Math.max(0, Math.min(16384, value.width)) : 0,
      playing: value.playing === true,
      drm: value.drm === true,
    };
    s.players.push(p);
    if (http(p.src)) {
      const item = observe(
        s,
        { url: p.src, statusCode: 200, responseHeaders: [] },
        {
          frameId,
          title: p.title,
          documentId,
          nativePlayer: p.eligible && !p.drm && !!documentId && (p.playing || p.duration > 0),
          ...(s.allowOpaquePlayer &&
          p.eligible &&
          !p.drm &&
          documentId &&
          (p.playing || p.duration > 0)
            ? { opaquePlayer: true, sourcePlayerId: p.id, playerSrc: p.src }
            : {}),
        },
      );
      if (!item) trace.emit(s, 'player-source-no-candidate');
    }
  }
}
function observed(
  s,
  report,
  frameId,
  documentId = '',
  documentProof = null,
  workerResolver = null,
) {
  if (!s.enabled || !report || typeof report !== 'object') return;
  const b = report.binding;
  if (
    b &&
    typeof b.playerSrc === 'string' &&
    b.playerSrc.startsWith('blob:') &&
    b.playerSrc.length <= 16384 &&
    (!b.sourceType || ['blob', 'mse', 'worker-mse'].includes(b.sourceType)) &&
    (b.version === undefined || b.version === 1) &&
    (!b.sourceId || (typeof b.sourceId === 'string' && /^[\w:-]{1,100}$/.test(b.sourceId))) &&
    Number(b.observedAt) >= s.started - 1000 &&
    Number(b.observedAt) <= Date.now() + 1000 &&
    Date.now() - Number(b.observedAt) < 120000
  ) {
    const urls = (Array.isArray(b.urls) ? b.urls : []).filter(http).slice(-80);
    const ranges = bindingRanges(b, urls);
    const mse = b.sourceType === 'mse' ? mseSnapshot(b.mse) : null;
    const previous = s.bindings.find(
      (v) => v.frameId === frameId && v.playerSrc === b.playerSrc && v.documentId === documentId,
    );
    const workerClaims = (Array.isArray(b.workerClaims) ? b.workerClaims : [])
      .slice(0, 80)
      .filter(
        (c) =>
          http(c?.url) &&
          urls.includes(c.url) &&
          typeof c.claim === 'string' &&
          /^[\w:-]{1,100}$/.test(c.claim),
      );
    const malformedWorker =
      b.workerClaims !== undefined &&
      (!Array.isArray(b.workerClaims) ||
        b.workerClaims.length > 80 ||
        workerClaims.length !== b.workerClaims.length);
    const partialBlob =
      b.sourceType === 'blob' &&
      (!ranges.length ||
        ranges.length !== b.ranges?.length ||
        new Set(ranges.map((range) => range.url)).size !== ranges.length ||
        ranges.some((range) => range.partial || range.start !== 0 || range.end !== range.total));
    s.bindings = (s.bindings || []).filter(
      (v) => v.frameId !== frameId || v.playerSrc !== b.playerSrc,
    );
    s.bindings.push({
      frameId,
      playerSrc: b.playerSrc,
      urls,
      documentId,
      incomplete:
        b.incomplete === true ||
        partialBlob ||
        malformedWorker ||
        (!!b.mse && !mse) ||
        mse?.truncated === true ||
        mse?.buffers.some((buffer) => buffer.tracks.some((track) => track.protected)) === true,
      failureDetails: failures.clean([
        ...failures.clean(b.failureDetails),
        ...failures.clean(mse?.failureDetails),
        ...(partialBlob ? ['partial-resource'] : []),
        ...(malformedWorker ? ['worker-proof-invalid'] : []),
        ...(b.mse && !mse ? ['mse-report-invalid'] : []),
        ...(mse?.truncated ? ['mse-source-buffer-limit'] : []),
        ...(mse?.buffers.some((buffer) => buffer.tracks.some((track) => track.protected))
          ? ['protected-track']
          : []),
      ]),
      sourceType: b.sourceType || 'mse',
      sourceId: b.sourceId || '',
      handleClaim:
        b.sourceType === 'worker-mse' &&
        typeof b.handleClaim === 'string' &&
        /^[\w:-]{1,100}$/.test(b.handleClaim)
          ? b.handleClaim
          : '',

      owner: Object.freeze({ frameId, documentId }),
      ranges,
      mse,
      workerClaims,
      workerVerified: (previous?.workerVerified || []).filter((p) =>
        workerClaims.some((c) => c.claim === p.claim && c.url === p.url),
      ),
      workerPending: workerClaims.length > 0,
      workerManifests: previous?.workerManifests || [],
      originAliases: previous?.originAliases || {},
      seen: Date.now(),
    });
    s.bindings = s.bindings.slice(-120);
    refreshWorkerBindings(s, workerResolver);
  }

  for (const e of (Array.isArray(report.entries) ? report.entries : []).slice(0, 30)) {
    // Chromium's navigation time origin can precede did-start-navigation by a few milliseconds.
    if (
      !http(e?.url) ||
      Date.now() - (Number(e.observedAt) || Date.now()) > 120000 ||
      (Number(e.observedAt) > 0 && Number(e.observedAt) < s.started - 1000)
    )
      continue;
    observe(
      s,
      {
        url: e.url,
        statusCode: Number(e.statusCode) || 200,
        responseHeaders: [{ name: 'Content-Type', value: String(e.mime || '').slice(0, 100) }],
      },
      { frameId, documentId, observedAt: Number(e.observedAt) || Date.now() },
    );
  }
  const m = report.manifest;
  if (m && http(m.url) && m.confirmed === true && Number(m.observedAt) >= s.started) {
    const item = observe(
      s,
      {
        url: m.url,
        statusCode: 200,
        responseHeaders: [
          {
            name: 'Content-Type',
            value: m.kind === 'DASH' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
          },
        ],
      },
      { frameId, documentId, observedAt: Number(m.observedAt) },
    );
    if (s.evidenceEnabled && item?.documentProof?.linksValidated && !documentProof) return;
    if (item) {
      item.children = (Array.isArray(m.children) ? m.children : []).filter(http).slice(0, 80);
      item.master = !!item.children.length;
      item.segments = (Array.isArray(m.segments) ? m.segments : []).filter(http).slice(0, 80);
      item.templateMatchers = (Array.isArray(m.templates) ? m.templates : [])
        .filter(http)
        .slice(0, 160)
        .map(matcher)
        .filter(Boolean);
    }
    const segments = new Set(
      (Array.isArray(m.segments) ? m.segments : []).filter(http).slice(0, 80),
    );
    s.segments = [...s.segments, ...[...segments].map((url) => ({ url, frameId }))].slice(-1000);
    s.items = s.items.filter(
      (i) => i.frameId !== frameId || (!segments.has(i.url) && !matches(item || {}, i.url)),
    );
  }
}
function refreshWorkerBindings(s, resolve) {
  if (!s.enabled || typeof resolve !== 'function') return;
  function manifests(b, proof) {
    b.workerManifests ??= [];
    for (const row of proof?.manifests || []) {
      if (b.workerManifests.includes(row.id)) continue;
      observed(
        s,
        { manifest: { ...row.facts, observedAt: Date.now() } },
        b.frameId,
        b.documentId,
        row.proof,
      );
      const item = s.items.find((i) => i.frameId === b.frameId && i.url === row.facts.url);
      if (item) {
        item.aliases = row.aliases || [];
        item.requestMethod = 'GET';
      }
      b.workerManifests.push(row.id);
      b.workerManifests = b.workerManifests.slice(-32);
    }
  }
  for (const b of s.bindings) {
    b.originAliases ??= {};
    if (b.sourceType === 'worker-mse') {
      const proof = b.handleClaim && resolve(b.handleClaim, b.playerSrc, b.frameId, b.documentId);
      b.mse = proof?.handle ? mseSnapshot(proof.mse) : null;
      b.urls = proof?.handle ? proof.urls.map((p) => p.url) : [];
      b.workerPending = !proof?.handle || !b.mse;
      b.failureDetails = failures.clean([
        ...failures.clean(b.mse?.failureDetails),
        ...(!b.mse ? ['worker-proof-invalid'] : []),
      ]);
      b.incomplete =
        !b.mse ||
        proof.incomplete ||
        b.mse.truncated ||
        b.mse.buffers.some((buffer) => buffer.tracks.some((track) => track.protected));
      for (const origin of proof?.handle ? proof.urls : []) {
        b.originAliases[origin.url] = origin.aliases || [];
        observe(
          s,
          {
            url: origin.url,
            method: 'GET',
            statusCode: origin.statusCode,
            responseHeaders: [{ name: 'Content-Type', value: origin.mime }],
          },
          { frameId: b.frameId, documentId: b.documentId, observedAt: Date.now() },
        );
      }
      manifests(b, proof);
      continue;
    }
    for (const claim of b.workerClaims || []) {
      const proof = resolve(claim.claim, claim.url, b.frameId, b.documentId);
      if (!proof) continue;
      b.originAliases[claim.url] = proof.aliases || [];
      manifests(b, proof);
      if (b.workerVerified.some((p) => p.claim === claim.claim && p.url === claim.url)) continue;
      b.workerVerified.push(
        Object.freeze({
          url: claim.url,
          claim: claim.claim,
          targetId: proof.workerTargetId,
          generation: proof.workerGeneration,
        }),
      );
      observe(
        s,
        {
          url: proof.url,
          method: 'GET',
          statusCode: proof.statusCode,
          responseHeaders: [{ name: 'Content-Type', value: proof.mime }],
        },
        { frameId: b.frameId, documentId: b.documentId, observedAt: Date.now() },
      );
    }
    b.workerPending = (b.workerClaims || []).some(
      (c) => !b.workerVerified.some((p) => p.claim === c.claim && p.url === c.url),
    );
  }
}
function observedManifest(tab, manifest) {
  if (!tab || tab.epoch !== manifest.epoch || !tab.media.enabled) return null;
  const proof = manifest.proof;
  const details = {
    url: manifest.url,
    statusCode: 200,
    responseHeaders: [
      {
        name: 'Content-Type',
        value: manifest.kind === 'DASH' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
      },
    ],
  };
  const item = observe(tab.media, details, {
    frameId: proof.nativeFrameId,
    documentId: proof.documentId,
    observedAt: Date.now(),
  });
  if (item && tab.media.evidenceEnabled) {
    const facts = manifest.facts;
    if (facts)
      observed(
        tab.media,
        { manifest: { ...facts, observedAt: Date.now() } },
        proof.nativeFrameId,
        proof.documentId,
        proof,
      );
    item.documentProof = {
      documentId: proof.documentId,
      connectionId: proof.connectionId,
      cdpSessionId: proof.cdpSessionId,
      cdpFrameId: proof.cdpFrameId,
      loaderId: proof.loaderId,
      linksValidated: !!facts,
    };
  }
  return item;
}
// Container facts are diagnostics, never a replacement for native frame/document or URL proof.
function mseSnapshot(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.buffers) || value.buffers.length > 16)
    return null;
  const integer = (n) => Number.isSafeInteger(n) && n >= 0;
  const finite = (n) => Number.isFinite(n) && Math.abs(n) <= 1e12;
  const string = (s, max) => (typeof s === 'string' ? s.slice(0, max) : '');
  const interval = (r) => r && finite(r.start) && finite(r.end) && r.start <= r.end;
  const buffers = [];
  for (const b of value.buffers) {
    if (
      !b ||
      !/^buffer:\d{1,12}$/.test(b.id) ||
      !integer(b.generation) ||
      !['pending', 'ready', 'unsupported'].includes(b.status) ||
      !Array.isArray(b.tracks) ||
      b.tracks.length > 16 ||
      buffers.some((previous) => previous.id === b.id)
    )
      return null;
    const tracks = [];
    for (const t of b.tracks) {
      if (
        !t ||
        !integer(t.id) ||
        !t.id ||
        !['video', 'audio', 'other'].includes(t.type) ||
        !finite(t.timescale) ||
        t.timescale <= 0 ||
        tracks.some((previous) => previous.id === t.id)
      )
        return null;
      tracks.push({
        id: t.id,
        type: t.type,
        codec: string(t.codec, 80),
        timescale: t.timescale,
        width: integer(t.width) && t.width <= 65535 ? t.width : 0,
        height: integer(t.height) && t.height <= 65535 ? t.height : 0,
        channels: integer(t.channels) && t.channels <= 65535 ? t.channels : null,
        sampleRate: finite(t.sampleRate) && t.sampleRate > 0 ? t.sampleRate : null,
        protected: t.protected === true,
      });
    }
    const settings = b.settings || {};
    buffers.push({
      id: b.id,
      generation: b.generation,
      mime: string(b.mime, 200),
      status: b.status,
      reason: string(b.reason, 80),
      format: ['mp4', 'webm'].includes(b.format) ? b.format : '',
      tracks,
      settings: {
        timestampOffset: finite(settings.timestampOffset) ? settings.timestampOffset : 0,
        appendWindowStart: finite(settings.appendWindowStart) ? settings.appendWindowStart : 0,
        appendWindowEnd: finite(settings.appendWindowEnd) ? settings.appendWindowEnd : null,
        mode: settings.mode === 'sequence' ? 'sequence' : 'segments',
      },
      buffered: (Array.isArray(b.buffered) ? b.buffered : [])
        .slice(0, 8)
        .filter(interval)
        .map((r) => ({ start: r.start, end: r.end })),
      events: (Array.isArray(b.events) ? b.events : [])
        .slice(-24)
        .filter(
          (e) =>
            e &&
            integer(e.order) &&
            integer(e.generation) &&
            [
              'add',
              'init',
              'append',
              'remove',
              'abort',
              'abort-reset',
              'error',
              'change-type',
              'timestampOffset',
              'appendWindowStart',
              'appendWindowEnd',
              'mode',
              'end',
            ].includes(e.action),
        )
        .map((e) => ({
          order: e.order,
          action: e.action,
          generation: e.generation,
          bytes: integer(e.bytes) ? e.bytes : null,
          start: finite(e.start) ? e.start : null,
          end: finite(e.end) ? e.end : null,
        })),
      fragments: (Array.isArray(b.fragments) ? b.fragments : [])
        .slice(-32)
        .filter((f) => interval(f) && integer(f.id) && integer(f.generation))
        .map((f) => ({
          id: f.id,
          start: f.start,
          end: f.end,
          sequence: integer(f.sequence) ? f.sequence : null,
          clock: f.clock === 'decode' ? 'decode' : 'unknown',
          generation: f.generation,
          windowStart: finite(f.windowStart) ? f.windowStart : 0,
          windowEnd: finite(f.windowEnd) ? f.windowEnd : null,
        })),
      duplicates: integer(b.duplicates) ? b.duplicates : 0,
      seeks: integer(b.seeks) ? b.seeks : 0,
      discontinuity: string(b.discontinuity, 40),
      retainedBytes: integer(b.retainedBytes) ? Math.min(b.retainedBytes, 262160) : 0,
      peakBytes: integer(b.peakBytes) ? Math.min(b.peakBytes, 262160) : 0,
    });
  }
  return {
    version: 1,
    ended: value.ended === true,
    endError: string(value.endError, 32),
    truncated: value.truncated === true,
    failureDetails: failures.clean(value.failureDetails),
    buffers,
  };
}
function bindingRanges(binding, urls) {
  if (!Array.isArray(binding.ranges) || binding.ranges.length > 64) return [];
  return binding.ranges
    .filter(
      (range) =>
        range &&
        urls.includes(range.url) &&
        ['at', 'start', 'end'].every(
          (key) => Number.isSafeInteger(range[key]) && range[key] >= 0,
        ) &&
        range.start < range.end &&
        (range.total === null || (Number.isSafeInteger(range.total) && range.end <= range.total)),
    )
    .map((range) => ({
      url: range.url,
      at: range.at,
      start: range.start,
      end: range.end,
      total: range.total,
      partial: range.partial === true,
    }));
}
function status(s, frameId) {
  return {
    ok: true,
    active: s.enabled,
    evidenceEnabled: s.evidenceEnabled === true,
    // Observation is not permission to persist bytes or to trust worker claims.
    capabilities: {
      version: 1,
      observe: s.enabled === true,
      resourceAnalysis: s.enabled === true,
      byteRecording: false,
      workerProvenance: s.enabled === true && s.evidenceEnabled === true,
    },
    players: s.players
      .filter((p) => p.frameId === frameId)
      .map((p) => ({ id: p.id, drm: p.drm, mediaId: preferred(s, frameId, p.id)?.id || '' })),
  };
}
function publicMedia(s) {
  return publicItems(s);
}
module.exports = {
  state,
  observe,
  player,
  observed,
  refreshWorkerBindings,
  mseSnapshot,
  observedManifest,
  status,
  publicMedia,
  http,
  preferred,
};
