'use strict';
const { performance } = require('node:perf_hooks');
const { createRecordBudget } = require('./cdp-network-events');
const opaque = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
const position = (value) =>
  Number.isSafeInteger(value) && value >= 0 && value <= 2147483647 ? value : null;

// Optional metadata only. Script/context/initiator hints never select a media player.
function createScriptHints({
  enabled = false,
  connection,
  contexts,
  budget = createRecordBudget(1024),
  now = () => performance.now(),
}) {
  const lease = connection.snapshot().connectionId,
    sessions = new Map(),
    scripts = new Map(),
    requests = new Map();
  let closed = false,
    windowAt = now(),
    windowEvents = 0,
    unsupportedMethod = null;
  const counters = {
    limited: 0,
    throttled: 0,
    expired: 0,
    global: 0,
    unsupported: 0,
    pauseEvents: 0,
    resumes: 0,
  };
  const key = (entry, id) => JSON.stringify([entry.scope.generation, id]);
  const options = (entry) => ({ connectionId: lease, session: entry.handle });
  const current = (entry) =>
    !closed &&
    sessions.get(entry.id) === entry &&
    (entry.handle === null || connection.sessionCurrent(entry.handle));
  function remove(map, rowKey) {
    const row = map.get(rowKey);
    if (!row) return;
    map.delete(rowKey);
    budget.remove(row.token);
  }
  function clearSession(entry) {
    for (const map of [scripts, requests])
      for (const [rowKey, row] of map) if (row.entry === entry) remove(map, rowKey);
  }
  function release(entry) {
    const item = sessions.get(entry?.sessionId || null);
    if (!item || (entry && item.handle !== entry.handle)) return;
    sessions.delete(item.id);
    clearImmediate(item.resumeTask);
    clearSession(item);
    if (
      connection.snapshot().connectionId === lease &&
      (!item.handle || connection.sessionCurrent(item.handle))
    )
      void connection.send('Debugger.disable', {}, options(item)).catch(() => {});
  }
  function contextFor(entry, id) {
    if (entry.reused.has(id) || entry.ambiguous) return null;
    return (
      contexts
        .records()
        .find(
          (row) =>
            row.sessionGeneration === entry.scope.generation &&
            row.contextId === id &&
            row.uniqueContextId &&
            contexts.current(row),
        ) || null
    );
  }
  function remember(entry) {
    for (const row of contexts
      .records()
      .filter((row) => row.sessionGeneration === entry.scope.generation)) {
      if (entry.seen.has(row.contextId) && entry.seen.get(row.contextId) !== row.uniqueContextId)
        entry.reused.add(row.contextId);
      if (entry.seen.size < 256 || entry.seen.has(row.contextId))
        entry.seen.set(row.contextId, row.uniqueContextId);
      else entry.ambiguous = true;
    }
  }
  async function open(target, scope) {
    if (!enabled || closed) return;
    const id = target?.sessionId || null;
    if (sessions.has(id) || sessions.size >= 17) return;
    const entry = {
      id,
      handle: target?.handle || null,
      scope,
      state: 'starting',
      seen: new Map(),
      reused: new Set(),
      ambiguous: false,
      resumeTask: null,
      resuming: false,
      pauses: 0,
    };
    sessions.set(id, entry);
    remember(entry);
    try {
      for (const [method, params] of [
        ['Debugger.setSkipAllPauses', { skip: true }],
        ['Debugger.enable', { maxScriptsCacheSize: 0 }],
        ['Debugger.setPauseOnExceptions', { state: 'none' }],
      ]) {
        if (!current(entry)) return;
        entry.startupMethod = method;
        await connection.send(method, params, options(entry));
      }
      if (current(entry)) entry.state = 'observing';
    } catch {
      if (current(entry)) {
        counters.unsupported++;
        unsupportedMethod = entry.startupMethod;
        release(target);
      }
    }
  }
  function add(map, rowKey, entry, data, context = null) {
    remove(map, rowKey);
    if (map.size >= (map === scripts ? 128 : 64)) {
      counters.limited++;
      return;
    }
    const token = budget.add(() => {
      remove(map, rowKey);
      counters.global++;
    });
    map.set(rowKey, { entry, data, context, token, at: now() });
  }
  function resume(entry) {
    counters.pauseEvents++;
    if (entry.resumeTask || entry.resuming) return;
    if (++entry.pauses > 3) {
      release(entry.handle ? { sessionId: entry.id, handle: entry.handle } : null);
      return;
    }
    entry.resumeTask = setImmediate(async () => {
      entry.resumeTask = null;
      if (!current(entry)) return;
      entry.resuming = true;
      try {
        await connection.send('Debugger.resume', {}, options(entry));
        counters.resumes++;
      } catch {
        if (current(entry))
          release(entry.handle ? { sessionId: entry.id, handle: entry.handle } : null);
      } finally {
        entry.resuming = false;
      }
    });
  }
  function accept(event) {
    if (!enabled || closed || event.connectionId !== lease) return;
    const entry = sessions.get(event.sessionId || null);
    if (!entry || !current(entry)) return;
    if (event.method === 'Debugger.paused') {
      resume(entry);
      return;
    }
    if (event.method.startsWith('Runtime.executionContext')) {
      remember(entry);
      return;
    }
    if (event.method === 'Debugger.globalObjectCleared') {
      clearSession(entry);
      return;
    }
    if (!['Debugger.scriptParsed', 'Network.requestWillBeSent'].includes(event.method)) return;
    const at = now();
    if (at - windowAt >= 1000) {
      windowAt = at;
      windowEvents = 0;
    }
    if (++windowEvents > 200) {
      counters.throttled++;
      return;
    }
    sweep();
    const p = event.params;
    if (event.method === 'Debugger.scriptParsed') {
      const scriptId = opaque(p?.scriptId);
      if (!scriptId) return;
      let context = contextFor(entry, p.executionContextId);
      const hintFrame = opaque(p.executionContextAuxData?.frameId);
      if (context && hintFrame && hintFrame !== context.cdpFrameId) context = null;
      add(
        scripts,
        key(entry, scriptId),
        entry,
        Object.freeze({ scriptId, isModule: p.isModule === true }),
        context,
      );
    } else {
      const requestId = opaque(p?.requestId),
        frames = p?.initiator?.stack?.callFrames;
      if (!requestId || !Array.isArray(frames)) return;
      const hints = frames.slice(0, 8).flatMap((frame) => {
        const scriptId = opaque(frame?.scriptId);
        if (!scriptId) return [];
        return [
          {
            scriptId,
            lineNumber: position(frame.lineNumber),
            columnNumber: position(frame.columnNumber),
            context: scripts.get(key(entry, scriptId))?.context || null,
          },
        ];
      });
      add(requests, key(entry, requestId), entry, { requestId, hints });
    }
  }
  function contextHint(context) {
    return context && contexts.current(context)
      ? Object.freeze({
          uniqueContextId: context.uniqueContextId,
          contextGeneration: context.contextGeneration,
          cdpFrameId: context.cdpFrameId,
          world: context.world,
        })
      : null;
  }
  function sweep() {
    for (const map of [scripts, requests])
      for (const [rowKey, row] of map)
        if (!current(row.entry) || now() - row.at >= 30000) {
          remove(map, rowKey);
          counters.expired++;
        }
  }
  function reset() {
    for (const entry of sessions.values()) clearSession(entry);
  }
  function close() {
    for (const entry of [...sessions.values()])
      release(entry.handle ? { sessionId: entry.id, handle: entry.handle } : null);
    closed = true;
  }
  return Object.freeze({
    open,
    release,
    accept,
    reset,
    close,
    scripts() {
      sweep();
      return Object.freeze(
        [...scripts.values()].map((row) =>
          Object.freeze({
            ...row.data,
            cdpSessionId: row.entry.id,
            contextHint: contextHint(row.context),
          }),
        ),
      );
    },
    requests() {
      sweep();
      return Object.freeze(
        [...requests.values()].map((row) =>
          Object.freeze({
            requestId: row.data.requestId,
            cdpSessionId: row.entry.id,
            hints: Object.freeze(
              row.data.hints.map((hint) =>
                Object.freeze({
                  scriptId: hint.scriptId,
                  lineNumber: hint.lineNumber,
                  columnNumber: hint.columnNumber,
                  contextHint: contextHint(hint.context),
                }),
              ),
            ),
            playerId: null,
            relation: 'supporting-hint',
          }),
        ),
      );
    },
    snapshot() {
      sweep();
      return Object.freeze({
        enabled,
        closed,
        sessions: sessions.size,
        scripts: scripts.size,
        requests: requests.size,
        observing: [...sessions.values()].filter((row) => row.state === 'observing').length,
        unsupportedMethod,
        counters: { ...counters },
      });
    },
  });
}
module.exports = { createScriptHints };
