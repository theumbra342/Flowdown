'use strict';
const opaque = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
const CONFIG = Object.freeze({
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: 'iframe' }, { exclude: true }],
});

// Related frames keep their non-pausing policy. A second session to this exact owned
// root target applies a worker-only startup pause; no browser-wide discovery is used.
function createRelatedTargets({
  connection,
  onOpen,
  onReady,
  onClose,
  includeWorkers = false,
  pauseWorkers = false,
}) {
  const config =
    includeWorkers && !pauseWorkers
      ? {
          ...CONFIG,
          waitForDebuggerOnStart: false,
          filter: [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }],
        }
      : CONFIG;
  const workerConfig = {
    ...CONFIG,
    waitForDebuggerOnStart: true,
    filter: [{ type: 'worker' }, { exclude: true }],
  };
  let workerAnchor = null,
    anchorPending = false;
  const lease = connection.snapshot().connectionId,
    children = new Map();
  const queue = [];
  let state = 'idle',
    rootTargetId = null,
    running = 0,
    drainTask = null,
    fallbackTask = null;
  const counters = { rejected: 0, limited: 0, failed: 0, detached: 0 };
  const options = (entry) => ({ connectionId: lease, session: entry?.handle || null });
  const current = (entry) =>
    children.get(entry.sessionId) === entry && connection.sessionCurrent(entry.handle);
  function fallback() {
    if (state === 'stopped' || state === 'unavailable') return;
    state = 'unavailable';
    queue.length = 0;
    clearImmediate(drainTask);
    drainTask = null;
    for (const entry of [...children.values()]) drop(entry);
    // Detaching an incompletely initialized target can crash this Electron build.
    // End our entire owned debugger on the next turn instead of targeting that session.
    fallbackTask = setImmediate(() => {
      fallbackTask = null;
      if (connection.snapshot().connectionId === lease) connection.suspend();
    });
  }
  function drop(entry) {
    if (children.get(entry.sessionId) !== entry) return;
    const queued = queue.indexOf(entry);
    if (queued !== -1) queue.splice(queued, 1);
    for (const child of [...children.values()]) if (child.parentId === entry.sessionId) drop(child);
    children.delete(entry.sessionId);
    connection.closeSession(entry.handle);
    onClose(entry);
    counters.detached++;
  }
  function drain() {
    drainTask = null;
    while (running < 2 && queue.length && ['enabling', 'observing'].includes(state)) {
      const entry = queue.shift();
      if (!current(entry)) continue;
      running++;
      (async () => {
        try {
          await connection.send(
            'Target.setAutoAttach',
            pauseWorkers && entry.targetType === 'worker' ? workerConfig : config,
            options(entry),
          );
          if (current(entry)) await onReady(entry);
        } catch {
          if (current(entry)) {
            counters.failed++;
            fallback();
          }
        } finally {
          running--;
          schedule();
        }
      })();
    }
  }
  function schedule() {
    if (['enabling', 'observing'].includes(state) && !drainTask) drainTask = setImmediate(drain);
  }
  async function start() {
    if (state !== 'idle') return;
    state = 'probing';
    try {
      const result = await connection.send('Target.getTargetInfo', {}, options());
      if (state === 'stopped') return;
      rootTargetId = opaque(result.targetInfo?.targetId);
      if (!rootTargetId || result.targetInfo.type !== 'page') {
        state = 'unsupported';
        return;
      }
      state = 'enabling';
      // Unsupported filter/flatten is not retried with a broader target filter.
      await connection.send('Target.setAutoAttach', config, options());
      if (pauseWorkers && includeWorkers && state !== 'stopped') {
        anchorPending = true;
        try {
          const attached = await connection.send(
            'Target.attachToTarget',
            { targetId: rootTargetId, flatten: true },
            options(),
          );
          const sessionId = opaque(attached.sessionId);
          if (!sessionId || children.has(sessionId)) throw Error('invalid-worker-anchor');
          const handle = connection.openSession(sessionId);
          if (!handle) throw Error('worker-anchor-limit');
          workerAnchor = { sessionId, handle };
          await connection.send('Target.setAutoAttach', workerConfig, options(workerAnchor));
        } catch {
          counters.failed++;
          if (workerAnchor) {
            connection.closeSession(workerAnchor.handle);
            workerAnchor = null;
          }
        } finally {
          anchorPending = false;
        }
      }
      if (state !== 'stopped') state = 'observing';
    } catch {
      if (state === 'stopped') return;
      counters.failed++;
      fallback();
    }
  }
  function accept(event) {
    if (state === 'stopped' || event.connectionId !== lease) return;
    const parentId = event.sessionId || null,
      parent =
        parentId === null || parentId === workerAnchor?.sessionId ? null : children.get(parentId);
    if (parentId !== null && parentId !== workerAnchor?.sessionId && (!parent || !current(parent)))
      return;
    if (event.method === 'Target.attachedToTarget') {
      if (
        anchorPending &&
        event.params?.targetInfo?.targetId === rootTargetId &&
        event.params?.targetInfo?.type === 'page' &&
        event.params?.waitingForDebugger === false
      )
        return;
      if (!['enabling', 'observing'].includes(state)) return;
      const p = event.params,
        info = p?.targetInfo,
        sessionId = opaque(p?.sessionId),
        targetId = opaque(info?.targetId);
      const depth = (parent?.depth || 0) + 1;
      const expectedParent = parent?.targetId || rootTargetId;
      const worker = includeWorkers && info?.type === 'worker';
      const allowedURL =
        !info?.url ||
        info.url === 'about:blank' ||
        /^https?:\/\//i.test(info.url) ||
        (worker && /^(blob|data):/i.test(info.url));
      if (
        !sessionId ||
        !targetId ||
        (info.type !== 'iframe' && !worker) ||
        info.subtype ||
        (p.waitingForDebugger !== false &&
          !(pauseWorkers && worker && p.waitingForDebugger === true)) ||
        !allowedURL ||
        (info.parentId && info.parentId !== expectedParent) ||
        targetId === rootTargetId ||
        (children.has(sessionId) && children.get(sessionId).targetId !== targetId)
      ) {
        counters.rejected++;
        fallback();
        return;
      }
      if (children.has(sessionId)) return;
      const oldOwner = [...children.values()].find((c) => c.targetId === targetId);
      if (oldOwner) drop(oldOwner);
      if (children.size >= 16 || depth > 8) {
        counters.limited++;
        fallback();
        return;
      }
      const handle = connection.openSession(sessionId);
      if (!handle) {
        counters.limited++;
        fallback();
        return;
      }
      const entry = Object.freeze({
        sessionId,
        targetId,
        targetType: info.type,
        parentId,
        creatorFrameHint: opaque(info.openerFrameId || info.parentFrameId),
        waitingForDebugger: p.waitingForDebugger === true,
        depth,
        handle,
      });
      children.set(sessionId, entry);
      try {
        onOpen(entry);
      } catch {
        counters.failed++;
        fallback();
        return;
      }
      queue.push(entry);
      schedule();
    } else if (event.method === 'Target.detachedFromTarget') {
      const entry = children.get(event.params?.sessionId);
      if (entry && entry.parentId === parentId) drop(entry);
    }
  }
  function stop() {
    if (state === 'stopped') return;
    const wasEnabled = ['enabling', 'observing'].includes(state);
    state = 'stopped';
    queue.length = 0;
    clearImmediate(drainTask);
    drainTask = null;
    clearImmediate(fallbackTask);
    fallbackTask = null;
    for (const child of [...children.values()]) drop(child);
    if (workerAnchor && connection.sessionCurrent(workerAnchor.handle)) {
      void connection
        .send(
          'Target.setAutoAttach',
          { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
          options(workerAnchor),
        )
        .catch(() => {});
      void connection
        .send('Target.detachFromTarget', { sessionId: workerAnchor.sessionId }, options())
        .catch(() => {});
      connection.closeSession(workerAnchor.handle);
      workerAnchor = null;
    }
    if (wasEnabled && connection.snapshot().state === 'attached')
      void connection
        .send(
          'Target.setAutoAttach',
          { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
          options(),
        )
        .catch(() => {});
  }
  return Object.freeze({
    start,
    accept,
    stop,
    current,
    ownsTargetId: (id) =>
      id === rootTargetId || [...children.values()].some((entry) => entry.targetId === id),
    get: (sessionId) => children.get(sessionId),
    records: () => Object.freeze([...children.values()]),
    snapshot: () =>
      Object.freeze({
        state,
        sessions: children.size,
        workerStartup: workerAnchor ? 'owned-root-session' : 'unavailable',
        queued: queue.length,
        running,
        counters: { ...counters },
      }),
  });
}

module.exports = { createRelatedTargets };
