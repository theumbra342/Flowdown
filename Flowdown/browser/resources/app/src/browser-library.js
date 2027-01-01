'use strict';
const crypto = require('node:crypto');
function url(value) {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    u.username = '';
    u.password = '';
    return u.href.slice(0, 16384);
  } catch {
    return '';
  }
}
function origin(value) {
  const clean = url(value);
  return clean ? new URL(clean).origin : '';
}
class BrowserLibrary {
  constructor(saved, changed = () => {}) {
    this.saved = saved;
    this.changed = changed;
    const old = saved.browser || {};
    this.data = saved.browser = {
      schema: 1,
      clearOnExit: require('./browsing-data').clean(old.clearOnExit),
      extensionlessSites: Array.isArray(old.extensionlessSites)
        ? [
            ...new Set(
              old.extensionlessSites.filter((s) => typeof s === 'string' && origin(s) === s),
            ),
          ].slice(-500)
        : [],
      sleepTabs: old.sleepTabs !== false,
      sleepMinutes: [1, 5, 10, 30, 60].includes(old.sleepMinutes) ? old.sleepMinutes : 5,
      adblockEnabled: old.adblockEnabled !== false,
      adblockSettings: require('./adblock-settings').clean(old.adblockSettings, true),
      adblockSites: require('./adblock-settings').sites(old.adblockSites),
      adblockExceptions: Array.isArray(old.adblockExceptions)
        ? old.adblockExceptions
            .filter((s) => typeof s === 'string' && origin(s) === s)
            .slice(-500)
        : [],
      tabAnimations: old.tabAnimations !== false,
      restoreTabs: old.restoreTabs !== false,
      historyEnabled: old.historyEnabled !== false,
      rememberCookies: old.rememberCookies !== false,
      design: ['classic', 'pill', 'rail'].includes(old.design) ? old.design : 'classic',
      tabs: Array.isArray(old.tabs)
        ? old.tabs
            .filter((t) => t && (!t.url || url(t.url)))
            .slice(0, 256)
            .map((t) => ({
              url: url(t.url),
              pinned: t.pinned === true,
              home: !!t.home,
              internal: ['history', 'downloads', 'download-later'].includes(t.internal) ? t.internal : '',
              group: String(t.group || '').slice(0, 100),
              title: String(t.title || 'Yeni sekme').slice(0, 200),
            }))
        : [],
      activeIndex: Number.isInteger(old.activeIndex) ? old.activeIndex : 0,
      siteIcons: Object.fromEntries(
        Object.entries(old.siteIcons || {})
          .filter(
            ([key, value]) =>
              origin(key) === key &&
              typeof value === 'string' &&
              value.length <= 131072 &&
              /^data:image\/(png|jpeg|gif|webp|x-icon|vnd.microsoft.icon|svg\+xml);base64,/.test(
                value,
              ),
          )
          .slice(-100),
      ),
      dismissedRecent: Array.isArray(old.dismissedRecent)
        ? old.dismissedRecent.filter((x) => url(x)).slice(-500)
        : [],
      history: Array.isArray(old.history)
        ? old.history.filter((h) => h && url(h.url) && Number.isFinite(h.time)).slice(-10000)
        : [],
      permissions:
        old.permissions && typeof old.permissions === 'object' ? old.permissions : {},
      zoom: old.zoom && typeof old.zoom === 'object' ? old.zoom : {},
      extensions: Array.isArray(old.extensions)
        ? old.extensions.filter(
            (e) => e && typeof e.key === 'string' && /^[a-f0-9]{32}$/.test(e.key),
          )
        : [],
    };
  }
  record(value, title) {
    const clean = url(value);
    if (!clean || !this.data.historyEnabled) return;
    const now = Date.now(),
      last = this.data.history.at(-1);
    if (last?.url === clean && now - last.time < 2000) {
      last.title = String(title || last.title).slice(0, 200);
      last.time = now;
    } else
      this.data.history.push({
        id: crypto.randomUUID(),
        url: clean,
        title: String(title || clean).slice(0, 200),
        time: now,
      });
    this.data.history = this.data.history.slice(-10000);
    this.changed();
  }
  title(value, title) {
    const clean = url(value);
    for (let i = this.data.history.length - 1; i >= 0; i--)
      if (this.data.history[i].url === clean) {
        this.data.history[i].title = String(title || clean).slice(0, 200);
        break;
      }
  }
  history(search = '', offset = 0) {
    const q = String(search).toLocaleLowerCase('tr');
    const list = [...this.data.history]
      .reverse()
      .filter((h) => (h.url + ' ' + h.title).toLocaleLowerCase('tr').includes(q));
    return {
      total: list.length,
      items: list.slice(Math.max(0, offset), Math.max(0, offset) + 100),
    };
  }
  recent() {
    const found = new Map();
    for (const h of [...this.data.history].reverse()) {
      const host = origin(h.url);
      if (host && !this.data.dismissedRecent.includes(h.url) && !found.has(h.url))
        found.set(h.url, { ...h, origin: host });
      if (found.size >= 12) break;
    }
    return [...found.values()];
  }
  favicon(value, image) {
    const site = origin(value);
    if (!site || typeof image !== 'string' || image.length > 131072) return;
    this.data.siteIcons[site] = image;
    this.data.siteIcons = Object.fromEntries(Object.entries(this.data.siteIcons).slice(-100));
    this.changed();
  }
  dismissRecent(value) {
    const clean = url(value);
    if (clean)
      this.data.dismissedRecent = [...new Set([...this.data.dismissedRecent, clean])].slice(
        -500,
      );
    this.changed();
  }
  snapshot(tabs, activeId) {
    const normal = tabs.filter((t) => !t.private && !t.laterReview);
    this.data.tabs = normal
      .map((t) => ({
        url: url(t.url),
        pinned: !!t.pinned,
        home: t.home,
        internal: ['history', 'downloads', 'download-later'].includes(t.internal) ? t.internal : '',
        group: t.group || '',
        title: t.title,
      }))
      .slice(0, 256);
    this.data.activeIndex = Math.max(
      0,
      normal.findIndex((t) => t.id === activeId),
    );
    this.changed();
  }
  settings(values) {
    for (const key of [
      'restoreTabs',
      'historyEnabled',
      'rememberCookies',
      'tabAnimations',
      'sleepTabs',
    ])
      if (typeof values[key] === 'boolean') this.data[key] = values[key];
    if ([1, 5, 10, 30, 60].includes(values.sleepMinutes))
      this.data.sleepMinutes = values.sleepMinutes;
    if (['classic', 'pill', 'rail'].includes(values.design)) this.data.design = values.design;
    this.changed();
  }
  extensionless(value, enabled) {
    const site = origin(value);
    if (!site) return false;
    if (typeof enabled === 'boolean') {
      const sites = new Set(this.data.extensionlessSites);
      enabled ? sites.add(site) : sites.delete(site);
      this.data.extensionlessSites = [...sites].slice(-500);
      this.changed();
    }
    return this.data.extensionlessSites.includes(site);
  }
  zoom(value, factor) {
    const host = origin(value);
    if (!host) return 1;
    if (factor !== undefined) {
      if (!Number.isFinite(factor) || factor < 0.25 || factor > 3)
        throw Error('Yakınlaştırma %25–300 arasında olmalı.');
      this.data.zoom[host] = Math.round(factor * 100) / 100;
      this.changed();
    }
    const n = this.data.zoom[host];
    return Number.isFinite(n) && n >= 0.25 && n <= 3 ? n : 1;
  }
  info() {
    return {
      sleepTabs: this.data.sleepTabs,
      sleepMinutes: this.data.sleepMinutes,
      tabAnimations: this.data.tabAnimations,
      restoreTabs: this.data.restoreTabs,
      historyEnabled: this.data.historyEnabled,
      rememberCookies: this.data.rememberCookies,
      design: this.data.design,
      siteIcons: this.data.siteIcons,
      recent: this.recent(),
      historyCount: this.data.history.length,
      permissions: this.data.permissions,
      extensions: this.data.extensions.map(
        ({ key, name, version, enabled, error, id, permissions, popup }) => ({
          key,
          name,
          version,
          enabled,
          error,
          id,
          permissions,
          hasPopup: !!popup,
        }),
      ),
    };
  }
}
module.exports = { BrowserLibrary, url, origin };
