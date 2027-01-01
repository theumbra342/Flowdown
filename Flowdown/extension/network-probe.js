// Observe media metadata in the page world; never send response bodies or cookies.
(() => {
  if (window.__akisMediaProbeV2) return;
  window.__akisMediaProbeV2 = true;
  const MARK = 'akis-media-v2';
  let active = true;
  const recent = new Map();
  window.addEventListener('message', (e) => {
    if (e.source === window && e.data?.marker === MARK && e.data.control === 'enabled')
      active = e.data.value === true;
  });
  const absolute = (raw, base = location.href) => {
    try {
      const u = new URL(raw, base);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 16384
        ? u.href
        : null;
    } catch {
      return null;
    }
  };
  function post(entries = [], manifest = null) {
    if (!active) return;
    window.postMessage({ marker: MARK, entries: entries.slice(0, 30), manifest }, '*');
  }
  function notice(raw, mime = '', statusCode = 200, source = 'probe', observedAt = Date.now()) {
    const url = absolute(raw);
    if (!url) return;
    if (
      !/\.(m3u8|mpd|mp4|webm|mkv|mov|mp3|m4a|ogg)([?#]|$)/i.test(url) &&
      !(/^(video|audio)\//i.test(mime) || /mpegurl|dash\+xml/i.test(mime))
    )
      return;
    const key = url + '|' + mime;
    if (Date.now() - (recent.get(key) || 0) < 3000) return;
    recent.set(key, Date.now());
    if (recent.size > 200) recent.delete(recent.keys().next().value);
    post([{ url, mime, statusCode, source, observedAt }]);
  }
  function manifest(raw, body, mime = '') {
    const url = absolute(raw);
    if (!url || typeof body !== 'string' || body.length > 262144) return;
    const children = [],
      segments = [];
    if (body.trimStart().startsWith('#EXTM3U')) {
      const lines = body.split(/\r?\n/);
      let variant = false;
      let segment = false;
      for (const line of lines) {
        const value = line.trim();
        if (value.startsWith('#EXT-X-STREAM-INF:')) variant = true;
        else if (value.startsWith('#EXT-X-MEDIA:')) {
          const match = value.match(/URI="([^"]+)"/);
          if (match) {
            const child = absolute(match[1], url);
            if (child) children.push(child);
          }
        } else if (value.startsWith('#EXTINF:')) segment = true;
        else if (value && !value.startsWith('#')) {
          const child = absolute(value, url);
          if (child) {
            if (variant) children.push(child);
            else if (segment) segments.push(child);
          }
          variant = false;
          segment = false;
        }
      }
      post([{ url, mime: 'application/vnd.apple.mpegurl' }], {
        url,
        confirmed: true,
        observedAt: Date.now(),
        kind: 'HLS',
        children: children.slice(0, 80),
        segments: segments.slice(0, 80),
      });
    } else if (/<(?:(?:\w+):)?MPD\b/.test(body)) {
      try {
        const xml = new DOMParser().parseFromString(body, 'application/xml');
        function walk(node, base) {
          for (const child of node.children) {
            if (child.localName === 'BaseURL') {
              const value = absolute(child.textContent.trim(), base);
              if (value && !value.endsWith('/')) children.push(value);
            }
          }
          const baseNode = [...node.children].find((n) => n.localName === 'BaseURL');
          const resolved = baseNode ? absolute(baseNode.textContent.trim(), base) || base : base;
          for (const child of node.children)
            if (child.localName !== 'BaseURL') walk(child, resolved);
        }
        walk(xml.documentElement, url);
      } catch {}
      post([{ url, mime: 'application/dash+xml' }], {
        url,
        confirmed: true,
        observedAt: Date.now(),
        kind: 'DASH',
        children: children.slice(0, 80),
        segments: [],
      });
    }
  }
  async function readManifest(response, mime, url) {
    let reader, timer;
    try {
      const clone = response.clone();
      reader = clone.body?.getReader();
      if (!reader) return;
      timer = setTimeout(() => reader.cancel().catch(() => {}), 10000);
      let size = 0;
      const parts = [];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 262144) {
          await reader.cancel();
          return;
        }
        parts.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
      manifest(url, new TextDecoder().decode(bytes), mime);
    } catch {
    } finally {
      clearTimeout(timer);
      try {
        reader?.releaseLock();
      } catch {}
    }
  }
  const fetchOriginal = window.fetch;
  window.fetch = function (...args) {
    const result = Reflect.apply(fetchOriginal, this, args);
    result
      .then(
        (response) => {
          if (!active) return;
          const url = response.url || String(args[0]?.url || args[0]);
          const mime = response.headers.get('content-type') || '';
          notice(url, mime, response.status);
          if (response.ok && (/mpegurl|dash\+xml/i.test(mime) || /\.(m3u8|mpd)([?#]|$)/i.test(url)))
            void readManifest(response, mime, url);
        },
        () => {},
      )
      .catch(() => {});
    return result;
  };
  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;
  const requestUrls = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    requestUrls.set(this, absolute(String(url)));
    return Reflect.apply(xhrOpen, this, [method, url, ...args]);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener(
      'load',
      () => {
        if (!active) return;
        try {
          const url = this.responseURL || requestUrls.get(this);
          const mime = this.getResponseHeader('content-type') || '';
          notice(url, mime, this.status);
          if (
            this.status >= 200 &&
            this.status < 400 &&
            (/mpegurl|dash\+xml/i.test(mime) || /\.(m3u8|mpd)([?#]|$)/i.test(url))
          ) {
            if (this.responseType === '' || this.responseType === 'text')
              manifest(url, this.responseText, mime);
            else if (this.responseType === 'arraybuffer' && this.response?.byteLength <= 262144)
              manifest(url, new TextDecoder().decode(this.response), mime);
          }
        } catch {}
      },
      { once: true },
    );
    return Reflect.apply(xhrSend, this, args);
  };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        notice(
          entry.name,
          '',
          entry.responseStatus || 0,
          'history',
          performance.timeOrigin + entry.startTime,
        );
    }).observe({ type: 'resource', buffered: true });
  } catch {}
})();
