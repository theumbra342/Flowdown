'use strict';

const { performance } = require('node:perf_hooks');
const { createRecordBudget } = require('./cdp-network-events');
const opaque = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
const numeric = (value) => Number.isSafeInteger(value) && value >= 0;
const workerTypes = new Set(['worker', 'shared_worker', 'service_worker']);

// Only the owning main-process observer may enroll an already authorized child target.
// Runtime auxData is a hint; it cannot authorize a target, document, request or player.
function createContextStore({
  connectionId,
  epoch = 0,
  budget = createRecordBudget(2048),
  now = () => performance.now(),
  maxContexts = 256,
} = {}) {
  if (
    !opaque(connectionId) ||
    !numeric(epoch) ||
    !Number.isInteger(maxContexts) ||
    maxContexts < 1 ||
    maxContexts > 256
  )
    throw TypeError('Invalid context store limits');
  const sessions = new Map(),
    rows = new Map(),
    tokens = new Map(),
    retired = new Map();
  let observedEpoch = epoch,
    sequence = 0,
    sessionSequence = 0,
    closed = false;
  const counters = {
    malformed: 0,
    foreign: 0,
    limited: 0,
    retired: 0,
    duplicate: 0,
    replaced: 0,
    destroyed: 0,
    cleared: 0,
    global: 0,
  };
  const key = (scope, id) => JSON.stringify([scope.generation, id]);
  const bump = (name) => {
    counters[name] = Math.min(Number.MAX_SAFE_INTEGER, counters[name] + 1);
  };
  const root = Object.freeze({
    sessionId: null,
    targetId: null,
    targetType: 'page',
    generation: ++sessionSequence,
  });
  sessions.set(null, root);

  function retire(row) {
    if (!row.uniqueContextId) return;
    retired.set(
      key(
        sessions.get(row.sessionId) || { generation: row.sessionGeneration },
        row.uniqueContextId,
      ),
      now(),
    );
    while (retired.size > 512) retired.delete(retired.keys().next().value);
  }
  function remove(rowKey) {
    const row = rows.get(rowKey);
    if (!row) return;
    rows.delete(rowKey);
    retire(row);
    budget.remove(tokens.get(rowKey));
    tokens.delete(rowKey);
  }
  function dropScope(scope) {
    for (const [rowKey, row] of rows)
      if (row.sessionGeneration === scope.generation) remove(rowKey);
  }
  function isScope(scope) {
    return !!scope && !closed && sessions.get(scope.sessionId) === scope;
  }
  function openSession({ sessionId, targetId, targetType }) {
    if (
      closed ||
      !opaque(sessionId) ||
      !opaque(targetId) ||
      !['page', 'iframe', ...workerTypes].includes(targetType)
    )
      return null;
    const existing = sessions.get(sessionId);
    if (existing?.targetId === targetId && existing.targetType === targetType) return existing;
    if (existing) {
      dropScope(existing);
      sessions.delete(sessionId);
    }
    if (sessions.size >= 17) {
      bump('limited');
      return null;
    }
    const scope = Object.freeze({ sessionId, targetId, targetType, generation: ++sessionSequence });
    sessions.set(sessionId, scope);
    return scope;
  }
  function closeSession(scope) {
    if (!isScope(scope) || scope === root) return;
    dropScope(scope);
    sessions.delete(scope.sessionId);
  }
  function classify(scope, aux) {
    if (workerTypes.has(scope.targetType)) return 'worker';
    if (aux?.isDefault === true && (!aux.type || aux.type === 'default')) return 'main';
    if (aux?.isDefault === false && (!aux.type || aux.type === 'isolated')) return 'isolated';
    return 'unknown';
  }
  function created(scope, context) {
    if (!context || !numeric(context.id)) {
      bump('malformed');
      return;
    }
    const uniqueContextId = opaque(context.uniqueId),
      rowKey = key(scope, context.id),
      previous = rows.get(rowKey);
    const retiredKey = uniqueContextId && key(scope, uniqueContextId);
    if (retiredKey && retired.has(retiredKey) && now() - retired.get(retiredKey) < 60000) {
      bump('retired');
      return;
    }
    const aux = context.auxData,
      world = classify(scope, aux);
    const cdpFrameId = workerTypes.has(scope.targetType) ? null : opaque(aux?.frameId);
    if (
      uniqueContextId &&
      [...rows.values()].some(
        (r) =>
          r.sessionGeneration === scope.generation &&
          r.uniqueContextId === uniqueContextId &&
          r.contextId !== context.id,
      )
    ) {
      bump('malformed');
      return;
    }
    if (previous && uniqueContextId && previous.uniqueContextId === uniqueContextId) {
      if (previous.world === world && previous.cdpFrameId === cdpFrameId) bump('duplicate');
      else {
        remove(rowKey);
        bump('malformed');
      }
      return;
    }
    if (previous) {
      remove(rowKey);
      bump('replaced');
    }
    if (rows.size >= maxContexts) {
      bump('limited');
      return;
    }
    const row = Object.freeze({
      connectionId,
      sessionId: scope.sessionId,
      targetId: scope.targetId,
      targetType: scope.targetType,
      sessionGeneration: scope.generation,
      contextId: context.id,
      uniqueContextId,
      contextGeneration: ++sequence,
      observedEpoch,
      cdpFrameId,
      world,
    });
    const token = budget.add(() => {
      remove(rowKey);
      bump('global');
    });
    rows.set(rowKey, row);
    tokens.set(rowKey, token);
  }
  function destroyed(scope, params) {
    const unique = opaque(params?.executionContextUniqueId),
      id = params?.executionContextId;
    // A late destroy for an old unique id must never fall back to a reused numeric id.
    const row = unique
      ? [...rows.values()].find(
          (r) => r.sessionGeneration === scope.generation && r.uniqueContextId === unique,
        )
      : numeric(id)
        ? rows.get(key(scope, id))
        : null;
    if (!row || (unique && numeric(id) && id !== row.contextId)) return;
    remove(key(scope, row.contextId));
    bump('destroyed');
  }
  function accept(event, scope = root) {
    if (
      !isScope(scope) ||
      event.connectionId !== connectionId ||
      (event.sessionId || null) !== scope.sessionId
    ) {
      bump('foreign');
      return;
    }
    if (event.method === 'Runtime.executionContextCreated') created(scope, event.params?.context);
    else if (event.method === 'Runtime.executionContextDestroyed') destroyed(scope, event.params);
    else if (event.method === 'Runtime.executionContextsCleared') {
      dropScope(scope);
      bump('cleared');
    }
  }
  function current(row) {
    const scope = row && sessions.get(row.sessionId);
    return (
      !closed &&
      !!scope &&
      row.connectionId === connectionId &&
      row.observedEpoch === observedEpoch &&
      row.sessionGeneration === scope.generation &&
      rows.get(key(scope, row.contextId)) === row
    );
  }
  function reset(nextEpoch, { preserveSessions = false } = {}) {
    if (!numeric(nextEpoch)) throw TypeError('Invalid context epoch');
    for (const rowKey of rows.keys()) remove(rowKey);
    if (!preserveSessions)
      for (const scope of sessions.values()) if (scope !== root) sessions.delete(scope.sessionId);
    observedEpoch = nextEpoch;
  }
  function close() {
    reset(observedEpoch);
    closed = true;
    sessions.clear();
    retired.clear();
  }
  return Object.freeze({
    root,
    openSession,
    closeSession,
    accept,
    current,
    reset,
    close,
    rebase(nextEpoch) {
      if (!numeric(nextEpoch)) throw TypeError('Invalid context epoch');
      observedEpoch = nextEpoch;
      for (const [rowKey, row] of rows)
        rows.set(rowKey, Object.freeze({ ...row, observedEpoch, contextGeneration: ++sequence }));
    },
    invalidateFrame(frameId, scope = root) {
      if (!opaque(frameId)) return;
      for (const [rowKey, row] of rows)
        if (row.sessionGeneration === scope.generation && row.cdpFrameId === frameId)
          remove(rowKey);
    },
    // Numeric-only records remain diagnostic. Never issue an evaluate command by numeric id.
    command(row) {
      return current(row) && row.uniqueContextId
        ? Object.freeze({ uniqueContextId: row.uniqueContextId })
        : null;
    },
    records: () => Object.freeze([...rows.values()]),
    snapshot: () =>
      Object.freeze({
        closed,
        contexts: rows.size,
        sessions: sessions.size,
        retired: retired.size,
        observedEpoch,
        counters: Object.freeze({ ...counters }),
      }),
  });
}

module.exports = { createContextStore };
