'use strict';
const { BrowserWindow } = require('electron'),
  fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto'),
  { pathToFileURL } = require('node:url');
const web = (value) => {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 16384;
  } catch {
    return false;
  }
};
function cleanSession(value) {
  if (!value || typeof value.id !== 'string' || !Array.isArray(value.tabs)) return null;
  const tabs = value.tabs
    .filter(
      (t) =>
        t && !t.private && (t.home || ['history', 'downloads'].includes(t.internal) || web(t.url)),
    )
    .slice(0, 256)
    .map((t) => ({
      url: web(t.url) ? t.url : '',
      title: String(t.title || 'Yeni sekme').slice(0, 200),
      home: !!t.home,
      internal: ['history', 'downloads'].includes(t.internal) ? t.internal : '',
      pinned: !!t.pinned,
      group: String(t.group || '').slice(0, 100),
    }));
  if (!tabs.length) return null;
  return {
    id: value.id.slice(0, 100),
    name:
      String(value.name || 'Oturum')
        .trim()
        .slice(0, 80) || 'Oturum',
    created: Number(value.created) || Date.now(),
    activeIndex: Math.max(0, Math.min(tabs.length - 1, Number(value.activeIndex) || 0)),
    tabs,
    groups: (Array.isArray(value.groups) ? value.groups : [])
      .filter((g) => g && !g.private && typeof g.id === 'string')
      .slice(0, 20)
      .map((g) => ({
        id: g.id.slice(0, 100),
        name: String(g.name || 'Grup').slice(0, 60),
        color: /^#[0-9a-f]{6}$/i.test(g.color) ? g.color : '#8ab4f8',
        collapsed: !!g.collapsed,
      })),
  };
}
exports.createBrowserTools = (ctx) => {
  const {
    tabs,
    getSaved,
    getWin,
    active,
    createTab,
    switchTab,
    save,
    update,
    rememberTabs,
    workspace,
    src,
  } = ctx;
  let panel = null,
    kind = '';
  const panelURL = pathToFileURL(path.join(src, 'tools-panel.html')).href;
  const saved = getSaved();
  saved.namedSessions = (Array.isArray(saved.namedSessions) ? saved.namedSessions : [])
    .map(cleanSession)
    .filter(Boolean)
    .slice(0, 30);
  const list = () => saved.namedSessions;
  function panelState() {
    return {
      kind,
      private: !!active()?.private,
      activeId: active()?.id,
      tabs: tabs.map((t) => ({
        id: t.id,
        title: t.title || 'Yeni sekme',
        url: ['history', 'downloads'].includes(t.internal) ? 'akis://' + t.internal : t.url,
        private: !!t.private,
        pinned: !!t.pinned,
        sleeping: !!t.sleeping,
        playing: !!t.media?.players.some((p) => p.playing),
        group: saved.groups.find((g) => g.id === t.group)?.name || '',
      })),
      sessions: list().map((s) => ({
        id: s.id,
        name: s.name,
        created: s.created,
        count: s.tabs.length,
      })),
    };
  }
  function send() {
    if (panel && !panel.isDestroyed()) panel.webContents.send('akis:state', panelState());
  }
  function close() {
    if (panel && !panel.isDestroyed()) panel.close();
    panel = null;
  }
  async function open(next) {
    if (!['tabs', 'sessions'].includes(next)) throw Error('Geçersiz menü.');
    close();
    kind = next;
    const parent = getWin(),
      box = parent.getContentBounds();
    const child = (panel = new BrowserWindow({
      parent,
      show: false,
      width: 450,
      height: 540,
      x: box.x + 20,
      y: box.y + 48,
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
      if (i.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });
    child.on('closed', () => {
      if (panel === child) panel = null;
    });
    child.on('blur', () => {
      if (!ctx.testing && !child.isDestroyed()) child.close();
    });
    await child.loadFile(path.join(src, 'tools-panel.html'));
    if (!child.isDestroyed()) {
      child.show();
      send();
    }
  }
  function saveSession(name) {
    const normal = tabs.filter((t) => !t.private);
    if (!normal.length) throw Error('Kaydedilecek normal sekme yok. Gizli sekmeler kaydedilmez.');
    if (list().length >= 30) throw Error('En fazla 30 oturum saklanabilir.');
    const item = cleanSession({
      id: crypto.randomUUID(),
      name,
      created: Date.now(),
      activeIndex: Math.max(0, normal.indexOf(active())),
      tabs: normal,
      groups: saved.groups,
    });
    list().unshift(item);
    save();
    update('Oturum kaydedildi; gizli sekmeler dahil edilmedi.');
    send();
    return item.id;
  }
  async function restoreSession(id) {
    const item = list().find((s) => s.id === id);
    if (!item) throw Error('Oturum bulunamadı.');
    if (tabs.length + item.tabs.length > 256)
      throw Error('Bu oturum için ' + item.tabs.length + ' boş sekme yeri gerekli (en fazla 256).');
    const used = item.groups.filter((g) => item.tabs.some((t) => t.group === g.id));
    if (saved.groups.length + used.length > 20)
      throw Error('Grup sınırı aşılacak; önce bazı grupları kaldır.');
    const mapped = new Map();
    for (const g of used) {
      const id = crypto.randomUUID();
      mapped.set(g.id, id);
      saved.groups.push({ ...g, id, private: false });
    }
    const ids = [];
    for (const t of item.tabs)
      ids.push(
        await createTab(t.url || undefined, {
          ...t,
          group: mapped.get(t.group) || '',
          private: false,
          lazy: true,
          background: true,
        }),
      );
    close();
    await switchTab(ids[item.activeIndex] || ids[0]);
    rememberTabs();
    save();
    update('Oturum açıldı.');
    return ids;
  }
  async function reader() {
    const tab = active();
    if (tab.internal === 'reader') {
      tab.internal = '';
      tab.reader = null;
      await switchTab(tab.id);
      update();
      return;
    }
    if (tab.home || tab.internal || !web(tab.url)) throw Error('Önce yazı içeren bir sayfa aç.');
    if (tab.sleeping) await workspace.wake(tab);
    const wc = tab.view.webContents,
      epoch = tab.epoch;
    const source = fs.readFileSync(path.join(src, 'vendor/Readability.js'), 'utf8');
    const article = await wc.executeJavaScriptInIsolatedWorld(947, [
      {
        code:
          '(()=>{' +
          source +
          '\nconst copy=document.cloneNode(true);const data=new Readability(copy,{maxElemsToParse:20000,charThreshold:150}).parse();if(!data||!data.textContent||data.textContent.trim().length<150)return null;return {title:data.title,byline:data.byline,content:data.content.slice(0,1500000),length:data.length,lang:data.lang};})()',
      },
    ]);
    if (!article) throw Error('Bu sayfada okuma moduna uygun bir yazı bulunamadı.');
    if (!tabs.includes(tab) || tab.epoch !== epoch || wc.isDestroyed())
      throw Error('Sayfa değişti; okuma modunu yeniden aç.');
    workspace.resetFind(tab);
    workspace.clearSplit();
    tab.reader = { ...article, url: tab.url, key: crypto.randomUUID() };
    tab.internal = 'reader';
    await switchTab(tab.id);
    update();
    return true;
  }
  async function command(name, data = {}) {
    switch (name) {
      case 'tabSearchOpen':
        return open('tabs');
      case 'sessionsOpen':
        return open('sessions');
      case 'toolsState':
        return panelState();
      case 'toolsClose':
        close();
        return;
      case 'toolsFocus':
        if (!tabs.some((t) => t.id === String(data.id))) throw Error('Sekme kapatılmış.');
        close();
        getWin().focus();
        return switchTab(String(data.id));
      case 'sessionSave':
        return saveSession(data.name);
      case 'sessionRestore':
        return restoreSession(data.id);
      case 'sessionRename': {
        const item = list().find((s) => s.id === data.id);
        if (!item) throw Error('Oturum bulunamadı.');
        item.name =
          String(data.name || 'Oturum')
            .trim()
            .slice(0, 80) || 'Oturum';
        save();
        send();
        return;
      }
      case 'sessionDelete':
        saved.namedSessions = list().filter((s) => s.id !== data.id);
        save();
        send();
        return;
      case 'readerToggle':
        return reader();
    }
  }
  const allowed = new Set([
    'toolsState',
    'toolsClose',
    'toolsFocus',
    'sessionSave',
    'sessionRestore',
    'sessionRename',
    'sessionDelete',
  ]);
  return {
    command,
    send,
    close,
    getPanel: () => panel,
    authorized: (event, name) =>
      !!panel &&
      !panel.isDestroyed() &&
      event.sender === panel.webContents &&
      event.senderFrame?.url === panelURL &&
      allowed.has(name),
  };
};
exports.cleanSession = cleanSession;
