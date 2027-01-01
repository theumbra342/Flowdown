'use strict';
// Async I/O pool, not one OS thread per URL. Bounded globally and per origin.
class ManifestPool {
  constructor({ limit = 4, perOrigin = 2, maxQueue = 96 } = {}) {
    this.limit = limit;
    this.perOrigin = perOrigin;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.origins = new Map();
    this.queue = [];
  }
  run(url, task, { signal, priority = 0 } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason || Error('Analiz iptal edildi.'));
    if (this.queue.length >= this.maxQueue)
      return Promise.reject(Error('Manifest istek sırası dolu.'));
    const origin = new URL(url).origin;
    return new Promise((resolve, reject) => {
      const job = { origin, task, signal, priority, resolve, reject, abort: null };
      job.abort = () => {
        const index = this.queue.indexOf(job);
        if (index >= 0) {
          this.queue.splice(index, 1);
          reject(signal.reason || Error('Analiz iptal edildi.'));
        }
      };
      signal?.addEventListener('abort', job.abort, { once: true });
      this.queue.push(job);
      this.queue.sort((a, b) => b.priority - a.priority);
      this.drain();
    });
  }
  drain() {
    while (this.active < this.limit) {
      const index = this.queue.findIndex(
        (job) => (this.origins.get(job.origin) || 0) < this.perOrigin,
      );
      if (index < 0) return;
      const job = this.queue.splice(index, 1)[0];
      job.signal?.removeEventListener('abort', job.abort);
      if (job.signal?.aborted) {
        job.reject(job.signal.reason);
        continue;
      }
      this.active++;
      this.origins.set(job.origin, (this.origins.get(job.origin) || 0) + 1);
      Promise.resolve()
        .then(job.task)
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          const n = this.origins.get(job.origin) - 1;
          if (n) this.origins.set(job.origin, n);
          else this.origins.delete(job.origin);
          this.drain();
        });
    }
  }
}
module.exports = { ManifestPool };
