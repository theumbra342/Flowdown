const { ipcRenderer, webFrame } = require('electron');
const chrome = {
  runtime: {
    sendMessage: (message) => ipcRenderer.invoke('akis:page', message),
    onMessage: {
      addListener: (callback) =>
        ipcRenderer.on('akis:page-state', (_event, message) => callback(message)),
    },
  },
};
(() => {
  if (globalThis.__akisPlayerV2) return;
  globalThis.__akisPlayerV2 = true;
  const MARK = 'akis-media-v2';
  const nodes = new Map();
  const ids = new WeakMap(),
    listened = new WeakSet();
  let enabled = false,
    stopped = false,
    pending;
  let outbox = [];
  const sent = new Map();
  let targetedPlayerId = '';
  const documentId = crypto.randomUUID();
  let recordLease = null,
    recordPending = 0;
  function releaseRecordLease() {
    recordLease?.controller?.abort();
    recordLease = null;
  }
  const recordControl = (message) =>
    window.postMessage({ marker: 'akis-record-control', ...message }, '*');
  ipcRenderer.on('akis:record-control', (_event, data) => {
    if (data?.documentId !== documentId) return;
    if (data.op === 'stop') {
      if (recordLease?.token === data.token) {
        recordControl({ op: 'stop', token: data.token });
        releaseRecordLease();
      }
      return;
    }
    if (data.op !== 'start' || typeof data.token !== 'string') return;
    const entry = [...nodes].find(
      ([v, n]) => n.id === data.playerId && mediaSource(v) === data.playerSrc && !v.mediaKeys,
    );
    if (!entry) {
      void safeSend({ op: 'media-record', action: 'error', token: data.token });
      return;
    }
    releaseRecordLease();
    const controller = new AbortController();
    recordLease = { token: data.token, video: entry[0], src: data.playerSrc, controller };
    entry[0].addEventListener(
      'error',
      () => {
        if (recordLease?.token !== data.token) return;
        const token = recordLease.token;
        const action = entry[0].mediaKeys ? 'protected' : 'interrupted';
        recordControl({ op: 'stop', token });
        releaseRecordLease();
        void safeSend({ op: 'media-record', action, token });
      },
      { once: true, signal: controller.signal },
    );
    if (!data.worker) recordControl({ op: 'start', token: data.token, playerSrc: data.playerSrc });
  });
  window.addEventListener('message', (event) => {
    const d = event.data,
      s = recordLease;
    if (event.source !== window || d?.marker !== 'akis-record-v1' || !s || d.token !== s.token)
      return;
    if (!['started', 'chunk', 'complete', 'error'].includes(d.op)) return;
    if (s.video.mediaKeys || mediaSource(s.video) !== s.src || !s.video.isConnected) {
      recordControl({ op: 'stop', token: s.token });
      releaseRecordLease();
      void safeSend({ op: 'media-record', action: 'error', token: s.token });
      return;
    }
    const chunk = d.op === 'chunk';
    if (
      chunk &&
      (!(d.bytes instanceof ArrayBuffer) ||
        d.bytes.byteLength > 4194304 ||
        !d.bytes.byteLength ||
        recordPending >= 2)
    ) {
      recordControl({ op: 'stop', token: s.token });
      releaseRecordLease();
      void safeSend({ op: 'media-record', action: 'error', token: s.token });
      return;
    }
    if (chunk) recordPending++;
    void safeSend({
      op: 'media-record',
      action: d.op,
      token: s.token,
      sequence: Number.isSafeInteger(d.sequence) ? d.sequence : -1,
      bufferId: typeof d.bufferId === 'string' ? d.bufferId.slice(0, 100) : '',
      generation: Number.isSafeInteger(d.generation) ? d.generation : -1,
      init: d.init === true,
      format: ['mp4', 'webm'].includes(d.format) ? d.format : '',
      types: Array.isArray(d.types)
        ? d.types.slice(0, 2).filter((t) => ['audio', 'video'].includes(t))
        : [],
      fragments: Array.isArray(d.fragments)
        ? d.fragments.slice(0, 32).map((f) => ({
            id: Number.isSafeInteger(f?.id) ? f.id : -1,
            start: Number.isFinite(f?.start) ? f.start : null,
            end: Number.isFinite(f?.end) ? f.end : null,
            clock: f?.clock === 'decode' ? 'decode' : 'unknown',
          }))
        : [],
      settings: d.settings
        ? {
            timestampOffset: Number.isFinite(d.settings.timestampOffset)
              ? d.settings.timestampOffset
              : NaN,
            appendWindowStart: Number.isFinite(d.settings.appendWindowStart)
              ? d.settings.appendWindowStart
              : NaN,
            appendWindowEnd:
              d.settings.appendWindowEnd === null
                ? null
                : Number.isFinite(d.settings.appendWindowEnd)
                  ? d.settings.appendWindowEnd
                  : NaN,
            mode: typeof d.settings.mode === 'string' ? d.settings.mode.slice(0, 16) : '',
          }
        : undefined,
      bytes: chunk ? d.bytes : undefined,
      kind: ['mse', 'blob'].includes(d.kind) ? d.kind : '',
      expectedBytes: Number.isSafeInteger(d.expectedBytes) ? d.expectedBytes : -1,
    })
      .then((result) => {
        if (chunk)
          recordControl({
            op: 'ack',
            token: s.token,
            sequence: d.sequence,
            ok: result?.ok === true,
          });
      })
      .finally(() => {
        if (chunk) recordPending--;
      });
  });
  document.addEventListener(
    'encrypted',
    () => {
      if (recordLease) {
        const s = recordLease;
        releaseRecordLease();
        recordControl({ op: 'stop', token: s.token });
        void safeSend({ op: 'media-record', action: 'error', token: s.token });
      }
    },
    true,
  );
  // Main-process challenges stay in the isolated preload world, never in DOM/postMessage.
  let frameProofNonce = null;
  Object.defineProperty(globalThis, '__akisNativeFrameProof', {
    get: () => (frameProofNonce === null ? null : { nonce: frameProofNonce, documentId }),
  });
  ipcRenderer.on('akis:frame-proof', (_event, data) => {
    if (typeof data?.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(data.nonce)) return;
    frameProofNonce = data.nonce;
    registered
      .then(
        (result) =>
          result?.ok &&
          chrome.runtime.sendMessage({
            op: 'media-frame-proof',
            documentId,
            nonce: frameProofNonce,
          }),
      )
      .catch(() => {});
  });
  const register = () =>
    chrome.runtime
      .sendMessage({ op: 'media-document', documentId, url: location.href })
      .catch(() => ({ ok: false }));
  let registered = register();
  ipcRenderer.on('akis:document-refresh', () => {
    registered = register();
    sent.clear();
    registered
      .then((result) => {
        if (result?.ok) for (const video of nodes.keys()) void report(video, true);
      })
      .catch(() => {});
  });
  const safeSend = async (message) => {
    if (stopped) return null;
    try {
      if (!(await registered)?.ok) return null;
      return await chrome.runtime.sendMessage({ ...message, documentId });
    } catch {
      stop();
      return null;
    }
  };
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      registered = register();
      sent.clear();
      registered.then(() => {
        for (const video of nodes.keys()) void report(video, true);
      });
    }
  });
  let highlight = null,
    highlightVideo = null,
    highlightSource = '',
    highlightRAF = 0,
    highlightTimer = null;
  function clearHighlight() {
    cancelAnimationFrame(highlightRAF);
    clearInterval(highlightTimer);
    highlightTimer = null;
    highlight?.remove();
    highlight = null;
    highlightVideo = null;
  }
  function updateHighlight() {
    if (!highlightVideo?.isConnected || mediaSource(highlightVideo) !== highlightSource) {
      clearHighlight();
      return;
    }
    const r = highlightVideo.getBoundingClientRect(),
      left = Math.max(0, r.left),
      top = Math.max(0, r.top),
      right = Math.min(innerWidth, r.right),
      bottom = Math.min(innerHeight, r.bottom);
    Object.assign(highlight.style, {
      left: left + 'px',
      top: top + 'px',
      width: Math.max(0, right - left) + 'px',
      height: Math.max(0, bottom - top) + 'px',
      display: right > left && bottom > top ? 'block' : 'none',
    });
  }
  function positionHighlight() {
    updateHighlight();
    if (highlight) highlightRAF = requestAnimationFrame(positionHighlight);
  }
  ipcRenderer.on('akis:media-highlight', (_event, data) => {
    if (data?.clear) {
      clearHighlight();
      return;
    }
    if (data?.documentId !== documentId) return;
    const entry = [...nodes].find(([v, n]) => n.id === data?.playerId);
    if (!entry || mediaSource(entry[0]) !== data.playerSrc) return;
    clearHighlight();
    highlightVideo = entry[0];
    highlightSource = mediaSource(highlightVideo);
    highlight = document.createElement('div');
    highlight.setAttribute('data-akis-highlight', '');
    Object.assign(highlight.style, {
      position: 'fixed',
      pointerEvents: 'none',
      zIndex: '2147483646',
      background: 'rgba(59,130,246,.32)',
      border: '3px solid #3b82f6',
      boxSizing: 'border-box',
      borderRadius: '4px',
    });
    (document.body || document.documentElement).append(highlight);
    positionHighlight();
    highlightTimer = setInterval(updateHighlight, 150);
  });
  function stop() {
    clearHighlight();
    stopped = true;
    clearInterval(timer);
    observer.disconnect();
    for (const node of nodes.values()) node.host.remove();
    nodes.clear();
    window.postMessage({ marker: MARK, control: 'enabled', value: false }, '*');
  }
  function playerType(video) {
    for (const [selector, label] of [
      ['.video-js,.vjs-tech', 'Video.js'],
      ['.jwplayer', 'JW Player'],
      ['.plyr', 'Plyr'],
      ['.shaka-video-container', 'Shaka Player'],
    ])
      if (video.closest(selector)) return label;
    return video.tagName === 'AUDIO' ? 'HTML ses oynatıcısı' : 'HTML video oynatıcısı';
  }
  function mediaSource(video) {
    const handle = video.srcObject;
    if (!handle) return video.currentSrc || video.src || '';
    const token = video.getAttribute('data-akis-worker-mse') || '';
    return typeof MediaSourceHandle !== 'undefined' &&
      handle instanceof MediaSourceHandle &&
      /^blob:akis-worker\/[\w:-]{1,100}\/mse:\d{1,12}$/.test(token)
      ? token
      : '';
  }
  function meta(video, id) {
    const r = video.getBoundingClientRect(),
      style = getComputedStyle(video),
      src = mediaSource(video),
      visible =
        r.width > 0 &&
        r.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        Number(style.opacity) > 0;
    return {
      id,
      pageURL: location.href,
      playerType: playerType(video),
      targeted: id === targetedPlayerId,
      eligible:
        visible &&
        ((video.readyState >= 1 && (video.played.length > 0 || !video.paused)) ||
          (id === targetedPlayerId && !!src)),
      src,
      title: video.getAttribute('aria-label') || video.title || document.title || 'Video',
      playing: !video.paused && !video.ended,
      live: video.duration === Infinity,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      height: video.videoHeight || 0,
      width: video.videoWidth || 0,
      drm: !!video.mediaKeys,
      audio: video.tagName === 'AUDIO',
    };
  }
  async function report(video, force = false) {
    const id = ids.get(video);
    if (!id || stopped || !nodes.has(video)) return;
    const data = meta(video, id);
    const signature = JSON.stringify(data);
    if (!force && sent.get(id) === signature) return;
    sent.set(id, signature);
    const state = await safeSend({ op: 'media-player', player: data });
    apply(state);
  }
  ipcRenderer.on('akis:media-select', (_event, data) => {
    targetedPlayerId = data?.clear ? '' : String(data?.playerId || '');
    for (const [video, node] of nodes)
      if (node.id === targetedPlayerId || data?.clear) void report(video, true);
  });
  function atPointer(event) {
    const path = event.composedPath(),
      direct = path.find((n) => n?.matches?.('video,audio'));
    if (direct) {
      attach(direct, true);
      return direct;
    }
    const pool = new Set(nodes.keys());
    for (const n of path) {
      if (n === document.body || n === document.documentElement || n === document) break;
      for (const v of n?.querySelectorAll?.('video,audio') || []) {
        if (pool.size < 80) pool.add(v);
      }
    }
    const candidates = [...pool].filter((video) => {
      const r = video.getBoundingClientRect(),
        style = getComputedStyle(video);
      if (
        r.width <= 0 ||
        r.height <= 0 ||
        event.clientX < r.left ||
        event.clientX > r.right ||
        event.clientY < r.top ||
        event.clientY > r.bottom ||
        style.visibility === 'hidden' ||
        style.display === 'none' ||
        Number(style.opacity) === 0
      )
        return false;
      // Player controls/posters may cover the video. An unrelated page modal must not select it.
      return path.some((n) => {
        if (!n?.getBoundingClientRect || n === document.body || n === document.documentElement)
          return false;
        const contains = n.contains(video) || n.shadowRoot?.contains(video);
        if (!contains) return false;
        const b = n.getBoundingClientRect();
        return b.width <= r.width * 1.5 + 8 && b.height <= r.height * 1.5 + 8;
      });
    });
    if (candidates.length !== 1) return null;
    attach(candidates[0], true);
    return candidates[0];
  }
  document.addEventListener(
    'contextmenu',
    (event) => {
      if (!event.isTrusted || stopped) return;
      const video = atPointer(event);
      if (!video) return;
      const node = nodes.get(video);
      if (!node) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void (async () => {
        await report(video, true);
        await safeSend({ op: 'media-context', playerId: node.id });
      })();
    },
    true,
  );
  function apply(state) {
    if (!state?.ok) return;
    enabled = state.active === true;
    if (!enabled) sent.clear();
    window.postMessage(
      {
        marker: MARK,
        control: 'enabled',
        value: enabled,
        evidence: state.evidenceEnabled === true,
      },
      '*',
    );
    for (const [video, node] of nodes) {
      const player = state.players?.find((p) => p.id === node.id);
      node.available = !!player?.mediaId;
      node.drm = !!player?.drm;
      position(video, node);
      if (enabled && !player) {
        sent.delete(node.id);
        void report(video);
      }
    }
  }
  function position(video, node) {
    const box = video.getBoundingClientRect();
    const visible =
      enabled &&
      node.available &&
      !node.drm &&
      video.isConnected &&
      box.width >= 180 &&
      box.height >= 90 &&
      box.bottom > 0 &&
      box.top < innerHeight &&
      box.right > 0 &&
      box.left < innerWidth;
    node.host.style.display = visible ? 'block' : 'none';
    if (!visible) return;
    node.host.style.left = Math.max(8, Math.min(innerWidth - 155, box.right - 154)) + 'px';
    node.host.style.top = Math.max(8, box.top + 12) + 'px';
  }
  function attach(video, manual = false) {
    if (nodes.has(video) || (nodes.size >= 30 && !manual)) return;
    if (nodes.size >= 30) {
      const removed =
        [...nodes].find(([v, n]) => n.id !== targetedPlayerId && v.paused) ||
        [...nodes].find(([v, n]) => n.id !== targetedPlayerId);
      if (!removed) return;
      const [v, n] = removed;
      n.host.remove();
      nodes.delete(v);
      sent.delete(n.id);
      void safeSend({ op: 'media-player', player: { id: n.id, removed: true } });
    }
    const id = ids.get(video) || crypto.randomUUID();
    ids.set(video, id);
    const host = document.createElement('div');
    host.setAttribute('data-akis-download', '');
    Object.assign(host.style, {
      position: 'fixed',
      zIndex: '2147483647',
      display: 'none',
      width: '146px',
      height: '38px',
    });
    const shadow = host.attachShadow({ mode: 'closed' });
    const button = document.createElement('button');
    button.textContent = '↓ Videoyu indir';
    button.title = 'Flowdown • bulunan videonun kalitelerini seç';
    button.setAttribute('aria-label', 'Flowdown: Videoyu indir');
    button.style.cssText =
      'all:initial;box-sizing:border-box;display:block;width:146px;height:38px;border-radius:10px;border:1px solid #7eaaff;background:#2465dc;color:white;font:bold 13px system-ui;text-align:center;cursor:pointer;box-shadow:0 3px 14px #0007';
    shadow.append(button);
    const node = { id, host, available: false, drm: false };
    nodes.set(video, node);
    (document.body || document.documentElement).append(host);
    button.addEventListener('click', async (event) => {
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopPropagation();
      button.textContent = 'Açılıyor…';
      const result = await safeSend({ op: 'media-open', playerId: id });
      button.textContent = result?.ok ? '↓ Videoyu indir' : 'Tekrar dene';
      if (!result?.ok) button.title = result?.error || 'Eklentiyi yeniden aç.';
    });
    if (!listened.has(video)) {
      listened.add(video);
      for (const event of [
        'loadedmetadata',
        'playing',
        'pause',
        'ended',
        'emptied',
        'durationchange',
      ])
        video.addEventListener(event, () => report(video));
      video.addEventListener('encrypted', () => {
        const current = nodes.get(video);
        if (!current) return;
        current.drm = true;
        safeSend({ op: 'media-player', player: { ...meta(video, id), drm: true } }).then(apply);
      });
      video.addEventListener('webkitbeginfullscreen', () => {
        const current = nodes.get(video);
        if (current) current.host.style.display = 'none';
      });
    }
    void report(video);
  }
  function discover(root = document) {
    if (root.shadowRoot) {
      discover(root.shadowRoot);
      observer.observe(root.shadowRoot, { childList: true, subtree: true });
    }
    for (const video of root.querySelectorAll('video,audio')) attach(video);
    for (const element of root.querySelectorAll('*'))
      if (element.shadowRoot) {
        discover(element.shadowRoot);
        observer.observe(element.shadowRoot, { childList: true, subtree: true });
      }
  }
  const observer = new MutationObserver((records) => {
    if (stopped) return;
    for (const record of records)
      for (const node of record.addedNodes)
        if (node.nodeType === 1 && !node.hasAttribute('data-akis-download')) {
          if (node.matches('video,audio')) attach(node);
          discover(node);
        }
    for (const [video, node] of nodes)
      if (!video.isConnected) {
        node.host.remove();
        nodes.delete(video);
        sent.delete(node.id);
        safeSend({ op: 'media-player', player: { id: node.id, removed: true } });
      }
  });
  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.data?.marker !== MARK ||
      event.data.timeOrigin !== performance.timeOrigin ||
      event.data.control ||
      stopped
    )
      return;
    if (outbox.length >= 30) return;
    const raw = event.data;
    const urls = (values) =>
      (Array.isArray(values) ? values : [])
        .slice(0, 80)
        .filter((v) => typeof v === 'string' && v.length <= 16384);
    const manifest =
      raw.manifest && typeof raw.manifest.url === 'string' && raw.manifest.url.length <= 16384
        ? {
            url: raw.manifest.url,
            confirmed: raw.manifest.confirmed === true,
            observedAt: Number(raw.manifest.observedAt) || 0,
            kind: raw.manifest.kind === 'DASH' ? 'DASH' : 'HLS',
            children: urls(raw.manifest.children),
            segments: urls(raw.manifest.segments),
            templates: urls(raw.manifest.templates),
          }
        : null;
    const binding =
      raw.binding &&
      typeof raw.binding.playerSrc === 'string' &&
      raw.binding.playerSrc.startsWith('blob:') &&
      raw.binding.playerSrc.length <= 16384
        ? {
            playerSrc: raw.binding.playerSrc,
            incomplete: raw.binding.incomplete === true,
            failureDetails: Array.isArray(raw.binding.failureDetails)
              ? raw.binding.failureDetails
                  .slice(0, 8)
                  .filter((code) => typeof code === 'string' && /^[a-z-]{1,64}$/.test(code))
              : [],
            version: raw.binding.version === 1 ? 1 : undefined,
            sourceType: raw.binding.sourceType,
            handleClaim:
              typeof raw.binding.handleClaim === 'string'
                ? raw.binding.handleClaim.slice(0, 100)
                : '',
            sourceId:
              typeof raw.binding.sourceId === 'string' ? raw.binding.sourceId.slice(0, 100) : '',
            ranges: Array.isArray(raw.binding.ranges)
              ? raw.binding.ranges.slice(0, 64).map((r) => ({
                  url: typeof r?.url === 'string' ? r.url.slice(0, 16384) : '',
                  at: r?.at,
                  start: r?.start,
                  end: r?.end,
                  total: r?.total,
                  partial: r?.partial === true,
                }))
              : undefined,
            workerClaims: Array.isArray(raw.binding.workerClaims)
              ? raw.binding.workerClaims.slice(0, 80).map((c) => ({
                  url: typeof c?.url === 'string' ? c.url.slice(0, 16384) : '',
                  claim: typeof c?.claim === 'string' ? c.claim.slice(0, 100) : '',
                }))
              : [],
            // Bound the page-world payload before crossing IPC; main validates values again.
            mse:
              raw.binding.mse && raw.binding.mse.version === 1
                ? {
                    version: 1,
                    ended: raw.binding.mse.ended === true,
                    endError: String(raw.binding.mse.endError || '').slice(0, 32),
                    truncated: raw.binding.mse.truncated === true,
                    failureDetails: Array.isArray(raw.binding.mse.failureDetails)
                      ? raw.binding.mse.failureDetails
                          .slice(0, 8)
                          .filter((code) => typeof code === 'string' && /^[a-z-]{1,64}$/.test(code))
                      : [],
                    buffers: Array.isArray(raw.binding.mse.buffers)
                      ? raw.binding.mse.buffers.slice(0, 16).map((b) => ({
                          id: String(b?.id || '').slice(0, 100),
                          generation: b?.generation,
                          mime: String(b?.mime || '').slice(0, 200),
                          status: b?.status,
                          reason: String(b?.reason || '').slice(0, 80),
                          format: b?.format,
                          tracks: Array.isArray(b?.tracks)
                            ? b.tracks.slice(0, 16).map((t) => ({
                                id: t?.id,
                                type: t?.type,
                                codec: String(t?.codec || '').slice(0, 80),
                                timescale: t?.timescale,
                                width: t?.width,
                                height: t?.height,
                                channels: t?.channels,
                                sampleRate: t?.sampleRate,
                                protected: t?.protected === true,
                              }))
                            : [],
                          settings: {
                            timestampOffset: b?.settings?.timestampOffset,
                            appendWindowStart: b?.settings?.appendWindowStart,
                            appendWindowEnd: b?.settings?.appendWindowEnd,
                            mode: b?.settings?.mode,
                          },
                          buffered: Array.isArray(b?.buffered)
                            ? b.buffered.slice(0, 8).map((r) => ({ start: r?.start, end: r?.end }))
                            : [],
                          events: Array.isArray(b?.events)
                            ? b.events.slice(-24).map((e) => ({
                                order: e?.order,
                                action: e?.action,
                                generation: e?.generation,
                                bytes: e?.bytes,
                                start: e?.start,
                                end: e?.end,
                              }))
                            : [],
                          fragments: Array.isArray(b?.fragments)
                            ? b.fragments.slice(-32).map((f) => ({
                                id: f?.id,
                                start: f?.start,
                                end: f?.end,
                                sequence: f?.sequence,
                                clock: f?.clock,
                                generation: f?.generation,
                                windowStart: f?.windowStart,
                                windowEnd: f?.windowEnd,
                              }))
                            : [],
                          duplicates: b?.duplicates,
                          seeks: b?.seeks,
                          discontinuity: b?.discontinuity,
                          retainedBytes: b?.retainedBytes,
                          peakBytes: b?.peakBytes,
                        }))
                      : [],
                  }
                : undefined,
            urls: urls(raw.binding.urls),
            observedAt: Number(raw.binding.observedAt) || 0,
          }
        : null;
    outbox.push({
      binding,
      entries: (Array.isArray(raw.entries) ? raw.entries : [])
        .slice(0, 30)
        .filter((e) => typeof e?.url === 'string' && e.url.length <= 16384)
        .map((e) => ({
          url: e.url,
          mime: String(e.mime || '').slice(0, 100),
          source: e.source === 'probe' ? 'probe' : e.source === 'history' ? 'history' : 'dom',
          observedAt: Number(e.observedAt) || 0,
          statusCode: Number(e.statusCode) || 0,
        })),
      manifest,
    });
    if (pending) return;
    pending = setTimeout(async () => {
      pending = null;
      const batch = outbox;
      outbox = [];
      for (const payload of batch)
        await safeSend({
          op: 'media-observed',
          entries: Array.isArray(payload.entries) ? payload.entries : [],
          manifest: payload.manifest,
          binding: payload.binding,
        }).then(apply);
    }, 20);
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message.op === 'media-updated') safeSend({ op: 'media-state' }).then(apply);
  });
  const timer = setInterval(() => {
    if (stopped || document.visibilityState !== 'visible') return;
    for (const [video, node] of nodes) {
      position(video, node);
      void report(video);
    }
    if (nodes.size && document.visibilityState === 'visible')
      safeSend({ op: 'media-state' }).then(apply);
  }, 1800);
  for (const event of ['scroll', 'resize', 'fullscreenchange'])
    document.addEventListener(
      event,
      () => {
        for (const [video, node] of nodes) position(video, node);
      },
      { passive: true, capture: true },
    );
  observer.observe(document, { childList: true, subtree: true });
  void safeSend({ op: 'media-state' }).then((state) => {
    apply(state);
    discover();
  });
})();

