import { webUrl } from './session.js';
import { candidate, preferred, publicItems, MEDIA_LIMIT } from './media-model.js';
export { candidate as mediaCandidate } from './media-model.js';
const ORIGINS = ['http://*/*', 'https://*/*'];
const SCRIPT_IDS = ['akis-player', 'akis-network'];
let states = {};
let paused = [];
let tickets = {};
let automatic = true;
let queue = Promise.resolve();
let persistTimer;
const ready =
  typeof chrome !== 'undefined' && chrome.storage?.session
    ? Promise.all([
        chrome.storage.session.get('mediaAutoV2'),
        chrome.storage.local.get('automaticCapture'),
      ]).then(([saved, settings]) => {
        states = saved.mediaAutoV2?.states || {};
        paused = saved.mediaAutoV2?.paused || [];
        tickets = saved.mediaAutoV2?.tickets || {};
        automatic = settings.automaticCapture !== false;
      })
    : Promise.resolve();
function serial(task) {
  const result = queue.then(async () => {
    await ready;
    return task();
  });
  queue = result.catch(() => {});
  return result;
}
async function enabled(api) {
  return automatic && (await api.permissions.contains({ origins: ORIGINS }));
}
function trim() {
  for (const state of Object.values(states)) {
    for (const item of state.items)
      while (JSON.stringify(item).length > 120000 && item.children?.length) item.children.shift();
    while (JSON.stringify(state).length > 450000 && state.segments.length) state.segments.shift();
    while (JSON.stringify(state).length > 450000 && state.items.length > 1) state.items.shift();
    while (JSON.stringify(state).length > 450000 && state.players.length) state.players.shift();
  }
  const entries = Object.entries(states).sort((a, b) => b[1].seen - a[1].seen);
  for (const [id, state] of entries.slice(20)) delete states[id];
  for (const [token, ticket] of Object.entries(tickets))
    if (Date.now() - ticket.created > 1800000) delete tickets[token];
  if (Object.keys(tickets).length > 40)
    for (const key of Object.keys(tickets).slice(0, -40)) delete tickets[key];
  while (
    JSON.stringify({ states, paused, tickets }).length > 2500000 &&
    Object.keys(states).length > 1
  ) {
    const oldest = Object.entries(states).sort((a, b) => a[1].seen - b[1].seen)[0];
    delete states[oldest[0]];
  }
}
async function persist(api) {
  const ids = Object.keys(states);
  trim();
  for (const id of ids)
    if (!states[id])
      await api.action?.setBadgeText({ tabId: Number(id), text: '' }).catch(() => {});
  await api.storage.session.set({ mediaAutoV2: { states, paused, tickets } });
}
async function publish(state, api) {
  state.seen = Date.now();
  const count = publicItems(state).length;
  if (api.action) {
    await api.action
      .setBadgeText({ tabId: state.tabId, text: count ? String(count) : '' })
      .catch(() => {});
    await api.action
      .setBadgeBackgroundColor({ tabId: state.tabId, color: '#4078f3' })
      .catch(() => {});
  }
  if (api.tabs.sendMessage)
    api.tabs.sendMessage(state.tabId, { op: 'media-updated' }).catch(() => {});
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => serial(() => persist(api)).catch(() => {}), 250);
}
async function current(api, tabId, expectedUrl) {
  const tab = await api.tabs.get(tabId);
  webUrl(tab.url);
  if (tab.incognito || (expectedUrl && tab.url !== expectedUrl))
    throw new Error('Sayfa değişti. Videoyu yeniden seç.');
  return tab;
}
function stateFor(tab) {
  let state = states[tab.id];
  if (!state || state.url !== tab.url) {
    state = states[tab.id] = {
      tabId: tab.id,
      url: tab.url,
      epoch: crypto.randomUUID(),
      items: [],
      players: [],
      frames: {},
      segments: [],
      seen: Date.now(),
    };
  }
  return state;
}
function frameUrl(raw, fallback) {
  try {
    return webUrl(raw).href;
  } catch {
    return fallback;
  }
}
function add(state, details, extra = {}) {
  const media = candidate(details);
  if (!media || state.segments.includes(media.url)) return null;
  const actual = details.source === 'network' || details.source === 'probe';
  const observed = Number.isFinite(details.observedAt)
    ? Math.max(0, Math.min(Date.now(), details.observedAt))
    : actual
      ? Date.now()
      : 0;
  const invalid = state.invalidLinks?.find(
    (link) => link.url === media.url && link.frameId === (details.frameId || 0),
  );
  if (invalid && (!actual || observed <= invalid.at)) return null;
  if (invalid) state.invalidLinks = state.invalidLinks.filter((link) => link !== invalid);
  let item = state.items.find(
    (i) =>
      i.frameId === (details.frameId || 0) &&
      (i.url === media.url || i.children?.includes(media.url)),
  );
  if (item) {
    if (item.invalidAt && !actual) return null;
    if (item.url === media.url) {
      if (media.mime && media.mime !== 'video/unknown' && media.mime !== 'audio/unknown')
        item.mime = media.mime;
      if (media.size !== null) item.size = media.size;
    }
    if (actual) {
      delete item.invalidAt;
      item.seen = Math.max(item.seen, observed);
    }
    if (extra.referer) item.referer = extra.referer;
    return item;
  }
  if (state.items.length >= MEDIA_LIMIT) state.items.shift();
  item = {
    ...media,
    id: crypto.randomUUID(),
    frameId: details.frameId || 0,
    documentId: details.documentId || '',
    referer: frameUrl(details.documentUrl || details.initiator, state.url),
    seen: observed,
    ...extra,
  };
  state.items.push(item);
  return item;
}
function gone(state, url, frameId) {
  const at = Date.now();
  state.invalidLinks = [
    ...(state.invalidLinks || []).filter((link) => link.url !== url || link.frameId !== frameId),
    { url, frameId, at },
  ].slice(-80);
  for (const item of state.items)
    if (item.url === url && item.frameId === frameId) {
      item.invalidAt = at;
      delete item.analysis;
    }
}
export async function receiveMedia(details, api = chrome) {
  return serial(async () => {
    if (!(await enabled(api)) || paused.includes(details.tabId)) return;
    let tab;
    try {
      tab = await current(api, details.tabId);
    } catch {
      return;
    }
    const state = stateFor(tab);
    const doc = state.frames[details.frameId || 0];
    if (doc && details.documentId && doc !== details.documentId) return;
    if (details.statusCode === 410) {
      gone(state, details.url, details.frameId || 0);
      await publish(state, api);
      return;
    }
    if (add(state, { ...details, source: 'network' })) await publish(state, api);
  });
}
async function snapshot(tab, api, frameId) {
  const state = states[tab.id];
  const active = (await enabled(api)) && !paused.includes(tab.id);
  return {
    ok: true,
    active,
    automatic,
    tabId: tab.id,
    url: tab.url,
    items: active && state?.url === tab.url ? publicItems(state) : [],
    players:
      active && state?.url === tab.url
        ? state.players
            .filter((p) => frameId === undefined || p.frameId === frameId)
            .map((p) => ({
              id: p.id,
              drm: !!p.drm,
              mediaId: preferred(state, p.frameId, p.id)?.id || '',
            }))
        : [],
  };
}
export async function observe(message, sender, api = chrome) {
  return serial(async () => {
    const tab = await current(api, sender.tab.id);
    if (!(await enabled(api)) || paused.includes(tab.id))
      return { ok: true, active: false, items: [], players: [] };
    const state = stateFor(tab),
      frameId = sender.frameId || 0;
    if (
      frameId === 0 &&
      sender.url !== tab.url &&
      (!sender.documentId || sender.documentId !== state.frames[0])
    )
      return { ok: false, error: 'Sayfa değişti.' };
    if (sender.documentId && state.frames[frameId] && state.frames[frameId] !== sender.documentId)
      return { ok: false, error: 'Sayfa değişti.' };
    if (sender.documentId) state.frames[frameId] = sender.documentId;
    const referer = frameUrl(sender.url, tab.url);
    if (message.op === 'media-player') {
      const p = message.player;
      if (!p || typeof p.id !== 'string' || p.id.length > 80) return { ok: false };
      let player = state.players.find((x) => x.id === p.id && x.frameId === frameId);
      if (!player) {
        if (state.players.length >= 40) state.players.shift();
        player = { id: p.id, frameId };
        state.players.push(player);
      }
      const source = typeof p.src === 'string' ? p.src.slice(0, 16384) : '';
      if (player.src !== source) player.mediaId = '';
      Object.assign(player, {
        pageURL: referer,
        eligible: p.eligible !== false,
        firstSeen: player.src === source ? player.firstSeen : Date.now(),
        src: source,
        title: String(p.title || tab.title || 'Video').slice(0, 200),
        live: p.live === true,
        duration: Number.isFinite(p.duration) && p.duration >= 0 ? p.duration : null,
        height: Number.isFinite(p.height) ? Math.max(0, Math.min(16384, p.height)) : 0,
        width: Number.isFinite(p.width) ? Math.max(0, Math.min(16384, p.width)) : 0,
        playing: p.playing === true,
        drm: (player.src === source && player.drm) || p.drm === true,
        seen: Date.now(),
      });
      if (p.removed) {
        state.players = state.players.filter((x) => x !== player);
      } else if (player.src.startsWith('http'))
        add(
          state,
          {
            tabId: tab.id,
            frameId,
            documentId: sender.documentId,
            url: player.src,
            statusCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: p.audio ? 'audio/unknown' : 'video/unknown' },
            ],
          },
          { referer },
        );
    } else if (message.op === 'media-observed') {
      for (const raw of (Array.isArray(message.entries) ? message.entries : []).slice(0, 30)) {
        if (typeof raw?.url !== 'string') continue;
        const source =
          raw.source === 'probe' ? 'probe' : raw.source === 'history' ? 'history' : 'dom';
        if (raw.statusCode === 410) {
          const old = state.items.find((i) => i.url === raw.url && i.frameId === frameId);
          if (!old || !Number.isFinite(raw.observedAt) || old.seen <= raw.observedAt)
            gone(state, raw.url, frameId);
          continue;
        }
        if (raw.statusCode >= 400) continue;
        add(
          state,
          {
            tabId: tab.id,
            frameId,
            documentId: sender.documentId,
            url: raw.url,
            statusCode: 200,
            source,
            observedAt: raw.observedAt,
            responseHeaders: [
              { name: 'Content-Type', value: String(raw.mime || '').slice(0, 100) },
            ],
          },
          { referer },
        );
      }
      if (message.manifest && typeof message.manifest.url === 'string') {
        const manifest = message.manifest;
        const item = add(
          state,
          {
            tabId: tab.id,
            frameId,
            documentId: sender.documentId,
            url: manifest.url,
            statusCode: 200,
            source: manifest.confirmed ? 'probe' : 'dom',
            observedAt: manifest.observedAt,
            responseHeaders: [
              {
                name: 'Content-Type',
                value:
                  manifest.kind === 'DASH'
                    ? 'application/dash+xml'
                    : 'application/vnd.apple.mpegurl',
              },
            ],
          },
          { referer },
        );
        if (item && item.url === manifest.url) {
          const children = (Array.isArray(manifest.children) ? manifest.children : [])
            .slice(0, 80)
            .filter((url) => typeof url === 'string' && url.length <= 16384)
            .filter((url) => {
              try {
                webUrl(url);
                return url !== item.url;
              } catch {
                return false;
              }
            });
          const segments = (Array.isArray(manifest.segments) ? manifest.segments : [])
            .slice(0, 80)
            .filter((url) => typeof url === 'string' && url.length <= 16384);
          state.segments = [...new Set([...state.segments, ...segments])].slice(-240);
          item.children = [...new Set([...(item.children || []), ...children])].slice(0, 160);
          item.master = item.children.length > 0;
          state.items = state.items.filter(
            (x) =>
              x === item ||
              x.frameId !== frameId ||
              (!item.children.includes(x.url) && !state.segments.includes(x.url)),
          );
        }
      }
    }
    if (message.op !== 'media-state') await publish(state, api);
    return snapshot(tab, api, frameId);
  });
}
async function scan(tab, api) {
  if (!api.scripting?.executeScript) return;
  let results;
  try {
    results = await api.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => ({
        entries: [...document.querySelectorAll('video,audio,video source,audio source')]
          .map((n) => ({
            url: n.currentSrc || n.src,
            source: 'dom',
            mime: n.tagName === 'AUDIO' ? 'audio/unknown' : 'video/unknown',
          }))
          .concat(
            performance
              .getEntriesByType('resource')
              .filter((e) => /\.(m3u8|mpd|mp4|webm)([?#]|$)/i.test(e.name))
              .map((e) => ({
                url: e.name,
                source: 'history',
                observedAt: performance.timeOrigin + e.startTime,
                statusCode: e.responseStatus || 0,
              })),
          )
          .filter((e) => /^https?:/i.test(e.url))
          .slice(0, 30),
        url: location.href,
      }),
    });
  } catch {
    return;
  }
  for (const frame of results)
    await observe(
      { op: 'media-observed', entries: frame.result?.entries },
      { tab, frameId: frame.frameId, documentId: frame.documentId, url: frame.result?.url },
      api,
    );
}
export async function captureMessage(message, api = chrome) {
  await ready;
  await queue;
  const tab = await current(api, message.tabId, message.expectedUrl);
  if (message.op === 'capture-start') {
    if (!(await api.permissions.contains({ origins: ORIGINS })))
      throw new Error('Otomatik algılama için site erişimine izin ver.');
    automatic = true;
    paused = paused.filter((id) => id !== tab.id);
    await api.storage.local.set({ automaticCapture: true });
    await setup(api, true);
    return snapshot(tab, api);
  }
  if (message.op === 'capture-stop')
    return serial(async () => {
      paused = [...new Set([...paused, tab.id])];
      delete states[tab.id];
      await api.action?.setBadgeText({ tabId: tab.id, text: '' });
      await persist(api);
      api.tabs.sendMessage?.(tab.id, { op: 'media-updated' }).catch(() => {});
      return snapshot(tab, api);
    });
  if (message.op === 'capture-disable') {
    automatic = false;
    states = {};
    paused = [];
    tickets = {};
    await api.storage.local.set({ automaticCapture: false });
    await setup(api, true);
    await persist(api);
    return snapshot(tab, api);
  }
  if (!(await enabled(api)) || paused.includes(tab.id))
    return { ok: false, error: 'Otomatik medya algılamasını etkinleştir.' };
  if (message.op === 'capture-list') {
    await scan(tab, api);
    return snapshot(tab, api);
  }
  const state = states[tab.id];
  const item =
    state?.url === tab.url && state.items.find((i) => i.id === message.mediaId && !i.invalidAt);
  if (!item) throw new Error('Medya bağlantısı değişti veya geçersizleşti. Videoyu yeniden oynat.');
  const payload = {
    op: message.op === 'capture-analyze' ? 'analyze-media' : 'send',
    url: item.url,
    media: true,
    withSession: false,
    quickDownload: message.quickDownload === true,
    referer: item.referer || tab.url,
    userAgent: globalThis.navigator?.userAgent || 'AkisIndir',
  };
  if (message.op === 'capture-send' && message.qualityIndex !== undefined) {
    if (
      !Number.isInteger(message.qualityIndex) ||
      !item.analysis ||
      Date.now() - item.analysis.created > 600000 ||
      message.qualityIndex < 0 ||
      message.qualityIndex >= item.analysis.choices.length
    )
      throw new Error('Kalite listesinin süresi doldu; yeniden incele.');
    payload.qualityToken = item.analysis.token;
    payload.qualityIndex = message.qualityIndex;
    payload.quickDownload = false;
  }
  if (!['capture-send', 'capture-analyze'].includes(message.op))
    throw new Error('Geçersiz medya isteği.');
  const response = await api.runtime.sendNativeMessage('com.eren.akisindir', payload);
  if (message.op === 'capture-analyze') {
    await current(api, tab.id, tab.url);
    if (
      states[tab.id] !== state ||
      !state.items.includes(item) ||
      !(await enabled(api)) ||
      paused.includes(tab.id)
    )
      throw new Error('Sayfa veya video değişti. Yeniden seç.');
    if (!response?.ok) {
      if (response?.code === 'SOURCE_GONE') {
        gone(state, item.url, item.frameId);
        await publish(state, api);
        await persist(api);
      }
      return response;
    }
    if (
      typeof response.token !== 'string' ||
      !Array.isArray(response.choices) ||
      !response.choices.length ||
      response.choices.length > 256
    )
      throw new Error('Kalite bilgisi alınamadı. Windows programını güncelle.');
    item.analysis = {
      token: response.token,
      title: response.title,
      choices: response.choices,
      duration: response.duration,
      created: Date.now(),
    };
    await persist(api);
    return {
      ok: true,
      title: response.title,
      choices: response.choices,
      duration: response.duration,
    };
  }
  return response;
}
export async function openPicker(message, sender, api = chrome) {
  const tab = await current(api, sender.tab.id);
  if (!(await enabled(api)) || paused.includes(tab.id)) throw new Error('Medya algılama kapalı.');
  await queue;
  const state = states[tab.id];
  const item = state?.url === tab.url && preferred(state, sender.frameId || 0, message.playerId);
  if (!item)
    throw new Error('Bu videonun kaynağı henüz belirlenemedi. Videoyu oynatıp yeniden dene.');
  const ticket = crypto.randomUUID();
  tickets[ticket] = {
    created: Date.now(),
    tabId: tab.id,
    url: tab.url,
    epoch: state?.epoch,
    mediaId: item?.id || '',
    frameId: sender.frameId || 0,
  };
  await persist(api);
  await api.windows.create({
    url: api.runtime.getURL('picker.html') + '?ticket=' + encodeURIComponent(ticket),
    type: 'popup',
    width: 450,
    height: 650,
  });
  return { ok: true };
}
export async function pickerMessage(message, api = chrome) {
  await ready;
  const ticket = tickets[message.ticket];
  if (!ticket || Date.now() - ticket.created > 1800000)
    throw new Error('Video penceresinin süresi doldu. Yeniden aç.');
  const tab = await current(api, ticket.tabId, ticket.url);
  const state = states[tab.id];
  if (!state || state.epoch !== ticket.epoch)
    throw new Error('Sayfa değişti. Videoyu yeniden seç.');
  if (message.op === 'picker-list') {
    const result = await snapshot(tab, api);
    return {
      ...result,
      items: result.items.filter((item) => item.id === ticket.mediaId),
      selectedId: ticket.mediaId,
    };
  }
  if (message.mediaId !== ticket.mediaId || !state.items.some((i) => i.id === message.mediaId))
    throw new Error('Video değişti. Yeniden seç.');
  const result = await captureMessage(
    {
      op: message.op === 'picker-analyze' ? 'capture-analyze' : 'capture-send',
      tabId: tab.id,
      expectedUrl: tab.url,
      mediaId: message.mediaId,
      qualityIndex: message.qualityIndex,
      quickDownload: message.quickDownload,
    },
    api,
  );
  if (message.op === 'picker-send' && result?.ok) {
    delete tickets[message.ticket];
    await persist(api);
  }
  return result;
}
let setupQueue = Promise.resolve();
export function setup(api = chrome, inject = false) {
  setupQueue = setupQueue
    .catch(() => {})
    .then(async () => {
      await ready;
      const on = await enabled(api);
      const registered = await api.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
      if (!on && registered.length)
        await api.scripting.unregisterContentScripts({ ids: registered.map((s) => s.id) });
      if (on && registered.length !== 2) {
        if (registered.length)
          await api.scripting.unregisterContentScripts({ ids: registered.map((s) => s.id) });
        await api.scripting.registerContentScripts([
          {
            id: SCRIPT_IDS[0],
            js: ['player.js'],
            matches: ORIGINS,
            allFrames: true,
            matchOriginAsFallback: true,
            runAt: 'document_start',
            persistAcrossSessions: true,
            world: 'ISOLATED',
          },
          {
            id: SCRIPT_IDS[1],
            js: ['network-probe.js'],
            matches: ORIGINS,
            allFrames: true,
            matchOriginAsFallback: true,
            runAt: 'document_start',
            persistAcrossSessions: true,
            world: 'MAIN',
          },
        ]);
      }
      if (inject) {
        for (const tab of await api.tabs.query({})) {
          if (tab.incognito || !/^https?:/.test(tab.url || '')) continue;
          if (on) {
            for (const [file, world] of [
              ['network-probe.js', 'MAIN'],
              ['player.js', 'ISOLATED'],
            ])
              await api.scripting
                .executeScript({ target: { tabId: tab.id, allFrames: true }, files: [file], world })
                .catch(() => {});
          }
          api.tabs.sendMessage?.(tab.id, { op: 'media-updated' }).catch(() => {});
          if (!on) await api.action.setBadgeText({ tabId: tab.id, text: '' }).catch(() => {});
        }
      }
    });
  return setupQueue;
}
export async function navigation(details, api = chrome) {
  return serial(async () => {
    const state = states[details.tabId];
    if (details.frameId === 0) {
      if (details.spa && state?.url === details.url) return;
      delete states[details.tabId];
      if ((await enabled(api)) && !paused.includes(details.tabId))
        try {
          const tab = await current(api, details.tabId);
          const fresh = stateFor({ ...tab, url: details.url || tab.url });
          if (details.documentId) fresh.frames[0] = details.documentId;
          else if (details.spa && state) fresh.frames = { ...state.frames };
        } catch {}
      await api.action?.setBadgeText({ tabId: details.tabId, text: '' });
    } else if (!state) return;
    else {
      state.frames[details.frameId] = details.documentId;
      state.items = state.items.filter(
        (i) => i.frameId !== details.frameId || i.documentId === details.documentId,
      );
      state.players = state.players.filter((p) => p.frameId !== details.frameId);
      await publish(state, api);
    }
    await persist(api);
  });
}
if (typeof chrome !== 'undefined' && chrome.webRequest) {
  chrome.webRequest.onHeadersReceived.addListener(
    (d) => receiveMedia(d).catch(() => {}),
    { urls: ORIGINS },
    ['responseHeaders'],
  );
  chrome.webNavigation.onCommitted.addListener((d) => navigation(d).catch(() => {}));
  chrome.tabs.onRemoved.addListener((tabId) =>
    serial(async () => {
      delete states[tabId];
      paused = paused.filter((id) => id !== tabId);
      for (const [key, ticket] of Object.entries(tickets))
        if (ticket.tabId === tabId) delete tickets[key];
      await persist(chrome);
    }).catch(() => {}),
  );
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.url && states[tabId]?.url !== change.url)
      navigation({ tabId, frameId: 0, url: change.url, spa: true }).catch(() => {});
  });
  chrome.permissions.onAdded.addListener(() => setup(chrome, true).catch(() => {}));
  chrome.permissions.onRemoved.addListener(() =>
    serial(async () => {
      states = {};
      tickets = {};
      await persist(chrome);
    })
      .then(() => setup(chrome, true))
      .catch(() => {}),
  );
  chrome.runtime.onInstalled.addListener(() => setup(chrome, true).catch(() => {}));
  chrome.runtime.onStartup.addListener(() => setup(chrome, true).catch(() => {}));
  setup().catch(() => {});
}
