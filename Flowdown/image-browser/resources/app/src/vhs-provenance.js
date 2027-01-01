// Video.js VHS transmuxing: keep request/segment/native-source ownership together.
function installVhsProvenance() {
  if (globalThis.__akisCreateVhsProvenance) return;
  globalThis.__akisCreateVhsProvenance = function ({ enabled, loadedOrigins }) {
    let owners = new WeakMap(),
      outputs = new WeakMap();
    const prototypes = new WeakSet(),
      requests = new WeakSet(),
      updaters = new WeakSet();
    const object = (value) => value && typeof value === 'object';
    const safe = (fn) => {
      try {
        return fn();
      } catch {
        return undefined;
      }
    };
    const controllerFor = (owner) => owner.playlistController_ || owner.masterPlaylistController_;
    function current(owner) {
      const controller = controllerFor(owner),
        updater = controller?.sourceUpdater_;
      if (!updater?.mediaSource) return null;
      let state = owners.get(owner);
      if (
        !state ||
        state.controller !== controller ||
        state.updater !== updater ||
        state.source !== updater.mediaSource
      ) {
        state = { controller, updater, source: updater.mediaSource, segments: new WeakMap() };
        owners.set(owner, state);
      }
      if (!updaters.has(updater) && typeof updater.appendBuffer === 'function') {
        updaters.add(updater);
        const append = updater.appendBuffer;
        updater.appendBuffer = function (...args) {
          const bytes = safe(() => args[0]?.bytes);
          safe(() => {
            if (!object(bytes)) return;
            outputs.delete(bytes);
            const active = owners.get(owner),
              input = active?.segments.get(args[0].segmentInfo);
            if (enabled() && active?.updater === this && input && bytes.byteLength)
              outputs.set(bytes, { owner, state: active, urls: input });
          });
          try {
            return Reflect.apply(append, this, args);
          } catch (error) {
            if (object(bytes)) outputs.delete(bytes);
            throw error;
          }
        };
      }
      return state;
    }
    function attach(owner) {
      if (typeof owner.xhr !== 'function') return;
      if (!requests.has(owner.xhr)) {
        const proxy = new Proxy(owner.xhr, {
          apply(target, receiver, args) {
            const state = safe(() => current(owner));
            const options = args[0],
              callback = args[1];
            const pending =
              safe(() =>
                state && typeof callback === 'function' && typeof options?.uri === 'string'
                  ? ['mainSegmentLoader_', 'audioSegmentLoader_']
                      .map((key) => state.controller[key])
                      .filter((loader) => loader?.pendingSegment_?.uri === options.uri)
                      .map((loader) => ({ loader, segment: loader.pendingSegment_ }))
                  : [],
              ) || [];
            if (!pending.length) return Reflect.apply(target, receiver, args);
            // A retry on the same segment must acquire a fresh successful input.
            for (const { segment } of pending) state.segments.delete(segment);
            const forwarded = [...args];
            forwarded[1] = function (...received) {
              safe(() => {
                const [error, request] = received;
                if (
                  !enabled() ||
                  error ||
                  request?.aborted ||
                  owners.get(owner) !== state ||
                  ![200, 206].includes(request?.status)
                )
                  return;
                const urls = loadedOrigins({ payload: request.response, networkDetails: request });
                for (const { loader, segment } of pending) {
                  state.segments.delete(segment);
                  if (urls.length === 1 && loader.pendingSegment_ === segment)
                    state.segments.set(segment, urls);
                }
              });
              return Reflect.apply(callback, this, received);
            };
            return Reflect.apply(target, receiver, forwarded);
          },
        });
        requests.add(proxy);
        owner.xhr = proxy;
      }
      current(owner);
    }
    function discover() {
      safe(() => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'videojs');
        const videojs = descriptor?.value,
          proto = videojs?.VhsHandler?.prototype;
        if (!proto || prototypes.has(proto) || typeof proto.src !== 'function') return;
        prototypes.add(proto);
        const src = proto.src;
        proto.src = function (...args) {
          safe(() => {
            owners.delete(this);
            attach(this);
          });
          const result = Reflect.apply(src, this, args);
          safe(() => attach(this));
          return result;
        };
        const dispose = proto.dispose;
        if (typeof dispose === 'function')
          proto.dispose = function (...args) {
            owners.delete(this);
            return Reflect.apply(dispose, this, args);
          };
        // A bundled loader may have constructed players before its script-load event.
        for (const player of Object.values(videojs.getPlayers?.() || {}).slice(0, 32))
          if (player?.tech_?.vhs) safe(() => attach(player.tech_.vhs));
      });
    }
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
      origins(bytes, source) {
        const output = object(bytes) && outputs.get(bytes);
        if (
          !enabled() ||
          !output ||
          owners.get(output.owner) !== output.state ||
          controllerFor(output.owner) !== output.state.controller ||
          output.state.updater.mediaSource !== output.state.source ||
          source !== output.state.source
        )
          return [];
        return output.urls;
      },
      reset() {
        owners = new WeakMap();
        outputs = new WeakMap();
      },
    };
  };
}
if (typeof module !== 'undefined') module.exports = { installVhsProvenance };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installVhsProvenance });
  } catch {}
} else installVhsProvenance();
