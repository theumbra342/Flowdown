'use strict';

const { performance } = require('node:perf_hooks');
const { normalize, createRecordBudget } = require('./cdp-network-events');
const id = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
const flag = (value) => (typeof value === 'boolean' ? value : null);
const status = (value) => (Number.isInteger(value) && value >= 0 && value <= 999 ? value : null);

// No headers or URLs enter this state machine. Optional metadata is never shifted across
// an incomplete redirect chain. Ambiguous multi-hop request ExtraInfo stays chain-level.
function createRequestChains({
  connectionId,
  epoch = 0,
  now = () => performance.now(),
  graceMs = 500,
  ttlMs = 60000,
  budget = createRecordBudget(1024),
} = {}) {
  if (
    !id(connectionId) ||
    !Number.isInteger(graceMs) ||
    graceMs < 1 ||
    graceMs > 2000 ||
    !Number.isInteger(ttlMs) ||
    ttlMs < graceMs ||
    ttlMs > 300000
  )
    throw TypeError('Invalid chain limits');
  const chains = new Map(),
    retired = new Map();
  const counters = {
    malformed: 0,
    child: 0,
    stale: 0,
    limited: 0,
    duplicate: 0,
    late: 0,
    expired: 0,
    global: 0,
    throttled: 0,
    resets: 0,
  };
  let localHops = 0,
    currentEpoch = epoch,
    windowAt = now(),
    windowEvents = 0;
  const bump = (name) => {
    counters[name] = Math.min(Number.MAX_SAFE_INTEGER, counters[name] + 1);
  };
  function remove(key, reason) {
    const chain = chains.get(key);
    if (!chain) return;
    chains.delete(key);
    localHops -= chain.hops.length;
    for (const hop of chain.hops) budget.remove(hop.token);
    if (reason) bump(reason);
  }
  function finish(chain) {
    if (chain.sealed || chain.terminal === null || now() < chain.deadline) return;
    chain.sealed = true;
    const expected = chain.hops.filter((hop) => hop.expectedExtra === true);
    const known = chain.hops.every((hop) => hop.expectedExtra !== null);
    const exact =
      chain.requestExtra.length === expected.length &&
      chain.responseExtra.length === expected.length;
    chain.extraState = chain.truncated
      ? 'incomplete'
      : !known
        ? 'unknown'
        : !exact
          ? 'missing-or-duplicate'
          : 'complete';
    if (chain.extraState !== 'complete') return;
    const assigned = new Set();
    for (const extra of chain.responseExtra) {
      const matches = expected.filter(
        (hop) => hop.status === extra || (hop.status === 200 && extra === 304),
      );
      if (matches.length !== 1 || assigned.has(matches[0])) {
        chain.extraState = 'ambiguous';
        break;
      }
      assigned.add(matches[0]);
    }
    if (chain.extraState === 'complete') {
      for (const hop of expected) {
        hop.responseExtra = true;
        hop.requestExtra = expected.length === 1 ? 'present' : 'chain-only';
      }
    }
  }
  function sweep() {
    const at = now();
    for (const [key, chain] of chains) {
      finish(chain);
      if (at - chain.at >= (chain.hops.length ? ttlMs : graceMs)) remove(key, 'expired');
    }
    for (const [key, atRetired] of retired) if (at - atRetired >= ttlMs) retired.delete(key);
  }
  function clear() {
    for (const key of chains.keys()) remove(key);
    retired.clear();
  }
  function reset(nextEpoch) {
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch < 0) throw TypeError('Invalid chain epoch');
    for (const key of chains.keys()) {
      retired.delete(key);
      retired.set(key, now());
      if (retired.size > 512) retired.delete(retired.keys().next().value);
      remove(key);
    }
    currentEpoch = nextEpoch;
    windowAt = now();
    windowEvents = 0;
    bump('resets');
  }
  function startHop(chain, event, params) {
    const previous = chain.hops.at(-1);
    const timestamp = Number.isFinite(params.timestamp) ? params.timestamp : null;
    if (previous && timestamp !== null && previous.timestamp === timestamp) {
      bump('duplicate');
      return;
    }
    if (previous) {
      if (!event.redirect || previous.closed) {
        chain.truncated = true;
        bump('duplicate');
        return;
      }
      previous.status = status(params.redirectResponse?.status);
      previous.expectedExtra = flag(params.redirectHasExtraInfo);
      previous.closed = true;
    } else if (event.redirect) chain.truncated = true; // Missing original request is not hop zero proof.
    if (chain.hops.length >= 16 || localHops >= 256) {
      chain.truncated = true;
      bump('limited');
      return;
    }
    let token;
    token = budget.add(() => remove(event.requestId, 'global'));
    // Global eviction may have removed this chain while acquiring the next hop.
    if (!chains.has(event.requestId)) {
      budget.remove(token);
      return;
    }
    chain.hops.push({
      index: chain.hops.length,
      cdpFrameId: event.cdpFrameId,
      loaderId: event.loaderId,
      timestamp,
      status: null,
      expectedExtra: null,
      closed: false,
      requestExtra: 'unknown',
      responseExtra: false,
      token,
    });
    localHops++;
  }
  function receiveResponse(chain, event, params) {
    const previous = chain.hops.at(-1);
    if (!previous) return;
    if (previous.status !== null) {
      bump('duplicate');
      return;
    }
    if (
      (event.cdpFrameId && previous.cdpFrameId && event.cdpFrameId !== previous.cdpFrameId) ||
      (event.loaderId && previous.loaderId && event.loaderId !== previous.loaderId)
    ) {
      chain.truncated = true;
      return;
    }
    previous.status = event.status;
    previous.expectedExtra = flag(params.hasExtraInfo);
  }
  function endChain(chain, event, at) {
    const previous = chain.hops.at(-1);
    if (!previous) return;
    if (chain.terminal !== null) {
      bump('duplicate');
      return;
    }
    previous.closed = true;
    chain.terminal = event.kind;
    chain.deadline = at + graceMs;
  }
  function accept(method, params, sessionId) {
    const extraKind =
      method === 'Network.requestWillBeSentExtraInfo'
        ? 'requestExtra'
        : method === 'Network.responseReceivedExtraInfo'
          ? 'responseExtra'
          : null;
    const event = extraKind
      ? { kind: extraKind, requestId: id(params?.requestId) }
      : normalize(method, params);
    if (!event) return;
    if (sessionId) {
      bump('child');
      return;
    }
    if (!event.requestId) {
      bump('malformed');
      return;
    }
    const at = now();
    if (retired.has(event.requestId)) {
      if (at - retired.get(event.requestId) < ttlMs) {
        bump('stale');
        return;
      }
      retired.delete(event.requestId);
    }
    if (at - windowAt >= 1000) {
      windowAt = at;
      windowEvents = 0;
    }
    if (++windowEvents > 200) {
      const chain = chains.get(event.requestId);
      if (chain) chain.truncated = true;
      bump('throttled');
      return;
    }
    let chain = chains.get(event.requestId);
    if (!chain) {
      if (event.kind !== 'request' && !extraKind) return;
      if (chains.size >= 128) {
        bump('limited');
        return;
      }
      chain = {
        at,
        hops: [],
        requestExtra: [],
        responseExtra: [],
        terminal: null,
        deadline: null,
        sealed: false,
        extraState: 'waiting',
        truncated: false,
      };
      chains.set(event.requestId, chain);
    }
    finish(chain);
    if (chain.sealed) {
      bump('late');
      return;
    }
    if (extraKind) {
      const list = chain[extraKind];
      if (list.length >= 16) {
        chain.truncated = true;
        bump('limited');
        return;
      }
      list.push(extraKind === 'responseExtra' ? status(params.statusCode) : true);
      return;
    }
    if (event.kind === 'request') startHop(chain, event, params);
    else if (event.kind === 'response') receiveResponse(chain, event, params);
    else if (event.kind === 'finished' || event.kind === 'failed') endChain(chain, event, at);
  }
  function records() {
    sweep();
    return Object.freeze(
      [...chains]
        .filter(([, c]) => c.hops.length)
        .map(([requestId, chain]) =>
          Object.freeze({
            connectionId,
            observedEpoch: currentEpoch,
            requestId,
            terminal: chain.terminal,
            sealed: chain.sealed,
            extraState: chain.extraState,
            truncated: chain.truncated,
            requestExtraCount: chain.requestExtra.length,
            responseExtraCount: chain.responseExtra.length,
            hops: Object.freeze(chain.hops.map(({ token, ...hop }) => Object.freeze(hop))),
          }),
        ),
    );
  }
  return Object.freeze({
    accept,
    clear,
    reset,
    sweep,
    records,
    snapshot() {
      sweep();
      return Object.freeze({
        chains: chains.size,
        hops: localHops,
        retired: retired.size,
        counters: Object.freeze({ ...counters }),
      });
    },
  });
}

module.exports = { createRequestChains };
