'use strict';
// Injected into an authorized, paused dedicated-worker context before its application script.
function installWorkerProbe(bindingName, nonce) {
  if (globalThis.__akisWorkerProbeV1) return false;
  const report = globalThis[bindingName];
  if (typeof report !== 'function') return false;
  const provenance = globalThis.__akisCreateBlobProvenance(() => true);
  provenance.installByteCopies();
  const urlGet = Object.getOwnPropertyDescriptor(Response.prototype, 'url').get;
  const getURL = (r) => {
    try {
      const u = new URL(Reflect.apply(urlGet, r, []));
      return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : null;
    } catch {
      return null;
    }
  };
  const responses = new WeakSet(),
    streamSources = new WeakMap(),
    readerSources = new WeakMap();
  function manifest(response, value) {
    const url = getURL(response);
    if (!url || !responses.has(response) || response.status !== 200) return;
    let text = value;
    if (value instanceof ArrayBuffer) {
      if (value.byteLength > 12288) return;
      const prefix = new TextDecoder()
        .decode(new Uint8Array(value, 0, Math.min(value.byteLength, 64)))
        .trimStart();
      if (!/^(#EXTM3U|<|\uFEFF)/.test(prefix)) return;
      text = new TextDecoder().decode(value);
    }
    if (
      typeof text !== 'string' ||
      text.length > 12288 ||
      !/^\s*(?:\uFEFF)?\s*(?:#EXTM3U|<)/.test(text)
    )
      return;
    try {
      const payload = JSON.stringify({ nonce, op: 'manifest', url, text });
      if (payload.length <= 32768) report(payload);
    } catch {}
  }
  const text = Response.prototype.text;
  Response.prototype.text = function (...args) {
    return Reflect.apply(text, this, args).then((value) => {
      manifest(this, value);
      return value;
    });
  };
  function mark(value, r, offset = 0, total = null, stream = false) {
    const url = getURL(r);
    if (!url || !responses.has(r)) return;
    const match =
      r.status === 206 && r.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (match) provenance.tagRange(value, url, Number(match[1]) + offset, Number(match[3]), false);
    else if (stream) provenance.tagRange(value, url, offset, total, r.status !== 200);
    else provenance.tag(value, url, r.status !== 200);
  }
  const fetch = globalThis.fetch;
  globalThis.fetch = function (...args) {
    const promise = Reflect.apply(fetch, this, args);
    promise.then(
      (r) => {
        responses.add(r);
        if (r.body)
          streamSources.set(r.body, {
            r,
            position: 0,
            total:
              /^\d+$/.test(r.headers.get('content-length') || '') &&
              !r.headers.get('content-encoding')
                ? Number(r.headers.get('content-length'))
                : null,
          });
      },
      () => {},
    );
    return promise;
  };
  for (const key of ['arrayBuffer', 'blob']) {
    const original = Response.prototype[key];
    Response.prototype[key] = function (...args) {
      return Reflect.apply(original, this, args).then((value) => {
        mark(value, this);
        if (key === 'arrayBuffer') manifest(this, value);
        return value;
      });
    };
  }
  const clone = Response.prototype.clone;
  Response.prototype.clone = function (...args) {
    const value = Reflect.apply(clone, this, args);
    if (responses.has(this)) {
      responses.add(value);
      if (value.body)
        streamSources.set(value.body, {
          r: value,
          position: 0,
          total:
            /^\d+$/.test(value.headers.get('content-length') || '') &&
            !value.headers.get('content-encoding')
              ? Number(value.headers.get('content-length'))
              : null,
        });
    }
    return value;
  };
  const getReader = ReadableStream.prototype.getReader;
  ReadableStream.prototype.getReader = function (...args) {
    const reader = Reflect.apply(getReader, this, args),
      s = streamSources.get(this);
    if (s && reader instanceof ReadableStreamDefaultReader) readerSources.set(reader, s);
    else if (s) s.position = null;
    return reader;
  };
  const read = ReadableStreamDefaultReader.prototype.read;
  ReadableStreamDefaultReader.prototype.read = function (...args) {
    const s = readerSources.get(this);
    return Reflect.apply(read, this, args).then((result) => {
      if (s && s.position !== null && result.value && !result.done) {
        mark(result.value, s.r, s.position, s.total, true);
        s.position += result.value.byteLength;
      }
      return result;
    });
  };
  if (typeof XMLHttpRequest !== 'undefined') {
    const descriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
    if (descriptor?.get && descriptor.configurable)
      Object.defineProperty(XMLHttpRequest.prototype, 'response', {
        ...descriptor,
        get() {
          const value = Reflect.apply(descriptor.get, this, []);
          if (
            this.responseType === 'arraybuffer' &&
            this.status === 200 &&
            /^https?:/.test(this.responseURL)
          )
            provenance.tag(value, this.responseURL);
          return value;
        },
      });
  }
  const recorder = globalThis.__akisCreateByteRecorder?.({
    enabled: () => true,
    notify(packet) {
      const { bytes, ...meta } = packet;
      let data;
      if (bytes) {
        const view = new Uint8Array(bytes),
          pieces = [];
        for (let at = 0; at < view.length; at += 16384)
          pieces.push(String.fromCharCode(...view.subarray(at, at + 16384)));
        data = btoa(pieces.join(''));
      }
      report(JSON.stringify({ nonce, op: 'record', packet: { ...meta, data } }));
    },
  });
  const handles = globalThis.__akisWorkerMSE?.observe({
    recorder,
    describe: (value) => provenance.describe(value),
    origins: (value) => {
      const info = provenance.info(value);
      return info?.known ? [...new Set(info.ranges.map((r) => r.url))] : [];
    },
    report: (packet) => {
      const payload = JSON.stringify({ nonce, ...packet });
      if (payload.length <= 32768) report(payload);
    },
  });
  Object.defineProperty(globalThis, bindingName + 'Control', {
    value(secret, command) {
      if (secret !== nonce || !recorder) return false;
      if (command.op === 'start') {
        const source = handles?.source(command.sourceId);
        if (!source) return false;
        recorder.start(source, command.token, 4194304, 536870912);
        report(
          JSON.stringify({
            nonce,
            op: 'record',
            packet: { op: 'started', kind: 'mse', token: command.token },
          }),
        );
        handles.seed(source, recorder);
      } else if (command.op === 'stop') recorder.stop(command.token);
      else if (command.op === 'ack')
        recorder.ack(command.token, command.sequence, command.ok === true);
      else return false;
      return true;
    },
  });
  let sequence = 0,
    depth = 0;
  function wrap(proto, key) {
    const native = proto[key];
    if (typeof native !== 'function') return;
    proto[key] = function (...args) {
      let entries = [],
        tickets = [];
      try {
        const valid = globalThis.__akisWorkerTransport.walk(args[0], (value, path) => {
          const handleId = handles?.identify(value);
          if (handleId && entries.length < 32) {
            entries.push({ path, handleId });
            return;
          }
          const info = provenance.info(value);
          if (info?.known && info.ranges.length && entries.length < 32) {
            entries.push({ path, bytes: info.bytes, ranges: info.ranges.map((r) => ({ ...r })) });
            tickets.push(provenance.ticket(value));
          }
        });
        if (!valid) entries = [];
      } catch {
        entries = [];
      }
      const id = nonce + ':' + ++sequence,
        packet = { nonce, id, entries };
      // Synchronous metadata only; no added transfer list, byte copy, or await in app postMessage.
      let announced = false;
      let payload = '';
      if (entries.length || depth) {
        try {
          payload = JSON.stringify(packet);
          if (
            payload.length <= 32768 &&
            entries.reduce((n, e) => n + (e.ranges?.length || 0), 0) <= 64
          ) {
            Reflect.apply(native, this, [{ __akisWorkerTransferV1: { op: 'begin', id, entries } }]);
            announced = true;
          }
        } catch {}
      }
      depth++;
      try {
        const result = Reflect.apply(native, this, args);
        if (announced && entries.length && tickets.every((current) => current()))
          try {
            report(payload);
          } catch {}
        return result;
      } catch (error) {
        if (announced)
          try {
            Reflect.apply(native, this, [{ __akisWorkerTransferV1: { op: 'cancel', id } }]);
          } catch {}
        throw error;
      } finally {
        depth--;
      }
    };
  }
  wrap(globalThis, 'postMessage');
  if (typeof MessagePort !== 'undefined') wrap(MessagePort.prototype, 'postMessage');
  Object.defineProperty(globalThis, '__akisWorkerProbeV1', { value: true });
  return true;
}
module.exports = { installWorkerProbe };
