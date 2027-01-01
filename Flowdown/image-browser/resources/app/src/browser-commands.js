'use strict';
const { http } = require('./media-capture');

function createLibraryCommands({
  saved,
  browserLibrary,
  browserCookieStore,
  browserPermissions,
  cookieStore,
  save,
  update,
  browsingData,
}) {
  return new Map(
    Object.entries({
      async bookmark(data, tab) {
        if (!tab.private && !tab.home && http(tab.url)) {
          const at = saved.bookmarks.findIndex((b) => b.url === tab.url);
          if (at >= 0) saved.bookmarks.splice(at, 1);
          else saved.bookmarks.push({ url: tab.url, title: tab.title || tab.url });
          save();
          update();
        }
      },
      async bookmarkDelete(data) {
        saved.bookmarks = saved.bookmarks.filter((b) => b.url !== data.url);
        save();
        update();
      },
      async bookmarkRename(data) {
        const b = saved.bookmarks.find((b) => b.url === data.url);
        if (b) b.title = String(data.title || b.url).slice(0, 200);
        save();
        update();
      },
      async browserHistory(data) {
        return {
          ...browserLibrary.history(data.search, data.offset || 0),
          historyCount: browserLibrary.data.history.length,
        };
      },
      async browserHistoryClear(data) {
        browserLibrary.data.history = [];
        save();
        update();
      },
      async browsingDataInfo() {
        return browsingData.info();
      },
      async browsingDataClear(data) {
        return browsingData.apply(data.selection, data.period, data.allTimeSiteData === true);
      },
      async browsingDataExit(data) {
        return browsingData.setExit(data.selection);
      },
      async browserHistoryDeleteMany(data) {
        const ids = new Set(Array.isArray(data.ids) ? data.ids.slice(0, 10000) : []);
        browserLibrary.data.history = browserLibrary.data.history.filter(
          (h) => !ids.has(h.id),
        );
        save();
        update();
      },
      async browserHistoryDelete(data) {
        browserLibrary.data.history = browserLibrary.data.history.filter(
          (h) => h.id !== data.id,
        );
        save();
        update();
      },
      async browserSettings(data) {
        browserLibrary.settings(data);
        await browserCookieStore.save();
        update();
      },
      async browserPermission(data, tab) {
        (tab.privacy?.permissions || browserPermissions).set(data.site, data.key, data.value);
        update();
      },
      async browserCookies(data, tab) {
        return cookieStore(tab).list(data.search);
      },
      async browserCookieRemove(data, tab) {
        await cookieStore(tab).remove(data.id);
        update();
      },
      async browserCookiesClear(data, tab) {
        await cookieStore(tab).clear(data.site);
        update();
      },
    }),
  );
}

function createExtensionCommands({
  win,
  getWin = () => win,
  browserSession,
  browserExtensions,
  update,
  BrowserWindow = require('electron').BrowserWindow,
  dialog = require('electron').dialog,
}) {
  return new Map(
    Object.entries({
      async extensionStorePrepare(data) {
        return browserExtensions.prepareStore(data.url);
      },
      async extensionPick(data, tab) {
        const pick = await dialog.showOpenDialog(getWin(tab), {
          title: 'Eklenti seç',
          properties: data.kind === 'folder' ? ['openDirectory'] : ['openFile'],
          ...(data.kind === 'folder'
            ? {}
            : { filters: [{ name: 'Eklenti paketi', extensions: ['zip', 'crx'] }] }),
        });
        return pick.canceled ? null : browserExtensions.prepare(pick.filePaths[0]);
      },
      async extensionConfirm(data) {
        return browserExtensions.confirm(data.key);
      },
      async extensionDiscard() {
        return browserExtensions.discard();
      },
      async extensionToggle(data) {
        await browserExtensions.toggle(data.key, !!data.enabled);
        update();
      },
      async extensionRemove(data) {
        await browserExtensions.remove(data.key);
        update();
      },
      async extensionOpen(data, tab) {
        const popup = browserExtensions.popup(data.key),
          child = new BrowserWindow({
            parent: getWin(tab),
            width: 460,
            height: 560,
            autoHideMenuBar: true,
            webPreferences: {
              session: browserSession,
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
            },
          });
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        child.webContents.on('will-navigate', (event, url) => {
          try {
            const next = new URL(url),
              allowed = new URL(popup);
            if (next.protocol !== allowed.protocol || next.hostname !== allowed.hostname)
              event.preventDefault();
          } catch {
            event.preventDefault();
          }
        });
        await child.loadURL(popup);
      },
    }),
  );
}

function createProtectionCommands({ adblock, command }) {
  const reload = (data, tab, contents) => {
    if (data.reload === true && !tab.home && !tab.internal) contents.reload();
    return adblock.info(tab);
  };
  return new Map(
    Object.entries({
      async adblockSet(data, tab, contents) {
        adblock.set(tab, data.scope, data.enabled);
        return reload(data, tab, contents);
      },
      async adblockConfigure(data, tab, contents) {
        adblock.configure(tab, data.scope, data.options);
        return reload(data, tab, contents);
      },
      async adblockFilters(data, tab) {
        return adblock.filters(tab, data.selection);
      },
      async adblockRefresh(_data, tab) {
        if (tab?.private) throw Error('Filtre güncellemesini normal oturumdan yap.');
        return adblock.refresh();
      },
      async adblockMenu(data, tab) {
        return command('toolbarPanel', { ...data, kind: 'shields' }, tab?.owner);
      },
    }),
  );
}

// A command has exactly one owner. A duplicate fails during startup, not on a user action.
function mergeCommands(...groups) {
  const routes = new Map();
  for (const group of groups)
    for (const [name, handler] of group) {
      if (routes.has(name)) throw Error('Duplicate browser command: ' + name);
      routes.set(name, handler);
    }
  return routes;
}
function delegateCommands(owner, names, method = 'command') {
  return new Map(names.map((name) => [name, (data) => owner[method](name, data)]));
}
module.exports = {
  createLibraryCommands,
  createExtensionCommands,
  createProtectionCommands,
  mergeCommands,
  delegateCommands,
};
