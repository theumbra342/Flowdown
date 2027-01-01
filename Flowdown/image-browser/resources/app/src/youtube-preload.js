'use strict';
// Self-contained function: contextBridge serializes it into the page world.
// No Node objects, cookies or privileged browser APIs cross that boundary.
function installYouTubeProtection(enabled) {
  const key = Symbol.for('akis.youtube.protection.v1');
  if (window[key]) {
    window[key].enabled = !!enabled;
    return;
  }
  const state = { enabled: !!enabled, removed: 0 };
  Object.defineProperty(window, key, { value: state });
  const parse = JSON.parse,
    stringify = JSON.stringify,
    has = (object, name) => Object.prototype.hasOwnProperty.call(object, name);
  const adFields = new Set(['playerAds', 'adPlacements', 'adSlots', 'adBreakHeartbeatParams']);
  const adRenderers = new Set([
    'adSlotRenderer',
    'adItemRenderer',
    'displayAdRenderer',
    'promotedSparklesWebRenderer',
    'promotedSparklesTextSearchRenderer',
    'promotedVideoRenderer',
    'inFeedAdLayoutRenderer',
    'actionCompanionAdRenderer',
  ]);
  const candidate = (text) =>
    typeof text === 'string' &&
    /"(?:playerAds|adPlacements|adSlots|adSlotRenderer|adItemRenderer|displayAdRenderer|promotedSparklesWebRenderer|promotedVideoRenderer|inFeedAdLayoutRenderer)"\s*:/.test(
      text,
    );
  function isAd(value) {
    if (!value || typeof value !== 'object') return false;
    const content = value.richItemRenderer?.content;
    for (const name of adRenderers)
      if (has(value, name) || content && has(content, name)) return true;
    return false;
  }
  function prune(value) {
    if (!state.enabled || !value || typeof value !== 'object') return value;
    const pending = [value],
      seen = new WeakSet();
    let visited = 0;
    while (pending.length && visited++ < 50000) {
      const current = pending.pop();
      if (!current || typeof current !== 'object' || seen.has(current)) continue;
      seen.add(current);
      if (Array.isArray(current)) {
        for (let i = current.length - 1; i >= 0; i--)
          if (isAd(current[i])) {
            current.splice(i, 1);
            state.removed++;
          } else if (current[i] && typeof current[i] === 'object') pending.push(current[i]);
        continue;
      }
      for (const name of Object.keys(current)) {
        if (adFields.has(name)) {
          try {
            delete current[name];
            state.removed++;
          } catch {}
          continue;
        }
        const child = current[name];
        if (child && typeof child === 'object') pending.push(child);
      }
    }
    return value;
  }
  function cleanText(text) {
    if (!state.enabled || !candidate(text)) return text;
    const prefix = /^\)\]\}'[^\n]*\n/.exec(text)?.[0] || '';
    try {
      return prefix + stringify(prune(parse(text.slice(prefix.length))));
    } catch {
      return text;
    }
  }
  function apiURL(value) {
    try {
      const url = new URL(
        typeof value === 'string' ? value : value?.url || String(value),
        location.href,
      );
      return (
        /(^|\.)youtube(?:-nocookie)?\.com$/.test(url.hostname) &&
        /^\/youtubei\/v1\/(?:player|next|browse|get_watch|reel\/reel_watch_sequence)(?:\/|$)/.test(
          url.pathname,
        )
      );
    } catch {
      return false;
    }
  }
  for (const name of [
    'ytInitialPlayerResponse',
    'ytInitialData',
    'playerResponse',
    'ytInitialReelWatchSequenceResponse',
  ]) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(window, name);
      if (descriptor && (!descriptor.configurable || descriptor.get || descriptor.set)) continue;
      let value = prune(window[name]);
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: descriptor?.enumerable ?? true,
        get: () => value,
        set: (next) => {
          value = prune(next);
        },
      });
    } catch {}
  }
  JSON.parse = new Proxy(parse, {
    apply(target, self, args) {
      const value = Reflect.apply(target, self, args);
      return state.enabled && candidate(args[0]) ? prune(value) : value;
    },
  });
  if (typeof window.fetch === 'function') {
    const responses = new WeakMap();
    function filtered(response) {
      if (responses.has(response)) return responses.get(response);
      const proxy = new Proxy(response, {
        get(target, name) {
          if (name === 'json') return async () => prune(await target.json());
          if (name === 'text') return async () => cleanText(await target.text());
          if (name === 'clone') return () => filtered(target.clone());
          const value = Reflect.get(target, name, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      responses.set(response, proxy);
      return proxy;
    }
    window.fetch = new Proxy(window.fetch, {
      apply(target, self, args) {
        const response = Reflect.apply(target, self, args);
        return state.enabled && apiURL(args[0]) ? response.then(filtered) : response;
      },
    });
  }
  if (typeof XMLHttpRequest === 'function') {
    const targets = new WeakMap(),
      prototype = XMLHttpRequest.prototype,
      open = prototype.open;
    prototype.open = new Proxy(open, {
      apply(target, self, args) {
        targets.set(self, apiURL(args[1]));
        return Reflect.apply(target, self, args);
      },
    });
    for (const name of ['response', 'responseText']) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
      if (!descriptor?.get || !descriptor.configurable) continue;
      Object.defineProperty(prototype, name, {
        ...descriptor,
        get() {
          const value = Reflect.apply(descriptor.get, this, []);
          if (!state.enabled || !targets.get(this)) return value;
          return typeof value === 'string'
            ? cleanText(value)
            : this.responseType === 'json'
              ? prune(value)
              : value;
        },
      });
    }
  }
  let observer,
    timer,
    queued = false;
  function skipVisibleAd() {
    queued = false;
    if (!state.enabled) return;
    const player = document.querySelector('#movie_player.ad-showing,#movie_player.ad-interrupting');
    if (!player) return;
    const visible = (node) =>
      node &&
      node.getBoundingClientRect().width > 0 &&
      getComputedStyle(node).display !== 'none' &&
      getComputedStyle(node).visibility !== 'hidden';
    const button = player.querySelector(
      '.ytp-ad-skip-button-modern,.ytp-skip-ad-button,.ytp-ad-skip-button',
    );
    if (visible(button) && !button.disabled) {
      button.click();
      return;
    }
    const indicator = player.querySelector(
        '.ytp-ad-duration-remaining,.ytp-ad-simple-ad-badge,.ytp-ad-preview-container',
      ),
      video = player.querySelector('video');
    if (
      visible(indicator) &&
      video &&
      Number.isFinite(video.duration) &&
      video.duration > 0 &&
      video.duration <= 300 &&
      video.currentTime < video.duration - 0.2
    ) {
      try {
        video.currentTime = video.duration;
      } catch {}
    }
  }
  function schedule() {
    if (!queued) {
      queued = true;
      setTimeout(skipVisibleAd, 80);
    }
  }
  function start() {
    observer = new MutationObserver(schedule);
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-hidden'],
    });
    timer = setInterval(skipVisibleAd, 750);
    schedule();
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
  window.addEventListener('pagehide', () => {
    observer?.disconnect();
    clearInterval(timer);
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) start();
  });
}
if (typeof process !== 'undefined' && process.versions?.electron) {
  const { ipcRenderer, contextBridge } = require('electron');
  if (/(^|\.)youtube(?:-nocookie)?\.com$/.test(location.hostname)) {
    const apply = () => {
      let enabled = false;
      try {
        enabled = ipcRenderer.sendSync('akis:site-protection')?.enabled === true;
      } catch {}
      try {
        contextBridge.executeInMainWorld({ func: installYouTubeProtection, args: [enabled] });
      } catch {}
    };
    apply();
    ipcRenderer.on('akis:adblock-changed', apply);
  }
} else if (typeof module !== 'undefined') module.exports = { installYouTubeProtection };
