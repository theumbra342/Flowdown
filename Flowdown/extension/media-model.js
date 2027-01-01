import { webUrl } from './session.js';
export const MEDIA_LIMIT = 80;
export function candidate(details) {
  if (
    !Number.isInteger(details.tabId) ||
    details.tabId < 0 ||
    details.statusCode < 200 ||
    details.statusCode >= 400
  )
    return null;
  let url;
  try {
    url = webUrl(details.url);
  } catch {
    return null;
  }
  if (details.url.length > 16384) return null;
  const headers = details.responseHeaders || [];
  const mime = String(headers.find((h) => h.name.toLowerCase() === 'content-type')?.value || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const path = url.pathname.toLowerCase();
  if (
    /\.(ts|m4s|aac|key)$/.test(path) ||
    mime === 'video/mp2t' ||
    /(?:^|[\/_-])(?:init(?:ialization)?|segment|fragment|chunk)(?:[\/_-]|\d|\.)/i.test(path) ||
    url.searchParams.has('range')
  )
    return null;
  const kind =
    /\.m3u8$/.test(path) ||
    /^(application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/(x-)?mpegurl)$/.test(mime)
      ? 'HLS'
      : /\.mpd$/.test(path) || mime === 'application/dash+xml'
        ? 'DASH'
        : /\.(mp4|webm|mkv|mov|mp3|m4a|ogg|wav)$/.test(path) || /^(video|audio)\//.test(mime)
          ? 'Dosya'
          : null;
  if (!kind) return null;
  const length = headers.find((h) => h.name.toLowerCase() === 'content-length')?.value;
  let label = url.pathname.split('/').pop() || kind;
  try {
    label = decodeURIComponent(label);
  } catch {}
  return {
    url: details.url,
    kind,
    mime,
    host: url.hostname,
    label: label.slice(0, 120),
    size:
      kind === 'Dosya' && details.statusCode === 200 && /^\d+$/.test(length || '')
        ? Number(length)
        : null,
  };
}
export function preferred(state, frameId, playerId = '') {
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
  const direct = items.find(
    (item) => item.url === player.src || item.children?.includes(player.src),
  );
  if (direct) {
    player.mediaId = direct.id;
    return direct;
  }
  if (/^https?:/.test(player.src)) return null;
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
    return candidates[0];
  }
  return (
    state.items.find(
      (item) => item.pageSource && item.sourcePlayerId === player.id && !item.invalidAt,
    ) || null
  );
}
function pageSources(state) {
  state.items = state.items.filter(
    (item) =>
      !item.pageSource ||
      state.players.some(
        (p) =>
          p.id === item.sourcePlayerId &&
          p.frameId === item.frameId &&
          p.src === item.playerSrc &&
          p.eligible !== false &&
          state.players.filter((q) => q.frameId === p.frameId && q.eligible !== false && q.src)
            .length === 1,
      ),
  );
  for (const p of state.players) {
    if (
      p.eligible === false ||
      !p.src?.startsWith('blob:') ||
      !p.pageURL ||
      state.players.filter((q) => q.frameId === p.frameId && q.eligible !== false && q.src)
        .length !== 1 ||
      preferred(state, p.frameId, p.id)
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
export function publicItems(state) {
  pageSources(state);
  const children = new Set(
    state.items
      .filter((item) => !item.invalidAt)
      .flatMap((item) => (item.children || []).map((url) => item.frameId + '|' + url)),
  );
  const matches = new Map();
  for (const p of state.players) {
    const item = preferred(state, p.frameId, p.id);
    if (item && !matches.has(item.id)) matches.set(item.id, p);
  }
  return state.items
    .filter(
      (item) =>
        !item.invalidAt && !children.has(item.frameId + '|' + item.url) && matches.has(item.id),
    )
    .map((item) => {
      const players = state.players.filter((p) => p.frameId === item.frameId);
      const player = matches.get(item.id);
      return {
        id: item.id,
        kind: item.kind,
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
        playing: !!player?.playing,
        drm: !!player?.drm,
        master: !!item.master,
        variants: item.children?.length || 0,
        analysis: item.analysis && {
          title: item.analysis.title,
          choices: item.analysis.choices,
          duration: item.analysis.duration,
          created: item.analysis.created,
        },
      };
    })
    .sort((a, b) => Number(b.playing) - Number(a.playing) || Number(b.master) - Number(a.master));
}
