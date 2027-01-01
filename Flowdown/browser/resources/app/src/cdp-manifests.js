'use strict';

// Observed response bodies are short-lived, private in-memory parser inputs, never logs.
const { kind } = require('./stream-probe');
const MAX_BODY = 48 * 1024;
const MAX_VIEW = 512 * 1024;
const MAX_PENDING = 32;
const MAX_CACHED = 16;
const TTL = 15000;
const opaque = (value) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
function safeURL(value) {
  if (typeof value !== 'string' || value.length > 16384) return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
function bodyPolicy(response, type) {
  const url = safeURL(response?.url);
  if (!url || response.status !== 200) return null;
  const path = new URL(url).pathname;
  const mime = String(response.mimeType || '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  // These are segment/key/media responses even if their contents resemble text.
  if (
    /\.(?:ts|m4s|mp4|m4a|aac|webm|key)(?:$)/i.test(path) ||
    (/^(?:video|audio)\//.test(mime) && !/mpegurl/.test(mime))
  )
    return null;
  const named = /\.(?:m3u8|mpd)$/i.test(path);
  const manifestMime =
    /^(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl|mpegurl|dash\+xml)$/.test(mime);
  const textual = /^(?:text\/plain|(?:application|text)\/xml)$/.test(mime);
  if (!named && !manifestMime && !(textual && ['Fetch', 'XHR'].includes(type))) return null;
  let length = null,
    encoding = '',
    invalidLength = false;
  for (const [name, value] of Object.entries(response.headers || {}).slice(0, 128)) {
    if (name.toLowerCase() === 'content-length') {
      if (length !== null || !/^\d{1,10}$/.test(String(value))) invalidLength = true;
      else length = Number(value);
    }
    if (name.toLowerCase() === 'content-encoding') encoding = String(value).toLowerCase().trim();
  }
  return {
    url,
    length,
    readable:
      !invalidLength &&
      Number.isSafeInteger(length) &&
      length > 0 &&
      length <= MAX_BODY &&
      (!encoding || encoding === 'identity'),
  };
}

// Validate the returned representation before retaining any manifest text.
function decodeManifest(response, expectedLength) {
  if (typeof response.body !== 'string' || response.body.length > Math.ceil(MAX_BODY / 3) * 4)
    return null;
  if (
    response.base64Encoded &&
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(response.body)
  )
    return null;
  const data = Buffer.from(response.body, response.base64Encoded ? 'base64' : 'utf8');
  if (data.length > MAX_BODY || data.length !== expectedLength) return null;
  const text = data.toString('utf8');
  const format = kind(text);
  if (!format || text.includes('\u0000') || text.includes('\ufffd')) return null;
  return { text, format, size: data.length };
}

// Global limits include reads across all views, not just each collector's local quota.
function createManifestBudget() {
  let reads = 0,
    bytes = 0;
  return Object.freeze({
    acquireRead() {
      if (reads >= 2) return null;
      reads++;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          reads--;
        }
      };
    },
    retain(size) {
      if (bytes + size > 4 * 1024 * 1024) return null;
      bytes += size;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          bytes -= size;
        }
      };
    },
    snapshot: () => ({ reads, bytes }),
  });
}
function createManifestObserver({
  enabled = false,
  connection,
  epoch,
  resolve,
  onManifest = () => {},
  inspect = null,
  budget = createManifestBudget(),
  now = Date.now,
}) {
  const lease = connection.snapshot().connectionId,
    pending = new Map(),
    methods = new Map(),
    cache = new Map(),
    active = new Set();
  let closed = false,
    generation = 0,
    running = 0,
    bytes = 0,
    observedEpoch = epoch();
  const counters = {
    read: 0,
    confirmed: 0,
    fallback: 0,
    rejected: 0,
    missing: 0,
    stale: 0,
    limited: 0,
  };
  const key = (sessionId, requestId) => JSON.stringify([sessionId || null, requestId]);
  function drop(id) {
    const row = cache.get(id);
    if (!row) return;
    row.release();
    bytes -= row.size;
    cache.delete(id);
  }
  function current(row) {
    const expired = now() - row.created > TTL;
    const oldDocument = row.generation !== generation || row.epoch !== epoch();
    const oldConnection = connection.snapshot().connectionId !== lease;
    const oldSession = row.handle && !connection.sessionCurrent(row.handle);
    if (closed || row.revoked || expired || oldDocument || oldConnection || oldSession)
      return false;
    const proof = resolve(row.frameId, row.loaderId, row.sessionId);
    return (
      !!proof &&
      proof.documentId === row.proof.documentId &&
      proof.nativeFrameId === row.proof.nativeFrameId &&
      proof.uniqueContextId === row.proof.uniqueContextId &&
      proof.contextGeneration === row.proof.contextGeneration
    );
  }
  function sweep() {
    for (const [id, row] of pending)
      if (now() - row.created > TTL || !current(row)) pending.delete(id);
    for (const [id, row] of cache) if (now() - row.created > TTL || !current(row)) drop(id);
  }
  function reset() {
    generation++;
    observedEpoch = epoch();
    pending.clear();
    methods.clear();
    for (const id of cache.keys()) drop(id);
  }
  async function read(row) {
    if (!current(row)) {
      counters.stale++;
      return;
    }
    if (!row.readable) {
      counters.fallback++;
      return;
    }
    const release = running < 1 ? budget.acquireRead() : null;
    if (!release) {
      counters.limited++;
      counters.fallback++;
      return;
    }
    running++;
    active.add(row);
    counters.read++;
    try {
      const response = await connection.send(
        'Network.getResponseBody',
        { requestId: row.requestId },
        { connectionId: lease, session: row.handle },
      );
      if (!current(row)) {
        counters.stale++;
        return;
      }
      const decoded = decodeManifest(response, row.length);
      if (!decoded) {
        counters.rejected++;
        return;
      }
      let facts = null;
      if (inspect) {
        try {
          facts = await inspect(row, decoded.text);
        } catch {
          /* Body remains usable by the parser. */
        }
        if (!current(row)) {
          counters.stale++;
          return;
        }
      }
      remember(row, decoded, facts);
    } catch {
      counters.missing++;
    } finally {
      active.delete(row);
      running--;
      release();
    }
  }
  function remember(row, { text, format, size }, facts) {
    const id = key(row.sessionId, row.url);
    drop(id);
    while (cache.size >= MAX_CACHED || bytes + size > MAX_VIEW) {
      drop(cache.keys().next().value);
    }
    const release = budget.retain(size);
    if (!release) {
      counters.limited++;
      return;
    }
    cache.set(id, { ...row, text, kind: format, size, facts, created: now(), release });
    bytes += size;
    counters.confirmed++;
    onManifest({ url: row.url, kind: format, proof: row.proof, epoch: row.epoch, facts });
  }
  function revokeRequest(sessionId, requestId) {
    pending.delete(key(sessionId, requestId));
    for (const row of active) {
      if (row.sessionId === sessionId && row.requestId === requestId) row.revoked = true;
    }
  }
  function releaseSession(sessionId) {
    for (const id of methods.keys()) if (JSON.parse(id)[0] === sessionId) methods.delete(id);
    for (const row of active) if (row.sessionId === sessionId) row.revoked = true;
    for (const [id, row] of pending) if (row.sessionId === sessionId) pending.delete(id);
    for (const [id, row] of cache) if (row.sessionId === sessionId) drop(id);
  }
  function accept(event, handle = null) {
    if (!enabled || closed || event.connectionId !== lease || event.type !== 'message') return;
    if (observedEpoch !== epoch()) reset();
    const sessionId = event.sessionId || null;
    if (sessionId !== (handle?.sessionId || null) || (handle && !connection.sessionCurrent(handle)))
      return;
    const p = event.params || {};
    if (!opaque(p.requestId)) return;
    const id = key(sessionId, p.requestId);
    if (event.method === 'Network.requestWillBeSent' || event.method === 'Network.loadingFailed') {
      revokeRequest(sessionId, p.requestId);
      if (event.method === 'Network.requestWillBeSent') {
        methods.set(id, p.request?.method);
        if (methods.size > 128) methods.delete(methods.keys().next().value);
        drop(key(sessionId, safeURL(p.request?.url)));
      } else methods.delete(id);
      return;
    }
    if (event.method === 'Network.responseReceived') {
      sweep();
      revokeRequest(sessionId, p.requestId);
      const policy = bodyPolicy(p.response, p.type);
      if (!policy || methods.get(id) !== 'GET') return;
      const proof = resolve(p.frameId, p.loaderId, sessionId);
      if (!proof) {
        counters.stale++;
        return;
      }
      if (pending.size >= MAX_PENDING) {
        counters.limited++;
        return;
      }
      pending.set(id, {
        ...policy,
        frameId: p.frameId,
        loaderId: p.loaderId,
        sessionId,
        handle,
        proof,
        requestId: p.requestId,
        received: 0,
        epoch: epoch(),
        generation,
        created: now(),
      });
    } else if (event.method === 'Network.dataReceived') {
      const row = pending.get(id);
      if (row && Number.isFinite(p.dataLength) && p.dataLength > 0) {
        row.received += p.dataLength;
        if (row.received > MAX_BODY || row.received > row.length) row.readable = false;
      }
    } else if (event.method === 'Network.loadingFinished') {
      methods.delete(id);
      const row = pending.get(id);
      pending.delete(id);
      if (row) void read(row);
    }
  }
  function lookup(url, frameId, withSession) {
    // An authenticated page response cannot silently satisfy anonymous analysis.
    if (!enabled || !withSession || closed) return null;
    sweep();
    const rows = [...cache.values()].filter(
      (row) => row.url === url && row.proof.nativeFrameId === frameId,
    );
    if (rows.length !== 1) return null;
    const row = rows[0];
    return { text: row.text, url: row.url, requestURL: row.url, source: 'cdp-observed' };
  }
  return Object.freeze({
    accept,
    replay() {
      sweep();
      let count = 0;
      for (const row of [...cache.values()]) {
        if (!current(row)) continue;
        onManifest({
          url: row.url,
          kind: row.kind,
          proof: row.proof,
          epoch: row.epoch,
          facts: row.facts,
        });
        count++;
      }
      return count;
    },
    reset,
    sweep,
    lookup,
    releaseSession,
    close() {
      closed = true;
      reset();
    },
    snapshot: () => ({
      enabled,
      closed,
      pending: pending.size,
      cached: cache.size,
      bytes,
      running,
      counters: { ...counters },
    }),
  });
}
module.exports = { MAX_BODY, bodyPolicy, createManifestBudget, createManifestObserver };