// Activity protection stays in the isolated preload and sends no field values.
document.addEventListener(
  'input',
  (event) => {
    if (event.isTrusted)
      ipcRenderer.invoke('akis:page', { op: 'tab-activity', dirty: true }).catch(() => {});
  },
  { capture: true, passive: true },
);

// Tablet gestures keep page content inside the sandbox; they expose no download commands.
document.addEventListener(
  'wheel',
  (event) => {
    if (event.isTrusted && event.ctrlKey && event.deltaY) {
      event.preventDefault();
      ipcRenderer
        .invoke('akis:page', { op: 'zoom-wheel', direction: event.deltaY < 0 ? 'in' : 'out' })
        .catch(() => {});
    }
  },
  { capture: true, passive: false },
);
(() => {
  let start = null,
    hold = null,
    held = false,
    press = null;
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!event.isTrusted || event.pointerType !== 'touch') return;
      const link = event.target.closest?.('a[href]');
      held = false;
      press = { x: event.clientX, y: event.clientY };
      if (link)
        hold = setTimeout(() => {
          held = true;
          ipcRenderer.invoke('akis:page', { op: 'link-menu', url: link.href }).catch(() => {});
        }, 600);
    },
    { passive: true },
  );
  for (const name of ['pointerup', 'pointercancel'])
    document.addEventListener(
      name,
      () => {
        clearTimeout(hold);
        press = null;
      },
      { passive: true },
    );
  document.addEventListener(
    'pointermove',
    (event) => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12)
        clearTimeout(hold);
    },
    { passive: true },
  );
  document.addEventListener(
    'click',
    (event) => {
      if (held) {
        event.preventDefault();
        event.stopPropagation();
        held = false;
      }
    },
    true,
  );
  document.addEventListener(
    'touchstart',
    (event) => {
      if (
        !event.isTrusted ||
        event.touches.length !== 1 ||
        scrollY > 0 ||
        event.target.closest?.('input,textarea,select,video,audio')
      ) {
        start = null;
        return;
      }
      start = { x: event.touches[0].clientX, y: event.touches[0].clientY, ready: false };
    },
    { passive: true },
  );
  document.addEventListener(
    'touchmove',
    (event) => {
      if (!start || event.touches.length !== 1) return;
      const dx = event.touches[0].clientX - start.x,
        dy = event.touches[0].clientY - start.y;
      if (Math.abs(dx) > 50) {
        start = null;
        return;
      }
      if (dy > 100 && scrollY === 0) {
        start.ready = true;
        event.preventDefault();
      }
    },
    { passive: false },
  );
  document.addEventListener(
    'touchend',
    () => {
      if (start?.ready) ipcRenderer.invoke('akis:page', { op: 'pull-reload' }).catch(() => {});
      start = null;
    },
    { passive: true },
  );
  document.addEventListener(
    'touchcancel',
    () => {
      start = null;
    },
    { passive: true },
  );
})();

