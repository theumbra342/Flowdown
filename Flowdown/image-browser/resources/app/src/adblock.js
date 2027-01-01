'use strict';
const path = require('node:path');
const store = require('./filter-store'),
  settings = require('./adblock-settings');
const origin = settings.site,
  http = (value) => /^https?:\/\//.test(value || '');
const TYPES = {
  mainFrame: 'document',
  subFrame: 'subdocument',
  xhr: 'xmlhttprequest',
  cspReport: 'csp_report',
  webSocket: 'websocket',
};
class Adblock {
  constructor(library, folder, tabs, changed) {
    this.library = library;
    this.folder = path.join(folder, 'adblock');
    this.tabs = tabs;
    this.changed = changed;
    this.error = '';
    this.updating = false;
    this.timer = null;
    this.meta = { updated: '', selection: store.DEFAULT_SELECTION };
    try {
      let loaded;
      try {
        loaded = store.load(this.folder);
      } catch {
        loaded = store.load(path.join(__dirname, '../adblock-rust'), true);
      }
      Object.assign(this, loaded);
    } catch (error) {
      this.engine = this.popupEngine = null;
      this.error = 'Reklam engelleme motoru yüklenemedi: ' + error.message;
    }
  }
  preferences(tab) {
    return tab?.private ? tab.privacy.library.data : this.library?.data;
  }
  enabled(tab) {
    const prefs = this.preferences(tab);
    return (
      !!this.engine &&
      prefs?.adblockEnabled !== false &&
      !(prefs?.adblockExceptions || []).includes(origin(tab?.url))
    );
  }
  info(tab) {
    const prefs = this.preferences(tab);
    return {
      engine: 'Brave adblock-rust 0.13.3',
      enabled: this.enabled(tab),
      globalEnabled: prefs?.adblockEnabled !== false,
      site: origin(tab?.url),
      siteAllowed: (prefs?.adblockExceptions || []).includes(origin(tab?.url)),
      blocked: tab?.blockedAds || 0,
      blockedPopups: tab?.blockedPopups || 0,
      updating: this.updating,
      updated: this.meta.updated,
      error: this.error,
      settings: settings.effective(prefs, tab?.url),
      defaults: settings.clean(prefs?.adblockSettings, true),
      overridden: !!prefs?.adblockSites?.[origin(tab?.url)],
      lists: store.CATALOG.map(({ id, title, detail }) => ({
        id,
        title,
        detail,
        enabled: this.meta.selection.lists.includes(id),
      })),
      customRules: tab?.private ? '' : this.meta.selection.rules,
    };
  }
  broadcast(tab) {
    try {
      for (const frame of tab.view.webContents.mainFrame.framesInSubtree)
        try {
          frame.send('akis:adblock-changed');
        } catch {}
    } catch {}
  }
  note(tab, popup = false) {
    if (!tab) return;
    tab.blockedAds = (tab.blockedAds || 0) + 1;
    if (popup) tab.blockedPopups = (tab.blockedPopups || 0) + 1;
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = null;
        this.changed();
      }, 150);
  }
  popup(tab, url) {
    if (
      !this.enabled(tab) ||
      !http(url) ||
      !settings.effective(this.preferences(tab), tab.url).popups
    )
      return false;
    try {
      const blocked = this.popupEngine.check(url, tab.url, 'other');
      if (blocked) this.note(tab, true);
      return blocked;
    } catch (e) {
      this.error = 'Reklam filtresi uygulanamadı: ' + e.message;
      this.changed();
      return false;
    }
  }
  attach(ses) {
    ses.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (details, callback) => {
        let cancel = false;
        try {
          let frameURL = '';
          try {
            frameURL = details.frame?.url || '';
          } catch {}
          const source = http(details.initiatorOrigin)
            ? details.initiatorOrigin
            : http(frameURL)
              ? frameURL
              : http(details.referrer)
                ? details.referrer
                : '';
          const id = details.webContentsId ?? details.webContents?.id;
          const tab =
            this.tabs.find(
              (t) =>
                t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === id,
            ) ||
            this.tabs.find(
              (t) => t.session === ses && source && origin(t.url) === origin(source),
            );
          if (tab && details.resourceType !== 'mainFrame' && this.enabled(tab)) {
            const mode = settings.effective(this.preferences(tab), tab.url).mode;
            cancel =
              (mode !== 'standard' || this.engine.thirdParty(details.url, tab.url)) &&
              this.engine.check(
                details.url,
                source || tab.url,
                TYPES[details.resourceType] || details.resourceType,
                details.method || 'GET',
              );
            if (cancel) this.note(tab);
          }
        } catch (e) {
          this.error = 'Reklam filtresi uygulanamadı: ' + e.message;
          this.changed();
        }
        callback({ cancel });
      },
    );
  }
  style(tab, frameURL, data) {
    if (
      !this.enabled(tab) ||
      !http(frameURL) ||
      !settings.effective(this.preferences(tab), tab.url).cosmetic
    )
      return [];
    const clean = (items) =>
      (Array.isArray(items) ? items : [])
        .filter((x) => typeof x === 'string' && x.length < 256)
        .slice(0, 1500);
    try {
      const selectors = this.engine.cosmetic(frameURL, clean(data.classes), clean(data.ids));
      if (/(^|\.)youtube(?:-nocookie)?\.com$/.test(new URL(frameURL).hostname))
        selectors.push(
          'ytd-ad-slot-renderer',
          'ytd-player-legacy-desktop-watch-ads-renderer',
          'ytd-action-companion-ad-renderer',
          'ytd-display-ad-renderer',
          'ytd-promoted-sparkles-web-renderer',
          'ytd-in-feed-ad-layout-renderer',
          '#player-ads',
        );
      return selectors;
    } catch {
      return [];
    }
  }
  set(tab, scope, value) {
    if (typeof value !== 'boolean') throw Error('Geçersiz reklam engelleme ayarı.');
    const prefs = this.preferences(tab);
    if (scope === 'site') {
      const site = origin(tab.url);
      if (!site) throw Error('Önce bir site aç.');
      prefs.adblockExceptions = (prefs.adblockExceptions || []).filter((s) => s !== site);
      if (!value) prefs.adblockExceptions.push(site);
    } else if (scope === 'global') prefs.adblockEnabled = value;
    else throw Error('Geçersiz kapsam.');
    if (!tab.private) this.library.changed();
    for (const t of this.tabs) if (t.session === tab.session) this.broadcast(t);
    this.changed();
  }
  configure(tab, scope, patch) {
    const prefs = this.preferences(tab);
    if (!['site', 'global'].includes(scope)) throw Error('Geçersiz kapsam.');
    if (
      patch !== null &&
      (!patch ||
        typeof patch !== 'object' ||
        Array.isArray(patch) ||
        Object.keys(patch).some((key) => !['mode', 'cosmetic', 'popups'].includes(key)) ||
        Object.keys(patch).some((key) =>
          key === 'mode'
            ? !['standard', 'aggressive'].includes(patch[key])
            : typeof patch[key] !== 'boolean',
        ))
    )
      throw Error('Geçersiz filtreleme ayarı.');
    if (scope === 'site') {
      const site = origin(tab.url);
      if (!site) throw Error('Önce bir site aç.');
      const sites = settings.sites(prefs.adblockSites);
      if (patch === null) delete sites[site];
      else sites[site] = { ...sites[site], ...patch };
      prefs.adblockSites = settings.sites(sites);
    } else {
      if (patch === null) throw Error('Genel ayarlar sıfırlanamaz.');
      prefs.adblockSettings = { ...settings.clean(prefs.adblockSettings, true), ...patch };
    }
    if (!tab.private) this.library.changed();
    for (const t of this.tabs) if (t.session === tab.session) this.broadcast(t);
    this.changed();
  }
  async filters(tab, config) {
    if (tab.private)
      throw Error(
        'Filtre listelerini normal oturumdan yönet. Gizli tercihleri kaydetmiyoruz.',
      );
    return this.refresh(store.selection(config), false);
  }
  async refresh(config = this.meta.selection, force = true) {
    if (this.updating) throw Error('Filtreler zaten güncelleniyor.');
    this.updating = true;
    this.error = '';
    this.changed();
    try {
      Object.assign(this, await store.update(this.folder, config, { force }));
      for (const tab of this.tabs) this.broadcast(tab);
      return 'Filtreler uygulandı. Açık sayfayı yenileyebilirsin.';
    } catch (error) {
      this.error = error.message;
      throw error;
    } finally {
      this.updating = false;
      this.changed();
    }
  }
  startUpdates() {
    const check = () => {
      const updated = Date.parse(this.meta.updated);
      if (!this.updating && (!Number.isFinite(updated) || Date.now() - updated > 86400000))
        this.refresh().catch(() => {});
    };
    this.autoTimer = setInterval(check, 6 * 60 * 60 * 1000);
    this.autoTimer.unref();
    this.startTimer = setTimeout(check, 5000);
    this.startTimer.unref();
  }
  close() {
    clearTimeout(this.timer);
    clearTimeout(this.startTimer);
    clearInterval(this.autoTimer);
  }
}
module.exports = { Adblock };
