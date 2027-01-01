'use strict';

const { randomUUID } = require('node:crypto');

// One owner per WebContents, including across manager instances. Never steal another debugger.
const owners = new WeakMap();
const fault = (code) => Object.assign(Error('CDP connection: ' + code), { code });

function createConnection(contents, { maxPending = 16, timeoutMs = 2000 } = {}) {
  if (
    !Number.isInteger(maxPending) ||
    maxPending < 1 ||
    maxPending > 64 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 10000
  )
    throw TypeError('Invalid CDP connection limits');
  const transport = contents.debugger;
  const pending = new Map();
  const subscribers = new Set();
  const sessions = new Map();
  let state = 'idle',
    reason = null,
    connectionId = null,
    disposed = false;
  let attachedByUs = false,
    sequence = 0;
  function isAttached() {
    try {
      return transport.isAttached();
    } catch {
      return false;
    }
  }

  function snapshot() {
    // No URL, error text, command parameters or response payload in diagnostics.
    return Object.freeze({
      state,
      reason,
      connectionId,
      pending: pending.size,
      sessions: sessions.size,
    });
  }
  function settle(id, error, result) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.abort);
    if (error) entry.reject(error);
    else entry.resolve(result);
  }
  function release(nextState, code) {
    const detachOwned = attachedByUs && owners.get(contents) === api;
    attachedByUs = false;
    if (owners.get(contents) === api) owners.delete(contents);
    transport.removeListener('detach', onDetach);
    transport.removeListener('message', onMessage);
    state = nextState;
    reason = code;
    connectionId = null;
    sessions.clear();
    for (const id of pending.keys()) settle(id, fault(code));
    const listeners = [...subscribers];
    subscribers.clear();
    for (const listener of listeners) {
      try {
        listener({ type: 'state', ...snapshot() });
      } catch {}
    }
    // Detach ends the remote session as well as local waits. CDP has no generic RPC cancel.
    if (detachOwned) {
      try {
        if (isAttached()) transport.detach();
      } catch {}
    }
    return snapshot();
  }
  function onDetach() {
    release('unavailable', 'detached');
  }
  function onDevTools() {
    if (attachedByUs) release('unavailable', 'devtools');
  }
  function onCrash() {
    release('unavailable', 'renderer-gone');
  }
  function onDestroyed() {
    dispose();
  }
  function onMessage(_event, method, params, sessionId) {
    if (!attachedByUs || state !== 'attached') return;
    const lease = connectionId;
    for (const listener of [...subscribers]) {
      if (connectionId !== lease) break;
      try {
        listener({ type: 'message', method, params, sessionId, connectionId: lease });
      } catch {
        release('unavailable', 'observer-failed');
        break;
      }
    }
  }
  function subscribe(listener) {
    if (typeof listener !== 'function') throw TypeError('Invalid CDP subscriber');
    if (state !== 'attached') throw fault('not-attached');
    if (subscribers.size >= 4) throw fault('subscriber-limit');
    const subscriber = (event) => listener(event);
    subscribers.add(subscriber);
    if (subscribers.size === 1) transport.on('message', onMessage);
    return () => {
      subscribers.delete(subscriber);
      if (!subscribers.size) transport.removeListener('message', onMessage);
    };
  }
  function commandFailed(id, error) {
    if (!pending.has(id)) return;
    if (!isAttached()) release('unavailable', 'detached');
    else settle(id, fault(error?.code === -32601 ? 'unsupported' : 'command-failed'));
  }

  function attach() {
    if (disposed) return snapshot();
    if (attachedByUs && state === 'attached') return snapshot();
    if (contents.isDestroyed()) {
      dispose();
      return snapshot();
    }
    if (contents.isDevToolsOpened?.()) return release('unavailable', 'devtools');
    if (owners.has(contents) || isAttached()) return release('unavailable', 'occupied');
    owners.set(contents, api);
    state = 'attaching';
    transport.on('detach', onDetach);
    try {
      transport.attach();
      if (owners.get(contents) !== api || !isAttached()) {
        return release('unavailable', 'detached');
      }
      attachedByUs = true;
      state = 'attached';
      reason = null;
      connectionId = randomUUID();
    } catch {
      // Also cover a transport that attaches and then throws during initialization.
      attachedByUs = owners.get(contents) === api && isAttached();
      release('unavailable', 'attach-failed');
    }
    return snapshot();
  }
  function send(method, params = {}, options = {}) {
    const {
      signal,
      connectionId: expected = connectionId,
      timeoutMs: wait = timeoutMs,
      session = null,
    } = options;
    if (state !== 'attached' || !attachedByUs || contents.isDestroyed())
      return Promise.reject(fault('not-attached'));
    if (expected !== connectionId) return Promise.reject(fault('stale-connection'));
    if (Object.hasOwn(options, 'sessionId') || (session !== null && !sessionCurrent(session)))
      return Promise.reject(fault('stale-session'));
    if (signal?.aborted) return Promise.reject(fault('cancelled'));
    if (
      !Number.isInteger(wait) ||
      wait < 1 ||
      wait > 10000 ||
      (signal &&
        (typeof signal.addEventListener !== 'function' ||
          typeof signal.removeEventListener !== 'function')) ||
      typeof method !== 'string' ||
      !/^[A-Za-z]+\.[A-Za-z]+$/.test(method)
    )
      return Promise.reject(fault('invalid-command'));
    if (pending.size >= maxPending) return Promise.reject(fault('busy'));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, session };
      // Invalidating the connection cancels ALL waits; late transport results are ignored.
      entry.abort = () => release('unavailable', 'cancelled');
      entry.timer = setTimeout(() => release('unavailable', 'timeout'), wait);
      pending.set(id, entry);
      signal?.addEventListener('abort', entry.abort, { once: true });
      try {
        const response =
          session === null
            ? transport.sendCommand(method, params)
            : transport.sendCommand(method, params, session.sessionId);
        Promise.resolve(response).then(
          (result) => settle(id, null, result),
          (error) => commandFailed(id, error),
        );
      } catch (error) {
        commandFailed(id, error);
      }
    });
  }
  function suspend() {
    return disposed ? snapshot() : release('suspended', 'suspended');
  }
  function sessionCurrent(session) {
    return (
      !!session &&
      session.connectionId === connectionId &&
      sessions.get(session.sessionId) === session
    );
  }
  function openSession(sessionId) {
    if (
      state !== 'attached' ||
      typeof sessionId !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,128}$/.test(sessionId)
    )
      return null;
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    if (sessions.size >= 16) return null;
    const session = Object.freeze({ connectionId, sessionId, generation: ++sequence });
    sessions.set(sessionId, session);
    return session;
  }
  function closeSession(session) {
    if (!sessionCurrent(session)) return;
    sessions.delete(session.sessionId);
    for (const [id, entry] of pending)
      if (entry.session === session) settle(id, fault('session-detached'));
  }
  function dispose() {
    if (disposed) return snapshot();
    disposed = true;
    release('disposed', 'disposed');
    contents.removeListener('destroyed', onDestroyed);
    contents.removeListener('render-process-gone', onCrash);
    contents.removeListener('devtools-opened', onDevTools);
    return snapshot();
  }
  const api = Object.freeze({
    attach,
    send,
    subscribe,
    suspend,
    dispose,
    snapshot,
    openSession,
    closeSession,
    sessionCurrent,
  });
  contents.on('destroyed', onDestroyed);
  contents.on('render-process-gone', onCrash);
  contents.on('devtools-opened', onDevTools);
  return api;
}

function createConnectionManager({ enabled = false, maxConnections = 32, ...limits } = {}) {
  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 64)
    throw TypeError('Invalid connection limit');
  const connections = new Map();
  let closed = false,
    limited = 0;
  function bind(contents) {
    if (!enabled || closed || contents.isDestroyed()) return null;
    if (connections.has(contents)) return connections.get(contents).connection;
    if (connections.size >= maxConnections) {
      limited++;
      return null;
    }
    const connection = createConnection(contents, limits);
    const destroyed = () => release(contents);
    connections.set(contents, { connection, destroyed });
    contents.once('destroyed', destroyed);
    connection.attach();
    return connection;
  }
  function release(contents) {
    const entry = connections.get(contents);
    if (!entry) return;
    connections.delete(contents);
    contents.removeListener('destroyed', entry.destroyed);
    entry.connection.dispose();
  }
  function close() {
    closed = true;
    for (const contents of connections.keys()) release(contents);
  }
  return Object.freeze({
    bind,
    release,
    close,
    get: (contents) => connections.get(contents)?.connection ?? null,
    snapshot: () => Object.freeze({ enabled, closed, connections: connections.size, limited }),
  });
}

module.exports = { createConnection, createConnectionManager };
