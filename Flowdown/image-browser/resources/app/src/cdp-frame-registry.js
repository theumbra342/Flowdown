'use strict';
const { createFrameProofs } = require('./cdp-frame-proof');
const { createContextStore } = require('./cdp-contexts');
const { createRecordBudget } = require('./cdp-network-events');
const { createRelatedTargets } = require('./cdp-related-targets');
const { createWorkerObserver } = require('./cdp-worker-observer');
const { createWorkerTransfers } = require('./cdp-worker-transfers');
const { createScriptHints } = require('./cdp-script-hints');
const { createManifestBudget, createManifestObserver } = require('./cdp-manifests');
const { inspectManifest } = require('./manifest-links');

const opaque = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;

function createRegistry({
  contents,
  connection,
  nativeRecords,
  nativeRecord,
  epoch,
  onDetach,
  onUnavailable,
  contextBudget,
  workerBudget,
  scriptBudget,
  scriptHintsEnabled,
  manifestsEnabled,
  manifestBudget,
  onManifest,
  mediaEvidenceEnabled,
  onWorkerProof,
}) {
  const lease = connection.snapshot().connectionId;
  const frames = new Map();
  const contexts = createContextStore({
    connectionId: lease,
    epoch: epoch(),
    budget: contextBudget,
  });
  const scriptHints = createScriptHints({
    enabled: scriptHintsEnabled,
    connection,
    contexts,
    budget: scriptBudget,
  });
  const childSessions = new Map();
  const proofs = createFrameProofs({
    connection,
    contexts,
    frames,
    nativeRecords,
    nativeRecord,
    epoch,
    sessionHandle(sessionId) {
      if (sessionId === null) return null;
      const child = childSessions.get(sessionId);
      return child && targets.current(child.entry) ? child.entry.handle : undefined;
    },
  });
  const manifests = createManifestObserver({
    enabled: manifestsEnabled,
    connection,
    epoch,
    resolve: proofs.resolve,
    budget: manifestBudget,
    onManifest,
    inspect: mediaEvidenceEnabled
      ? async (row, text) => {
          const result = await connection.send(
            'Runtime.evaluate',
            {
              expression:
                '(' +
                inspectManifest.toString() +
                ')(' +
                JSON.stringify(row.url) +
                ',' +
                JSON.stringify(text) +
                ')',
              uniqueContextId: row.proof.uniqueContextId,
              returnByValue: true,
              silent: true,
            },
            { connectionId: lease, session: row.handle },
          );
          return result.result?.value || null;
        }
      : null,
  });
  let state = 'waiting',
    timer = null,
    detachTask = null,
    busy = false,
    again = false,
    generation = 0,
    unsubscribe = () => {},
    finishReady;
  const startupTimer = setTimeout(() => stop(), 10000);
  startupTimer.unref();
  const ready = new Promise((resolve) => {
    finishReady = resolve;
  });
  const counters = { limited: 0, swaps: 0 };
  const workers = createWorkerObserver({
    connectionId: lease,
    epoch,
    budget: workerBudget,
    ownsTargetId: (id) => targets.ownsTargetId(id),
  });
  const workerTransfers = createWorkerTransfers({
    connection,
    contexts,
    epoch,
    current: (entry) => targets.current(entry),
    enabled: mediaEvidenceEnabled,
    onProof: onWorkerProof,
    manifestBudget,
    ownerCurrent: (owner) =>
      nativeRecords().some(
        (r) =>
          r.frameId === owner.frameId && r.documentId === owner.documentId && r.epoch === epoch(),
      ),
    async inspectManifest(row, owner) {
      const lookup = () =>
        [...frames.values()]
          .map((f) => proofs.resolve(f.frameId, f.loaderId, f.sessionId))
          .find((p) => p?.nativeFrameId === owner.frameId && p.documentId === owner.documentId);
      const proof = lookup();
      if (!proof) return { deferred: true };
      const handle = proof.cdpSessionId
        ? childSessions.get(proof.cdpSessionId)?.entry.handle
        : null;
      if (proof.cdpSessionId && !handle) return { deferred: true };
      const result = await connection.send(
        'Runtime.evaluate',
        {
          expression:
            '(' +
            inspectManifest.toString() +
            ')(' +
            JSON.stringify(row.url) +
            ',' +
            JSON.stringify(row.text) +
            ')',
          uniqueContextId: proof.uniqueContextId,
          returnByValue: true,
          silent: true,
        },
        { connectionId: lease, session: handle },
      );
      const current = lookup();
      if (
        !current ||
        current.uniqueContextId !== proof.uniqueContextId ||
        current.contextGeneration !== proof.contextGeneration
      )
        return { deferred: true };
      return { facts: result.result?.value || null, proof };
    },
  });
  const targets = createRelatedTargets({
    connection,
    includeWorkers: true,
    pauseWorkers: mediaEvidenceEnabled,
    onOpen(entry) {
      const scope = contexts.openSession({
        sessionId: entry.sessionId,
        targetId: entry.targetId,
        targetType: entry.targetType,
      });
      if (!scope) throw Error('Context session limit');
      childSessions.set(entry.sessionId, { entry, scope, revision: 0, cancel: null });
      workers.open(entry);
      workerTransfers.open(entry);
    },
    async onReady(entry) {
      const child = childSessions.get(entry.sessionId);
      if (entry.targetType !== 'worker') await loaded(child);
      if (state === 'stopped' || !targets.current(entry)) return;
      const options = { connectionId: lease, session: entry.handle };
      if (entry.targetType === 'worker') {
        try {
          await connection.send(
            'Network.enable',
            { maxTotalBufferSize: 262144, maxResourceBufferSize: 65536, maxPostDataSize: 0 },
            options,
          );
          if (targets.current(entry)) await connection.send('Runtime.enable', {}, options);
          if (targets.current(entry)) await workerTransfers.install(entry);
          if (targets.current(entry)) await scriptHints.open(entry, child.scope);
        } finally {
          if (entry.waitingForDebugger && targets.current(entry))
            await connection.send('Runtime.runIfWaitingForDebugger', {}, options);
        }
        return;
      }
      await connection.send('Page.enable', {}, options);
      const revision = child.revision;
      const result = await connection.send('Page.getFrameTree', {}, options);
      if (!targets.current(entry) || state === 'stopped') return;
      if (revision === child.revision) tree(result.frameTree, entry.sessionId);
      await connection.send('Runtime.enable', {}, options);
      if ((scriptHintsEnabled || manifestsEnabled) && targets.current(entry))
        await connection.send(
          'Network.enable',
          { maxTotalBufferSize: 262144, maxResourceBufferSize: 65536, maxPostDataSize: 0 },
          options,
        );
      if (targets.current(entry)) await scriptHints.open(entry, child.scope);
      schedule();
    },
    onClose(entry) {
      const child = childSessions.get(entry.sessionId);
      if (!child) return;
      workers.release(entry);
      workerTransfers.release(entry);
      manifests.releaseSession(entry.sessionId);
      scriptHints.release(entry);
      child.cancel?.();
      contexts.closeSession(child.scope);
      childSessions.delete(entry.sessionId);
      for (const [id, frame] of frames)
        if (frame.sessionId === entry.sessionId) {
          frames.delete(id);
          proofs.forget(id);
        }
      generation++;
      schedule();
    },
  });
  function loaded(child) {
    if (!child) return Promise.reject(Error('Frame session unavailable'));
    if (!contents.isLoading()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timer);
        contents.removeListener('did-stop-loading', done);
        child.cancel = null;
        error ? reject(error) : resolve();
      };
      const done = () => {
        if (!contents.isLoading()) finish();
      };
      const timer = setTimeout(() => finish(Error('Frame load timeout')), 10000);
      child.cancel = () => finish(Error('Frame session detached'));
      contents.on('did-stop-loading', done);
      done();
    });
  }
  function stop() {
    if (state === 'stopped') return;
    state = 'stopped';
    generation++;
    clearTimeout(timer);
    clearTimeout(startupTimer);
    timer = null;
    clearImmediate(detachTask);
    detachTask = null;
    contents.removeListener('did-stop-loading', start);
    unsubscribe();
    targets.stop();
    workers.close();
    workerTransfers.close();
    scriptHints.close();
    manifests.close();
    frames.clear();
    contexts.close();
    proofs.clear();
    finishReady();
    onUnavailable?.();
  }
  function reset({ sameDocument = false } = {}) {
    if (state === 'stopped') return;
    if (contexts.snapshot().observedEpoch !== epoch()) {
      if (sameDocument) contexts.rebase(epoch());
      else contexts.reset(epoch(), { preserveSessions: true });
      workers.reset();
      workerTransfers.reset();
      scriptHints.reset();
    }
    manifests.reset();
    generation++;
    proofs.clear();
    schedule();
  }
  function remove(frameId) {
    const pending = [frameId],
      seen = new Set();
    while (pending.length && seen.size < 256) {
      const current = pending.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      for (const frame of frames.values())
        if (frame.parentId === current) pending.push(frame.frameId);
      proofs.forget(current);
      frames.delete(current);
      contexts.invalidateFrame(current);
      for (const child of childSessions.values()) contexts.invalidateFrame(current, child.scope);
    }
    manifests.sweep();
  }
  function navigated(frame, sessionId = null) {
    const frameId = opaque(frame?.id);
    if (!frameId) return;
    if (!frames.has(frameId) && frames.size >= 256) {
      counters.limited++;
      return;
    }
    const old = frames.get(frameId),
      loaderId = opaque(frame.loaderId);
    // Runtime context creation can precede Page.frameNavigated. Do not delete that new
    // context by its frame id; invalidate all nonce proofs and require a fresh native ack.
    if (old && old.loaderId !== loaderId) reset();
    frames.set(frameId, {
      frameId,
      parentId: opaque(frame.parentId),
      loaderId,
      sessionId,
      generation: (old?.generation ?? 0) + 1,
    });
    schedule();
  }
  function tree(node, sessionId = null) {
    if (!node?.frame) return;
    navigated(node.frame, sessionId);
    for (const child of (node.childFrames || []).slice(0, 256))
      if (frames.size < 256) tree(child, sessionId);
  }
  function ack(frame, report) {
    const accepted = proofs.ack(frame, report);
    if (accepted) schedule();
    return accepted;
  }
  async function pump() {
    timer = null;
    if (state !== 'observing') return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    const run = generation,
      runEpoch = epoch();
    try {
      await proofs.refresh(
        () => state === 'observing' && run === generation && runEpoch === epoch(),
      );
      workerTransfers.refreshManifests();
    } catch {
      if (connection.snapshot().state !== 'attached') stop();
    } finally {
      busy = false;
      if (again) {
        again = false;
        schedule();
      }
    }
  }
  function schedule() {
    if (state !== 'observing') return;
    if (busy) {
      again = true;
      return;
    }
    if (!timer) timer = setTimeout(pump, 50);
  }
  function handleEvent(event) {
    if (event.type === 'state') {
      stop();
      return;
    }
    if (event.connectionId !== lease || state === 'stopped') return;
    targets.accept(event);
    workers.accept(event);
    const sessionId = event.sessionId || null;
    const child = sessionId === null ? null : childSessions.get(sessionId);
    if (sessionId !== null && (!child || !targets.current(child.entry))) return;
    workerTransfers.accept(event);
    manifests.accept(event, child?.entry.handle || null);
    const p = event.params;
    if (event.method.startsWith('Runtime.executionContext')) {
      contexts.accept(event, child?.scope || contexts.root);
      scriptHints.accept(event);
      proofs.revokeStaleContexts();
      manifests.sweep();
      if (event.method === 'Runtime.executionContextsCleared') reset();
      schedule();
      return;
    }
    scriptHints.accept(event);
    if (event.method === 'Page.frameNavigated' || event.method === 'Page.documentOpened') {
      if (child) child.revision++;
      navigated(p?.frame, sessionId);
    } else if (
      event.method === 'Page.frameAttached' &&
      opaque(p?.frameId) &&
      !frames.has(p.frameId)
    ) {
      if (frames.size < 256)
        frames.set(p.frameId, {
          frameId: p.frameId,
          parentId: opaque(p.parentFrameId),
          loaderId: null,
          sessionId,
          generation: 0,
        });
      else counters.limited++;
    } else if (event.method === 'Page.frameDetached') {
      if (p?.reason === 'swap') {
        counters.swaps++;
        contexts.invalidateFrame(p.frameId, child?.scope || contexts.root);
        const frame = frames.get(p.frameId);
        if (frame?.sessionId === sessionId) {
          frames.delete(p.frameId);
          proofs.forget(p.frameId);
        }
      } else remove(p?.frameId);
      manifests.sweep();
      if (!detachTask)
        detachTask = setImmediate(() => {
          detachTask = null;
          if (state !== 'stopped') onDetach();
        });
      schedule();
    }
  }
  unsubscribe = connection.subscribe(handleEvent);
  async function start(allowBlank = false) {
    if (
      state !== 'waiting' ||
      contents.isLoading() ||
      !(
        /^https?:\/\//i.test(contents.getURL()) ||
        (allowBlank === true && contents.getURL() === 'about:blank')
      )
    )
      return;
    state = 'starting';
    contents.removeListener('did-stop-loading', start);
    try {
      await Promise.all([
        connection.send('Page.enable', {}, { connectionId: lease }),
        connection.send('Runtime.enable', {}, { connectionId: lease }),
      ]);
      const treeGeneration = generation;
      const result = await connection.send('Page.getFrameTree', {}, { connectionId: lease });
      if (state === 'stopped') return;
      if (treeGeneration === generation) tree(result.frameTree);
      state = 'observing';
      clearTimeout(startupTimer);
      schedule();
      void scriptHints.open(null, contexts.root);
      await targets.start();
      void (async () => {
        if (state === 'stopped' || targets.snapshot().state !== 'observing') return;
        try {
          await connection.send('ServiceWorker.enable', {}, { connectionId: lease });
          workers.setServiceSupported(true);
        } catch {
          workers.setServiceSupported(false);
        }
      })();
    } catch {
      stop();
    } finally {
      finishReady();
    }
  }
  contents.on('did-stop-loading', start);
  void start();
  return Object.freeze({
    ready,
    async prime() {
      if (state === 'waiting' && contents.isLoading()) {
        let loaded;
        try {
          await Promise.race([
            ready,
            new Promise((resolve) => {
              loaded = resolve;
              contents.once('did-stop-loading', loaded);
            }),
          ]);
        } finally {
          if (loaded) contents.removeListener('did-stop-loading', loaded);
        }
      }
      await start(true);
      if (state !== 'waiting') await ready;
    },
    ack,
    reset,
    schedule,
    stop,
    navigatingNative(processId, routingId) {
      const frameId = proofs.findNative(processId, routingId);
      if (!frameId) return;
      remove(frameId);
      generation++;
      schedule();
    },
    contextRecords: contexts.records,
    contextCurrent: contexts.current,
    workerRecords: workers.records,
    workerTransfer: workerTransfers.resolve,
    recordWorker: workerTransfers.record,
    serviceWorkerRecords: workers.serviceRecords,
    scriptRecords: scriptHints.scripts,
    initiatorRecords: scriptHints.requests,
    resolve: proofs.resolve,
    manifest: (url, frameId, withSession, claims) =>
      manifests.lookup(url, frameId, withSession) ||
      workerTransfers.manifest(url, frameId, withSession, claims),
    sweepManifests: manifests.sweep,
    replayManifests: manifests.replay,
    records: () =>
      Object.freeze(
        [...frames.values()].map((frame) =>
          Object.freeze({ ...frame, bridge: proofs.has(frame.frameId) }),
        ),
      ),
    snapshot() {
      const contextState = contexts.snapshot();
      const proofState = proofs.snapshot();
      return Object.freeze({
        state,
        frames: frames.size,
        contexts: contextState.contexts,
        contextState,
        targets: targets.snapshot(),
        workers: workers.snapshot(),
        workerTransfers: workerTransfers.snapshot(),
        scriptHints: scriptHints.snapshot(),
        manifests: manifests.snapshot(),
        challenges: proofState.challenges,
        links: proofState.links,
        busy,
        timerActive: timer !== null,
        counters: { ...counters, ...proofState.counters },
      });
    },
  });
}
function createFrameRegistries({
  enabled = false,
  connections,
  nativeRecords,
  nativeRecord,
  epoch,
  onDetach,
  onUnavailable = () => {},
  scriptHintsEnabled = false,
  manifestsEnabled = false,
  mediaEvidenceEnabled = false,
  onManifest = () => {},
  onWorkerProof = () => {},
}) {
  const registries = new Map(),
    contextBudget = createRecordBudget(2048),
    workerBudget = createRecordBudget(1024),
    scriptBudget = createRecordBudget(1024);
  const manifestBudget = createManifestBudget();
  let closed = false;
  function release(contents) {
    const entry = registries.get(contents);
    if (!entry) return;
    registries.delete(contents);
    contents.removeListener('destroyed', entry.destroyed);
    entry.registry.stop();
  }
  return Object.freeze({
    bind(contents) {
      if (!enabled || closed || registries.has(contents) || registries.size >= 32) return;
      const connection = connections.get(contents);
      if (connection?.snapshot().state !== 'attached') return;
      try {
        const registry = createRegistry({
          contents,
          connection,
          contextBudget,
          workerBudget,
          scriptBudget,
          scriptHintsEnabled,
          manifestsEnabled,
          manifestBudget,
          mediaEvidenceEnabled,
          onManifest: (value) => onManifest(contents, value),
          onWorkerProof: () => onWorkerProof(contents),
          nativeRecords: () => nativeRecords(contents),
          nativeRecord: nativeRecord ? (id) => nativeRecord(contents, id) : null,
          epoch: () => epoch(contents),
          onDetach: () => onDetach(contents),
          onUnavailable: () => onUnavailable(contents),
        });
        const destroyed = () => release(contents);
        registries.set(contents, { registry, destroyed });
        contents.once('destroyed', destroyed);
      } catch {}
    },
    get: (contents) => registries.get(contents)?.registry,
    release,
    close() {
      closed = true;
      for (const contents of registries.keys()) release(contents);
    },
    snapshot: () => ({
      enabled,
      closed,
      registries: registries.size,
      contexts: contextBudget.size(),
      workerRecords: workerBudget.size(),
      scriptRecords: scriptBudget.size(),
      manifestBodies: manifestBudget.snapshot(),
    }),
  });
}

module.exports = { createFrameRegistries };
