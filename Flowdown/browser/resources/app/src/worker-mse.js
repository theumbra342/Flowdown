// Exact transferred-handle identity; reuse the existing MSE inventory rather than parse twice.
function installWorkerMSE() {
  if (globalThis.__akisWorkerMSE) return;
  globalThis.__akisWorkerMSE = Object.freeze({
    receive({ enabled, changed }) {
      const handles = new WeakMap();
      const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
      if (d?.set && d.configurable)
        Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
          ...d,
          set(value) {
            Reflect.apply(d.set, this, [value]);
            const record = enabled() && handles.get(value);
            if (record) {
              this.setAttribute('data-akis-worker-mse', record.token);
              changed(record.token, record.delivery);
            } else this.removeAttribute('data-akis-worker-mse');
          },
        });
      return {
        adopt(value, delivery, source) {
          if (
            typeof MediaSourceHandle === 'undefined' ||
            !(value instanceof MediaSourceHandle) ||
            !/^[\w:-]{1,100}$/.test(delivery) ||
            !/^mse:\d{1,12}$/.test(source)
          )
            return;
          handles.set(value, { delivery, token: 'blob:akis-worker/' + delivery + '/' + source });
        },
      };
    },
    observe({ origins, describe, report, recorder }) {
      if (
        !globalThis.MediaSource?.canConstructInDedicatedWorker ||
        !globalThis.__akisCreateMSEObserver
      )
        return null;
      const handles = new WeakMap(),
        sources = new WeakMap(),
        sourceRefs = new Map(),
        pending = new Map();
      let sequence = 0;
      const observer = globalThis.__akisCreateMSEObserver({
        enabled: () => true,
        origins,
        describe,
        record: (...args) => recorder?.append(...args),
        changed(source) {
          const id = sources.get(source);
          if (!id || pending.has(id) || pending.size >= 16) return;
          const ref = new WeakRef(source);
          pending.set(
            id,
            setTimeout(() => {
              pending.delete(id);
              const value = ref.deref();
              if (value)
                try {
                  report({ op: 'mse', sourceId: id, snapshot: observer.snapshot(value) });
                } catch {}
            }, 150),
          );
        },
      });
      const d = Object.getOwnPropertyDescriptor(MediaSource.prototype, 'handle');
      if (!d?.get || !d.configurable) return null;
      Object.defineProperty(MediaSource.prototype, 'handle', {
        ...d,
        get() {
          const value = Reflect.apply(d.get, this, []);
          let id = sources.get(this);
          if (!id) {
            if (sequence >= 16) return value;
            sources.set(this, (id = 'mse:' + ++sequence));
            sourceRefs.set(id, new WeakRef(this));
          }
          handles.set(value, id);
          return value;
        },
      });
      return {
        identify: (value) => handles.get(value),
        source: (id) => sourceRefs.get(id)?.deref(),
        seed: (source, recorder) => observer.seed(source, recorder),
      };
    },
  });
}
if (typeof module !== 'undefined') module.exports = { installWorkerMSE };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installWorkerMSE });
  } catch {}
} else installWorkerMSE();
