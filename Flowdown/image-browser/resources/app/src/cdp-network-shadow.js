'use strict';

const { createRecordBudget, createEventStore } = require('./cdp-network-events');
const { createRequestChains } = require('./cdp-request-chain');
const NETWORK_BUFFERS = Object.freeze({
  maxTotalBufferSize: 1048576,
  maxResourceBufferSize: 65536,
  maxPostDataSize: 0,
});

function createObserver({ contents, connection, getEpoch, budget, chainBudget }) {
  const lease = connection.snapshot().connectionId;
  let currentEpoch = getEpoch();
  const store = createEventStore({ connectionId: lease, epoch: currentEpoch, budget });
  const chains = createRequestChains({
    connectionId: lease,
    epoch: currentEpoch,
    budget: chainBudget,
  });
  let state = 'waiting',
    reason = null,
    unsubscribe = () => {},
    finishReady;
  const ready = new Promise((resolve) => {
    finishReady = resolve;
  });
  function stop(code = 'released') {
    if (state === 'stopped') return;
    state = 'stopped';
    reason = code;
    contents.removeListener('dom-ready', start);
    unsubscribe();
    store.clear();
    chains.clear();
    finishReady();
    // This pilot owns only Network on the root connection. Detach releases its native buffers.
    if (connection.snapshot().connectionId === lease) connection.suspend();
  }
  function reset() {
    if (state === 'stopped') return;
    currentEpoch = getEpoch();
    store.reset(currentEpoch);
    chains.reset(currentEpoch);
  }
  unsubscribe = connection.subscribe((event) => {
    if (event.type === 'state') {
      stop('connection-' + event.reason);
      return;
    }
    if (state === 'stopped' || event.connectionId !== lease) return;
    if (currentEpoch !== getEpoch()) reset();
    store.accept(event.method, event.params, event.sessionId);
    chains.accept(event.method, event.params, event.sessionId);
  });
  function start() {
    if (state !== 'waiting' || !/^https?:\/\//i.test(contents.getURL())) return;
    contents.removeListener('dom-ready', start);
    state = 'starting';
    // Electron commands before the first navigation can remain pending. Start only on
    // an initialized document. Initial document/pre-DOM requests may therefore be missed.
    // Missing bounded Network support disables the observer; never retry without limits.
    connection.send('Network.enable', NETWORK_BUFFERS, { connectionId: lease }).then(
      () => {
        if (state === 'starting') state = 'observing';
        finishReady();
      },
      () => stop('enable-failed'),
    );
  }
  contents.on('dom-ready', start);
  start();
  return Object.freeze({
    ready,
    reset,
    stop,
    sweep() {
      store.sweep();
      chains.sweep();
    },
    events: store.events,
    chains: chains.records,
    snapshot: () =>
      Object.freeze({ state, reason, ...store.snapshot(), chainState: chains.snapshot() }),
  });
}
function createNetworkShadow({
  enabled = false,
  connections,
  epoch,
  maxObservers = 32,
  onSweep = () => {},
} = {}) {
  if (!Number.isInteger(maxObservers) || maxObservers < 1 || maxObservers > 64)
    throw TypeError('Invalid CDP observer limit');
  const observers = new Map(),
    budget = createRecordBudget(),
    chainBudget = createRecordBudget(1024);
  let closed = false,
    limited = 0,
    failed = 0,
    timer = null;
  function bind(contents) {
    if (!enabled || closed || contents.isDestroyed()) return null;
    if (observers.has(contents)) return observers.get(contents).observer;
    const connection = connections.get(contents);
    if (connection?.snapshot().state !== 'attached') return null;
    if (observers.size >= maxObservers) {
      limited++;
      return null;
    }
    let observer;
    try {
      observer = createObserver({
        contents,
        connection,
        getEpoch: () => epoch(contents),
        budget,
        chainBudget,
      });
    } catch {
      failed++;
      connection.suspend();
      return null;
    }
    const destroyed = () => release(contents);
    observers.set(contents, { observer, destroyed });
    contents.once('destroyed', destroyed);
    if (!timer) {
      timer = setInterval(() => {
        for (const [contents, { observer }] of observers) {
          observer.sweep();
          onSweep(contents);
        }
      }, 5000);
      timer.unref();
    }
    return observer;
  }
  function release(contents) {
    const entry = observers.get(contents);
    if (!entry) return;
    observers.delete(contents);
    contents.removeListener('destroyed', entry.destroyed);
    entry.observer.stop();
    if (!observers.size) {
      clearInterval(timer);
      timer = null;
    }
  }
  function close() {
    closed = true;
    for (const contents of observers.keys()) release(contents);
  }
  return Object.freeze({
    bind,
    release,
    close,
    get: (contents) => observers.get(contents)?.observer ?? null,
    reset: (contents) => observers.get(contents)?.observer.reset(),
    snapshot: () =>
      Object.freeze({
        enabled,
        closed,
        observers: observers.size,
        records: budget.size(),
        chainHops: chainBudget.size(),
        limited,
        failed,
        timerActive: timer !== null,
      }),
  });
}

module.exports = { createNetworkShadow, NETWORK_BUFFERS };
