// Observe media provenance in the page world. Only URLs/manifest facts cross the bridge.
function installMediaProbe(copyPilot = false) {
  if (window.__akisMediaProbeV2) return;
  window.__akisMediaProbeV2 = true;
  const MARK = 'akis-media-v2';
  let active = true;
  let generation = 0;
  let evidenceEnabled = copyPilot,
    copiesInstalled = false;
  let blobSources, mse;
  const recorder = globalThis.__akisCreateByteRecorder?.({
    enabled: () => active && evidenceEnabled,
    notify: (packet, transfer = []) =>
      window.postMessage({ marker: 'akis-record-v1', ...packet }, '*', transfer),
  });
  window.addEventListener('message', (event) => {
    const d = event.data;
    if (event.source !== window || d?.marker !== 'akis-record-control') return;
    if (d.op === 'ack') recorder?.ack(d.token, d.sequence, d.ok === true);
    else if (d.op === 'stop') recorder?.stop(d.token);
    else if (d.op === 'start' && active && evidenceEnabled) {
      const source = recordSources.get(d.playerSrc)?.deref();
      if (!source) {
        window.postMessage({ marker: 'akis-record-v1', op: 'error', token: d.token }, '*');
        return;
      }
      const kind = source instanceof Blob ? 'blob' : source instanceof MediaSource ? 'mse' : '';
      if (!kind) {
        window.postMessage({ marker: 'akis-record-v1', op: 'error', token: d.token }, '*');
        return;
      }
      recorder.start(source, d.token, 4194304, 536870912);
      window.postMessage({ marker: 'akis-record-v1', op: 'started', token: d.token, kind }, '*');
      if (kind === 'blob') void recorder.blob(source);
      else mse?.seed(source, recorder);
    }
  });
  const recent = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.marker !== MARK || e.data.control !== 'enabled') return;
    active = e.data.value === true;
    evidenceEnabled = e.data.evidence === true;
    if (evidenceEnabled && !copiesInstalled) {
      try {
        installByteCopies();
      } catch {
        copiesInstalled = true;
      }
    }
    if (!active) {
      generation++;
      recorder?.fail('Medya gözlemi kapatıldı.');
      blobSources?.reset();
      hlsSources?.reset();
      vhsSources?.reset();
      xhrInputs = new WeakMap();
      mse?.reset();
      for (const timer of bindingTimers.values()) clearTimeout(timer);
      bindingTimers.clear();
    }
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
    window.postMessage(
      { marker: MARK, timeOrigin: performance.timeOrigin, entries: entries.slice(0, 30), manifest },
      '*',
    );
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
  function manifest(raw, body) {
    const facts = globalThis.__akisManifestFacts?.inspect(raw, body);
    if (!facts) return;
    const mime = facts.kind === 'DASH' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl';
    post([{ url: facts.url, mime }], facts);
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
        if (size > 524288) {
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
  // Keep byte provenance as WeakMaps: no media bytes are retained by the observer.
  const byteURLs = new WeakMap(),
    sourceURLs = new WeakMap(),
    sourceBuffers = new WeakMap(),
    streamURLs = new WeakMap(),
    readerURLs = new WeakMap(),
    lastBinding = new WeakMap();
  let objectURLs = new WeakMap();
  // A worker may consume/detach the XHR buffer before HLS.js emits FRAG_LOADED.
  // Keep only weak identity plus URL; this does not retain the segment bytes.
  let xhrInputs = new WeakMap();
  const hlsSources = globalThis.__akisCreateHlsProvenance?.({
    enabled: () => active && evidenceEnabled,
    aliases: (source) => objectURLs.get(source),
    loadedOrigins(data) {
      const urls = byteSources(data.payload);
      if (urls.length) return urls;
      const input = xhrInputs.get(data.networkDetails);
      return input && input.value.deref() === data.payload ? [input.url] : [];
    },
  });
  const vhsSources = globalThis.__akisCreateVhsProvenance?.({
    enabled: () => active && evidenceEnabled,
    loadedOrigins: ({ payload }) => byteSources(payload),
  });
  const recordSources = new Map();
  const sourceIds = new WeakMap();
  let sourceSequence = 0;
  const bindingTimers = new Map(),
    sourceUnknown = new WeakSet();
  function installByteCopies() {
    blobSources?.installByteCopies();
    copiesInstalled = true;
  }
  function byteSources(value) {
    if (!evidenceEnabled) {
      const url = byteURLs.get(value) || byteURLs.get(value?.buffer);
      return url ? [url] : [];
    }
    const source = blobSources?.info(value);
    if (!source?.known || !source.ranges.length) return [];
    const urls = new Set(source.ranges.map((range) => range.url));
    // Reordered/overlapping ranges of one resource are not its original bytes.
    return urls.size === source.ranges.length ? [...urls] : [];
  }
  function byteURL(value) {
    const urls = byteSources(value);
    return urls.length === 1 ? urls[0] : null;
  }
  function tag(value, url) {
    if (value && typeof value === 'object' && absolute(url)) {
      byteURLs.set(value, url);
      if (ArrayBuffer.isView(value)) byteURLs.set(value.buffer, url);
    }
    return value;
  }
  function publishBinding(source) {
    const aliases = objectURLs.get(source);
    if (!active || !aliases?.size) return;
    const blob = blobSources?.info(source);
    const timeline = evidenceEnabled ? mse?.snapshot(source) : null;
    if (!sourceIds.has(source)) sourceIds.set(source, 'source:' + ++sourceSequence);
    lastBinding.set(source, Date.now());
    for (const playerSrc of aliases)
      window.postMessage(
        {
          marker: MARK,
          timeOrigin: performance.timeOrigin,
          binding: {
            version: 1,
            sourceId: sourceIds.get(source),
            sourceType: blob ? 'blob' : 'mse',
            playerSrc,
            urls: blob
              ? [...new Set(blob.ranges.map((r) => r.url))]
              : timeline?.urls || [...(sourceURLs.get(source) || [])],
            failureDetails: blob
              ? blob.complete
                ? []
                : [...(blob.failureDetails || []), 'partial-resource']
              : timeline?.failureDetails || (evidenceEnabled ? ['observer-unavailable'] : []),
            ranges: blob?.ranges,
            workerClaims: blob
              ? blob.ranges
                  .filter((r) => r.workerClaim)
                  .map((r) => ({ url: r.url, claim: r.workerClaim }))
              : timeline?.workerClaims || [],
            mse: timeline ? { ...timeline, urls: undefined } : undefined,
            observedAt: Date.now(),
            incomplete: blob
              ? !blob.complete
              : timeline
                ? timeline.incomplete
                : evidenceEnabled && sourceUnknown.has(source),
          },
        },
        '*',
      );
  }
  blobSources = globalThis.__akisCreateBlobProvenance?.(() => active && evidenceEnabled);
  const workerHandles = globalThis.__akisWorkerMSE?.receive({
    enabled: () => active && evidenceEnabled,
    changed: (playerSrc, handleClaim) =>
      window.postMessage(
        {
          marker: MARK,
          timeOrigin: performance.timeOrigin,
          binding: {
            version: 1,
            sourceType: 'worker-mse',
            playerSrc,
            handleClaim,
            urls: [],
            observedAt: Date.now(),
          },
        },
        '*',
      ),
  });
  globalThis.__akisWorkerTransport?.attach({
    enabled: () => active && evidenceEnabled,
    provenance: blobSources,
    handles: workerHandles,
  });
  function partialResponse(response) {
    if (!response.ok) return true;
    if (response.status !== 206) return false;
    const match = response.headers.get('content-range')?.match(/^bytes 0-(\d+)\/(\d+)$/);
    return !match || Number(match[1]) + 1 !== Number(match[2]);
  }
  function responseRange(response) {
    const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (response.status === 206 && range) {
      const [offset, end, total] = range.slice(1).map(Number);
      if ([offset, end, total].every(Number.isSafeInteger) && offset <= end && end < total)
        return { offset, total, count: end - offset + 1, partial: false };
    }
    const total = response.headers.get('content-length');
    return {
      offset: 0,
      total:
        /^\d+$/.test(total || '') && !response.headers.get('content-encoding')
          ? Number(total)
          : null,
      partial: partialResponse(response),
    };
  }
  function tagResponse(value, url, response, range) {
    if (!absolute(url)) return;
    const bytes = value.size ?? value.byteLength;
    if (response.status === 206 && range.count === bytes)
      blobSources?.tagRange(value, url, range.offset, range.total, range.partial);
    else blobSources?.tag(value, url, partialResponse(response));
  }
  function trackBody(response) {
    if (response.body)
      streamURLs.set(response.body, {
        url: response.url,
        ...responseRange(response),
        position: 0,
        born: generation,
      });
  }
  function bind(source, url) {
    if (!active || !source) return;
    if (evidenceEnabled && !url) sourceUnknown.add(source);
    else {
      if (!absolute(url)) return;
      let urls = sourceURLs.get(source);
      if (!urls) sourceURLs.set(source, (urls = new Set()));
      urls.delete(url);
      urls.add(url);
      while (urls.size > 80) urls.delete(urls.values().next().value);
    }
    scheduleBinding(source);
  }
  function scheduleBinding(source) {
    if (!objectURLs.get(source)) return;
    const remaining = 150 - (Date.now() - (lastBinding.get(source) || 0));
    if (remaining <= 0) publishBinding(source);
    else if (!bindingTimers.has(source) && bindingTimers.size < 32) {
      bindingTimers.set(
        source,
        setTimeout(() => {
          bindingTimers.delete(source);
          publishBinding(source);
        }, remaining),
      );
    }
  }
  mse = globalThis.__akisCreateMSEObserver?.({
    enabled: () => active && evidenceEnabled,
    origins: (value, source) => {
      const urls = byteSources(value);
      if (urls.length) return urls;
      const hls = hlsSources?.origins(value, source) || [];
      return hls.length ? hls : vhsSources?.origins(value, source) || [];
    },
    describe: (value) => blobSources?.describe(value) || ['observer-unavailable'],
    claims: (value) =>
      blobSources
        ?.info(value)
        ?.ranges.filter((r) => r.workerClaim)
        .map((r) => ({ url: r.url, claim: r.workerClaim })) || [],
    changed: scheduleBinding,
    record: (...args) => recorder?.append(...args),
  });
  try {
    const original = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = function (...args) {
      const url = this.url;
      const born = generation;
      const range = responseRange(this);
      return Reflect.apply(original, this, args).then((value) => {
        if (!active || born !== generation) return value;
        tag(value, url);
        tagResponse(value, url, this, range);
        return value;
      });
    };
    const blob = Response.prototype.blob;
    Response.prototype.blob = function (...args) {
      const url = this.url;
      const born = generation;
      const range = responseRange(this);
      return Reflect.apply(blob, this, args).then((value) => {
        if (!active || born !== generation) return value;
        tag(value, url);
        tagResponse(value, url, this, range);
        return value;
      });
    };
    const getReader = ReadableStream.prototype.getReader;
    ReadableStream.prototype.getReader = function (...args) {
      const reader = Reflect.apply(getReader, this, args),
        source = streamURLs.get(this);
      if (source && reader instanceof ReadableStreamDefaultReader) readerURLs.set(reader, source);
      else if (source) source.position = null;
      return reader;
    };
    const read = ReadableStreamDefaultReader.prototype.read;
    ReadableStreamDefaultReader.prototype.read = function (...args) {
      const source = readerURLs.get(this);
      return Reflect.apply(read, this, args).then((result) => {
        if (source && result.value && active && source.born === generation) {
          tag(result.value, source.url);
          if (source.position !== null && absolute(source.url)) {
            blobSources?.tagRange(
              result.value,
              source.url,
              source.offset + source.position,
              source.total,
              source.partial,
            );
            source.position += result.value.byteLength;
          }
        }
        return result;
      });
    };
    const clone = Response.prototype.clone;
    Response.prototype.clone = function (...args) {
      const result = Reflect.apply(clone, this, args);
      if (active) trackBody(result);
      return result;
    };
    const create = URL.createObjectURL,
      revoke = URL.revokeObjectURL;
    URL.createObjectURL = function (source) {
      const url = Reflect.apply(create, this, [source]);
      recordSources.set(url, new WeakRef(source));
      while (recordSources.size > 32) recordSources.delete(recordSources.keys().next().value);
      let aliases = objectURLs.get(source);
      if (!aliases) objectURLs.set(source, (aliases = new Set()));
      aliases.add(url);
      while (aliases.size > 32) aliases.delete(aliases.values().next().value);
      if (blobSources?.info(source)) {
        publishBinding(source);
        return url;
      }
      const original = byteURL(source);
      if (original) bind(source, original);
      else for (const address of sourceURLs.get(source) || []) bind(source, address);
      return url;
    };
    // Revoke does not drop a still-attached MediaSource; playback can continue after revoke.
    URL.revokeObjectURL = function (...args) {
      // Aliases live only in a WeakMap: revoking a URL must not disconnect an
      // attached player, and the registry must not keep the source object alive.
      return Reflect.apply(revoke, this, args);
    };
    for (const Type of [globalThis.MediaSource, globalThis.ManagedMediaSource].filter(Boolean)) {
      const add = Type.prototype.addSourceBuffer;
      Type.prototype.addSourceBuffer = function (...args) {
        const buffer = Reflect.apply(add, this, args);
        if (!evidenceEnabled) sourceBuffers.set(buffer, this);
        return buffer;
      };
    }
    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (value) {
      const result = Reflect.apply(append, this, [value]);
      if (!evidenceEnabled)
        for (const url of byteSources(value)) bind(sourceBuffers.get(this), url);
      return result;
    };
  } catch {}
  const fetchOriginal = window.fetch;
  window.fetch = function (...args) {
    hlsSources?.discover();
    vhsSources?.discover();
    const result = Reflect.apply(fetchOriginal, this, args);
    result
      .then(
        (response) => {
          if (!active) return;
          const url = response.url || String(args[0]?.url || args[0]);
          const mime = response.headers.get('content-type') || '';
          trackBody(response);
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
  try {
    const descriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
    if (descriptor?.get && descriptor.configurable)
      Object.defineProperty(XMLHttpRequest.prototype, 'response', {
        ...descriptor,
        get() {
          const value = Reflect.apply(descriptor.get, this, []);
          if (['arraybuffer', 'blob'].includes(this.responseType)) {
            const url = this.responseURL || requestUrls.get(this);
            tag(value, url);
            const range = this.getResponseHeader('content-range') || '';
            const match = range.match(/^bytes 0-(\d+)\/(\d+)$/);
            const partial =
              this.status !== 200 &&
              !(this.status === 206 && match && Number(match[1]) + 1 === Number(match[2]));
            if (absolute(url)) blobSources?.tag(value, url, partial);
          }
          return value;
        },
      });
  } catch {}
  window.addEventListener('pagehide', (event) => {
    recorder?.fail('Sayfa kapandı.');
    recordSources.clear();
    active = false;
    generation++;
    blobSources?.reset();
    hlsSources?.reset();
    vhsSources?.reset();
    xhrInputs = new WeakMap();
    mse?.reset();
    if (!event.persisted) objectURLs = new WeakMap();
    for (const timer of bindingTimers.values()) clearTimeout(timer);
    bindingTimers.clear();
  });
  const xhrWatched = new WeakSet();
  function trackXHR(xhr) {
    if (!active || xhr.readyState !== 4 || xhr.status < 200 || xhr.status >= 300) return;
    if (!['arraybuffer', 'blob'].includes(xhr.responseType) || !xhr.response) return;
    const url = absolute(xhr.responseURL || requestUrls.get(xhr));
    if (!url) return;
    const response = {
      status: xhr.status,
      ok: true,
      headers: { get: (name) => xhr.getResponseHeader(name) },
    };
    tag(xhr.response, url);
    tagResponse(xhr.response, url, response, responseRange(response));
    if (xhr.response?.byteLength > 0 && byteSources(xhr.response).length === 1)
      xhrInputs.set(xhr, { value: new WeakRef(xhr.response), url });
  }
  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    hlsSources?.discover();
    vhsSources?.discover();
    if (!xhrWatched.has(this)) {
      xhrWatched.add(this);
      // DONE precedes load. Capture phase also precedes page bubble listeners.
      this.addEventListener(
        'readystatechange',
        () => {
          try {
            trackXHR(this);
          } catch {
            /* Observation must not break XHR. */
          }
        },
        true,
      );
    }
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
          trackXHR(this);
          if (
            this.status >= 200 &&
            this.status < 400 &&
            (/mpegurl|dash\+xml/i.test(mime) || /\.(m3u8|mpd)([?#]|$)/i.test(url))
          ) {
            if (this.responseType === '' || this.responseType === 'text')
              manifest(url, this.responseText, mime);
            else if (this.responseType === 'arraybuffer' && this.response?.byteLength <= 524288)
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
  if (evidenceEnabled) {
    try {
      installByteCopies();
    } catch {
      copiesInstalled = true;
    }
  }
}
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({
      func: installMediaProbe,
      args: [process.argv.includes('--akis-media-evidence')],
    });
  } catch {
    installMediaProbe();
  }
} else installMediaProbe();
