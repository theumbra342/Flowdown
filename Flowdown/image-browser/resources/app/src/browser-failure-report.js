'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { debug } = require('./build-identity');

// Keep only application code locations: never store error messages, URLs or payloads.
function failureInfo(error, kind, sourceDirectory) {
  const base = path.resolve(sourceDirectory).toLowerCase() + path.sep;
  const locations = [];
  if (error instanceof Error) {
    for (const line of String(error.stack || '')
      .split('\n')
      .slice(1, 25)) {
      const match = line.match(/^\s*at (?:.*? \()?(.+\.js):(\d+):(\d+)\)?$/);
      if (!match || !path.resolve(match[1]).toLowerCase().startsWith(base)) continue;
      const file = path.basename(match[1]);
      if (/^[\w.-]+\.js$/.test(file))
        locations.push({ file, line: Number(match[2]), column: Number(match[3]) });
    }
  }
  return {
    schema: 1,
    stage: 'browser-main',
    created: new Date().toISOString(),
    kind: ['uncaught-exception', 'unhandled-rejection', 'startup', 'state-save'].includes(kind)
      ? kind
      : 'unknown',
    errorType:
      error instanceof Error &&
      ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError'].includes(
        error.name,
      )
        ? error.name
        : 'Unknown',
    locations,
  };
}

function createFailureReporter(directory, sourceDirectory) {
  if (!debug) return () => {};
  return (error, kind) => {
    try {
      fs.mkdirSync(directory, { recursive: true });
      const name =
        'browser-failure-' +
        Date.now() +
        '-' +
        crypto.randomBytes(4).toString('hex') +
        '.json';
      fs.writeFileSync(
        path.join(directory, name),
        JSON.stringify(failureInfo(error, kind, sourceDirectory), null, 2),
      );
      const names = fs
        .readdirSync(directory)
        .filter((file) => /^browser-failure-\d{13}-[a-f0-9]{8}\.json$/.test(file))
        .sort();
      for (const file of names.slice(0, -20)) fs.unlinkSync(path.join(directory, file));
    } catch {
      // An unwritable report directory cannot interrupt the fatal exit handler.
    }
  };
}
module.exports = { failureInfo, createFailureReporter };
