// One owner for main-world MediaSource/SourceBuffer inventory and accepted append history.
function installMSEObserver() {
  if (globalThis.__akisCreateMSEObserver) return;
  globalThis.__akisCreateMSEObserver = function createMSEObserver({
    enabled,
    origins,
    describe = () => ['origin-unobserved'],
    changed,
    claims = () => [],
    record = () => null,
  }) {
    let sources = new WeakMap(),
      buffers = new WeakMap(),
      epoch = 0,
      sequence = 0;
    const owners = new WeakMap(),
      watched = new WeakSet(),
      records = new Set();
    const safe = (fn) => {
      try {
        return fn();
      } catch {
        return undefined;
      }
    };
    const bounded = (list, value, max = 24) => {
      list.push(value);
      if (list.length > max) list.shift();
    };
    const settings = (b) => ({
      timestampOffset: b.timestampOffset,
      appendWindowStart: b.appendWindowStart,
      appendWindowEnd: Number.isFinite(b.appendWindowEnd) ? b.appendWindowEnd : null,
      mode: b.mode,
    });
    function ranges(b) {
      const result = [],
        r = b.buffered;
      for (let i = 0; i < Math.min(r.length, 8); i++)
        result.push({ start: r.start(i), end: r.end(i) });
      return result;
    }
    function sourceState(source) {
      let s = sources.get(source);
      if (!s) {
        s = { buffers: new Set(), ended: false, endError: '', truncated: false };
        sources.set(source, s);
      }
      return s;
    }
    function emit(b, action, extra = {}) {
      bounded(b.events, { order: ++sequence, action, generation: b.generation, ...extra });
      changed(b.source);
    }
    function clearInit(b, reason) {
      b.parser.reset();
      b.inventory = b.parser.snapshot();
      b.generation++;
      b.urls.clear();
      b.claims.clear();
      b.fragments = [];
      b.unknown = true;
      b.failureDetails = new Set([
        reason === 'change-type' ? 'mse-change-type' : 'mse-append-error',
      ]);
      b.pendingOrigins.clear();
      b.pendingClaims.clear();
      b.pendingKnown = true;
      b.pendingDetails.clear();
      b.discontinuity = reason;
    }
    function addURLs(b, urls) {
      for (const url of urls) {
        b.urls.delete(url);
        b.urls.add(url);
      }
      if (b.urls.size > 80) {
        // Latest observed origins are a bounded matching window, not a segment archive.
        while (b.urls.size > 80) b.urls.delete(b.urls.values().next().value);
      }
    }
    function accepted(b, operation, native) {
      const facts = operation.facts;
      if (facts.events.some((e) => e.kind === 'init-start')) {
        if (b.inventory.status !== 'pending') {
          b.pendingOrigins.clear();
          b.pendingClaims.clear();
          b.pendingKnown = true;
          b.pendingDetails.clear();
        }
        b.pendingInit = true;
      }
      if (b.pendingInit || b.inventory.status === 'pending') {
        for (const url of operation.urls) b.pendingOrigins.add(url);
        for (const claim of operation.claims) b.pendingClaims.set(claim.url, claim);
        b.pendingKnown &&= operation.known;
        for (const detail of operation.details) b.pendingDetails.add(detail);
      }
      if (b.pendingOrigins.size > 80) {
        b.pendingOrigins.clear();
        b.unknown = true;
        b.failureDetails.add('origin-range-limit');
      }
      for (const e of facts.events) {
        if (e.kind === 'init') {
          b.generation++;
          b.urls.clear();
          b.claims.clear();
          b.fragments = [];
          b.unknown = !b.pendingKnown;
          b.failureDetails = new Set(b.pendingDetails);
          b.pendingDetails.clear();
          addURLs(b, [...b.pendingOrigins]);
          for (const claim of b.pendingClaims.values()) b.claims.set(claim.url, claim);
          b.pendingOrigins.clear();
          b.pendingClaims.clear();
          b.pendingInit = false;
          b.discontinuity = 'new-init';
          emit(b, 'init', { tracks: e.tracks.map((t) => t.id) });
        } else if (e.kind === 'media') {
          for (const t of e.tracks) {
            const key = [
              b.generation,
              t.id,
              t.start,
              t.end,
              t.sequence,
              operation.settings.timestampOffset,
              operation.settings.appendWindowStart,
              operation.settings.appendWindowEnd,
              operation.settings.mode,
            ].join(':');
            const duplicate = b.fragments.some((f) => f.key === key);
            if (duplicate) {
              b.duplicates++;
              continue;
            }
            const previous = [...b.fragments].reverse().find((f) => f.id === t.id);
            const start = t.start + operation.settings.timestampOffset;
            const end = t.end + operation.settings.timestampOffset;
            if (previous && start < previous.start) b.seeks++;
            bounded(
              b.fragments,
              {
                ...t,
                start,
                end,
                key,
                generation: b.generation,
                windowStart: operation.settings.appendWindowStart,
                windowEnd: operation.settings.appendWindowEnd,
              },
              32,
            );
          }
        }
      }
      // Unknown container timing does not undo independently verified network provenance.
      addURLs(b, operation.urls);
      for (const claim of operation.claims) b.claims.set(claim.url, claim);
      for (const url of b.claims.keys()) if (!b.urls.has(url)) b.claims.delete(url);
      if (!operation.known) {
        b.unknown = true;
        for (const detail of operation.details) b.failureDetails.add(detail);
      }
      b.inventory = { ...facts, events: undefined };
      b.settings = settings(native);
      b.buffered = ranges(native);
      emit(b, 'append', { bytes: operation.bytes });
      operation.record?.commit();
    }
    function register(source, native, mime) {
      if (!enabled()) return;
      const s = sourceState(source);
      for (const ref of records) if (!ref.deref()) records.delete(ref);
      if (s.buffers.size >= 16 || records.size >= 32) {
        s.truncated = true;
        changed(source);
        return;
      }
      const parser = globalThis.__akisMediaInit.create({ retainInit: true });
      const b = {
        id: 'buffer:' + ++sequence,
        source,
        epoch,
        generation: 0,
        mime: typeof mime === 'string' ? mime.slice(0, 200) : '',
        parser,
        inventory: parser.snapshot(),
        settings: settings(native),
        buffered: [],
        events: [],
        fragments: [],
        urls: new Set(),
        claims: new Map(),
        pendingOrigins: new Set(),
        pendingClaims: new Map(),
        pendingKnown: true,
        pending: null,
        unknown: false,
        failureDetails: new Set(),
        pendingDetails: new Set(),
        removed: false,
        duplicates: 0,
        seeks: 0,
        discontinuity: '',
      };
      buffers.set(native, b);
      s.buffers.add(b);
      b.reference = new WeakRef(b);
      records.add(b.reference);
      watch(native);
      emit(b, 'add');
      return b;
    }
    function watch(native) {
      if (watched.has(native)) return;
      watched.add(native);
      native.addEventListener('error', () =>
        safe(() => {
          const b = buffers.get(native);
          if (!b || b.epoch !== epoch || !enabled()) return;
          b.pending?.record?.cancel();
          b.pending = null;
          clearInit(b, 'append-error');
          emit(b, 'error');
        }),
      );
      native.addEventListener('abort', () =>
        safe(() => {
          const b = buffers.get(native);
          if (!b || b.epoch !== epoch || !enabled()) return;
          b.pending?.record?.cancel();
          b.pending = null;
          b.parser.reset();
          b.pendingOrigins.clear();
          // Accepted source history survives an abort; uncommitted append bytes do not.
          b.discontinuity = 'abort';
          emit(b, 'abort');
        }),
      );
      native.addEventListener('updateend', () =>
        safe(() => {
          const b = buffers.get(native);
          if (!b || b.epoch !== epoch || !enabled() || b.removed) return;
          const pending = b.pending;
          b.pending = null;
          if (pending) accepted(b, pending, native);
          else {
            b.buffered = ranges(native);
            b.settings = settings(native);
            changed(b.source);
          }
        }),
      );
    }
    function snapshot(source) {
      const s = sources.get(source);
      if (!s) return null;
      const list = [...s.buffers].filter((b) => !b.removed);
      return {
        version: 1,
        ended: s.ended,
        endError: s.endError,
        truncated: s.truncated,
        incomplete: s.truncated || list.some((b) => b.unknown),
        failureDetails: [
          ...new Set([
            ...(s.truncated ? ['mse-source-buffer-limit'] : []),
            ...list.flatMap((b) => [...b.failureDetails]),
          ]),
        ].slice(0, 8),
        urls: [...new Set(list.flatMap((b) => [...b.urls]))].slice(-80),
        workerClaims: [
          ...new Map(
            list.flatMap((b) => [...b.claims.values()]).map((c) => [c.url + '|' + c.claim, c]),
          ).values(),
        ].slice(-80),
        buffers: list.map((b) => ({
          id: b.id,
          generation: b.generation,
          mime: b.mime,
          status: b.inventory.status,
          reason: b.inventory.reason,
          format: b.inventory.format,
          tracks: b.inventory.tracks,
          settings: b.settings,
          buffered: b.buffered,
          events: b.events,
          fragments: b.fragments.map(({ key, ...f }) => f),
          duplicates: b.duplicates,
          seeks: b.seeks,
          discontinuity: b.discontinuity,
          retainedBytes: b.inventory.retainedBytes,
          peakBytes: b.inventory.peakBytes,
        })),
      };
    }
    function method(proto, key, observe) {
      const native = proto && Object.getOwnPropertyDescriptor(proto, key)?.value;
      if (typeof native !== 'function') return;
      proto[key] = function (...args) {
        const result = Reflect.apply(native, this, args);
        if (enabled()) safe(() => observe(this, args, result));
        return result;
      };
    }
    const types = [
      ...new Set([globalThis.MediaSource, globalThis.ManagedMediaSource].filter(Boolean)),
    ];
    for (const Type of types) {
      const add = Object.getOwnPropertyDescriptor(Type.prototype, 'addSourceBuffer')?.value;
      if (add)
        Type.prototype.addSourceBuffer = function (...args) {
          const buffer = Reflect.apply(add, this, args);
          owners.set(buffer, {
            source: this,
            mime: typeof args[0] === 'string' ? args[0].slice(0, 200) : '',
          });
          if (enabled()) safe(() => register(this, buffer, args[0]));
          return buffer;
        };
      method(Type.prototype, 'removeSourceBuffer', (s, args) => {
        const b = buffers.get(args[0]);
        if (!b || b.epoch !== epoch) return;
        owners.delete(args[0]);
        records.delete(b.reference);
        b.removed = true;
        b.pending?.record?.cancel();
        b.pending = null;
        b.parser.reset();
        sources.get(s)?.buffers.delete(b);
        changed(s);
      });
      method(Type.prototype, 'endOfStream', (s, args) => {
        const state = sourceState(s);
        state.ended = true;
        state.endError = typeof args[0] === 'string' ? args[0].slice(0, 32) : '';
        for (const b of state.buffers) {
          b.inventory = b.parser.finish();
          emit(b, 'end');
        }
        changed(s);
      });
    }
    const proto = globalThis.SourceBuffer?.prototype;
    if (proto) {
      method(proto, 'appendBuffer', (native, args) => {
        let b = buffers.get(native);
        if (!b) {
          const owner = owners.get(native);
          if (owner) b = register(owner.source, native, owner.mime);
        }
        if (!b || b.epoch !== epoch || b.removed) return;
        const urls = origins(args[0], b.source),
          facts = b.parser.push(args[0]);
        const operation = {
          record: record(
            b.source,
            b.id,
            b.generation + facts.events.filter((e) => e.kind === 'init').length,
            args[0],
            facts,
            settings(native),
          ),
          claims: claims(args[0]),
          facts,
          urls,
          known: urls.length > 0,
          details: urls.length ? [] : describe(args[0]).slice(0, 8),
          settings: settings(native),
          bytes:
            ArrayBuffer.isView(args[0]) || args[0] instanceof ArrayBuffer ? args[0].byteLength : 0,
        };
        // Commit only at updateend, after Chromium accepted the append without error/abort.
        b.pending = operation;
        const s = sourceState(b.source);
        s.ended = false;
        s.endError = '';
      });
      method(proto, 'changeType', (native, args) => {
        const b = buffers.get(native);
        if (!b || b.epoch !== epoch) return;
        clearInit(b, 'change-type');
        b.mime = typeof args[0] === 'string' ? args[0].slice(0, 200) : '';
        emit(b, 'change-type');
      });
      method(proto, 'abort', (native) => {
        const b = buffers.get(native);
        if (!b || b.epoch !== epoch) return;
        b.pending?.record?.cancel();
        b.pending = null;
        b.parser.reset();
        b.pendingOrigins.clear();
        b.settings = settings(native);
        b.discontinuity = 'abort';
        emit(b, 'abort-reset');
      });
      method(proto, 'remove', (native, args) => {
        const b = buffers.get(native);
        if (!b || b.epoch !== epoch) return;
        emit(b, 'remove', {
          start: typeof args[0] === 'number' ? args[0] : null,
          end: typeof args[1] === 'number' && Number.isFinite(args[1]) ? args[1] : null,
        });
      });
      for (const key of ['timestampOffset', 'appendWindowStart', 'appendWindowEnd', 'mode']) {
        const d = Object.getOwnPropertyDescriptor(proto, key);
        if (!d?.set || !d.configurable) continue;
        Object.defineProperty(proto, key, {
          ...d,
          set(value) {
            Reflect.apply(d.set, this, [value]);
            if (enabled())
              safe(() => {
                const b = buffers.get(this);
                if (!b || b.epoch !== epoch) return;
                b.settings = settings(this);
                emit(b, key);
              });
          },
        });
      }
    }
    return {
      snapshot,
      seed(source, recorder) {
        for (const b of sources.get(source)?.buffers || []) {
          if (b.removed || b.epoch !== epoch) continue;
          const bytes = b.parser.initialization();
          if (bytes)
            recorder
              .append(
                source,
                b.id,
                b.generation,
                bytes,
                { ...b.parser.snapshot(), events: [{ kind: 'init' }] },
                b.settings,
              )
              ?.commit();
        }
      },
      reset() {
        epoch++;
        for (const ref of records) {
          const b = ref.deref();
          if (b) {
            b.parser.reset();
            b.pending?.record?.cancel();
            b.pending = null;
            b.events = [];
            b.fragments = [];
            b.urls.clear();
            b.pendingOrigins.clear();
          }
        }
        records.clear();
        sources = new WeakMap();
        buffers = new WeakMap();
      },
    };
  };
}
if (typeof module !== 'undefined') module.exports = { installMSEObserver };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installMSEObserver });
  } catch {}
} else installMSEObserver();
