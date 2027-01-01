'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Share only counts and the folder name. No page URLs or session data.
function create(stateDir, refresh) {
  const file = path.join(stateDir, 'image-progress.json');
  let current = null;
  let timer;
  function publish() {
    clearTimeout(timer);
    timer = null;
    const temp = file + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(current));
      fs.renameSync(temp, file);
      if (current.status !== 'running') {
        const history = path.join(stateDir, 'folders');
        fs.mkdirSync(history, { recursive: true });
        const key = require('node:crypto').createHash('sha256').update(current.name).digest('hex');
        fs.copyFileSync(file, path.join(history, key + '.json'));
      }
    } catch (error) {
      console.warn('Görsel ilerlemesi yazılamadı', error.code);
    }
    refresh();
  }
  function begin(directory, initial) {
    return function report(counts, status = 'running') {
      if (counts) {
        current = {
          name: path.basename(directory), total: initial.total,
          saved: initial.saved + counts.saved,
          duplicates: initial.duplicates + counts.duplicates,
          failed: counts.failed, status, updated: Date.now(),
        };
      } else if (current) {
        current.status = status;
        current.updated = Date.now();
      }
      if (status !== 'running' || !counts || !(counts.saved + counts.failed + counts.duplicates)) publish();
      else if (!timer) timer = setTimeout(publish, 150);
      return current;
    };
  }
  return { begin, current: () => current };
}
module.exports = { create };
