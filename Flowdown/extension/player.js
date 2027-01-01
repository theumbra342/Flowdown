(() => {
  if (globalThis.__akisPlayerV2) return;
  globalThis.__akisPlayerV2 = true;
  const MARK = 'akis-media-v2';
  const nodes = new Map();
  const ids = new WeakMap();
  let enabled = false,
    stopped = false,
    pending;
  let outbox = [];
  const sent = new Map();
  const safeSend = async (message) => {
    if (stopped) return null;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch {
      stop();
      return null;
    }
  };
  function stop() {
    stopped = true;
    clearInterval(timer);
    observer.disconnect();
    for (const node of nodes.values()) node.host.remove();
    nodes.clear();
    window.postMessage({ marker: MARK, control: 'enabled', value: false }, '*');
  }
  function meta(video, id) {
    const r = video.getBoundingClientRect(),
      style = getComputedStyle(video);
    return {
      id,
      pageURL: location.href,
      eligible:
        video.readyState >= 1 &&
        (video.played.length > 0 || !video.paused) &&
        r.width > 0 &&
        r.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        Number(style.opacity) > 0,
      src: video.currentSrc || video.src || '',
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
    if (!id || stopped) return;
    const data = meta(video, id);
    const signature = JSON.stringify(data);
    if (!force && sent.get(id) === signature) return;
    sent.set(id, signature);
    const state = await safeSend({ op: 'media-player', player: data });
    apply(state);
  }
  function apply(state) {
    if (!state?.ok) return;
    enabled = state.active === true;
    if (!enabled) sent.clear();
    window.postMessage({ marker: MARK, control: 'enabled', value: enabled }, '*');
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
  function attach(video) {
    if (nodes.has(video) || nodes.size >= 30) return;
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
      node.drm = true;
      safeSend({ op: 'media-player', player: { ...meta(video, id), drm: true } }).then(apply);
    });
    video.addEventListener('webkitbeginfullscreen', () => (host.style.display = 'none'));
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
    if (event.source !== window || event.data?.marker !== MARK || event.data.control || stopped)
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
          }
        : null;
    outbox.push({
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
        }).then(apply);
    }, 20);
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message.op === 'media-updated') safeSend({ op: 'media-state' }).then(apply);
  });
  const timer = setInterval(() => {
    if (stopped) return;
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
