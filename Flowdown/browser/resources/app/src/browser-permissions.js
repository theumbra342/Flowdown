'use strict';
const { origin } = require('./browser-library');
const LABELS = {
  camera: 'Kamera',
  microphone: 'Mikrofon',
  notifications: 'Bildirimler',
  geolocation: 'Konum',
  'clipboard-read': 'Panoyu okuma',
  fullscreen: 'Tam ekran',
  'local-network': 'Yerel ağa erişim',
  'loopback-network': 'Bilgisayardaki servislere erişim',
  'speaker-selection': 'Ses çıkışı seçimi',
};
function keys(permission, details = {}) {
  if (permission === 'media') {
    const types = Array.isArray(details.mediaTypes)
      ? details.mediaTypes
      : details.mediaType
        ? [details.mediaType]
        : [];
    if (!types.length) return ['camera', 'microphone'];
    return [
      ...new Set(
        types.map((t) => (t === 'audio' ? 'microphone' : t === 'video' ? 'camera' : null)),
      ),
    ].filter(Boolean);
  }
  if (permission === 'geolocation-approximate') return ['geolocation'];
  if (permission === 'local-network-access') return ['local-network'];
  return Object.hasOwn(LABELS, permission) ? [permission] : [];
}
class BrowserPermissions {
  constructor(library, { tabs, prompt, changed = () => {} }) {
    this.library = library;
    this.tabs = tabs;
    this.prompt = prompt;
    this.changed = changed;
    this.queue = Promise.resolve();
    this.once = new Map();
  }
  context(wc, requesting, details) {
    const tab = this.tabs().find((t) => t.view?.webContents === wc && !wc.isDestroyed());
    if (!tab) return null;
    const top = origin(wc.getURL()),
      site = origin(requesting || details?.requestingUrl || top);
    if (!top || !site) return null;
    return { tab, site, top };
  }
  decision(site, key) {
    const value = this.library.data.permissions[site]?.[key];
    return ['allow', 'deny'].includes(value) ? value : 'ask';
  }
  set(site, key, value) {
    site = origin(site);
    if (!site || !Object.hasOwn(LABELS, key) || !['allow', 'deny', 'ask'].includes(value))
      throw Error('Geçersiz site izni.');
    const rules = this.library.data.permissions[site] || {};
    if (value === 'ask') delete rules[key];
    else rules[key] = value;
    if (Object.keys(rules).length) this.library.data.permissions[site] = rules;
    else delete this.library.data.permissions[site];
    this.once.clear();
    this.changed();
  }
  check(wc, permission, requesting, details = {}) {
    const ctx = this.context(wc, requesting, details);
    if (!ctx) return false;
    const requested = keys(permission, details);
    if (!requested.length) return false;
    return requested.every(
      (key) =>
        this.decision(ctx.site, key) === 'allow' ||
        this.once.has(wc.id + '|' + ctx.site + '|' + key),
    );
  }
  request(wc, permission, callback, details = {}) {
    let answered = false;
    const answer = (value) => {
      if (!answered) {
        answered = true;
        if (value && permission === 'media') {
          const tab = this.tabs().find((t) => t.view?.webContents === wc);
          if (tab) tab.captureProtected = true;
        }
        callback(!!value);
      }
    };
    const ctx = this.context(wc, details.requestingUrl, details),
      requested = keys(permission, details);
    if (!ctx || !requested.length) {
      answer(false);
      return;
    }
    const run = async () => {
      try {
        if (wc.isDestroyed() || origin(wc.getURL()) !== ctx.top) {
          answer(false);
          return;
        }
        const current = requested.map((k) => this.decision(ctx.site, k));
        if (current.includes('deny')) {
          answer(false);
          return;
        }
        if (current.every((v) => v === 'allow') || this.check(wc, permission, ctx.site, details)) {
          answer(true);
          return;
        }
        const result = await this.prompt({
          site: ctx.site,
          top: ctx.top,
          webContentsId: wc.id,
          labels: requested.map((k) => LABELS[k]),
        });
        if (wc.isDestroyed() || origin(wc.getURL()) !== ctx.top) {
          answer(false);
          return;
        }
        if (result.remember)
          for (const key of requested) this.set(ctx.site, key, result.allow ? 'allow' : 'deny');
        else if (result.allow)
          for (const key of requested) this.once.set(wc.id + '|' + ctx.site + '|' + key, true);
        answer(result.allow);
      } catch {
        answer(false);
      }
    };
    this.queue = this.queue.then(run, run);
  }
  forget(wc) {
    for (const key of this.once.keys()) if (key.startsWith(wc.id + '|')) this.once.delete(key);
  }
  install(session) {
    session.setPermissionCheckHandler((wc, p, requesting, d) => this.check(wc, p, requesting, d));
    session.setPermissionRequestHandler((wc, p, cb, d) => this.request(wc, p, cb, d));
  }
}
module.exports = { BrowserPermissions, LABELS, keys };
