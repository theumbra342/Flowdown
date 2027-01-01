// Native worker/port messages carry a private, filtered metadata prelude; app data is unchanged.
function installWorkerTransport() {
  if (globalThis.__akisWorkerTransport) return;
  const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
  globalThis.__akisWorkerTransport = Object.freeze({
    walk(value, visit) {
      const seen = new Set(),
        pending = [{ value, path: [] }];
      let count = 0;
      while (pending.length) {
        const item = pending.pop(),
          v = item.value;
        if (!v || typeof v !== 'object' || seen.has(v)) continue;
        if (++count > 128 || item.path.length > 8) return false;
        seen.add(v);
        let buffer = false;
        try {
          Reflect.apply(
            bufferLength,
            v,
            [],
          );
          buffer = true;
        } catch {}
        if (
          ArrayBuffer.isView(v) ||
          buffer ||
          (typeof MessagePort !== 'undefined' && v instanceof MessagePort) ||
          (typeof MediaSourceHandle !== 'undefined' && v instanceof MediaSourceHandle)
        ) {
          visit(v, item.path);
          continue;
        }
        const prototype = Object.getPrototypeOf(v);
        if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null)
          continue;
        const descriptors = Object.getOwnPropertyDescriptors(v);
        const keys = Object.keys(descriptors);
        if (keys.length > 128) return false;
        for (const key of keys) {
          const d = descriptors[key];
          if (!d.enumerable) continue;
          if (!Object.hasOwn(d, 'value')) return false;
          pending.push({ value: d.value, path: [...item.path, key] });
        }
      }
      return true;
    },
    attach({ enabled, provenance, handles }) {
      const enrolled = new WeakSet(),
        stacks = new WeakMap();
      const nativeAdd = EventTarget.prototype.addEventListener,
        stop = Event.prototype.stopImmediatePropagation;
      function enroll(endpoint) {
        if (!endpoint || enrolled.has(endpoint)) return;
        enrolled.add(endpoint);
        Reflect.apply(nativeAdd, endpoint, [
          'message',
          (event) => {
            if (!event.isTrusted) return;
            const meta = event.data?.__akisWorkerTransferV1;
            if (
              meta &&
              typeof meta.id === 'string' &&
              /^[\w:-]{1,100}$/.test(meta.id) &&
              ['begin', 'cancel'].includes(meta.op)
            ) {
              Reflect.apply(stop, event, []);
              if (!enabled()) return;
              let stack = stacks.get(endpoint);
              if (!stack) stacks.set(endpoint, (stack = []));
              if (meta.op === 'cancel') {
                const at = stack.findIndex((p) => p.id === meta.id);
                if (at >= 0) stack.splice(at, 1);
                return;
              }
              if (stack.length >= 16) {
                stack.length = 0;
                return;
              }
              stack.push({
                id: meta.id,
                entries: Array.isArray(meta.entries) ? meta.entries.slice(0, 32) : [],
                at: Date.now(),
              });
              return;
            }
            const packet = stacks.get(endpoint)?.pop();
            globalThis.__akisWorkerTransport.walk(event.data, (v) => {
              if (typeof MessagePort !== 'undefined' && v instanceof MessagePort) enroll(v);
            });
            for (const port of event.ports || []) enroll(port);
            if (!enabled() || !packet || Date.now() - packet.at > 10000) return;
            for (const entry of packet.entries) {
              if (!Array.isArray(entry.path) || entry.path.length > 8) continue;
              let value = event.data;
              for (const key of entry.path) {
                if (typeof key !== 'string' || key.length > 200) {
                  value = null;
                  break;
                }
                value = value && Object.getOwnPropertyDescriptor(value, key)?.value;
              }
              if (entry.handleId) handles?.adopt(value, packet.id, entry.handleId);
              else provenance.adopt(value, entry, packet.id);
            }
          },
          true,
        ]);
      }
      const NativeWorker = globalThis.Worker;
      if (NativeWorker)
        globalThis.Worker = new Proxy(NativeWorker, {
          construct(target, args, newTarget) {
            const worker = Reflect.construct(target, args, newTarget);
            enroll(worker);
            return worker;
          },
        });
      const NativeChannel = globalThis.MessageChannel;
      if (NativeChannel)
        globalThis.MessageChannel = new Proxy(NativeChannel, {
          construct(target, args, newTarget) {
            const channel = Reflect.construct(target, args, newTarget);
            enroll(channel.port1);
            enroll(channel.port2);
            return channel;
          },
        });
      // No port.start(): observing must not turn a stopped channel into a running one.
    },
  });
}
if (typeof module !== 'undefined') module.exports = { installWorkerTransport };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installWorkerTransport });
  } catch {}
} else installWorkerTransport();
