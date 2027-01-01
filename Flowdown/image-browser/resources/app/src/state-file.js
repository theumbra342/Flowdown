'use strict';
const fs = require('node:fs'),
  path = require('node:path');
// Transient Windows locks must not close the browser or damage the last valid file.
function createStateFile(file, { io = fs, delay = 40, onError = () => {} } = {}) {
  let pending = null,
    timer = null,
    attempts = 0;
  const waiters = [];
  function finish(error) {
    for (const waiter of waiters.splice(0)) error ? waiter.reject(error) : waiter.resolve();
  }
  function commit() {
    timer = null;
    try {
      io.mkdirSync(path.dirname(file), { recursive: true });
      io.writeFileSync(file + '.tmp', pending);
      io.renameSync(file + '.tmp', file);
      pending = null;
      finish();
    } catch (error) {
      if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code) && ++attempts <= 5) {
        timer = setTimeout(commit, delay * attempts);
        return;
      }
      try {
        onError(error);
      } catch {}
      finish(error);
    }
  }
  return {
    write(text) {
      clearTimeout(timer);
      pending = text;
      attempts = 0;
      commit();
    },
    flush() {
      if (pending === null) return Promise.resolve();
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
        if (!timer) {
          attempts = 0;
          commit();
        }
      });
    },
  };
}
module.exports = { createStateFile };
