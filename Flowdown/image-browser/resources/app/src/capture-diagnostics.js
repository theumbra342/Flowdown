'use strict';
// Only enumerated events and numeric counters can leave this in-memory journal.
const EVENTS = new Set([
  'view-released',
  'capture-limited',
  'capture-unavailable',
  'application-failure',
]);
const COUNTERS = ['views', 'records', 'contexts', 'bytes', 'pending', 'limited'];
const { debug } = require('./build-identity');
function createDiagnostics({ now = Date.now, limit = 64, ttl = 300000 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 256 || ttl < 1 || ttl > 300000)
    throw TypeError('Invalid diagnostics limits');
  let rows = [];
  function sweep() {
    rows = rows.filter((row) => now() - row.at < ttl);
  }
  function record(event, input = {}) {
    if (!debug) return;
    if (!EVENTS.has(event)) return;
    sweep();
    const row = { event, at: now() };
    for (const key of COUNTERS)
      if (Number.isSafeInteger(input[key]) && input[key] >= 0)
        row[key] = Math.min(input[key], 1e9);
    rows.push(Object.freeze(row));
    if (rows.length > limit) rows.splice(0, rows.length - limit);
  }
  return Object.freeze({
    record,
    snapshot() {
      sweep();
      return rows.map((row) => ({ ...row }));
    },
    clear() {
      rows = [];
    },
    error() {
      record('application-failure');
      return 'Akis application-failure (details withheld)';
    },
  });
}
function installFailureHandlers(target, journal, write, exit, report = () => {}) {
  const fail = (error, kind) => {
    try {
      report(error, kind);
    } catch {}
    write(journal.error());
    exit(1);
  };
  const exception = (error) => fail(error, 'uncaught-exception');
  const rejection = (error) => fail(error, 'unhandled-rejection');
  target.on('uncaughtException', exception);
  target.on('unhandledRejection', rejection);
  return () => {
    target.removeListener('uncaughtException', exception);
    target.removeListener('unhandledRejection', rejection);
  };
}
module.exports = { createDiagnostics, installFailureHandlers };
