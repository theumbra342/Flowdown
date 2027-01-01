'use strict';
const { BrowserWindow, Menu, clipboard, screen } = require('electron'),
  crypto = require('node:crypto'),
  path = require('node:path'),
  { pathToFileURL } = require('node:url');
const { Playback } = require('./playback');
const { normalizeTabOrder } = require('./tab-order');
const COLORS = [
  '#bdc1c6',
  '#8ab4f8',
  '#f28b82',
  '#fdd663',
  '#81c995',
  '#f6aea9',
  '#c58af9',
  '#78d9ec',
  '#fcad70',
];
function cleanLink(value) {
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()])
    if (/^utm_/i.test(key) || /^(fbclid|gclid|dclid|msclkid|mc_cid|mc_eid)$/i.test(key))
      url.searchParams.delete(key);
  return url.href;
}
exports.createControls = (ctx) => {
  const {
    tabs,
    selectedTabs,
    getSaved,
    getWin,
    library,
    createTab,
    switchTab,
    closeTab,
    rememberTabs,
    save,
    update,
    command,
    src,
  } = ctx;
  let panel = null,
    panelKind = '',
    panelTabId = '',
    panelData = {},
    tabMenuItems = [],
    timer;
  const downloads = ctx.pendingLinkDownloads || new Map();
  const panelURL = pathToFileURL(path.join(src, 'toolbar-panel.html')).href;
  const groups = () => getSaved().groups.filter((group) => ctx.ownsGroup?.(group) !== false);
  const active = () => tabs.find((t) => t.id === ctx.payload().activeTabId);
  const changed = () => {
    normalizeTabOrder(tabs);
    rememberTabs();
    save();
    update();
    send();
  };
  const selected = (id) => {
    if (id && !selectedTabs.has(id)) {
      selectedTabs.clear();
      selectedTabs.add(id);
    }
    return tabs.filter((t) => selectedTabs.has(t.id)).map((t) => t.id);
  };
  function assign(ids, group) {
    const targetGroup = group ? groups().find((g) => g.id === group) : null;
    if (group !== '' && !targetGroup) throw Error('Grup bulunamadı.');
    const selectedIds = new Set(ids);
    const moving = tabs.filter((t) => selectedIds.has(t.id));
    if (group && moving.some((t) => !!t.private !== !!targetGroup.private))
      throw Error('Gizli ve normal sekmeler aynı grupta olamaz.');
    if (!moving.length) throw Error('Sekme bulunamadı.');
    if (group && moving.some((t) => t.pinned))
      throw Error('Gruba eklemek için önce sekmenin sabitlemesini kaldır.');
    const original = tabs.indexOf(moving[0]),
      rest = tabs.filter((t) => !selectedIds.has(t.id));
    let at = group
      ? rest.findLastIndex((t) => t.group === group) + 1
      : Math.min(original, rest.length);
    if (group && !at) at = Math.min(original, rest.length);
    moving.forEach((t) => (t.group = group));
    tabs.splice(0, tabs.length, ...rest.slice(0, at), ...moving, ...rest.slice(at));
    changed();
  }
  function newGroup(ids, name) {
    if (getSaved().groups.length >= 20) throw Error('En fazla 20 grup oluşturabilirsin.');
    const selectedIds = new Set(ids);
    const selected = tabs.filter((t) => selectedIds.has(t.id));
    if (!selected.length) throw Error('Önce bir sekme seç.');
    if (selected.some((t) => t.pinned))
      throw Error('Grup oluşturmak için önce sabitlemeyi kaldır.');
    if (selected.some((t) => !!t.private !== !!selected[0]?.private))
      throw Error('Gizli ve normal sekmeleri ayrı grupla.');
    const g = {
      private: !!selected[0]?.private,
      id: crypto.randomUUID(),
      name:
        String(name || 'Yeni grup')
          .trim()
          .slice(0, 60) || 'Yeni grup',
      color: COLORS[(getSaved().groups.length + 1) % COLORS.length],
      collapsed: false,
    };
    getSaved().groups.push(g);
    assign(ids, g.id);
    return g.id;
  }
  async function newGroupTab(group, url) {
    const g = groups().find((g) => g.id === group);
    if (!g) throw Error('Grup bulunamadı.');
    const id = await createTab(url, {
      group,
      private: !!g.private,
    });
    if (g.collapsed) {
      g.collapsed = false;
      changed();
    }
    return id;
  }
  function guard(fn) {
    return () =>
      Promise.resolve()
        .then(fn)
        .catch((e) => update(e.message));
  }
  function existing(ids) {
    return groups()
      .filter((g) => !!g.private === !!tabs.find((t) => ids.includes(t.id))?.private)
      .map((g) => ({ label: g.name, click: guard(() => assign(ids, g.id)) }));
  }
  function tabMenu(id) {
    const ids = selected(id),
      tab = tabs.find((t) => t.id === id);
    if (!tab) throw Error('Sekme bulunamadı.');
    const eligibleGroups = existing(ids);
    const groupItems = eligibleGroups.length ? [{ label: 'Gruba ekle', submenu: eligibleGroups }] : [];
    update();
    return [
      {
        label: ids.every((id) => tabs.find((t) => t.id === id)?.pinned)
          ? 'Sabitlemeyi kaldır'
          : 'Sekmeyi sabitle',
        click: guard(() => command('tabPin', { ids })),
      },
      {
        label: 'Sekmeyi uyanık tut',
        type: 'checkbox',
        checked: !!tab?.keepAwake,
        click: guard(() => command('tabKeepAwake', { id, enabled: !tab?.keepAwake })),
      },
      {
        label: 'Şimdi uyut',
        enabled:
          !!tab &&
          !tab.pinned &&
          !tab.private &&
          tab.id !== active()?.id &&
          !tab.home &&
          !tab.internal &&
          !tab.sleeping,
        click: guard(() => command('tabSleep', { id })),
      },
      {
        label: 'Yan yana göster',
        enabled: !!tab && !tab.home && !tab.internal,
        click: guard(async () => {
          await switchTab(id);
          return command('splitMenu');
        }),
      },
      {
        label: ids.length > 1 ? 'Seçili sekmeleri Sonra indir listesine ekle' : 'Sonra indir listesine ekle',
        enabled: tabs.some((item) => ids.includes(item.id) && !item.private && !item.home && !item.internal && !item.laterReview),
        click: guard(() => command('downloadLaterAddTabs', { ids })),
      },
      { type: 'separator' },
      { label: ids.length > 1 ? ids.length + ' sekme seçildi' : 'Sekme', enabled: false },
      {
        label: 'Yeni grup oluştur',
        click: guard(async () => {
          const group = newGroup(ids);
          await open('group', { group });
        }),
      },
      ...groupItems,
      {
        label: 'Gruptan çıkar',
        enabled: tabs.some((t) => ids.includes(t.id) && t.group),
        click: guard(() => assign(ids, '')),
      },
      { type: 'separator' },
      { label: 'Yeni sekme', click: guard(() => createTab()) },
      {
        label: 'Kapatılan sekmeyi yeniden aç',
        accelerator: 'Ctrl+Shift+T',
        click: guard(() => command('tabReopen')),
      },
      { type: 'separator' },
      {
        label: ids.length > 1 ? 'Seçilen sekmeleri kapat' : 'Sekmeyi kapat',
        click: guard(async () => {
          for (const id of ids) await command('tabClose', { id, force: true });
        }),
      },
    ];
  }
  function groupMenu(group) {
    if (!groups().some((g) => g.id === group)) throw Error('Grup bulunamadı.');
    return [
      { label: 'Grupta yeni sekme aç', action: 'tabNew', icon: 'tab', shortcut: 'Shift+Alt+C' },
      { label: 'Grubu yeni pencereye taşı', action: 'groupMoveWindow', icon: 'share' },
      { label: 'Grubu kapat', action: 'groupClose', icon: 'exit', shortcut: 'Shift+Alt+W' },
      { label: 'Grubu çöz', action: 'groupDelete', icon: 'split', divider: true },
      { label: 'Grubu sil', action: 'groupRemove', icon: 'trash' },
    ];
  }
  async function groupCommand(name, data) {
    switch (name) {
      case 'tabSelect': {
        if (!tabs.some((t) => t.id === data.id)) throw Error('Sekme bulunamadı.');
        if (selectedTabs.has(data.id)) selectedTabs.delete(data.id);
        else selectedTabs.add(data.id);
        update();
        return;
      }
      case 'tabMenu':
        return open('tab', data);
      case 'groupMenu':
        if (!groups().some((g) => g.id === data.group)) throw Error('Grup bulunamadı.');
        return open('group', data);
      case 'groupNew': {
        const group = newGroup(data.ids || (selectedTabs.size ? selected() : [active()?.id]), data.name);
        if (data.edit === true) await open('group', { group, x: data.x, y: data.y });
        return group;
      }
      case 'tabGroup':
        return assign(data.ids || [active().id], data.group);
      case 'groupDrop':
        return assign(data.ids || [], data.group);
      case 'groupSelect': {
        const tab = tabs.find((t) => t.group === data.group);
        if (tab) await switchTab(tab.id);
        return;
      }
      case 'groupRename': {
        const g = groups().find((g) => g.id === data.group);
        if (!g) throw Error('Grup bulunamadı.');
        if (typeof data.name === 'string')
          g.name = data.name.trim().slice(0, 60) || 'Yeni grup';
        if (COLORS.includes(data.color)) g.color = data.color;
        changed();
        return;
      }
      case 'groupCollapse': {
        const g = groups().find((g) => g.id === data.group);
        if (g) {
          g.collapsed = !g.collapsed;
          changed();
        }
        return;
      }
      case 'groupDelete':
        if (!groups().some((g) => g.id === data.group)) return;
        getSaved().groups = getSaved().groups.filter((g) => g.id !== data.group);
        tabs.filter((t) => t.group === data.group).forEach((t) => (t.group = ''));
        changed();
        return;
      case 'groupClose':
      case 'groupRemove': {
        if (!groups().some((g) => g.id === data.group)) return;
        const members = tabs.filter((t) => t.group === data.group);
        if (name === 'groupRemove') await groupCommand('groupDelete', data);
        for (const tab of members) await closeTab(tab.id);
        return;
      }
      case 'groupMoveWindow':
        return command('tabDetach', { group: data.group });
    }
  }
  function move(data) {
    const ids = data.ids || [data.id],
      moving = tabs.filter((t) => ids.includes(t.id)),
      target = tabs.find((t) => t.id === data.targetId);
    if (!moving.length || !target) throw Error('Sekme bulunamadı.');
    if (moving.some((t) => !!t.private !== !!target.private))
      throw Error('Gizli ve normal sekmeler ayrı kalır.');
    if (ids.includes(target.id)) return;
    if (moving.some((t) => !!t.pinned !== !!target.pinned))
      throw Error('Sabit sekmeler kendi alanında sıralanır.');
    const rest = tabs.filter((t) => !ids.includes(t.id));
    moving.forEach((t) => (t.group = target.group));
    const at = rest.indexOf(target) + (data.after ? 1 : 0);
    tabs.splice(0, tabs.length, ...rest.slice(0, at), ...moving, ...rest.slice(at));
    changed();
  }
  const playback = new Playback(tabs, () => {
    update();
    send();
  });
  function menuState(items, parent = []) {
    return items.map(({ label, enabled, type, checked, action, accelerator, submenu }, index) => {
      const path = [...parent, index];
      return { label, enabled, type, checked, action, accelerator, path, submenu: submenu && menuState(submenu, path) };
    });
  }
  function state() {
    const { zoom, downloadMode, adblock } = ctx.payload();
    const group = groups().find((g) => g.id === panelData.group);
    return {
      private: !!(panelKind === 'tab' ? tabs.find((t) => t.id === panelTabId) : active())?.private,
      kind: panelKind,
      tabMenuItems: panelKind === 'tab' ? menuState(tabMenuItems) : [],
      players: playback.items,
      extensions: library.info().extensions,
      group,
      groupActions: group ? groupMenu(group.id) : [],
      colors: COLORS,
      menu: {
        zoom,
        downloadMode,
        design: library.data.design,
        page: !!active() && !active().home && !active().internal,
      },
      adblock,
    };
  }
  function send() {
    if (panel && !panel.isDestroyed()) panel.webContents.send('akis:state', state());
  }
  function closePanel() {
    if (panel && !panel.isDestroyed()) panel.close();
    panel = null;
  }
  async function open(kind, data = {}) {
    if (!['media', 'extensions', 'group', 'browser', 'shields', 'tab'].includes(kind))
      throw Error('Geçersiz menü.');
    const items = kind === 'tab' ? tabMenu(data.id) : [];
    closePanel();
    panelKind = kind;
    tabMenuItems = items;
    panelTabId = kind === 'tab' ? data.id : active()?.id;
    panelData = data;
    const parent = getWin(),
      box = parent.getContentBounds(),
      width = kind === 'tab' ? 306 : kind === 'group' ? 285 : kind === 'browser' ? 350 : 410,
      area = screen.getDisplayMatching(box).workArea,
      height = Math.min(
        area.height - 32,
        kind === 'group'
          ? 292
          : kind === 'extensions'
            ? 420
            : kind === 'browser'
              ? 680
              : kind === 'shields'
                ? 680
                : kind === 'tab'
                  ? tabMenuItems.reduce((height, item) => height + (item.type === 'separator' ? 9 : 32), 14)
                  : 450,
      );
    const x = Math.max(
        area.x,
        Math.min(
          area.x + area.width - width,
          Math.round(box.x + (Number.isFinite(data.x) ? data.x : box.width - 20) -
            (['group', 'tab'].includes(kind) && Number.isFinite(data.x) ? 0 : width)),
        ),
      ),
      y = Math.max(
        area.y,
        Math.min(
          area.y + area.height - height,
          Math.round(box.y + (Number.isFinite(data.y) ? data.y : 94)),
        ),
      );
    const child = (panel = new BrowserWindow({
      parent,
      show: false,
      x,
      y,
      width,
      height,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      backgroundColor: '#292a2d',
      webPreferences: {
        preload: path.join(src, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    }));
    child.webContents.on('will-navigate', (e) => e.preventDefault());
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('before-input-event', (e, i) => {
      if (panelKind === 'group' && ctx.handleGroupShortcut?.(e, i, panelData.group)) {
        if (!i.isAutoRepeat && !child.isDestroyed()) child.close();
      } else if (panelKind === 'tab' && i.type === 'keyDown' &&
          i.key.toLowerCase() === 't' && i.control && i.shift && !i.alt && !i.meta) {
        e.preventDefault();
        if (!i.isAutoRepeat) {
          child.close();
          command('tabReopen').catch((error) => update(error.message));
        }
      } else if (i.key === 'Escape') {
        e.preventDefault();
        child.close();
      }
    });
    child.on('closed', () => {
      if (panel === child) panel = null;
    });
    child.on('blur', () => {
      if (!ctx.testing && !child.isDestroyed()) child.close();
    });
    await child.loadFile(path.join(src, 'toolbar-panel.html'));
    if (!child.isDestroyed()) {
      child.show();
      send();
    }
    if (kind === 'media') await playback.poll();
  }
  const allowed = new Set([
    'panelState',
    'panelClose',
    'managerOpen',
    'playbackAction',
    'playbackFocus',
    'extensionOpen',
    'extensionToggle',
    'groupRename',
    'groupDelete',
    'groupClose',
    'groupMoveWindow',
    'groupRemove',
    'tabNew',
    'panelAction',
    'tabMenuAction',
    'adblockSet',
    'adblockConfigure',
    'adblockRefresh',
    'adblockFilters',
  ]);
  function authorized(event, name) {
    return (
      typeof name === 'string' &&
      !!panel &&
      !panel.isDestroyed() &&
      event.sender === panel.webContents &&
      event.senderFrame?.url === panelURL &&
      (!name.startsWith('adblock') ||
        (panelKind === 'shields' && panelTabId === active()?.id)) &&
      (name !== 'tabMenuAction' || panelKind === 'tab') &&
      allowed.has(name)
    );
  }
  function linkTemplate(url, tab, title) {
    return [
      {
        label: 'Bağlantıyı yeni sekmede aç',
        click: guard(() => createTab(url, { background: true, private: tab.private })),
      },
      {
        label: 'Sonra indir',
        enabled: !tab.private,
        click: guard(() => command('downloadLaterAddLink', { tabId: tab.id, url, title })),
      },
      {
        label: 'Bağlantıyı grupta aç',
        submenu: [
          {
            label: 'Yeni grup oluştur',
            click: guard(async () => {
              const id = await createTab(url, { private: tab.private });
              const group = newGroup([id]);
              await open('group', { group });
            }),
          },
          ...groups()
            .filter((g) => !!g.private === !!tab.private)
            .map((g) => ({ label: g.name, click: guard(() => newGroupTab(g.id, url)) })),
        ],
      },
      ...(tab.group
        ? [
            {
              label: 'Bu grupta yeni sekmede aç',
              click: guard(() => newGroupTab(tab.group, url)),
            },
          ]
        : []),
      {
        label: 'Bağlantıyı gizli sekmede aç',
        click: guard(() => createTab(url, { private: true })),
      },
      { type: 'separator' },
      {
        label: 'Bağlantıyı farklı kaydet…',
        click: guard(() => {
          downloads.set(tab.view.webContents.id, { url, expires: Date.now() + 30000 });
          tab.view.webContents.downloadURL(url);
        }),
      },
      { label: 'Bağlantı adresini kopyala', click: () => clipboard.writeText(url) },
      { label: 'Temiz bağlantıyı kopyala', click: () => clipboard.writeText(cleanLink(url)) },
    ];
  }
  function acceptDownload(item, wc) {
    const pending = downloads.get(wc?.id);
    if (!pending || pending.expires < Date.now() || !item.getURLChain().includes(pending.url))
      return false;
    downloads.delete(wc.id);
    item.setSaveDialogOptions({ title: 'Bağlantıyı farklı kaydet' });
    item.on('done', (_e, result) =>
      update(
        result === 'completed'
          ? 'Dosya kaydedildi.'
          : result === 'cancelled'
            ? 'Dosya kaydı iptal edildi.'
            : 'Dosya kaydedilemedi.',
      ),
    );
    return true;
  }
  async function cmd(name, data) {
    switch (name) {
      case 'panelState':
        return state();
      case 'panelClose':
        closePanel();
        return;
      case 'tabMenuAction': {
        if (panelKind !== 'tab' || !panel || !Array.isArray(data.path) ||
            data.path.length < 1 || data.path.length > 2 || !data.path.every(Number.isInteger) ||
            !tabs.some((tab) => tab.id === panelTabId))
          throw Error('Sekme menüsü artık açık değil.');
        const [index, child] = data.path;
        const item = child === undefined ? tabMenuItems[index] : tabMenuItems[index]?.submenu?.[child];
        if (!item?.click || item.enabled === false) throw Error('Geçersiz sekme işlemi.');
        closePanel();
        return item.click();
      }
      case 'panelAction': {
        const actions = {
          new: 'tabNormal',
          private: 'tabPrivate',
          history: 'historyOpen',
          downloads: 'downloadsOpen',
          downloadLater: 'downloadLaterOpen',
          cookies: 'cookiesOpen',
          clearData: 'clearDataOpen',
          search: 'tabSearchOpen',
          sessions: 'sessionsOpen',
          reader: 'readerToggle',
          find: 'findOpen',
          split: 'splitMenu',
          reopen: 'tabReopen',
          reload: 'reload',
        };
        if (data.action === 'zoom') {
          if (!['in', 'out', 1].includes(data.value)) throw Error('Geçersiz yakınlaştırma.');
          await command('browserZoom', { value: data.value });
          send();
          return;
        }
        if (data.action === 'design') {
          if (!['classic', 'pill', 'rail'].includes(data.value))
            throw Error('Geçersiz sekme görünümü.');
          await command('browserSettings', { design: data.value });
          send();
          return;
        }
        if (data.action === 'extensions') return open('extensions');
        if (['settings', 'bookmarks'].includes(data.action))
          return cmd('managerOpen', { section: data.action });
        if (data.action === 'shields') return open('shields');
        if (data.action === 'fullscreen') {
          closePanel();
          getWin().setFullScreen(!getWin().isFullScreen());
          return;
        }
        if (data.action === 'copy') {
          if (!active()?.home && !active()?.internal) clipboard.writeText(active().url);
          closePanel();
          return;
        }
        if (data.action === 'print') {
          const tab = active();
          if (!tab || tab.home || tab.internal) throw Error('Önce bir web sayfası aç.');
          closePanel();
          tab.view.webContents.print({ silent: false }, () => {});
          return;
        }
        if (data.action === 'exit') {
          closePanel();
          getWin().close();
          return;
        }
        const name = Object.hasOwn(actions, data.action) ? actions[data.action] : '';
        if (!name) throw Error('Geçersiz menü işlemi.');
        closePanel();
        return command(name);
      }
      case 'toolbarPanel':
        if (panel && panelKind === data.kind) {
          closePanel();
          return;
        }
        return open(data.kind, data);
      case 'managerOpen':
        closePanel();
        getWin().focus();
        return getWin().webContents.executeJavaScript(
          'window.browserUI.open(' +
            JSON.stringify(
              ['extensions', 'bookmarks', 'settings'].includes(data.section)
                ? data.section
                : 'settings',
            ) +
            ')',
        );
      case 'playbackAction':
        return playback.action(data);
      case 'playbackFocus': {
        const item = playback.items.find((p) => p.key === data.key);
        if (!item) throw Error('Medya artık açık değil.');
        closePanel();
        getWin().focus();
        const tab = tabs.find((t) => t.id === item.tabId);
        if (tab) tab.home = false;
        return switchTab(item.tabId);
      }
      case 'recentDismiss':
        library.dismissRecent(data.url);
        return;
      case 'recentMenu':
        if (library.recent().some((h) => h.url === data.url))
          require('./browser-language').buildMenu(Menu, [
            { label: 'Yeni sekmede aç', click: guard(() => createTab(data.url)) },
            { type: 'separator' },
            {
              label: 'Açılış sayfasından kaldır',
              click: () => library.dismissRecent(data.url),
            },
          ]).popup({ window: getWin() });
        return;
      case 'bookmarkMenu':
        if (getSaved().bookmarks.some((b) => b.url === data.url))
          require('./browser-language').buildMenu(Menu, [
            { label: 'Yeni sekmede aç', click: guard(() => createTab(data.url)) },
            {
              label: 'Yer imlerinden kaldır',
              click: guard(() => command('bookmarkDelete', { url: data.url })),
            },
          ]).popup({ window: getWin() });
        return;
      case 'browserMenu':
        return open('browser', data);
    }
  }
  return {
    playback,
    groupCommand,
    move,
    position: (id, group) => assign([id], group),
    command: cmd,
    authorized,
    acceptDownload,
    linkTemplate,
    tabMenu,
    groupMenu,
    state,
    send,
    getPanel: () => panel,
    linkMenu: (url, tab, title) =>
      require('./browser-language').buildMenu(Menu, linkTemplate(url, tab, title)).popup({ window: getWin() }),
    start: () => {
      normalizeTabOrder(tabs);
      update();
      timer = setInterval(() => playback.poll(), 700);
      timer.unref();
    },
    close: () => {
      clearInterval(timer);
      closePanel();
    },
    newGroupTab,
  };
};
exports.cleanLink = cleanLink;
