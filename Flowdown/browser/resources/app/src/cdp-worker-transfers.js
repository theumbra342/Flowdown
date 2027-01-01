'use strict';
const { randomUUID } = require('node:crypto');
const { installBlobProvenance } = require('./blob-provenance');
const { installWorkerTransport } = require('./worker-transport');
const { installWorkerProbe } = require('./worker-probe');
const { installWorkerMSE } = require('./worker-mse');
const { installByteRecorder } = require('./byte-recorder');
const { createWorkerRecording } = require('./worker-recording');
const { installMediaInit } = require('./media-init');
const { installMSEObserver } = require('./mse-observer');
const { mseSnapshot } = require('./media-capture');
const { kind } = require('./stream-probe');
const http = (url) => {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 16384;
  } catch {
    return false;
  }
};
// Only metadata from enrolled native worker sessions can attest a delivered buffer's origins.
function createWorkerTransfers({
  connection,
  contexts,
  epoch,
  current,
  onProof = () => {},
  enabled = false,
  now = () => Date.now(),
  manifestBudget = null,
  inspectManifest = null,
  ownerCurrent = () => true,
}) {
  const lease = connection.snapshot().connectionId,
    workers = new Map(),
    proofs = new Map(),
    manifests = new Map();
  let manifestSequence = 0,
    parsing = 0;
  let closed = false;
  const counters = { installed: 0, late: 0, rejected: 0, limited: 0, failed: 0 };
  const options = (entry) => ({ connectionId: lease, session: entry.handle });
  const recording = createWorkerRecording({
    connection,
    options,
    valid: (w) =>
      !closed &&
      current(w.entry) &&
      workers.get(w.entry.sessionId) === w &&
      w.epoch === epoch() &&
      contexts.current(w.context),
  });
  function open(entry) {
    if (!enabled || closed || entry.targetType !== 'worker' || workers.size >= 16) return;
    workers.set(entry.sessionId, {
      entry,
      epoch: epoch(),
      nonce: randomUUID(),
      binding: '__akisTransfer_' + randomUUID().replaceAll('-', ''),
      requests: new Map(),
      requestURLs: new Map(),
      blocked: new Set(),
      unreplayable: false,
      urls: new Map(),
      installed: false,
      handles: new Map(),
      rateAt: now(),
      rate: 0,
    });
  }
  async function install(entry) {
    const worker = workers.get(entry.sessionId);
    if (!worker || worker.entry !== entry || !current(entry) || worker.epoch !== epoch())
      return false;
    if (!entry.waitingForDebugger) {
      counters.late++;
      return false;
    }
    try {
      const context = contexts
        .records()
        .find(
          (c) =>
            c.sessionId === entry.sessionId &&
            c.world === 'worker' &&
            contexts.current(c) &&
            c.uniqueContextId,
        );
      if (!context) throw Error('no-current-worker-context');
      await connection.send(
        'Runtime.addBinding',
        { name: worker.binding, executionContextId: context.contextId },
        options(entry),
      );
      if (!current(entry) || worker.epoch !== epoch() || !contexts.current(context)) return false;
      const expression =
        '(' +
        installBlobProvenance.toString() +
        ')();(' +
        installWorkerTransport.toString() +
        ')();(' +
        installMediaInit.toString() +
        ')();(' +
        installMSEObserver.toString() +
        ')();(' +
        installByteRecorder.toString() +
        ')();(' +
        installWorkerMSE.toString() +
        ')();(' +
        installWorkerProbe.toString() +
        ')(' +
        JSON.stringify(worker.binding) +
        ',' +
        JSON.stringify(worker.nonce) +
        ')';
      const result = await connection.send(
        'Runtime.evaluate',
        { expression, uniqueContextId: context.uniqueContextId, returnByValue: true, silent: true },
        options(entry),
      );
      if (
        !current(entry) ||
        worker.epoch !== epoch() ||
        !contexts.current(context) ||
        result.result?.value !== true ||
        result.exceptionDetails
      )
        throw Error('worker-probe-unavailable');
      worker.context = context;
      worker.installed = true;
      counters.installed++;
      return true;
    } catch {
      counters.failed++;
      return false;
    }
  }
  function sweep() {
    for (const [key, row] of manifests)
      if (row.epoch !== epoch() || now() - row.at > 120000) {
        row.release();
        manifests.delete(key);
      }
    for (const [id, p] of proofs)
      if (
        p.epoch !== epoch() ||
        (p.handles?.size
          ? !current(p.worker.entry) || !workers.has(p.worker.entry.sessionId)
          : now() - p.at > 120000)
      )
        proofs.delete(id);
  }
  function promote(p) {
    if (!inspectManifest || !p.owner || closed) return;
    const ownerKey = JSON.stringify([p.owner.frameId, p.owner.documentId]);
    for (const row of manifests.values()) {
      if (
        row.worker !== p.workerNonce ||
        row.parsed.has(ownerKey) ||
        row.parsed.size >= 4 ||
        parsing >= 2
      )
        continue;
      row.parsed.set(ownerKey, null);
      parsing++;
      let changed = false;
      Promise.resolve()
        .then(() => inspectManifest(row, p.owner))
        .then((result) => {
          if (closed || row.epoch !== epoch() || manifests.get(row.key) !== row) return;
          if (result?.deferred) {
            row.parsed.delete(ownerKey);
            return;
          }
          row.parsed.set(
            ownerKey,
            result?.facts && result.proof
              ? { id: row.id, aliases: row.aliases, facts: result.facts, proof: result.proof }
              : false,
          );
          changed = true;
        })
        .catch(() => {
          row.parsed.set(ownerKey, false);
          changed = true;
        })
        .finally(() => {
          parsing--;
          if (changed && !closed) onProof();
        });
    }
  }
  function linked(p) {
    promote(p);
    const key = JSON.stringify([p.owner.frameId, p.owner.documentId]);
    return [...manifests.values()]
      .filter((row) => row.worker === p.workerNonce)
      .map((row) => row.parsed.get(key))
      .filter(Boolean);
  }
  function accept(event) {
    if (!enabled || closed || event.connectionId !== lease) return;
    const w = workers.get(event.sessionId);
    if (!w || !current(w.entry) || w.epoch !== epoch()) return;
    const p = event.params;
    if (event.method === 'Network.requestWillBeSent' && typeof p?.requestId === 'string') {
      w.requests.set(p.requestId, p.request?.method);
      if (p.request?.method !== 'GET' && http(p.request?.url)) {
        if (w.blocked.size >= 64) w.unreplayable = true;
        else w.blocked.add(p.request.url);
        w.urls.delete(p.request.url);
      }
      const chain = p.redirectResponse ? w.requestURLs.get(p.requestId) || [] : [];
      w.requestURLs.set(
        p.requestId,
        [...chain, p.redirectResponse?.url, p.request?.url].filter(http).slice(-8),
      );
      if (w.requests.size > 64) w.requests.delete(w.requests.keys().next().value);
      if (w.requestURLs.size > 64) w.requestURLs.delete(w.requestURLs.keys().next().value);
    } else if (
      event.method === 'Network.responseReceived' &&
      w.requests.get(p?.requestId) === 'GET' &&
      !w.unreplayable &&
      !w.blocked.has(p.response?.url) &&
      http(p.response?.url) &&
      p.response.status >= 200 &&
      p.response.status < 300
    ) {
      w.urls.set(p.response.url, {
        url: p.response.url,
        mime: String(p.response.mimeType || '').slice(0, 100),
        statusCode: p.response.status,
        aliases: [...new Set(w.requestURLs.get(p.requestId) || [])].filter(
          (url) => url !== p.response.url,
        ),
      });
      if (w.urls.size > 64) w.urls.delete(w.urls.keys().next().value);
    } else if (event.method === 'Runtime.bindingCalled' && p?.name === w.binding) {
      if (
        !w.installed ||
        !contexts.current(w.context) ||
        p.executionContextId !== w.context.contextId ||
        typeof p.payload !== 'string' ||
        p.payload.length > (recording.owns(w) ? 5600000 : 32768)
      ) {
        counters.rejected++;
        return;
      }
      if (now() - w.rateAt >= 1000) {
        w.rateAt = now();
        w.rate = 0;
      }
      if (++w.rate > 100) {
        counters.limited++;
        return;
      }
      let packet;
      try {
        packet = JSON.parse(p.payload);
      } catch {
        counters.rejected++;
        return;
      }
      if (packet.nonce === w.nonce && packet.op === 'record') {
        recording.accept(w, packet.packet);
        return;
      }
      if (p.payload.length > 32768) return;
      if (packet.nonce === w.nonce && packet.op === 'manifest') {
        if (
          !w.urls.has(packet.url) ||
          typeof packet.text !== 'string' ||
          Buffer.byteLength(packet.text, 'utf8') > 12288 ||
          !kind(packet.text) ||
          packet.text.includes('\0')
        ) {
          counters.rejected++;
          return;
        }
        sweep();
        const key = w.nonce + '|' + packet.url,
          old = manifests.get(key);
        if (old?.text === packet.text) return;
        if (old) {
          old.release();
          manifests.delete(key);
        }
        if (manifests.size >= 16) {
          counters.limited++;
          return;
        }
        const release = manifestBudget?.retain(Buffer.byteLength(packet.text, 'utf8'));
        if (!release) {
          counters.limited++;
          return;
        }
        manifests.set(key, {
          id: ++manifestSequence,
          key,
          url: packet.url,
          aliases: w.urls.get(packet.url).aliases || [],
          text: packet.text,
          worker: w.nonce,
          epoch: epoch(),
          at: now(),
          release,
          parsed: new Map(),
        });
        onProof();
        return;
      }
      if (packet.nonce === w.nonce && packet.op === 'mse') {
        if (!w.handles.has(packet.sourceId)) {
          counters.rejected++;
          return;
        }
        const raw = packet.snapshot;
        const snapshot = mseSnapshot(raw);
        const urls = Array.isArray(raw?.urls) && raw.urls.length <= 80 ? raw.urls : [];
        const valid =
          snapshot &&
          Array.isArray(raw?.urls) &&
          raw.urls.length <= 80 &&
          urls.every((url) => w.urls.has(url));
        w.handles.set(
          packet.sourceId,
          valid
            ? {
                mse: snapshot,
                urls: urls.map((url) => w.urls.get(url)),
                incomplete: raw.incomplete === true || !urls.length,
              }
            : null,
        );
        if (!valid) counters.rejected++;
        onProof();
        return;
      }
      if (
        packet.nonce !== w.nonce ||
        typeof packet.id !== 'string' ||
        !packet.id.startsWith(w.nonce + ':') ||
        !/^\d{1,12}$/.test(packet.id.slice(w.nonce.length + 1))
      ) {
        counters.rejected++;
        return;
      }
      if (packet.cancel === true) {
        proofs.delete(packet.id);
        return;
      }
      if (
        proofs.has(packet.id) ||
        !Array.isArray(packet.entries) ||
        !packet.entries.length ||
        packet.entries.length > 32
      ) {
        counters.rejected++;
        return;
      }
      const urls = new Map();
      const handles = new Set();
      let ranges = 0;
      for (const e of packet.entries) {
        if (typeof e?.handleId === 'string' && /^mse:\d{1,12}$/.test(e.handleId)) {
          handles.add(e.handleId);
          continue;
        }
        if (
          !Number.isSafeInteger(e?.bytes) ||
          e.bytes <= 0 ||
          !Array.isArray(e.ranges) ||
          !e.ranges.length ||
          e.ranges.length > 64
        ) {
          counters.rejected++;
          return;
        }
        for (const r of e.ranges) {
          if (
            ++ranges > 64 ||
            !w.urls.has(r?.url) ||
            !['at', 'start', 'end'].every((k) => Number.isSafeInteger(r[k]) && r[k] >= 0) ||
            r.start >= r.end ||
            r.at + r.end - r.start > e.bytes ||
            (r.total !== null && (!Number.isSafeInteger(r.total) || r.end > r.total))
          ) {
            counters.rejected++;
            return;
          }
          urls.set(r.url, w.urls.get(r.url));
        }
      }
      sweep();
      if (proofs.size >= 128 || new Set([...w.handles.keys(), ...handles]).size > 16) {
        counters.limited++;
        return;
      }
      proofs.set(packet.id, {
        at: now(),
        epoch: epoch(),
        urls,
        owner: null,
        targetId: w.entry.targetId,
        generation: w.entry.handle.generation,
        handles,
        worker: handles.size ? w : null,
        workerNonce: w.nonce,
      });
      for (const id of handles) if (!w.handles.has(id)) w.handles.set(id, null);
      onProof();
    }
  }
  function resolve(id, url, frameId, documentId) {
    sweep();
    const p = proofs.get(id);
    const handleId =
      p?.handles?.size &&
      [...p.handles].find((handle) => url === 'blob:akis-worker/' + id + '/' + handle);
    if (
      !p ||
      p.epoch !== epoch() ||
      (!handleId && !p.urls.has(url)) ||
      typeof documentId !== 'string' ||
      !documentId
    )
      return null;
    if (p.owner && (p.owner.frameId !== frameId || p.owner.documentId !== documentId)) return null;
    p.owner ||= Object.freeze({ frameId, documentId });
    if (handleId)
      return Object.freeze({
        handle: true,
        ...(p.worker.handles.get(handleId) || { mse: null, urls: [], incomplete: true }),
        workerTargetId: p.targetId,
        workerGeneration: p.generation,
        deliveryId: id,
        manifests: linked(p),
      });
    return Object.freeze({
      ...p.urls.get(url),
      workerTargetId: p.targetId,
      workerGeneration: p.generation,
      deliveryId: id,
      manifests: linked(p),
    });
  }
  return Object.freeze({
    open,
    install,
    accept,
    resolve,
    async record(url, frameId, documentId, token, sink) {
      sweep();
      for (const [id, p] of proofs) {
        const sourceId = [...p.handles].find((h) => url === 'blob:akis-worker/' + id + '/' + h);
        if (!sourceId || !resolve(id, url, frameId, documentId)) continue;
        return recording.start(p.worker, sourceId, token, sink);
      }
      throw Error('Worker oynatıcı bağı değişti; medyayı yeniden seç.');
    },
    release(entry) {
      if (workers.get(entry.sessionId)?.entry === entry) {
        recording.release(workers.get(entry.sessionId));
        workers.delete(entry.sessionId);
        onProof();
      }
    },
    reset() {
      recording.close();
      for (const row of manifests.values()) row.release();
      manifests.clear();
      workers.clear();
      proofs.clear();
    },
    close() {
      recording.close();
      for (const row of manifests.values()) row.release();
      manifests.clear();
      closed = true;
      workers.clear();
      proofs.clear();
    },
    snapshot() {
      sweep();
      return {
        workers: workers.size,
        proofs: proofs.size,
        manifests: manifests.size,
        parsing,
        closed,
        counters: { ...counters },
      };
    },
    refreshManifests() {
      sweep();
      for (const p of proofs.values()) promote(p);
    },
    manifest(url, frameId, withSession, claims = null) {
      if (!enabled || closed || !withSession) return null;
      sweep();
      const found = new Map();
      for (const [id, p] of proofs)
        if (
          (claims === null || claims.includes(id)) &&
          p.owner?.frameId === frameId &&
          ownerCurrent(p.owner)
        ) {
          const key = JSON.stringify([p.owner.frameId, p.owner.documentId]);
          for (const row of manifests.values())
            if (
              (row.url === url || row.aliases?.includes(url)) &&
              row.worker === p.workerNonce &&
              row.parsed.get(key)
            )
              found.set(row.key, row);
        }
      if (found.size !== 1) return null;
      const row = found.values().next().value;
      return { url: row.url, requestURL: url, text: row.text, source: 'worker-observed' };
    },
  });
}
module.exports = { createWorkerTransfers };