// Cosmetic CSS is installed through the browser stylesheet API, independent of page CSP.
(() => {
  let cssKey = '',
    timer = null,
    stopped = false,
    run = 0;
  const classes = new Set(),
    ids = new Set(),
    selectors = new Set();
  function clear() {
    if (cssKey) {
      try {
        webFrame.removeInsertedCSS(cssKey);
      } catch {}
      cssKey = '';
    }
  }
  const add = (node) => {
    if (node.nodeType !== 1) return;
    for (const c of node.classList || []) if (classes.size < 1500 && c.length < 256) classes.add(c);
    if (node.id && node.id.length < 256 && ids.size < 1500) ids.add(node.id);
  };
  function collect(root) {
    add(root);
    let count = 0;
    for (const n of root.querySelectorAll?.('[class],[id]') || []) {
      add(n);
      if (++count >= 2000) break;
    }
  }
  function schedule() {
    if (stopped || timer) return;
    timer = setTimeout(query, 100);
  }
  async function query() {
    timer = null;
    const ticket = ++run;
    try {
      const result = await ipcRenderer.invoke('akis:page', {
        op: 'adblock-style',
        classes: [...classes],
        ids: [...ids],
      });
      if (stopped || ticket !== run || !result?.ok) return;
      let changed = false;
      for (const value of result.selectors || []) {
        if (
          typeof value === 'string' &&
          value.length <= 4096 &&
          selectors.size < 4000 &&
          !selectors.has(value) &&
          CSS.supports('selector(' + value + ')')
        ) {
          selectors.add(value);
          changed = true;
        }
      }
      if (!changed) return;
      const css = [...selectors]
        .map((selector) => selector + '{display:none!important}')
        .join('\n');
      const next = webFrame.insertCSS(css, { cssOrigin: 'author' });
      clear();
      cssKey = next;
    } catch {}
  }
  const observer = new MutationObserver((records) => {
    const before = classes.size + ids.size;
    let count = 0;
    for (const record of records) {
      if (record.type === 'attributes') {
        add(record.target);
      } else
        for (const node of record.addedNodes) {
          collect(node);
          if (++count >= 100) break;
        }
    }
    if (classes.size + ids.size > before) schedule();
  });
  function start() {
    collect(document);
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'id'],
    });
    schedule();
  }
  ipcRenderer.on('akis:adblock-changed', () => {
    run++;
    selectors.clear();
    clear();
    schedule();
  });
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
  window.addEventListener('pagehide', () => {
    stopped = true;
    run++;
    clearTimeout(timer);
    observer.disconnect();
    clear();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      stopped = false;
      start();
    }
  });
})();
