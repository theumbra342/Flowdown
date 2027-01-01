// HLS.js transmuxing changes bytes. Follow its fragment/output identity, not CDN similarity.
function installHlsProvenance() {
  if (globalThis.__akisCreateHlsProvenance) return;
  globalThis.__akisCreateHlsProvenance = function ({ enabled, loadedOrigins, aliases }) {
    let controllers = new WeakMap(),
      outputs = new WeakMap();
    const patched = new WeakSet(),
      watchedCallbacks = new WeakMap();
    const object = (v) => v && typeof v === 'object';
    const safe = (fn) => {
      try {
        return fn();
      } catch {
        return undefined;
      }
    };
    function reset(controller) {
      controllers.set(controller, { fragments: new WeakMap() });
    }
    function remember(state, frag, part, payload, networkDetails) {
      const fragment = part || frag;
      // Fetch streaming completes with an empty buffer after delivering chunks.
      // That completion contains no new input and must not erase their identity.
      if (payload?.byteLength === 0) return;
      const urls = loadedOrigins({ payload, networkDetails });
      if (urls.length === 1 && object(payload))
        state.fragments.set(fragment, { frag, urls, payload: new WeakRef(payload) });
      // FRAG_LOADED can arrive after the same input was detached by a worker.
      else if (state.fragments.get(fragment)?.payload.deref() !== payload)
        state.fragments.delete(fragment);
    }
    function watchLoader(controller, state, frag, part) {
      const loader = frag.loader,
        context = loader?.context,
        callbacks = loader?.callbacks;
      if (!object(callbacks) || context?.frag !== frag || (context.part || null) !== (part || null))
        return;
      const watched = watchedCallbacks.has(callbacks);
      watchedCallbacks.set(callbacks, { controller, state, frag, part, context });
      state.fragments.delete(part || frag);
      if (watched) return;
      for (const name of ['onProgress', 'onSuccess']) {
        const original = callbacks[name];
        if (typeof original !== 'function') continue;
        callbacks[name] = function (...args) {
          safe(() => {
            const current = name === 'onProgress' ? args[1] : args[2];
            const active = watchedCallbacks.get(callbacks);
            if (
              enabled() &&
              active &&
              controllers.get(active.controller) === active.state &&
              current === active.context
            )
              remember(
                active.state,
                active.frag,
                active.part,
                name === 'onProgress' ? args[2] : args[0]?.data,
                args[3],
              );
          });
          return Reflect.apply(original, this, args);
        };
      }
    }
    function observe(controller, event, data) {
      if (
        ![
          'hlsFragLoading',
          'hlsFragLoaded',
          'hlsBufferAppending',
          'hlsFragParsingInitSegment',
          'hlsFragParsingData',
        ].includes(event) ||
        !enabled() ||
        !object(data)
      )
        return;
      // HLS.js 0.x emits the exact output objects at parsing time. Its later
      // BUFFER_APPENDING event has no fragment, so it cannot create a new proof.
      if (event === 'hlsBufferAppending' && !object(data.frag)) {
        const output = object(data.data) && outputs.get(data.data);
        if (
          !output?.legacy ||
          output.controller !== controller ||
          output.state !== controllers.get(controller)
        )
          outputs.delete(data.data);
        return;
      }
      if (event === 'hlsBufferAppending' && object(data.data)) outputs.delete(data.data);
      if (event !== 'hlsBufferAppending' && !controllers.has(controller)) reset(controller);
      const state = controllers.get(controller);
      if (!state || !object(data.frag)) return;
      const fragment = data.part || data.frag;
      if (!object(fragment)) return;
      if (event === 'hlsFragLoading') {
        // HLS can transmux synchronously inside the loader callback, before
        // FRAG_LOADED. Observe the exact input before forwarding that callback.
        watchLoader(controller, state, data.frag, data.part);
      } else if (event === 'hlsFragLoaded') {
        remember(state, data.frag, data.part, data.payload, data.networkDetails);
      } else if (event === 'hlsFragParsingData' || event === 'hlsFragParsingInitSegment') {
        const input = state.fragments.get(fragment);
        const values =
          event === 'hlsFragParsingData'
            ? [data.data1, data.data2]
            : Object.values(data.tracks || {})
                .slice(0, 16)
                .map((track) => track?.initSegment);
        for (const value of values) {
          if (!object(value)) continue;
          outputs.delete(value);
          if (input?.frag === data.frag && value.byteLength)
            outputs.set(value, {
              controller,
              state,
              media: controller.media,
              urls: input.urls,
              legacy: true,
            });
        }
      } else if (event === 'hlsBufferAppending') {
        const input = state.fragments.get(fragment);
        if (!input || input.frag !== data.frag || !object(data.data) || !data.data.byteLength)
          return;
        outputs.set(data.data, { controller, state, media: controller.media, urls: input.urls });
      }
    }
    function patch(Hls) {
      const proto = Hls?.prototype;
      if (
        !proto ||
        patched.has(proto) ||
        typeof proto.trigger !== 'function' ||
        typeof proto.loadSource !== 'function' ||
        typeof proto.attachMedia !== 'function'
      )
        return;
      patched.add(proto);
      for (const name of ['loadSource', 'attachMedia', 'detachMedia', 'destroy']) {
        const original = proto[name];
        if (typeof original !== 'function') continue;
        proto[name] = function (...args) {
          safe(() => reset(this));
          return Reflect.apply(original, this, args);
        };
      }
      const trigger = proto.trigger;
      proto.trigger = function (event, data) {
        safe(() => observe(this, event, data));
        return Reflect.apply(trigger, this, arguments);
      };
    }
    // Rapidvid embeds HLS.js inside JW Player's Rspack modules rather than window.Hls.
    // Patch the real exported constructor before its consumer instantiates it.
    // No URL guessing or relaxation of fragment/output/MediaSource ownership is involved.
    const bundledArrays = new WeakSet(), bundledFactories = new WeakSet();
    function discoverRapidvid() {
      if (globalThis.location?.hostname !== 'rapidvid.org') return;
      const queue = Object.getOwnPropertyDescriptor(globalThis, 'rspackChunkjwplayer')?.value;
      if (!Array.isArray(queue) || bundledArrays.has(queue)) return;
      const pushDescriptor = Object.getOwnPropertyDescriptor(queue, 'push');
      const push = pushDescriptor ? pushDescriptor.value : Array.prototype.push;
      if (typeof push !== 'function') return;
      function prepare(entry) {
        const modules = Object.getOwnPropertyDescriptor(entry || {}, '1')?.value;
        if (!modules || typeof modules !== 'object') return;
        const descriptors = Object.getOwnPropertyDescriptors(modules);
        if (Object.keys(descriptors).length > 2048) return;
        for (const [key, descriptor] of Object.entries(descriptors)) {
          const factory = descriptor.value;
          if (typeof factory !== 'function' || !descriptor.writable || bundledFactories.has(factory)) continue;
          const text = Function.prototype.toString.call(factory);
          if (text.length > 2 * 1024 * 1024 ||
              !text.includes('hlsFragLoaded') || !text.includes('hlsBufferAppending') || !text.includes('attachMedia')) continue;
          const wrapped = function (...args) {
            const result = Reflect.apply(factory, this, args);
            safe(() => {
              const exported = Object.getOwnPropertyDescriptor(args[0] || {}, 'exports')?.value;
              patch(exported);
              if (exported && typeof exported === 'object')
                patch(Object.getOwnPropertyDescriptor(exported, 'default')?.value);
            });
            return result;
          };
          bundledFactories.add(wrapped);
          Object.defineProperty(modules, key, { ...descriptor, value: wrapped });
        }
      }
      const wrappedPush = function (...entries) {
        for (const entry of entries.slice(0, 32)) safe(() => prepare(entry));
        return Reflect.apply(push, this, entries);
      };
      Object.defineProperty(queue, 'push', { configurable: true, writable: true, value: wrappedPush });
      bundledArrays.add(queue);
      for (const entry of queue.slice(0, 32)) safe(() => prepare(entry));
    }
    // Do not create window.Hls: loaders use `"Hls" in window` to decide whether
    // the library needs loading. Capture script load before the loader's onload
    // callback constructs its first player, without changing the global property.
    const discover = () =>
      safe(() => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Hls');
        if (descriptor && Object.hasOwn(descriptor, 'value')) patch(descriptor.value);
        discoverRapidvid();
      });
    discover();
    globalThis.document?.addEventListener(
      'load',
      (event) => {
        if (event.target?.tagName === 'SCRIPT') discover();
      },
      true,
    );
    return {
      discover,
      origins(value, source) {
        const output = object(value) && outputs.get(value);
        if (
          !enabled() ||
          !output ||
          controllers.get(output.controller) !== output.state ||
          output.controller.media !== output.media
        )
          return [];
        const src = output.media?.currentSrc || output.media?.src;
        return src && aliases(source)?.has(src) ? output.urls : [];
      },
      reset() {
        controllers = new WeakMap();
        outputs = new WeakMap();
      },
    };
  };
}
if (typeof module !== 'undefined') module.exports = { installHlsProvenance };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installHlsProvenance });
  } catch {}
} else installHlsProvenance();
