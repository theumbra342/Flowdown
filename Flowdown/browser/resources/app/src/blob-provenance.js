// Metadata only: no media bytes, credentials or transferable buffers are retained.
function installBlobProvenance() {
  if (globalThis.__akisCreateBlobProvenance) return;
  globalThis.__akisCreateBlobProvenance = function createBlobProvenance(enabled) {
    const NativeBlob = globalThis.Blob,
      NativeFile = globalThis.File;
    const sizeOf = Object.getOwnPropertyDescriptor(NativeBlob.prototype, 'size').get;
    const MAX_RANGES = 64;
    const arrayIterator = Array.prototype[Symbol.iterator];
    const NativeBuffer = globalThis.ArrayBuffer;
    const typed = Object.getPrototypeOf(Uint8Array.prototype);
    const getter = (prototype, key) => Object.getOwnPropertyDescriptor(prototype, key).get;
    const bufferLength = getter(NativeBuffer.prototype, 'byteLength');
    const typedGet = Object.fromEntries(
      ['buffer', 'byteOffset', 'byteLength', 'length'].map((key) => [key, getter(typed, key)]),
    );
    const typedTag = getter(typed, Symbol.toStringTag);
    const viewGet = Object.fromEntries(
      ['buffer', 'byteOffset', 'byteLength'].map((key) => [key, getter(DataView.prototype, key)]),
    );
    let copiesInstalled = false;
    let blobs = new WeakMap(),
      buffers = new WeakMap(),
      generation = 0;
    const size = (blob) => Reflect.apply(sizeOf, blob, []);
    const length = (span) => span.end - span.start;

    function record(bytes, ranges, known = true, born = generation, failureDetails = []) {
      const merged = [];
      for (const range of ranges) {
        if (!length(range)) continue;
        const previous = merged[merged.length - 1];
        if (
          previous &&
          previous.url === range.url &&
          previous.end === range.start &&
          previous.at + length(previous) === range.at &&
          previous.total === range.total &&
          previous.partial === range.partial &&
          previous.workerClaim === range.workerClaim
        )
          previous.end = range.end;
        else merged.push({ ...range });
        if (merged.length > MAX_RANGES)
          return Object.freeze({
            bytes,
            ranges: [],
            complete: false,
            known: false,
            generation: born,
            failureDetails: ['origin-range-limit'],
          });
      }
      let covered = 0;
      const contiguous = merged.every((range) => {
        const follows = range.at === covered;
        covered += length(range);
        return follows;
      });
      known = known && bytes > 0 && contiguous && covered === bytes;
      const complete =
        known &&
        bytes > 0 &&
        merged.length > 0 &&
        merged.reduce((sum, range) => sum + length(range), 0) === bytes &&
        new Set(merged.map((range) => range.url)).size === merged.length &&
        merged.every((range) => !range.partial && range.start === 0 && range.end === range.total);
      return Object.freeze({
        bytes,
        known,
        complete,
        failureDetails: known
          ? []
          : [
              ...new Set(failureDetails.length ? failureDetails : ['origin-range-incomplete']),
            ].slice(0, 8),
        generation: born,
        ranges: Object.freeze(merged.map(Object.freeze)),
      });
    }
    function clipped(source, start, bytes) {
      if (!source) return null;
      const end = start + bytes;
      const ranges = [];
      for (const range of source.ranges) {
        const from = Math.max(start, range.at),
          to = Math.min(end, range.at + length(range));
        if (from < to)
          ranges.push({
            ...range,
            at: from - start,
            start: range.start + from - range.at,
            end: range.start + to - range.at,
          });
      }
      return record(bytes, ranges, true, source.generation, source.failureDetails);
    }
    function shape(value) {
      try {
        if (!ArrayBuffer.isView(value))
          return { buffer: value, offset: 0, bytes: Reflect.apply(bufferLength, value, []) };
        const tag = Reflect.apply(typedTag, value, []),
          access = tag ? typedGet : viewGet;
        const read = (key) => Reflect.apply(access[key], value, []);
        const bytes = read('byteLength'),
          elements = tag ? read('length') : bytes;
        return {
          buffer: read('buffer'),
          offset: read('byteOffset'),
          bytes,
          elements,
          tag,
          width: elements ? bytes / elements : 1,
        };
      } catch {
        return null;
      } // Includes detached/out-of-bounds and unsupported shared buffers.
    }
    function bufferRecord(buffer) {
      const source = buffers.get(buffer),
        actual = shape(buffer);
      if (!source || !actual) return null;
      if (actual.bytes !== source.bytes) {
        const unknown = record(actual.bytes, [], false, generation, ['buffer-resized']);
        buffers.set(buffer, unknown);
        return unknown;
      }
      return source;
    }
    function info(value) {
      if (!enabled() || !value || typeof value !== 'object') return null;
      if (value instanceof NativeBlob) return blobs.get(value) || null;
      const view = shape(value);
      return view ? clipped(bufferRecord(view.buffer), view.offset, view.bytes) : null;
    }
    function remember(value, source) {
      if (enabled() && source && source.generation === generation) {
        if (value instanceof NativeBlob) blobs.set(value, source);
        else {
          const view = shape(value);
          if (view && !view.offset && view.bytes === shape(view.buffer)?.bytes)
            buffers.set(view.buffer, source);
        }
      }
      return value;
    }
    function forget(value, reason = 'origin-range-incomplete') {
      const view = shape(value),
        root = view && shape(view.buffer);
      if (root) buffers.set(view.buffer, record(root.bytes, [], false, generation, [reason]));
    }
    function write(value, offset, bytes, source) {
      const view = shape(value),
        root = view && shape(view.buffer);
      if (!root || !Number.isSafeInteger(offset) || offset < 0 || offset + bytes > view.bytes)
        return forget(value);
      const start = view.offset + offset,
        end = start + bytes,
        current = bufferRecord(view.buffer);
      const before = clipped(current, 0, start)?.ranges || [];
      const after = (clipped(current, end, root.bytes - end)?.ranges || []).map((range) => ({
        ...range,
        at: range.at + end,
      }));
      const replacement = (source?.ranges || []).map((range) => ({
        ...range,
        at: range.at + start,
      }));
      buffers.set(view.buffer, record(root.bytes, [...before, ...replacement, ...after]));
    }
    const numeric = (value) => value === undefined || typeof value === 'number';
    const relative = (value, count) => {
      const index = value === undefined || Number.isNaN(value) ? 0 : Math.trunc(value);
      return index < 0 ? Math.max(count + index, 0) : Math.min(index, count);
    };
    function installByteCopies() {
      if (copiesInstalled) return;
      copiesInstalled = true;
      const bufferSpecies = Object.getOwnPropertyDescriptor(NativeBuffer, Symbol.species)?.get;
      const typedSpeciesOwner = Object.getPrototypeOf(Uint8Array);
      const typedSpecies = Object.getOwnPropertyDescriptor(typedSpeciesOwner, Symbol.species)?.get;
      const sliceBuffer = NativeBuffer.prototype.slice;
      NativeBuffer.prototype.slice = function (...args) {
        const source = info(this),
          view = shape(this);
        const safe =
          numeric(args[0]) &&
          numeric(args[1]) &&
          !Object.hasOwn(this, 'constructor') &&
          Object.getPrototypeOf(this) === NativeBuffer.prototype &&
          Object.getOwnPropertyDescriptor(NativeBuffer.prototype, 'constructor')?.value ===
            NativeBuffer &&
          Object.getOwnPropertyDescriptor(NativeBuffer, Symbol.species)?.get === bufferSpecies;
        const result = Reflect.apply(sliceBuffer, this, args);
        if (enabled() && source && view && safe)
          remember(result, clipped(source, relative(args[0], view.bytes), shape(result).bytes));
        return result;
      };
      const sliceTyped = typed.slice;
      typed.slice = function (...args) {
        const source = info(this),
          view = shape(this);
        const constructor = view?.tag && nativeTypes.get(view.tag);
        const safe =
          constructor &&
          numeric(args[0]) &&
          numeric(args[1]) &&
          !Object.hasOwn(this, 'constructor') &&
          Object.getPrototypeOf(this) === constructor.prototype &&
          Object.getOwnPropertyDescriptor(constructor.prototype, 'constructor')?.value ===
            constructor &&
          !Object.hasOwn(constructor, Symbol.species) &&
          Object.getOwnPropertyDescriptor(typedSpeciesOwner, Symbol.species)?.get === typedSpecies;
        const result = Reflect.apply(sliceTyped, this, args);
        if (enabled() && source && safe)
          remember(
            result.buffer,
            clipped(source, relative(args[0], view.elements) * view.width, shape(result).bytes),
          );
        return result;
      };
      const set = typed.set;
      typed.set = function (source, offset = 0) {
        if (!enabled()) return Reflect.apply(set, this, arguments);
        const from = shape(source),
          into = shape(this),
          snapshot = info(source);
        try {
          const result = Reflect.apply(set, this, arguments);
          if (from?.tag && from.tag === into?.tag && numeric(offset) && Number.isFinite(offset))
            write(this, Math.trunc(offset) * into.width, from.bytes, snapshot);
          else forget(this, 'typed-array-set-conversion'); // Array-like getters and numeric conversion have no byte-copy proof.
          return result;
        } catch (error) {
          forget(this);
          throw error;
        }
      };
      for (const name of ['fill', 'reverse', 'sort']) {
        const original = typed[name];
        typed[name] = function (...args) {
          try {
            return Reflect.apply(original, this, args);
          } finally {
            if (enabled()) forget(this, 'typed-array-' + name);
          }
        };
      }
      const copyWithin = typed.copyWithin;
      typed.copyWithin = function (target, start, end) {
        if (!enabled()) return Reflect.apply(copyWithin, this, arguments);
        const view = shape(this),
          source = info(this);
        const safe = view?.tag && [target, start, end].every(numeric);
        const from = safe ? relative(start, view.elements) : 0;
        const to = safe ? relative(target, view.elements) : 0;
        const stop = safe ? (end === undefined ? view.elements : relative(end, view.elements)) : 0;
        const count = Math.max(0, Math.min(stop - from, view?.elements - to));
        try {
          const result = Reflect.apply(copyWithin, this, arguments);
          if (safe) {
            if (count)
              write(
                this,
                to * view.width,
                count * view.width,
                clipped(source, from * view.width, count * view.width),
              );
          } else forget(this, 'typed-array-copy-within');
          return result;
        } catch (error) {
          forget(this, 'typed-array-copy-within');
          throw error;
        }
      };
      for (const name of Object.getOwnPropertyNames(DataView.prototype).filter((name) =>
        name.startsWith('set'),
      )) {
        const original = DataView.prototype[name];
        DataView.prototype[name] = function (...args) {
          try {
            return Reflect.apply(original, this, args);
          } finally {
            if (enabled()) forget(this, 'data-view-write');
          }
        };
      }
      for (const name of ['transfer', 'transferToFixedLength', 'resize']) {
        const original = NativeBuffer.prototype[name];
        if (typeof original !== 'function') continue;
        NativeBuffer.prototype[name] = function (...args) {
          const source = info(this);
          const result = Reflect.apply(original, this, args);
          if (enabled()) {
            forget(this);
            const resultShape = shape(result);
            if (source && resultShape && numeric(args[0]))
              remember(result, clipped(source, 0, resultShape.bytes));
          }
          return result;
        };
      }
      for (const [name, Type] of nativeTypes)
        globalThis[name] = new Proxy(Type, {
          construct(target, args, newTarget) {
            const source = info(args[0]),
              from = shape(args[0]);
            const result = Reflect.construct(target, args, newTarget),
              into = shape(result);
            if (
              enabled() &&
              args.length === 1 &&
              source &&
              from?.tag === into?.tag &&
              into.buffer !== from.buffer
            )
              remember(into.buffer, source);
            return result;
          },
        });
    }
    const nativeTypes = new Map(
      [
        'Int8Array',
        'Uint8Array',
        'Uint8ClampedArray',
        'Int16Array',
        'Uint16Array',
        'Int32Array',
        'Uint32Array',
        'Float16Array',
        'Float32Array',
        'Float64Array',
        'BigInt64Array',
        'BigUint64Array',
      ]
        .filter((name) => typeof globalThis[name] === 'function')
        .map((name) => [name, globalThis[name]]),
    );
    function composed(parts, bytes) {
      // Native Blob consumes iterables/coercions once. Never iterate a generator
      // again or read accessor elements merely to reconstruct provenance.
      if (
        !Array.isArray(parts) ||
        Object.getPrototypeOf(parts) !== Array.prototype ||
        Object.getOwnPropertyDescriptor(parts, Symbol.iterator) ||
        Array.prototype[Symbol.iterator] !== arrayIterator
      )
        return record(bytes, [], false);
      const count = Object.getOwnPropertyDescriptor(parts, 'length')?.value;
      if (!Number.isInteger(count) || count > MAX_RANGES) return record(bytes, [], false);
      const ranges = [];
      let at = 0,
        known = true;
      for (let index = 0; index < count; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(parts, index);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) return record(bytes, ranges, false);
        const part = descriptor.value,
          source = info(part);
        if (!source) return record(bytes, ranges, false);
        for (const range of source.ranges) ranges.push({ ...range, at: at + range.at });
        if (ranges.length > MAX_RANGES) return record(bytes, [], false);
        at += source.bytes;
        known &&= source.known;
      }
      return record(bytes ?? at, ranges, known && (bytes === undefined || at === bytes));
    }
    function simpleOptions(options) {
      if (options == null) return true;
      if (Object.getPrototypeOf(options) !== Object.prototype) return false;
      return ['type', 'endings', 'lastModified'].every((key) => {
        const own = Object.getOwnPropertyDescriptor(options, key);
        return own
          ? Object.hasOwn(own, 'value') &&
              ['undefined', 'string', 'number'].includes(typeof own.value)
          : !Object.getOwnPropertyDescriptor(Object.prototype, key);
      });
    }
    for (const [name, Type] of [
      ['Blob', NativeBlob],
      ['File', NativeFile],
    ]) {
      if (typeof Type !== 'function') continue;
      globalThis[name] = new Proxy(Type, {
        construct(target, args, newTarget) {
          let snapshot = null;
          if (enabled()) {
            try {
              if (
                simpleOptions(args[name === 'File' ? 2 : 1]) &&
                (name !== 'File' || typeof args[1] === 'string')
              )
                snapshot = composed(args[0]);
            } catch {
              /* Custom iterables/options are unverified, not re-evaluated. */
            }
          }
          const value = Reflect.construct(target, args, newTarget);
          if (enabled()) {
            try {
              const bytes = size(value);
              remember(
                value,
                record(
                  bytes,
                  snapshot?.known ? snapshot.ranges : [],
                  snapshot?.known === true && snapshot.bytes === bytes,
                  generation,
                  ['blob-composition-untracked'],
                ),
              );
            } catch {
              /* Observation must not change construction. */
            }
          }
          return value;
        },
      });
    }
    const slice = NativeBlob.prototype.slice;
    NativeBlob.prototype.slice = function (...args) {
      const value = Reflect.apply(slice, this, args);
      if (enabled()) {
        const source = info(this),
          start = args[0];
        // Object arguments may have side effects in valueOf; native already coerced them.
        if (
          source &&
          (start === undefined || typeof start === 'number') &&
          (args[1] === undefined || typeof args[1] === 'number')
        ) {
          const number = Number.isNaN(start) || start === undefined ? 0 : Math.trunc(start);
          const from =
            number < 0 ? Math.max(source.bytes + number, 0) : Math.min(number, source.bytes);
          remember(value, clipped(source, from, size(value)));
        }
      }
      return value;
    };
    for (const name of ['arrayBuffer', 'bytes']) {
      const original = NativeBlob.prototype[name];
      if (typeof original !== 'function') continue;
      NativeBlob.prototype[name] = function (...args) {
        const source = info(this);
        return Reflect.apply(original, this, args).then((value) => {
          remember(ArrayBuffer.isView(value) ? value.buffer : value, source);
          return value;
        });
      };
    }
    const stream = NativeBlob.prototype.stream;
    const streams = new WeakMap(),
      readers = new WeakMap();
    NativeBlob.prototype.stream = function (...args) {
      const value = Reflect.apply(stream, this, args),
        source = info(this);
      if (source) streams.set(value, { source, offset: 0 });
      return value;
    };
    const getReader = ReadableStream.prototype.getReader;
    ReadableStream.prototype.getReader = function (...args) {
      const reader = Reflect.apply(getReader, this, args),
        source = streams.get(this);
      if (source && reader instanceof ReadableStreamDefaultReader) readers.set(reader, source);
      else if (source) source.source = null; // BYOB consumption has no tracked position.
      return reader;
    };
    const read = ReadableStreamDefaultReader.prototype.read;
    ReadableStreamDefaultReader.prototype.read = function (...args) {
      const entry = readers.get(this);
      return Reflect.apply(read, this, args).then((result) => {
        if (entry?.source && result.value && !result.done) {
          const span = clipped(entry.source, entry.offset, result.value.byteLength);
          // Default Blob stream chunks own their returned backing buffer. Do not
          // label an unrelated prefix/suffix of a larger alias as captured bytes.
          if (
            !result.value.byteOffset &&
            result.value.byteLength === result.value.buffer.byteLength
          )
            remember(result.value.buffer, span);
          entry.offset += result.value.byteLength;
        }
        return result;
      });
    };
    return {
      info,
      describe(value) {
        const source = info(value);
        if (!source)
          return [
            shape(value) || value instanceof NativeBlob
              ? 'origin-unobserved'
              : 'buffer-shape-unsupported',
          ];
        if (!source.known)
          return source.failureDetails.length ? source.failureDetails : ['origin-range-incomplete'];
        return new Set(source.ranges.map((range) => range.url)).size !== source.ranges.length
          ? ['origin-range-reordered']
          : [];
      },
      ticket(value) {
        const span = shape(value),
          backing = span?.buffer,
          source = backing && buffers.get(backing),
          born = generation;
        return () =>
          enabled() && born === generation && !!source && buffers.get(backing) === source;
      },
      adopt(value, metadata, workerClaim) {
        const span = shape(value);
        if (
          !enabled() ||
          !span ||
          metadata?.bytes !== span.bytes ||
          !Array.isArray(metadata.ranges) ||
          !metadata.ranges.length ||
          metadata.ranges.length > MAX_RANGES ||
          typeof workerClaim !== 'string' ||
          !/^[\w:-]{1,100}$/.test(workerClaim)
        )
          return false;
        const ranges = metadata.ranges.map((r) => ({
          url: r.url,
          at: r.at,
          start: r.start,
          end: r.end,
          total: r.total,
          partial: r.partial === true,
          workerClaim,
        }));
        if (
          !ranges.every(
            (r) =>
              typeof r.url === 'string' &&
              /^https?:\/\//.test(r.url) &&
              r.url.length <= 16384 &&
              ['at', 'start', 'end'].every((k) => Number.isSafeInteger(r[k]) && r[k] >= 0) &&
              r.start < r.end &&
              (r.total === null || (Number.isSafeInteger(r.total) && r.end <= r.total)),
          )
        )
          return false;
        const source = record(span.bytes, ranges);
        if (!source.known) return false;
        write(value, 0, span.bytes, source);
        return true;
      },
      installByteCopies,
      tag(value, url, partial = false) {
        if (!enabled() || !value) return;
        const bytes = value instanceof NativeBlob ? size(value) : shape(value)?.bytes;
        if (!Number.isSafeInteger(bytes) || bytes < 0) return;
        remember(
          value,
          record(bytes, [{ url, at: 0, start: 0, end: bytes, total: bytes, partial }]),
        );
      },
      forget,
      tagRange(value, url, offset, total = null, partial = false) {
        const bytes = value instanceof NativeBlob ? size(value) : shape(value)?.bytes;
        if (
          !enabled() ||
          !Number.isSafeInteger(bytes) ||
          !Number.isSafeInteger(offset) ||
          offset < 0
        )
          return;
        const source = record(bytes, [
          { url, at: 0, start: offset, end: offset + bytes, total, partial },
        ]);
        if (value instanceof NativeBlob) remember(value, source);
        else write(value, 0, bytes, source);
      },
      reset() {
        generation++;
        blobs = new WeakMap();
        buffers = new WeakMap();
      },
    };
  };
}
if (typeof module !== 'undefined') module.exports = { installBlobProvenance };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installBlobProvenance });
  } catch {}
} else installBlobProvenance();
