'use strict';

const { performance } = require('node:perf_hooks');
const METHODS = Object.freeze({
  'Network.requestWillBeSent': 'request',
  'Network.responseReceived': 'response',
  'Network.requestServedFromCache': 'cache',
  'Network.loadingFinished': 'finished',
  'Network.loadingFailed': 'failed',
});
const TYPES = new Set([
  'Document',
  'Stylesheet',
  'Image',
  'Media',
  'Font',
  'Script',
  'TextTrack',
  'XHR',
  'Fetch',
  'Prefetch',
  'EventSource',
  'WebSocket',
  'Manifest',
  'SignedExchange',
  'Ping',
  'CSPViolationReport',
  'Preflight',
  'FedCM',
  'Other',
]);
const opaque = (value) =>
  typeof value === 'string' && value.length <= 128 && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value)
    ? value
    : null;
const number = (value) =>
  Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : null;
function mime(value) {
  const result =
    typeof value === 'string' && value.length <= 256
      ? value.split(';', 1)[0].trim().toLowerCase()
      : '';
  return result.length <= 127 && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(result) ? result : null;
}
function scheme(value) {
  const result = typeof value === 'string' && /^([a-z]+):/i.exec(value.slice(0, 32));
  return ['http', 'https', 'blob', 'data', 'file'].includes(result?.[1]?.toLowerCase())
    ? result[1].toLowerCase()
    : 'other';
}
function normalize(method, params) {
  const kind = Object.hasOwn(METHODS, method) ? METHODS[method] : null,
    requestId = opaque(params?.requestId);
  if (!kind || !requestId) return null;
  const event = { kind, requestId };
  if (kind === 'request' || kind === 'response') {
    event.resourceType = TYPES.has(params.type) ? params.type : 'Other';
    event.cdpFrameId = opaque(params.frameId);
    event.loaderId = opaque(params.loaderId);
  }
  if (kind === 'request') {
    event.scheme = scheme(params.request?.url);
    event.redirect = !!params.redirectResponse;
  } else if (kind === 'response') {
    const response = params.response || {};
    event.status =
      Number.isInteger(response.status) && response.status >= 0 && response.status <= 999
        ? response.status
        : null;
    event.mime = mime(response.mimeType);
    event.diskCache = response.fromDiskCache === true;
    event.prefetchCache = response.fromPrefetchCache === true;
    event.serviceWorker = response.fromServiceWorker === true;
  } else if (kind === 'finished') event.encodedDataLength = number(params.encodedDataLength);
  else if (kind === 'failed') {
    event.cancelled = params.canceled === true;
    event.blocked = typeof params.blockedReason === 'string' && !!params.blockedReason;
    // errorText and blockedReason can be arbitrary strings: retain boolean facts only.
  }
  return event;
}
function limit(value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max)
    throw TypeError('Invalid CDP observation limit');
  return value;
}
function createRecordBudget(maxRecords = 2048) {
  limit(maxRecords, 1, 8192);
  const entries = new Map();
  return Object.freeze({
    add(evict) {
      while (entries.size >= maxRecords) {
        const [token, remove] = entries.entries().next().value;
        entries.delete(token);
        remove();
      }
      const token = Symbol();
      entries.set(token, evict);
      return token;
    },
    remove: (token) => entries.delete(token),
    size: () => entries.size,
  });
}
function createEventStore({
  connectionId,
  epoch = 0,
  maxRecords = 256,
  maxPending = 128,
  ttlMs = 60000,
  eventsPerSecond = 200,
  budget = createRecordBudget(),
  now = () => performance.now(),
} = {}) {
  if (!opaque(connectionId)) throw TypeError('Invalid CDP observation connection');
  limit(epoch, 0, Number.MAX_SAFE_INTEGER);
  limit(maxRecords, 1, 1024);
  limit(maxPending, 1, 512);
  limit(ttlMs, 1, 300000);
  limit(eventsPerSecond, 1, 1000);
  const rows = new Map(),
    pending = new Map(),
    retired = new Map();
  const counters = {
    request: 0,
    response: 0,
    cache: 0,
    finished: 0,
    failed: 0,
    capacity: 0,
    global: 0,
    expired: 0,
    throttled: 0,
    orphan: 0,
    child: 0,
    malformed: 0,
    requestLimit: 0,
    ignored: 0,
    resets: 0,
    stale: 0,
    retiredEvicted: 0,
  };
  let sequence = 0,
    windowStart = now(),
    windowCount = 0,
    currentEpoch = epoch;
  const bump = (name) => {
    counters[name] = Math.min(Number.MAX_SAFE_INTEGER, counters[name] + 1);
  };
  function remove(token, reason) {
    rows.delete(token);
    budget.remove(token);
    if (reason) bump(reason);
  }
  function sweep(at = now()) {
    for (const [token, row] of rows) {
      if (at - row.at < ttlMs) break;
      remove(token, 'expired');
    }
    for (const [id, started] of pending) {
      if (at - started < ttlMs) break;
      pending.delete(id);
    }
    for (const [id, ended] of retired) {
      if (at - ended < ttlMs) break;
      retired.delete(id);
    }
  }
  function clear() {
    for (const token of rows.keys()) budget.remove(token);
    rows.clear();
    pending.clear();
    retired.clear();
  }
  function reset(nextEpoch) {
    limit(nextEpoch, 0, Number.MAX_SAFE_INTEGER);
    const at = now();
    // Conservative navigation guard, not a document correlator. Reused retired IDs are
    // dropped too; resolving legitimate reuse belongs to the later document/redirect stages.
    for (const id of new Set([
      ...pending.keys(),
      ...[...rows.values()].map((row) => row.requestId),
    ])) {
      retired.delete(id);
      retired.set(id, at);
      if (retired.size > 512) {
        retired.delete(retired.keys().next().value);
        bump('retiredEvicted');
      }
    }
    for (const token of rows.keys()) budget.remove(token);
    rows.clear();
    pending.clear();
    currentEpoch = nextEpoch;
    bump('resets');
    windowStart = now();
    windowCount = 0;
  }
  function accept(method, params, sessionId) {
    if (typeof method !== 'string' || !Object.hasOwn(METHODS, method)) {
      if (typeof method === 'string' && method.startsWith('Network.')) bump('ignored');
      return;
    }
    if (sessionId) {
      bump('child');
      return;
    } // Child target ownership is a later stage.
    const event = normalize(method, params);
    if (!event) {
      bump('malformed');
      return;
    }
    const at = now();
    sweep(at);
    if (retired.has(event.requestId)) {
      bump('stale');
      return;
    }
    if (at - windowStart >= 1000) {
      windowStart = at;
      windowCount = 0;
    }
    if (++windowCount > eventsPerSecond) {
      if (event.kind === 'request' || event.kind === 'finished' || event.kind === 'failed')
        pending.delete(event.requestId);
      bump('throttled');
      return;
    }
    if (event.kind === 'request') {
      if (!pending.has(event.requestId) && pending.size >= maxPending) {
        bump('requestLimit');
        return;
      }
      pending.delete(event.requestId);
      pending.set(event.requestId, at);
    } else {
      if (!pending.has(event.requestId)) {
        bump('orphan');
        return;
      }
      if (event.kind === 'finished' || event.kind === 'failed') pending.delete(event.requestId);
    }
    if (rows.size >= maxRecords) remove(rows.keys().next().value, 'capacity');
    let token;
    token = budget.add(() => {
      rows.delete(token);
      bump('global');
    });
    // Observation epoch is not document/player attribution. No URL/header/body survives here.
    rows.set(
      token,
      Object.freeze({
        ...event,
        connectionId,
        observedEpoch: currentEpoch,
        sequence: ++sequence,
        at,
      }),
    );
    bump(event.kind);
  }
  return Object.freeze({
    accept,
    reset,
    clear,
    sweep,
    events() {
      sweep();
      return Object.freeze([...rows.values()]);
    },
    snapshot() {
      sweep();
      return Object.freeze({
        connectionId,
        observedEpoch: currentEpoch,
        records: rows.size,
        pending: pending.size,
        retired: retired.size,
        counters: Object.freeze({ ...counters }),
      });
    },
  });
}

module.exports = { normalize, createRecordBudget, createEventStore };
