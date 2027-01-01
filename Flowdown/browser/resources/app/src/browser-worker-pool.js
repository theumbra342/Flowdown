'use strict';
const path = require('node:path');
const { spawn: spawnProcess } = require('node:child_process');

// Injectable process creation lets pool limits and cancellation run without Electron.
function createWorkerPool({ root, stateDir, isClosing, ownsTab, spawn = spawnProcess }) {
  const workers = new Set();
  function stopWorker(child) {
    child.cancelled = true;
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => child.kill());
    } else child.kill();
  }
  async function cancel(owner, kind = null) {
    const jobs = [...(owner.analysisWorkers || [])].filter((child) => !kind || child.kind === kind);
    await Promise.all(
      jobs.map(
        (child) =>
          new Promise((resolve) => {
            if (child.exitCode !== null) {
              resolve();
              return;
            }
            const timeout = setTimeout(resolve, 5000);
            child.once('exit', () => {
              clearTimeout(timeout);
              resolve();
            });
            stopWorker(child);
          }),
      ),
    );
  }
  async function worker(message, owner = null, { beforeStart, allowClosing = false } = {}) {
    const cancellable = message.op === 'analyze' || message.op === 'capture-mux';
    const submittedEpoch = owner?.epoch,
      submittedGeneration = owner?.analysisGeneration || 0,
      queuedAt = Date.now();
    const assertOwner = () => {
      if (
        isClosing() ||
        (owner &&
          (!ownsTab(owner) ||
            owner.closing ||
            owner.epoch !== submittedEpoch ||
            (message.op === 'analyze' && (owner.analysisGeneration || 0) !== submittedGeneration)))
      )
        throw Error('Analiz iptal edildi.');
    };
    if (message.op === 'analyze') {
      while (workers.size >= 3 || [...workers].filter((child) => child.analysis).length >= 2) {
        assertOwner();
        if (Date.now() - queuedAt > 140000) throw Error('Analiz sırası zaman aşımına uğradı.');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    while (workers.size >= 3) {
      if (cancellable) assertOwner();
      else if (isClosing() && !allowClosing) throw Error('Tarayıcı kapanıyor.');
      if (Date.now() - queuedAt > 140000) throw Error('İşlem sırası zaman aşımına uğradı.');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (cancellable) assertOwner();
    else if (isClosing() && !allowClosing) throw Error('Tarayıcı kapanıyor.');
    beforeStart?.();
    return new Promise((resolve, reject) => {
      const child = spawn(
        path.join(root, 'runtime/python.exe'),
        ['-B', '-X', 'utf8', path.join(root, 'app/browser_worker.py'), stateDir],
        { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      child.analysis = message.op === 'analyze';
      child.kind = message.op;
      workers.add(child);
      if (owner) {
        owner.analysisWorkers ??= new Set();
        owner.analysisWorkers.add(child);
      }
      let output = '',
        settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        workers.delete(child);
        owner?.analysisWorkers?.delete(child);
        error ? reject(error) : resolve(value);
      };
      const timer = setTimeout(() => {
        stopWorker(child);
        finish(Error('Analiz zaman aşımına uğradı.'));
      }, 140000);
      child.on('error', (e) => finish(e));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (b) => {
        if (settled) return;
        output += b;
        if (output.length > 1024 * 1024) {
          finish(Error('Motor yanıtı çok büyük.'));
          stopWorker(child);
        }
      });
      child.stderr.resume();
      child.on('close', () => {
        if (child.cancelled) {
          finish(Error('Analiz iptal edildi.'));
          return;
        }
        try {
          const r = JSON.parse(output);
          if (!r.ok) throw Object.assign(Error(r.error || 'İşlem başarısız.'), { code: r.code, reportId: r.reportId });
          finish(null, r);
        } catch (e) {
          finish(e);
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(message));
    });
  }

  return { workers, run: worker, cancel, stop: stopWorker };
}
module.exports = { createWorkerPool };
