'use strict';
const { performance } = require('node:perf_hooks');
const { createEventStore, createRecordBudget } = require('./cdp-network-events');
const opaque = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;

// Dedicated-worker requests have a target owner, not an inferred DOM player.
// Shared/service-worker bodies are never collected through this observer.
function createWorkerObserver({
  connectionId,
  epoch,
  ownsTargetId,
  budget = createRecordBudget(1024),
  now = () => performance.now(),
}) {
  const workers = new Map(),
    versions = new Map();
  let serviceSupported = null,
    closed = false;
  const counters = { unrelatedVersions: 0, malformedVersions: 0, limitedVersions: 0 };
  function open(entry) {
    if (
      closed ||
      entry.targetType !== 'worker' ||
      workers.has(entry.sessionId) ||
      workers.size >= 16
    )
      return;
    workers.set(entry.sessionId, {
      entry,
      store: createEventStore({
        connectionId,
        epoch: epoch(),
        maxRecords: 64,
        maxPending: 32,
        ttlMs: 30000,
        eventsPerSecond: 100,
        budget,
        now,
      }),
    });
  }
  function release(entry) {
    const worker = workers.get(entry.sessionId);
    if (worker?.entry !== entry) return;
    worker.store.clear();
    workers.delete(entry.sessionId);
  }
  function accept(event) {
    if (closed || event.connectionId !== connectionId) return;
    const worker = workers.get(event.sessionId);
    if (worker) {
      worker.store.accept(event.method, event.params);
      return;
    }
    if (event.sessionId || event.method !== 'ServiceWorker.workerVersionUpdated') return;
    const updates = event.params?.versions;
    for (const version of (Array.isArray(updates) ? updates : []).slice(0, 128)) {
      const versionId = opaque(version?.versionId),
        targetId = opaque(version?.targetId);
      if (versionId && (version.status === 'redundant' || version.runningStatus === 'stopped')) {
        versions.delete(versionId);
        continue;
      }
      if (
        !versionId ||
        !Array.isArray(version.controlledClients) ||
        version.controlledClients.length > 256
      ) {
        counters.malformedVersions++;
        continue;
      }
      const ownedClients = [
        ...new Set(version.controlledClients.filter((id) => opaque(id) && ownsTargetId(id))),
      ];
      if (!ownedClients.length) {
        versions.delete(versionId);
        counters.unrelatedVersions++;
        continue;
      }
      if (!versions.has(versionId) && versions.size >= 32) {
        counters.limitedVersions++;
        continue;
      }
      versions.set(versionId, {
        at: now(),
        row: Object.freeze({
          versionId,
          targetId,
          ownedClientIds: Object.freeze(ownedClients),
          otherClientCount: version.controlledClients.length - ownedClients.length,
          ownership: 'controlled-client-metadata',
          frameId: null,
        }),
      });
    }
  }
  function serviceRecords() {
    for (const [id, value] of versions)
      if (now() - value.at >= 30000 || !value.row.ownedClientIds.some(ownsTargetId))
        versions.delete(id);
    return Object.freeze([...versions.values()].map((value) => value.row));
  }
  function reset() {
    for (const { store } of workers.values()) store.reset(epoch());
    versions.clear();
  }
  function close() {
    for (const { store } of workers.values()) store.clear();
    workers.clear();
    versions.clear();
    closed = true;
  }
  return Object.freeze({
    open,
    release,
    accept,
    reset,
    close,
    serviceRecords,
    setServiceSupported(value) {
      serviceSupported = value === true;
    },
    records: () =>
      Object.freeze(
        [...workers.values()].flatMap(({ entry, store }) =>
          store.events().map((row) =>
            Object.freeze({
              ...row,
              cdpSessionId: entry.sessionId,
              targetId: entry.targetId,
              targetGeneration: entry.handle.generation,
              creatorFrameHint: entry.creatorFrameHint,
              playerId: null,
            }),
          ),
        ),
      ),
    snapshot: () => ({
      closed,
      workers: workers.size,
      records: [...workers.values()].reduce(
        (sum, value) => sum + value.store.snapshot().records,
        0,
      ),
      serviceVersions: serviceRecords().length,
      serviceSupported,
      sharedWorkerPolicy: 'unknown-without-client-proof',
      counters: { ...counters },
    }),
  });
}
module.exports = { createWorkerObserver };
