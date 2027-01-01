'use strict';
const { Menu } = require('electron');
const http = (url) => /^https?:\/\//i.test(url || '');
const emptyFind = () => ({
  open: false,
  query: '',
  matchCase: false,
  matches: 0,
  activeMatchOrdinal: 0,
  requestId: 0,
});
// This probe never exports field contents or media addresses.
function busyPage() {
  const media = Array.from(document.querySelectorAll('video,audio')).some(
    (e) => (!e.paused && !e.ended) || e === document.pictureInPictureElement,
  );
  const dirty = Array.from(document.querySelectorAll('input,textarea,select')).some((e) =>
    e.type === 'file'
      ? e.files?.length
      : e.type === 'checkbox' || e.type === 'radio'
        ? e.checked !== e.defaultChecked
        : e.tagName === 'SELECT'
          ? Array.from(e.options).some((o) => o.selected !== o.defaultSelected)
          : e.value !== e.defaultValue,
  );
  return !!(
    media ||
    dirty ||
    document.fullscreenElement ||
    document.querySelector('[contenteditable=true]:focus')
  );
}
exports.createWorkspace = (ctx) => {
  const { tabs, library, getWin, active, update, rememberTabs, save } = ctx;
  let splitIds = [],
    ratio = 0.5,
    timer,
    sweeping = false;
  const find = (t) => (t.findState ??= emptyFind());
  const shown = (t) => t.id === active()?.id || splitIds.includes(t.id);
  const run = (fn) => () =>
    Promise.resolve()
      .then(fn)
      .catch((e) => update(e.message));
  function changed() {
    rememberTabs();
    save();
    update();
  }
  function pin(ids, value) {
    const selected = tabs.filter((t) => ids.includes(t.id));
    if (!selected.length) throw Error('Sekme bulunamadı.');
    const enabled = typeof value === 'boolean' ? value : !selected.every((t) => t.pinned);
    for (const t of selected) {
      t.pinned = enabled;
      if (enabled) t.group = '';
    }
    tabs.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
    changed();
  }
  function clearSplit() {
    splitIds = [];
    ctx.relayout();
    update();
  }
  function setSplit(ids) {
    const pair = [...new Set(ids)].map((id) => tabs.find((t) => t.id === id));
    if (pair.length !== 2 || pair.some((t) => !t || t.home || t.internal || !http(t.url)))
      throw Error('Yan yana göstermek için iki açık web sayfası seç.');
    if (!!pair[0].private !== !!pair[1].private)
      throw Error('Gizli ve normal sekmeler ayrı görüntülenir.');
    splitIds = pair.map((t) => t.id);
    for (const t of pair) {
      t.lastActive = Date.now();
      void wake(t).catch((e) => update(e.message));
    }
    ctx.relayout();
    update();
  }
  function splitMenu() {
    const t = active(),
      others = tabs.filter(
        (other) =>
          other !== t &&
          !other.home &&
          !other.internal &&
          http(other.url) &&
          !!other.private === !!t?.private,
      );
    require('./browser-language').buildMenu(Menu, [
      ...(splitIds.length
        ? [
            { label: 'Bölünmüş görünümü kapat', click: clearSplit },
            {
              label: 'Sol ve sağ sayfayı değiştir',
              click: () => {
                splitIds.reverse();
                ctx.relayout();
                update();
              },
            },
            { type: 'separator' },
          ]
        : []),
      { label: 'Yan yana açılacak sekme', enabled: false },
      ...others.map((other) => ({
        label: (other.title || other.url).slice(0, 120),
        enabled: !t?.home && !t?.internal,
        click: run(() => setSplit([t.id, other.id])),
      })),
      { type: 'separator' },
      {
        label: 'Bu sayfanın kopyasıyla yan yana aç',
        enabled: !!t && !t.home && !t.internal,
        click: run(async () => {
          const id = await ctx.createTab(t.url, { private: t.private, background: true });
          setSplit([t.id, id]);
        }),
      },
    ]).popup({ window: getWin() });
  }
  function layout(box) {
    const top = (find(active() || {}).open ? 44 : 0) + (splitIds.length ? 34 : 0),
      body = { x: box.x, y: box.y + top, width: box.width, height: Math.max(0, box.height - top) };
    if (splitIds.length) {
      const width = Math.max(0, body.width - 8),
        left = Math.round(width * ratio);
      for (let i = 0; i < 2; i++) {
        const t = tabs.find((t) => t.id === splitIds[i]);
        if (t)
          t.view?.setBounds({
            x: body.x + (i ? left + 8 : 0),
            y: body.y,
            width: i ? width - left : left,
            height: body.height,
          });
      }
    } else active()?.view?.setBounds(body);
  }
  async function activate(t) {
    t.lastActive = Date.now();
    if (splitIds.length && !splitIds.includes(t.id)) splitIds = [];
    await wake(t);
    ctx.relayout();
  }
  function attach(t) {
    t.lastActive = Date.now();
    t.findState = emptyFind();
    const wc = t.view.webContents;
    wc.on('found-in-page', (_e, result) => {
      const f = find(t);
      if (!f.open || result.requestId !== f.requestId) return;
      f.matches = result.matches;
      f.activeMatchOrdinal = result.activeMatchOrdinal;
      update();
    });
    wc.on('media-started-playing', () => {
      t.lastMedia = Date.now();
    });
  }
  function onNavigate(t) {
    if (t.sleeping) return;
    t.formDirty = false;
    t.captureProtected = false;
    t.lastActive = Date.now();
    const f = find(t);
    f.matches = 0;
    f.activeMatchOrdinal = 0;
    f.requestId = 0;
  }
  function loaded(t) {
    if (t.sleeping) return;
    const f = find(t);
    if (f.open && f.query) search(t, { query: f.query, matchCase: f.matchCase });
  }
  function search(t, data) {
    const f = find(t),
      query = String(data.query ?? f.query).slice(0, 2000),
      matchCase = typeof data.matchCase === 'boolean' ? data.matchCase : f.matchCase,
      initial = query !== f.query || matchCase !== f.matchCase || !f.requestId;
    f.query = query;
    f.matchCase = matchCase;
    f.matches = 0;
    f.activeMatchOrdinal = 0;
    if (!query) {
      t.view.webContents.stopFindInPage('clearSelection');
      f.requestId = 0;
      update();
      return;
    }
    f.requestId = t.view.webContents.findInPage(query, {
      forward: data.forward !== false,
      findNext: initial,
      matchCase,
    });
    update();
  }
  async function findCommand(name, data = {}) {
    const t = active();
    if (!t || t.home || t.internal) {
      update('Sayfada aramak için önce bir web sayfası aç.');
      return;
    }
    if (name === 'findClose') {
      find(t).open = false;
      find(t).requestId = 0;
      t.view.webContents.stopFindInPage('clearSelection');
      ctx.relayout();
      update();
      if (data.focus !== false) t.view.webContents.focus();
      return;
    }
    await wake(t);
    find(t).open = true;
    ctx.relayout();
    update();
    if (name === 'findOpen' || (name === 'findStep' && !find(t).query && !data.query)) {
      if (find(t).query) search(t, {});
      getWin().webContents.focus();
      getWin().webContents.send('akis:find-focus');
    } else search(t, data);
  }
  function trackDownload(t, item) {
    t.activeDownloads = (t.activeDownloads || 0) + 1;
    item.once('done', () => {
      t.activeDownloads = Math.max(0, (t.activeDownloads || 0) - 1);
      t.lastActive = Date.now();
    });
  }
  function eligible(t) {
    const wc = t.view?.webContents;
    return (
      !!wc &&
      tabs.includes(t) &&
      !shown(t) &&
      !t.pinned &&
      !t.private &&
      !t.internal &&
      !t.pendingURL &&
      !t.sleeping &&
      !t.waking &&
      !t.keepAwake &&
      !t.formDirty &&
      !t.captureProtected &&
      !t.byteRecording &&
      !t.activeDownloads &&
      !t.analysisWorkers?.size &&
      !find(t).open &&
      !wc.isDestroyed() &&
      !wc.isLoading() &&
      !wc.isCurrentlyAudible() &&
      !wc.isBeingCaptured() &&
      http(t.url)
    );
  }
  async function protectedPage(t) {
    try {
      const wc = t.view.webContents,
        site = new URL(t.url).origin,
        rules = library.data.permissions[site] || {};
      if (rules.camera === 'allow' || rules.microphone === 'allow') return true;
      const checks = wc.mainFrame.framesInSubtree
        .slice(0, 60)
        .filter((f) => http(f.url) || http(f.origin))
        .map((frame) => frame.executeJavaScript('(' + busyPage.toString() + ')()'));
      if (wc.mainFrame.framesInSubtree.length > 60) return true;
      let timeout;
      try {
        return await Promise.race([
          Promise.all(checks).then((values) => values.some(Boolean)),
          new Promise((resolve) => {
            timeout = setTimeout(() => resolve(true), 1000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return true;
    }
  }
  async function sleepTab(t) {
    if (!eligible(t)) return false;
    const epoch = t.epoch,
      lastActive = t.lastActive;
    if (
      (await protectedPage(t)) ||
      epoch !== t.epoch ||
      lastActive !== t.lastActive ||
      !eligible(t)
    )
      return false;
    const wc = t.view.webContents,
      scroll = await wc.executeJavaScript('({x:scrollX,y:scrollY})').catch(() => ({ x: 0, y: 0 }));
    if (epoch !== t.epoch || lastActive !== t.lastActive || !eligible(t)) return false;
    t.sleepSnapshot = {
      entries: wc.navigationHistory.getAllEntries(),
      index: wc.navigationHistory.getActiveIndex(),
      url: t.url,
      title: t.title,
      favicon: t.favicon,
      home: t.home,
      scroll,
    };
    t.sleeping = true;
    t.epoch++;
    const captureEnabled = t.media.enabled;
    t.media = ctx.mediaState();
    t.media.enabled = captureEnabled;
    t.mediaScope = '';
    t.selected = '';
    ctx.clearHighlight();
    update();
    t.sleepTask = Promise.resolve()
      .then(() => ctx.releaseView(t))
      .catch((error) => {
        t.sleeping = false;
        throw error;
      })
      .finally(() => {
        t.sleepTask = null;
        update();
      });
    await t.sleepTask;
    return true;
  }
  async function wake(t) {
    if (t.waking) return t.waking;
    if (!t.sleeping) return;
    t.waking = (async () => {
      if (t.sleepTask) await t.sleepTask;
      if (!tabs.includes(t)) return;
      const snapshot = t.sleepSnapshot;
      t.sleeping = false;
      t.lastActive = Date.now();
      update();
      try {
        ctx.replaceView(t);
        const wc = t.view.webContents;
        if (snapshot.entries.length)
          await wc.navigationHistory.restore({ entries: snapshot.entries, index: snapshot.index });
        else {
          await ctx.prepareCapture?.(wc);
          await wc.loadURL(snapshot.url);
        }
        if (tabs.includes(t) && !wc.isDestroyed() && t.url === snapshot.url)
          await wc.executeJavaScript(
            'scrollTo(' +
              Number(snapshot.scroll.x || 0) +
              ',' +
              Number(snapshot.scroll.y || 0) +
              ')',
          );
      } catch (error) {
        if (tabs.includes(t)) {
          t.sleeping = true;
          ctx.releaseView(t);
          update('Uyuyan sayfa geri yüklenemedi; sekmeye tekrar tıklayarak deneyebilirsin.');
          throw error;
        }
      } finally {
        if (!t.sleeping) {
          if (tabs.includes(t) && snapshot.home) t.home = true;
          t.sleepSnapshot = null;
        }
        t.waking = null;
        update();
      }
    })();
    return t.waking;
  }
  async function sweep(now = Date.now()) {
    if (sweeping || !library.data.sleepTabs) return;
    sweeping = true;
    try {
      const live = tabs.filter((t) => t.view && !t.home && !t.internal && !t.sleeping).length;
      // Under tab pressure discard idle pages sooner; protected work is always excluded.
      const idle = Math.min(library.data.sleepMinutes * 60000, live >= 12 ? 60000 : Infinity);
      for (const t of [...tabs].sort((a, b) => (a.lastActive || 0) - (b.lastActive || 0)))
        if (now - (t.lastActive || now) >= idle)
          try {
            await sleepTab(t);
          } catch (e) {
            update(e.message);
          }
    } finally {
      sweeping = false;
    }
  }
  function info() {
    return {
      split: splitIds.map((id) => {
        const t = tabs.find((t) => t.id === id);
        return { id, title: t?.title || t?.url || 'Sekme' };
      }),
      ratio,
      find: { ...find(active() || {}) },
    };
  }
  async function command(name, data = {}) {
    switch (name) {
      case 'tabPin':
        return pin(Array.isArray(data.ids) ? data.ids : [data.id || active()?.id], data.pinned);
      case 'tabSleep': {
        const t = tabs.find((t) => t.id === data.id);
        if (!t || !(await sleepTab(t)))
          throw Error(
            'Bu sekme şu anda uyutulamaz. Etkin, sabitlenmiş, gizli veya devam eden işi olan sekmeler korunur.',
          );
        return true;
      }
      case 'tabKeepAwake': {
        const t = tabs.find((t) => t.id === data.id);
        if (t) {
          t.keepAwake = data.enabled === true;
          update();
        }
        return;
      }
      case 'splitSet':
        return setSplit(data.ids || []);
      case 'splitClose':
        return clearSplit();
      case 'splitMenu':
        return splitMenu();
      case 'splitSwap':
        splitIds.reverse();
        ctx.relayout();
        update();
        return;
      case 'splitRatio':
        if (Number.isFinite(data.ratio)) {
          ratio = Math.max(0.25, Math.min(0.75, data.ratio));
          ctx.relayout();
          update();
        }
        return;
      case 'findOpen':
      case 'findSearch':
      case 'findStep':
      case 'findClose':
        return findCommand(name, data);
    }
  }
  return {
    pin,
    info,
    command,
    attach,
    onFocus(t) {
      if (splitIds.includes(t.id) && active()?.id !== t.id)
        void ctx.switchTab(t.id).catch((e) => update(e.message));
    },
    activate,
    layout,
    shown,
    onNavigate,
    loaded,
    trackDownload,
    sweep,
    sleepTab,
    wake,
    eligible,
    clearSplit,
    resetFind: (t) => {
      t.findState = emptyFind();
      t.view?.webContents.stopFindInPage('clearSelection');
    },
    closed: (t) => {
      if (splitIds.includes(t.id)) {
        splitIds = [];
        ctx.relayout();
      }
    },
    protect: (t) => {
      t.keepAwake = true;
      update();
    },
    start: () => {
      timer = setInterval(() => void sweep(), 15000);
      timer.unref();
    },
    close: () => clearInterval(timer),
  };
};
