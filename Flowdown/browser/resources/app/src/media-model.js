const crypto = require('node:crypto');
const { qualityRevision } = require('./media-quality');
const { protocolInfo } = require('./media-protocol');
const trace = require('./capture-trace');
const { describeEvidence } = require('./media-feedback');
const { createEvidenceIndex, decidePlayer, manifestContains } = require('./media-evidence');
const webUrl = (value) => {
  const u = new URL(value);
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw Error('Geçersiz bağlantı');
  return u;
};
const MEDIA_LIMIT = 80;
function reject(record, code) {
  record?.(code);
  return null;
}
function candidate(details, record, allowOpaque = false, nativePlayer = false) {
  if (
    !Number.isInteger(details.tabId) ||
    details.tabId < 0 ||
    details.statusCode < 200 ||
    details.statusCode >= 400
  )
    return reject(
      record,
      !Number.isInteger(details.tabId) || details.tabId < 0
        ? 'rejected-request'
        : 'rejected-http-status',
    );
  let url;
  try {
    url = webUrl(details.url);
  } catch {
    return reject(record, 'rejected-url');
  }
  if (details.url.length > 16384) return reject(record, 'rejected-url-length');
  const headers = details.responseHeaders || [];
  const mime = String(headers.find((h) => h.name.toLowerCase() === 'content-type')?.value || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const path = url.pathname.toLowerCase();
  const file = /\.(mp4|webm|mkv|mov|mp3|m4a|ogg|wav)$/.test(path);
  const manifest = /\.(m3u8|mpd)$/.test(path) || /mpegurl|dash\+xml/.test(mime);
  if (
    !manifest &&
    (/\.(ts|m4s|aac|key)$/.test(path) ||
      mime === 'video/mp2t' ||
      // Names are hints for background traffic, not proof that a playable
      // currentSrc is a fragment. Unknown formats still require site opt-in.
      ((!nativePlayer || (!file && !allowOpaque)) &&
        (/(?:^|[\/_-])(?:init(?:ialization)?|segment|fragment|chunk)(?:[\/_-]|\d|\.)/i.test(path) ||
          url.searchParams.has('range'))))
  )
    return reject(record, 'rejected-fragment-or-range');
  const kind =
    /\.m3u8$/.test(path) ||
    /^(application\/(vnd\.apple\.mpegurl|(?:x-)?mpegurl)|audio\/(x-)?mpegurl)$/.test(mime)
      ? 'HLS'
      : /\.mpd$/.test(path) || mime === 'application/dash+xml'
        ? 'DASH'
        : file || /^(video|audio)\//.test(mime)
          ? 'Dosya'
          : allowOpaque
            ? 'Dosya'
            : null;
  if (!kind) return reject(record, 'rejected-media-type');
  const length = headers.find((h) => h.name.toLowerCase() === 'content-length')?.value;
  const range = String(
    headers.find((h) => h.name.toLowerCase() === 'content-range')?.value || '',
  ).match(/^bytes \d+-\d+\/(\d+)$/);
  const validator = (name) => {
    const value = String(headers.find((h) => h.name.toLowerCase() === name)?.value || '');
    return value.length <= 512 && !/[\r\n]/.test(value) ? value : '';
  };
  let label = url.pathname.split('/').pop() || kind;
  try {
    label = decodeURIComponent(label);
  } catch {}
  return {
    url: details.url,
    kind,
    ...(allowOpaque && !mime && !/\.(mp4|webm|mkv|mov|mp3|m4a|ogg|wav|m3u8|mpd)$/.test(path)
      ? { requiresValidation: true }
      : {}),
    mime,
    host: url.hostname,
    label: label.slice(0, 120),
    etag: validator('etag'),
    modified: validator('last-modified'),
    size:
      kind === 'Dosya'
        ? details.statusCode === 200 && /^\d+$/.test(length || '')
          ? Number(length)
          : details.statusCode === 206 && range
            ? Number(range[1])
            : null
        : null,
  };
}
function preferred(state, frameId, playerId = '', index) {
  if (!state.evidenceEnabled) return legacyPreferred(state, frameId, playerId);
  const player = state.players.find(
    (row) => row.frameId === frameId && (!playerId || row.id === playerId),
  );
  if (!player) return null;
  const decision = decidePlayer(state, player, index);
  player.evidence = decision;
  player.mediaId = decision.itemId || '';
  player.match = decision.source;
  if (decision.status === 'verified')
    return state.items.find((item) => item.id === decision.itemId) || null;
  if (player.strict || decision.status === 'conflict') return null;
  // A page fallback remains explicitly a helper hint, never a verified media URL.
  return (
    state.items.find(
      (item) =>
        item.pageSource &&
        item.sourcePlayerId === player.id &&
        item.frameId === frameId &&
        !item.invalidAt,
    ) || null
  );
}
function evictionIndex(state) {
  const needed = new Set(),
    pending = [],
    byFrame = new Map();
  const players = state.players.filter((player) => player.eligible !== false && player.src);
  for (const item of state.items) {
    if (!byFrame.has(item.frameId)) byFrame.set(item.frameId, new Map());
    byFrame.get(item.frameId).set(item.url, item);
    if (
      !item.invalidAt &&
      players.some(
        (p) => p.frameId === item.frameId && (p.mediaId === item.id || p.src === item.url),
      )
    )
      pending.push(item);
  }
  // Keep child manifests needed to prove the current root, within the same cap.
  while (pending.length && needed.size < MEDIA_LIMIT) {
    const item = pending.pop();
    if (needed.has(item)) continue;
    needed.add(item);
    for (const url of item.children || []) {
      const child = byFrame.get(item.frameId)?.get(url);
      if (child && !child.invalidAt && !needed.has(child)) pending.push(child);
    }
  }
  return state.items.findIndex((item) => !needed.has(item));
}
function legacyPreferred(state, frameId, playerId = '') {
  const player = state.players.find(
    (p) => p.frameId === frameId && (!playerId || p.id === playerId),
  );
  if (!player || player.eligible === false || !player.src) return null;
  const children = new Set(
    state.items
      .filter((i) => !i.invalidAt && i.frameId === frameId)
      .flatMap((i) => i.children || []),
  );
  const items = state.items.filter(
    (item) =>
      item.frameId === frameId && !item.invalidAt && !children.has(item.url) && !item.pageSource,
  );
  const byURL = new Map(
    state.items.filter((i) => i.frameId === frameId && !i.invalidAt).map((i) => [i.url, i]),
  );
  const directMatches = items.filter((item) => manifestContains(item, player.src, byURL));
  const direct = directMatches.length === 1 ? directMatches[0] : null;
  if (direct) {
    player.mediaId = direct.id;
    player.match = 'direct';
    return direct;
  }
  if (/^https?:/.test(player.src)) return null;
  const binding = state.bindings?.find((b) => b.frameId === frameId && b.playerSrc === player.src);
  if (binding?.urls.length) {
    for (const url of [...binding.urls].reverse()) {
      const matches = items.filter((item) => manifestContains(item, url, byURL));
      if (matches.length === 1) {
        player.mediaId = matches[0].id;
        player.match = 'mse';
        return matches[0];
      }
    }
    // Provenance is stronger than timing. Never attach an unrelated request to this player.
    player.mediaId = '';
    if (player.strict) return null;
    return (
      state.items.find(
        (item) => item.pageSource && item.sourcePlayerId === player.id && !item.invalidAt,
      ) || null
    );
  }
  if (player.strict) {
    player.mediaId = '';
    return null;
  }
  const bound = items.find((item) => item.id === player.mediaId);
  if (bound) return bound;
  const available = items.filter(
    (item) =>
      (!player.firstSeen || item.seen >= player.firstSeen - 3000) &&
      !state.players.some(
        (p) =>
          p !== player && p.frameId === frameId && p.mediaId === item.id && p.src !== player.src,
      ),
  );
  const manifests = available.filter((item) => item.kind === 'HLS' || item.kind === 'DASH');
  const candidates = manifests.length ? manifests : available;
  if (candidates.length === 1) {
    player.mediaId = candidates[0].id;
    player.match = 'timing';
    return candidates[0];
  }
  return (
    state.items.find(
      (item) => item.pageSource && item.sourcePlayerId === player.id && !item.invalidAt,
    ) || null
  );
}
function pageSources(state, indexFor = () => undefined) {
  // Count once per snapshot instead of rescanning every player for every item/player.
  const eligibleCounts = new Map();
  for (const player of state.players) {
    if (player.eligible !== false && player.src) {
      eligibleCounts.set(player.frameId, (eligibleCounts.get(player.frameId) || 0) + 1);
    }
  }
  const sourceKey = (frameId, playerId, src) => JSON.stringify([frameId, playerId, src]);
  const validSources = new Set(
    state.players
      .filter((player) => player.eligible !== false && eligibleCounts.get(player.frameId) === 1)
      .map((player) => sourceKey(player.frameId, player.id, player.src)),
  );
  state.items = state.items.filter(
    (item) =>
      !item.pageSource ||
      validSources.has(sourceKey(item.frameId, item.sourcePlayerId, item.playerSrc)),
  );
  for (const p of state.players) {
    if (
      p.strict ||
      p.eligible === false ||
      !p.src?.startsWith('blob:') ||
      !p.pageURL ||
      eligibleCounts.get(p.frameId) !== 1 ||
      preferred(state, p.frameId, p.id, indexFor(p.frameId, p.documentId))
    )
      continue;
    let page;
    try {
      page = webUrl(p.pageURL);
    } catch {
      continue;
    }
    if (state.items.length >= MEDIA_LIMIT) continue;
    state.items.push({
      id: crypto.randomUUID(),
      url: page.href,
      kind: 'Sayfa',
      mime: 'text/html',
      label: p.title || 'Video',
      title: p.title || 'Video',
      host: page.hostname,
      frameId: p.frameId,
      sourcePlayerId: p.id,
      playerSrc: p.src,
      pageSource: true,
      size: null,
      seen: Date.now(),
      children: [],
    });
  }
}
function publicItems(state) {
  const indexes = new Map();
  const indexFor = (frameId, documentId = '') => {
    if (!state.evidenceEnabled) return undefined;
    const key = JSON.stringify([frameId, documentId]);
    if (!indexes.has(key)) indexes.set(key, createEvidenceIndex(state, frameId, documentId));
    return indexes.get(key);
  };
  pageSources(state, indexFor);
  const children = new Set(
    state.items
      .filter((item) => !item.invalidAt)
      .flatMap((item) => (item.children || []).map((url) => item.frameId + '|' + url)),
  );
  const matches = new Map();
  for (const p of [...state.players].sort((a, b) => Number(!!b.strict) - Number(!!a.strict))) {
    const item = preferred(state, p.frameId, p.id, indexFor(p.frameId, p.documentId));
    if (item && !matches.has(item.id)) matches.set(item.id, p);
  }
  if (trace.listener(state)) {
    const counts = { visible: 0, invalid: 0, manifestChild: 0, unmatched: 0 };
    for (const item of state.items) {
      const reason = item.invalidAt
        ? 'invalid'
        : children.has(item.frameId + '|' + item.url)
          ? 'manifestChild'
          : matches.has(item.id)
            ? 'visible'
            : 'unmatched';
      counts[reason]++;
    }
    trace.emit(state, 'visibility', counts);
  }
  return state.items
    .filter(
      (item) =>
        !item.invalidAt && !children.has(item.frameId + '|' + item.url) && matches.has(item.id),
    )
    .map((item) => {
      const player = matches.get(item.id);
      const revision = qualityRevision(state, player);
      return {
        id: item.id,
        kind: item.kind,
        requiresValidation: item.requiresValidation === true,
        protocol: protocolInfo(item, player),
        label: item.label,
        host: item.host,
        size: item.size,
        title: player?.title || item.title || '',
        frameId: item.frameId,
        playerId: player?.id || '',
        live: player?.live === true,
        duration: player?.duration ?? null,
        height: player?.height || 0,
        width: player?.width || 0,
        qualityRevision: revision,
        playing: !!player?.playing,
        drm: !!player?.drm,
        master: !!item.master,
        variants: item.children?.length || 0,
        captureStatus: item.pageSource ? 'player-found' : 'source-found',
        captureMessage: item.pageSource
          ? describeEvidence(player?.evidence).message
          : 'Medya kaynağı bulundu; kalite ve aktarım bilgileri çözümlemede doğrulanır.',
        ...(state.evidenceEnabled ? { evidence: player?.evidence } : {}),
        analysis: item.analysis &&
          item.analysis.qualityRevision === revision && {
            qualityRevision: revision,
            method: item.analysis.method || 'auto',
            metadataSource: item.analysis.metadataSource,
            token: item.analysis.token,
            created: item.analysis.created,
            withSession: item.analysis.withSession,
            title: item.analysis.title,
            choices: item.analysis.choices,
            duration: item.analysis.duration,
            live: item.analysis.live === true,
          },
      };
    })
    .sort((a, b) => Number(b.playing) - Number(a.playing) || Number(b.master) - Number(a.master));
}

module.exports = { candidate, preferred, publicItems, evictionIndex, MEDIA_LIMIT };
