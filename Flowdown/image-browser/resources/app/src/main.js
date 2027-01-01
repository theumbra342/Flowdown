'use strict';
const {
  app,
  BrowserWindow,
  screen,
  WebContentsView,
  session,
  ipcMain,
  dialog,
  Menu,
  safeStorage,
} = require('electron');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-accelerated-video-decode');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { pathToFileURL } = require('node:url');
const capture = require('./media-capture'),
  { BrowserLibrary, origin } = require('./browser-library');
const root = path.resolve(__dirname, '../../../..');
const identity = require('./build-identity');
const imageCapture = require('./browser-image-capture');
const imageDownload = require('./browser-image-download');
const later = require('./download-later');
const { mergeCommands, delegateCommands } = require('./browser-commands');
const option = (name) =>
  process.argv.find((a) => a.startsWith('--' + name + '='))?.slice(name.length + 3);
const testing = identity.debug && process.argv.includes('--self-test');
const diagnostics = require('./capture-diagnostics').createDiagnostics();
const reportFailure = require('./browser-failure-report').createFailureReporter(
  path.join(root, 'Hata-Raporlari'),
  __dirname,
);
if (testing)
  process.on('uncaughtException', (error) => {
    console.error('UNCAUGHT', error?.stack || String(error));
    app.exit(1);
  });
else
  require('./capture-diagnostics').installFailureHandlers(
    process,
    diagnostics,
    (text) => console.error(text),
    (code) => app.exit(code),
    reportFailure,
  );
const stateDir = path.resolve(
  option('state-dir') || path.join(process.env.LOCALAPPDATA || os.homedir(), identity.stateFolder),
);
const browserLanguage = require('./browser-language');
browserLanguage.start(app, stateDir);
if (testing) {
  fs.mkdirSync(stateDir, { recursive: true });
  for (const key of ['log', 'error']) {
    const original = console[key].bind(console);
    console[key] = (...args) => {
      fs.appendFileSync(
        path.join(stateDir, 'test-run.log'),
        args.map(String).join(' ') + '\n',
      );
      original(...args);
    };
  }
}
app.setName(identity.appName);
fs.mkdirSync(stateDir, { recursive: true });
app.setPath('userData', path.join(stateDir, 'browser-profile'));
app.setPath('sessionData', app.getPath('userData'));
if (process.platform === 'win32') app.setAppUserModelId(identity.appId);
const lock = app.requestSingleInstanceLock();
let highlightedFrame = null;
let highlightedTab = null;
function clearMediaHighlight(onlyFrameId = null, tab = null) {
  if (tab && highlightedTab !== tab) return;
  const previous = highlightedFrame;
  try {
    if (onlyFrameId !== null && previous?.frameTreeNodeId !== onlyFrameId) return;
  } catch {}
  highlightedFrame = null;
  highlightedTab = null;
  try {
    if (previous && !previous.isDestroyed() && !previous.detached)
      previous.send('akis:media-highlight', { clear: true });
  } catch {}
}
let captureBridge;
let mediaTargeting;
let byteRecording;
let recordingSaveSequence = 0;
let commandRoutes = new Map();
let imageBatch;
const imageProgress = require('./folder-progress').create(stateDir, () => update());
let laterRevision = 0;
const isImageMode = () => true;
let adblock;
let downloads;
let browsingData;
let mainWindow,
  browserSession,
  browserLibrary,
  browserPermissions,
  browserCookieStore,
  browserExtensions,
  saved;
let tabSequence = 0,
  closing = false,
  restoring = true,
  saveTimer,
  updateTimer,
  librarySaveTimer;
let message = 'Bir adres yaz veya Google’da ara.',
  revision = 0;
const browserTabs = [];
const browserWindows = new Map();
const pendingLinkDownloads = new Map();
const tabsByContents = new Map();
const captureMode = require('./capture-policy').capturePolicy(process.argv, { testing });
const {
  scripts: cdpScriptHintsEnabled,
  evidence: mediaEvidenceEnabled,
  manifests: cdpManifestsEnabled,
  frames: cdpFramesEnabled,
  shadow: cdpShadowEnabled,
} = captureMode;
const cdpConnections = require('./cdp-connection').createConnectionManager({
  enabled:
    cdpShadowEnabled ||
    process.argv.includes('--cdp-lifecycle') ||
    (testing && process.argv.includes('--cdp-lifecycle-test')),
});
const cdpNetwork = require('./cdp-network-shadow').createNetworkShadow({
  enabled: cdpShadowEnabled,
  connections: cdpConnections,
  epoch: (wc) => tabsByContents.get(wc.id)?.epoch ?? 0,
  onSweep: (wc) => cdpFrames?.get(wc)?.sweepManifests(),
});
const stateFile = path.join(app.getPath('userData'), 'state.json'),
  uiURL = pathToFileURL(path.join(__dirname, 'index.html')).href;
const activeTab = (owner = mainWindow) => owner?.tabs.find((t) => t.id === owner.activeTabId);
const getWindow = (tab) => tab?.owner?.win ||
  browserWindows.get(BrowserWindow.getFocusedWindow()?.webContents.id)?.win || mainWindow?.win;
const contents = (t) =>
  t?.view && !t.view.webContents.isDestroyed() ? t.view.webContents : null;
const http = capture.http;
const { createFrameDocuments, evaluateFrame, nativeIdentity } = require('./frame-documents');
let cdpFrames;
const frameDocuments = createFrameDocuments({
  update,
  clearHighlight: clearMediaHighlight,
  clearTarget: (tab) => mediaTargeting?.clear(tab),
  onDocument: (wc) => cdpFrames?.get(wc)?.schedule(),
});
byteRecording = require('./browser-byte-recording').createByteRecording({
  stateDir,
  contents,
  ownsTab: (t) => browserTabs.includes(t),
  frameDocuments,
  workerRecorder: (tab) => cdpFrames?.get(contents(tab))?.recordWorker,
  targeting: () => mediaTargeting,
  update,
  run: (message, tab) => worker(message, tab),
  cancel: (tab) => workerPool.cancel(tab, 'capture-mux'),
  refresh: () => downloads?.refresh(),
  async pickOutput(title) {
    if (testing && process.argv.includes('--byte-mux-test')) {
      const folder = path.join(stateDir, 'files');
      await fs.promises.mkdir(folder, { recursive: true });
      return path.join(folder, 'record-' + ++recordingSaveSequence + '.mkv');
    }
    const name =
      String(title || 'Oynatma kaydı')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .slice(0, 100) + '.mkv';
    const result = await dialog.showSaveDialog(getWindow(), {
      title: 'Oynatma kaydını kaydet',
      defaultPath: path.join(
        downloads?.info(true).settings.folder || app.getPath('downloads'),
        name,
      ),
      filters: [{ name: 'Video', extensions: ['mkv', 'mp4'] }],
    });
    return result.canceled ? null : result.filePath;
  },
});
cdpFrames = require('./cdp-frame-registry').createFrameRegistries({
  enabled: cdpFramesEnabled,
  scriptHintsEnabled: cdpScriptHintsEnabled,
  manifestsEnabled: cdpManifestsEnabled,
  mediaEvidenceEnabled,
  connections: cdpConnections,
  onManifest(wc, manifest) {
    if (capture.observedManifest(tabsByContents.get(wc.id), manifest)) update();
  },
  onWorkerProof(wc) {
    const tab = tabsByContents.get(wc.id);
    if (!tab) return;
    capture.refreshWorkerBindings(tab.media, (...args) =>
      cdpFrames.get(wc)?.workerTransfer(...args),
    );
    mediaTargeting?.reconcile(tab);
    update();
  },
  nativeRecords: (wc) => frameDocuments.records(wc),
  nativeRecord: (wc, id) => frameDocuments.lookup(wc, id),
  epoch: (wc) => tabsByContents.get(wc.id)?.epoch ?? 0,
  onDetach: (wc) => frameDocuments.prune(wc),
  onUnavailable(wc) {
    const tab = tabsByContents.get(wc.id);
    if (!tab) return;
    for (const item of tab.media.items)
      if (item.documentProof) {
        delete item.documentProof;
        item.children = [];
        item.segments = [];
        item.templateMatchers = [];
        item.analysis = null;
        item.analysisCache = {};
      }
    diagnostics.record('capture-unavailable');
    update();
  },
});

const workerPool = require('./browser-worker-pool').createWorkerPool({
  root,
  stateDir,
  isClosing: () => closing,
  ownsTab: (tab) => browserTabs.includes(tab),
});
const { workers, stop: stopWorker } = workerPool;
// The gallery never starts a video worker or connects to the video queue.
const worker = async () => { throw Error('Bu tarayıcı yalnızca görselleri indirir.'); };
const captureTrace = require('./capture-trace').createCaptureTrace({
  update,
  inspect(tab) {
    const wc = contents(tab);
    const network = cdpNetwork.get(wc)?.snapshot();
    const frames = cdpFrames?.get(wc)?.snapshot();
    const counters = network?.counters || {};
    return {
      connection: cdpShadowEnabled ? cdpConnections.get(wc)?.snapshot().state : 'disabled',
      network: cdpShadowEnabled ? network?.state : 'disabled',
      frames: wc ? frameDocuments.records(wc).length : 0,
      workers: frames?.workers?.workers || 0,
      pending: network?.pending || 0,
      blocked: tab.blockedAds || 0,
      limited: ['global', 'capacity', 'throttled', 'requestLimit'].reduce(
        (sum, key) => sum + (counters[key] || 0),
        0,
      ),
    };
  },
  async pickOutput() {
    if (testing && process.argv.includes('--capture-trace-test'))
      return path.join(stateDir, 'capture-trace.json');
    const result = await dialog.showSaveDialog(getWindow(), {
      title: 'Medya tanı kaydını kaydet',
      defaultPath: path.join(app.getPath('downloads'), 'Akis-Medya-Tani.json'),
      filters: [{ name: 'Tanı raporu', extensions: ['json'] }],
    });
    return result.canceled ? null : result.filePath;
  },
  writeFile: (file, text) => fs.promises.writeFile(file, text, 'utf8'),
});
const { analyzeMedia, sendMedia, warmMedia, cancelTabAnalysis } =
  require('./browser-media-analysis').createMediaAnalysis({
    capture,
    activeTab,
    isActive: (tab) => activeTab(tab.owner) === tab,
    contents,
    ownsTab: (tab) => browserTabs.includes(tab),
    isClosing: () => closing,
    workerPool,
    update,
    getTargeting: () => mediaTargeting,
    sabrPage: (tab, item, withSession, validate) =>
      require('./sabr-page').readSabrPage(tab, item, withSession, {
        validate,
        lookup: (owner, frameId) => frameDocuments.lookup(contents(owner), frameId),
      }),
    chromiumPage: (tab, item, withSession, validate) =>
      require('./chromium-page').readChromiumPage(tab, item, withSession, {
        validate,
        lookup: (owner, frameId) => frameDocuments.lookup(contents(owner), frameId),
      }),
    observedManifest: (tab, url, frameId, withSession, item) => {
      const shown = capture.publicMedia(tab.media).find((i) => i.id === item.id);
      const player = tab.media.players.find(
        (p) => p.frameId === frameId && p.id === shown?.playerId,
      );
      const binding = tab.media.bindings.find(
        (b) =>
          b.frameId === frameId &&
          b.playerSrc === player?.src &&
          b.documentId === player?.documentId,
      );
      const claims = binding
        ? [
            ...(binding.workerClaims || []).map((c) => c.claim),
            ...(binding.handleClaim ? [binding.handleClaim] : []),
          ]
        : [];
      return cdpFrames.get(contents(tab))?.manifest(url, frameId, withSession, claims);
    },
  });
const mediaPolicy = require('./site-media-policy').createSiteMediaPolicy({
  tabs: () => browserTabs,
  libraryFor: (tab) => tab.privacy?.library || browserLibrary,
  capture,
  cancel: cancelTabAnalysis,
  clearTarget: (tab) => mediaTargeting?.clear(tab),
  update,
});
const stateWriter = require('./state-file').createStateFile(stateFile, {
  onError(error) {
    reportFailure(error, 'state-save');
    update('Tarayıcı tercihleri diske kaydedilemedi.');
  },
});
function save() {
  if (!saved) return;
  stateWriter.write(
    JSON.stringify({ ...saved, groups: saved.groups.filter((g) => !g.private) }),
  );
}
function captureNotice(tab, wc) {
  if (!cdpShadowEnabled || !wc) return '';
  const connection = cdpConnections.get(wc)?.snapshot();
  const frame = cdpFrames.get(wc)?.snapshot();
  const network = cdpNetwork.get(wc)?.snapshot();
  const counters = network?.counters || {};
  const limited =
    !connection ||
    frame?.counters.limited ||
    frame?.manifests.counters.limited ||
    counters.global ||
    counters.capacity ||
    counters.throttled ||
    network?.chainState.counters.limited;
  if (limited)
    return 'Ayrıntılı gözlem kaynak sınırına ulaştı; bazı istekler izlenememiş olabilir. Diğer sekmeleri kapatıp yeniden yakalayabilirsin.';
  if (connection.state !== 'attached')
    return 'Ayrıntılı gözlem kesildi. Sayfayı yeniden açabilir veya yt-dlp yöntemini kullanabilirsin.';
  return '';
}
function payload(owner = mainWindow) {
  const t = activeTab(owner),
    wc = contents(t),
    mediaTarget = mediaTargeting?.info(t) || null;
  return {
    debug: identity.debug,
    downloadMode: 'image',
    mediaTarget,
    recording: byteRecording.info(t),
    captureTrace: captureTrace.info(t),
    mediaPolicy: mediaPolicy.info(t),
    captureNotice: captureNotice(t, wc),
    analysisMethod: t?.analysisMethod || 'auto',
    version: '1.32',
    downloads: downloads?.info(t?.internal === 'downloads'),
    reader: t?.reader || null,
    workspace: owner.workspace?.info(),
    adblock: adblock?.info(t),
    storeExtension: require('./extension-package').storeId(t?.url),
    historySection: t?.historySection || 'history',
    cookieContext: t?.cookieContextId || '',
    cookieScope: t?.cookieContextId
      ? browserTabs.some((tab) => tab.id === t.cookieContextId)
        ? 'private'
        : 'closed'
      : 'normal',
    private: !!t?.private,
    browser: browserLibrary
      ? {
          ...browserLibrary.info(),
          ...(t?.private
            ? { recent: [], siteIcons: {}, permissions: t.privacy.library.data.permissions }
            : {}),
        }
      : undefined,
    groups: saved?.groups.filter((g) => owner.tabs.some((tab) => tab.group === g.id)) || [],
    bookmarks: t?.private ? [] : saved?.bookmarks || [],
    tabs: owner.tabs.map((t) => ({
      id: t.id,
      downloadMode: t.downloadMode,
      title: t.title,
      url: t.url,
      pinned: !!t.pinned,
      sleeping: !!t.sleeping,
      keepAwake: !!t.keepAwake,
      private: !!t.private,
      home: t.home,
      internal: t.internal || '',
      group: t.group,
      favicon: t.favicon || '',
      openedFrom: t.openedFrom || '',
      animateOpen: t.animateOpen === true,
      selected: owner.selectedTabs.has(t.id),
      loading: contents(t)?.isLoading() || false,
      loadCompleted: t.loadCompleted || 0,
    })),
    activeTabId: owner.activeTabId,
    imageSelection: t?.imageSelection ? {
      id: t.imageSelection.id,
      mode: t.imageSelection.mode,
      phase: t.imageSelection.phase,
      count: t.imageSelection.entries?.length || 0,
    } : null,
    imageCollectionCount: t?.imageCollection?.length || 0,
    imageRetryCount: t?.imageRetry?.entries.length || 0,
    imageDownloadActive: imageBatch?.owner === owner,
    folderProgress: t?.private ? null : imageProgress.current(),
    downloadLater: t?.private ? null : {
      count: saved?.downloadLater?.length || 0,
      revision: laterRevision,
      review: t?.laterReview ? saved.downloadLater.find((item) => item.id === t.laterReview.id)?.title || 'Sonra indir' : '',
      reviewing: !!owner.laterReviewBusy,
    },
    playback: owner.controls?.playback.items || [],
    audioPlaying: owner.controls?.playback.audible || false,
    home: t?.home ?? true,
    internal: t?.internal || '',
    url: ['history', 'downloads', 'download-later'].includes(t?.internal)
      ? 'akis://' + t.internal
      : t?.url || '',
    title: t?.title || '',
    loading: wc?.isLoading() || false,
    canGoBack: !!((t?.home && http(t.url)) || wc?.navigationHistory.canGoBack()),
    canGoForward: !!wc?.navigationHistory.canGoForward(),
    zoom: t && !t.home ? Math.round((wc?.getZoomFactor() || 1) * 100) : 100,
    media: t && !isImageMode(t) ? capture.publicMedia(t.media) : [],
    captureEnabled: false,
    mediaSelection: t?.selected || '',
    mediaScope: t?.mediaScope || '',
    message,
    revision,
  };
}
function update(text) {
  if (closing) return;
  if (text) message = text;
  revision++;
  if (!updateTimer)
    updateTimer = setTimeout(() => {
      updateTimer = null;
      for (const owner of browserWindows.values()) {
        if (owner.win.isDestroyed() || !owner.ready) continue;
        owner.win.webContents.send('akis:state', payload(owner));
        owner.tools?.send();
        owner.controls?.send();
      }
    }, 50);
}
function snapshotTabs() {
  const tabs = [...browserWindows.values()].filter((owner) => !owner.closing).flatMap((owner) => owner.tabs);
  browserLibrary.snapshot(tabs, mainWindow.activeTabId);
}
function rememberTabs() {
  if (restoring || closing) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    snapshotTabs();
    clearTimeout(librarySaveTimer);
    save();
  }, 150);
}
function layoutViews(owner) {
  owner.workspace.layout(owner.bounds);
}
function showBrowser(show, owner = mainWindow) {
  owner.visible = !!show;
  layoutViews(owner);
  for (const t of owner.tabs)
    t.view?.setVisible(
      owner.visible &&
        owner.workspace.shown(t) &&
        !t.sleeping &&
        !t.home &&
        !t.internal &&
        !owner.browserOverlay,
    );
}
function searchTarget(input) {
  const query = String(input || '')
    .trim()
    .slice(0, 2000);
  if (!query) throw Error('Aramak istediğin kelimeleri yaz.');
  return 'https://www.google.com/search?q=' + encodeURIComponent(query);
}
function target(input) {
  const value = String(input || '').trim();
  if (!value || value.length > 16384) throw Error('Bir adres veya arama yaz.');
  if (http(value)) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^localhost:\d+/i.test(value))
    throw Error('Yalnız HTTP ve HTTPS adresleri açılır.');
  if (
    !/\s/.test(value) &&
    /^(localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+)(:\d+)?([/?#]|$)/i.test(value)
  )
    return 'https://' + value;
  return 'https://www.google.com/search?q=' + encodeURIComponent(value);
}
async function navigate(input, tab = activeTab()) {
  const url = target(input);
  if (tab.sleeping) {
    await tab.owner.workspace.wake(tab);
  }
  if (!browserTabs.includes(tab)) return;
  if (!contents(tab)) attachTabView(tab);
  const owner = tab.owner;
  owner.workspace.onNavigate(tab);
  tab.internal = '';
  tab.pendingURL = null;
  tab.home = false;
  tab.url = url;
  rememberTabs();
  showBrowser(true, owner);
  if (tab.id === owner.activeTabId && !owner.browserOverlay) tab.view.webContents.focus();
  update();
  await prepareWorkerCapture(tab.view.webContents);
  if (contents(tab))
    await tab.view.webContents
      .loadURL(url)
      .catch((e) => update('Sayfa yüklenemedi: ' + e.message));
}
async function prepareWorkerCapture(wc) {
  if (
    !mediaEvidenceEnabled ||
    wc.isDestroyed() ||
    (wc.getURL() && wc.getURL() !== 'about:blank')
  )
    return;
  // Initialize a native document before CDP commands, then enroll targets before page scripts.
  wc.__akisCapturePreparation ||= (async () => {
    wc.__akisPrimedBlank = true;
    await wc.loadURL('about:blank');
    await cdpFrames.get(wc)?.prime();
  })().catch(() => {});
  await wc.__akisCapturePreparation;
}
async function switchTab(id) {
  clearMediaHighlight();
  const t = browserTabs.find((t) => t.id === id);
  if (!t) return;
  const owner = t.owner,
    { win, workspace } = owner,
    activation = ++owner.activationSequence;
  if (owner.activeTabId !== t.id) cancelImageSelection(activeTab(owner));
  owner.activeTabId = t.id;
  update();
  await workspace.activate(t);
  // A later click or a close may have overtaken a slow wake/navigation.
  if (activation !== owner.activationSequence || !owner.tabs.includes(t) || owner.activeTabId !== t.id ||
      win.isDestroyed())
    return;
  if (!t.home && !t.internal && !contents(t)) attachTabView(t);
  win.setTitleBarOverlay({
    color: t.private ? '#241a32' : '#202124',
    symbolColor: '#e8eaed',
    height: 44,
  });
  showBrowser(true, owner);
  if (!owner.browserOverlay) {
    if (t.home || t.internal) win.webContents.focus();
    else contents(t)?.focus();
  }
  if (t.pendingURL && !t.home && !t.internal) {
    const pending = t.pendingURL;
    t.pendingURL = null;
    prepareWorkerCapture(contents(t))
      .then(() => contents(t)?.loadURL(pending))
      .catch((e) => {
        if (browserTabs.includes(t) && !t.sleeping && contents(t)) update(e.message);
      });
  }
  rememberTabs();
  win.webContents.send('akis:browser');
  update();
}
async function siteIcon(tab, urls) {
  const url = urls.find((value) => http(value) && origin(value) === origin(tab.url)),
    epoch = tab.epoch;
  if (!url) return;
  try {
    const response = await tab.session.fetch(url, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim();
    if (
      !response.ok ||
      !/^image\/(png|jpeg|gif|webp|x-icon|vnd.microsoft.icon|svg\+xml)$/.test(mime)
    )
      return;
    const reader = response.body.getReader(),
      parts = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 131072) {
          await reader.cancel();
          return;
        }
        parts.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    if (epoch === tab.epoch && !!contents(tab)) {
      tab.favicon = 'data:' + mime + ';base64,' + Buffer.concat(parts).toString('base64');
      if (!tab.private) browserLibrary.favicon(tab.url, tab.favicon);
      update();
    }
  } catch {}
}
function groupName(id) {
  return saved.groups.find((g) => g.id === id)?.name || 'Grupsuz';
}
function linkMenu(url, tab, title) {
  if (http(url)) tab?.owner.controls.linkMenu(url, tab, title);
}
function handleGroupShortcut(event, input, owner, group = activeTab(owner)?.group) {
  if (!group || input.type !== 'keyDown' || !input.alt || !input.shift || input.control || input.meta)
    return false;
  const action = { c: 'tabNew', w: 'groupClose' }[input.key.toLowerCase()];
  if (!action) return false;
  event.preventDefault();
  if (!input.isAutoRepeat) command(action, { group }, owner).catch((e) => update(e.message));
  return true;
}
function keys(wc) {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const owner = browserWindows.get(wc.id) || tabsByContents.get(wc.id)?.owner;
    if (!owner || owner.closing || handleGroupShortcut(event, input, owner)) return;
    const { win, workspace, tabs, activeTabId } = owner,
      key = input.key.toLowerCase(),
      run = (name, data) => command(name, data, owner);
    let fn;
    if (key === 'f2' && !input.control && !input.alt && !input.meta && !input.shift)
      fn = () => !input.isAutoRepeat && run('imageSelect', { mode: 'manual' });
    else if (input.control && input.shift && key === 'n') fn = () => run('tabPrivate');
    else if (input.control && input.shift && key === 'a') fn = () => run('tabSearchOpen');
    else if (input.control && input.shift && key === 's') fn = () => run('sessionsOpen');
    else if (key === 'f9') fn = () => run('readerToggle');
    else if (input.control && input.shift && key === 't') fn = () => run('tabReopen');
    else if (input.control && key === 't') fn = () => run('tabNew');
    if (input.alt && key === 'arrowleft') fn = () => run('back');
    if (input.alt && key === 'arrowright') fn = () => run('forward');
    if (input.control && key === 'w') fn = () => closeTab(activeTabId);
    if (input.control && key === 'd') fn = () => run('bookmark');
    if (input.control && key === 'j') fn = () => run('imageCollectionOpen');
    if (input.control && key === 'h') fn = () => run('historyOpen');
    if (input.control && input.shift && key === 'delete') fn = () => run('clearDataOpen');
    if (input.control && key === 'f') fn = () => run('findOpen');
    if (key === 'f3') fn = () => run('findStep', { forward: !input.shift });
    if (key === 'escape' && workspace.info().find.open) fn = () => run('findClose');
    if (key === 'escape' && activeTab(owner)?.imageSelection?.phase === 'picking')
      fn = () => run('imageCancel');
    if (input.control && key === 'l')
      fn = () => {
        win.webContents.focus();
        return win.webContents.executeJavaScript(
          "document.getElementById('address').focus();document.getElementById('address').select()",
        );
      };
    if (input.control && key === 'tab')
      fn = () => {
        const i = tabs.findIndex((t) => t.id === activeTabId);
        const next = tabs[(i + (input.shift ? -1 : 1) + tabs.length) % tabs.length];
        return next && switchTab(next.id);
      };
    if (input.control && ['+', '=', '-', '0'].includes(key))
      fn = () => zoomPage(key === '0' ? 'reset' : key === '-' ? 'out' : 'in', activeTab(owner));
    if (
      !fn && key === 'escape' &&
      !workspace.info().find.open &&
      wc !== win.webContents &&
      wc.isLoading()
    )
      fn = () => wc.stop();
    if (key === 'f5' || (input.control && key === 'r')) fn = () => run('reload');
    if (fn) {
      event.preventDefault();
      Promise.resolve()
        .then(fn)
        .catch((e) => update(e.message));
    }
  });
}
async function createTab(url, options = {}, owner = mainWindow) {
  if (closing || owner.closing || owner.win.isDestroyed()) throw Error('Pencere kapanıyor.');
  if (browserTabs.length >= 256)
    throw Error(
      '256 sekme sınırına ulaşıldı. Sekme aramasından kullanılmayan sekmeleri kapat.',
    );
  const privateMode = options.private === true;
  const t = {
    owner,
    pinned: options.pinned === true,
    private: privateMode,
    id: String(++tabSequence),
    url: options.lazy ? url || '' : '',
    title: options.title || 'Yeni sekme',
    home: options.lazy ? !!options.home : true,
    internal: ['history', 'downloads', 'download-later'].includes(options.internal) ? options.internal : '',
    laterReview: options.laterReview ? { id: '' } : null,
    group:
      !options.pinned &&
      saved.groups.some((g) => g.id === options.group && !!g.private === privateMode && ownsGroup(owner, g))
        ? options.group
        : '',
    pendingURL: options.lazy ? url : null,
    epoch: 0,
    downloadMode: 'image',
    downloadModeEpoch: 0,
    media: capture.state({ evidenceEnabled: mediaEvidenceEnabled }),
    view: null,
    lastActive: Date.now(),
    openedFrom: options.openerId || owner.activeTabId,
    animateOpen: !restoring && !options.background && options.animate !== false,
  };
  if (privateMode) {
    t.privacy = require('./private-session').createPrivateTab(
      t,
      path.join(__dirname, 'page-preload.js'),
      () => t.owner.win,
      update,
    );
    t.privacy.library.data.adblockEnabled = browserLibrary.data.adblockEnabled;
    t.privacy.library.data.adblockExceptions = [
      ...(browserLibrary.data.adblockExceptions || []),
    ];
    t.privacy.library.data.adblockSettings = { ...browserLibrary.data.adblockSettings };
    t.privacy.library.data.adblockSites = structuredClone(browserLibrary.data.adblockSites);
    t.privacy.library.data.extensionlessSites = [...browserLibrary.data.extensionlessSites];
  }
  t.session = t.privacy?.session || browserSession;

  t.media.enabled = false;
  if (t.internal) {
    t.home = false;
    t.title = { downloads: 'İndirmeler', history: 'Geçmiş', 'download-later': 'Sonra indir' }[t.internal];
    t.url = '';
  }
  browserTabs.push(t);
  owner.tabs.push(t);
  if (t.group) owner.controls.position(t.id, t.group);
  if (!options.background) {
    owner.selectedTabs.clear();
    owner.selectedTabs.add(t.id);
  }
  owner.tabs.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  update();
  try {
    if (!options.background) await switchTab(t.id);
    if (url && !options.lazy) await navigate(url, t);
  } catch (error) {
    if (browserTabs.includes(t)) {
      removeTab(t);
      releaseTabView(t);
      if (t.private) {
        captureBridge.release(t.session);
        await t.privacy.clear();
      }
      if (owner.activeTabId === t.id && owner.tabs.length) await switchTab(owner.tabs.at(-1).id);
      update();
    }
    throw error;
  }
  rememberTabs();
  return t.id;
}
function attachTabView(t) {
  if (contents(t)) return;
  t.media.enabled = false;
  t.view = new WebContentsView({
    webPreferences: {
      session: t.session,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      nodeIntegrationInSubFrames: true,
      additionalArguments: mediaEvidenceEnabled ? ['--akis-media-evidence'] : [],
    },
  });
  t.owner.win.contentView.addChildView(t.view);
  t.view.setVisible(false);
  const wc = t.view.webContents;
  tabsByContents.set(wc.id, t);
  frameDocuments.bind(t, wc);

  installTabInteractions(t, wc);
  installTabNavigation(t, wc);
  installTabContent(t, wc);
}

function installTabInteractions(t, wc) {
  keys(wc);
  t.owner.workspace.attach(t);
  wc.on('focus', () => t.owner.workspace.onFocus(t));
  wc.setZoomMode('manual');
  wc.on('zoom-changed', (_event, direction) => {
    zoomWheel(t, direction);
  });
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (http(url) && !adblock.popup(t, url))
      createTab(url, {
        group: t.group,
        private: t.private,
        background: disposition === 'background-tab',
        animate: disposition !== 'background-tab',
        openerId: t.id,
      }, t.owner).catch((e) => update(e.message));
    return { action: 'deny' };
  });
  wc.on('context-menu', (_event, params) => {
    if (http(params.linkURL)) linkMenu(params.linkURL, t, params.linkText);
    else
      require('./browser-language').buildMenu(Menu, [
        {
          label: 'Geri',
          enabled: wc.navigationHistory.canGoBack(),
          click: () => wc.navigationHistory.goBack(),
        },
        { label: 'Yenile', click: () => wc.reload() },
      ]).popup({ window: t.owner.win });
  });
}

function resetPageCapture(tab, wc, { sameDocument = false } = {}) {
  void byteRecording.abort(tab, 'Sayfa değişti; geçici kayıt temizlendi.');
  clearTimeout(tab.warmTimer);
  tab.warmTimer = null;
  tab.warmAttempted = new Set();
  tab.reader = null;
  tab.media = capture.state({ evidenceEnabled: mediaEvidenceEnabled });
  tab.media.enabled = false;
  captureTrace.bind(tab);
  require('./capture-trace').emit(tab.media, 'navigation');
  tab.epoch++;
  cdpNetwork.reset(wc);
  cdpFrames.get(wc)?.reset({ sameDocument });
}

function installTabNavigation(t, wc) {
  wc.on('will-navigate', (event, url) => {
    if (!http(url)) event.preventDefault();
  });
  wc.on('will-redirect', (event, url) => {
    if (!http(url)) event.preventDefault();
  });
  wc.on('did-start-navigation', (_event, url, inPlace, isMainFrame, processId, routingId) => {
    if (isMainFrame) cancelImageSelection(t);
    if (!inPlace) cdpFrames.get(wc)?.navigatingNative(processId, routingId);
    frameDocuments.navigating(wc, inPlace, isMainFrame, processId, routingId);
    if (isMainFrame && !inPlace && http(url)) {
      t.owner.workspace.onNavigate(t);
      cancelTabAnalysis(t).catch(() => {});
      if (t.internal === 'reader') t.internal = '';
      resetPageCapture(t, wc);
      t.blockedAds = 0;
      t.blockedPopups = 0;
      t.favicon = '';
      t.selected = '';
      t.mediaScope = '';
      if (testing) console.log('NAV', t.id, t.epoch);
      update();
    }
  });
  const navigated = (url, inPage = false) => {
    if (t.sleeping || !http(url)) return;
    if (t.url !== url) cancelImageSelection(t);
    if (wc.__akisPrimedBlank) {
      const history = wc.navigationHistory;
      if (history.getActiveIndex() > 0 && history.getEntryAtIndex(0)?.url === 'about:blank')
        history.removeEntryAtIndex(0);
      wc.__akisPrimedBlank = false;
    }
    if (!inPage) (t.privacy?.permissions || browserPermissions).forget(wc);
    if (inPage && url.split('#')[0] !== t.url.split('#')[0]) {
      resetPageCapture(t, wc, { sameDocument: true });
      for (const doc of t.mediaDocuments?.values() || []) doc.epoch = t.epoch;
      t.selected = '';
      t.mediaScope = '';
      clearMediaHighlight();
    }
    t.url = url;
    t.home = false;
    t.media.enabled = false;
    t.pendingURL = null;
    wc.setZoomFactor((t.privacy?.library || browserLibrary).zoom(url));
    if (!t.private) browserLibrary.record(url, wc.getTitle());
    rememberTabs();
    update();
  };
  wc.on('did-navigate', (_event, url) => navigated(url));
  wc.on('did-navigate-in-page', (_event, url, main) => {
    if (main) navigated(url, true);
  });
}

function installTabContent(t, wc) {
  wc.on('page-favicon-updated', (_event, urls) => {
    if (!t.sleeping) siteIcon(t, urls);
  });
  wc.on('page-title-updated', (_event, title) => {
    if (t.sleeping) return;
    t.title = title || 'Yeni sekme';
    if (!t.private) browserLibrary.title(t.url, t.title);
    rememberTabs();
    update();
  });
  wc.on('dom-ready', () => {
    if (!t.closing && !t.sleeping && contents(t) === wc)
      Promise.resolve()
        .then(() => wc.executeJavaScript(probe))
        .catch(() => {});
  });
  wc.on('did-frame-finish-load', (_event, _main, processId, routingId) => {
    if (t.closing || contents(t) !== wc) return;
    try {
      const frame = wc.mainFrame.framesInSubtree.find((f) => {
        const id = nativeIdentity(wc, f);
        return id?.processId === processId && id.routingId === routingId;
      });
      frame?.send('akis:document-refresh');
    } catch {}
  });
  wc.on('frame-created', (_event, { frame }) => {
    frame.on('dom-ready', () => {
      if (t.closing || t.sleeping || contents(t) !== wc || !nativeIdentity(wc, frame)) return;
      if (http(frame.url) || http(frame.origin)) evaluateFrame(frame, probe).catch(() => {});
    });
  });
  wc.on('did-finish-load', () => {
    if (t.sleeping) return;
    if (!t.loadFailed && !t.home && !t.internal) t.loadCompleted = (t.loadCompleted || 0) + 1;
    t.owner.workspace.loaded(t);
    t.title = wc.getTitle() || t.url;
    rememberTabs();
    scanFrames(t);
    update();
  });
  wc.on('did-start-loading', () => {
    t.loadFailed = false;
    update();
  });
  wc.on('did-stop-loading', () => update());
  wc.on('did-fail-load', (_e, code, description, _url, main) => {
    if (main && code !== -3) {
      t.loadFailed = true;
      update('Sayfa yüklenemedi: ' + description);
    }
  });
}

function releaseTabView(t) {
  cancelImageSelection(t);
  captureTrace.released(t);
  const previous = t.view;
  t.view = null;
  if (!previous) return;
  const wc = previous.webContents;
  captureBridge?.forget(t.session, wc.id);
  cdpFrames.release(wc);
  frameDocuments.release(wc);
  cdpNetwork.release(wc);
  cdpConnections.release(wc);
  diagnostics.record('view-released', { views: cdpConnections.snapshot().connections });
  tabsByContents.delete(wc.id);
  (t.privacy?.permissions || browserPermissions).forget(wc);
  t.owner.win.contentView.removeChildView(previous);
  if (wc.isDestroyed()) return Promise.resolve();
  const closed = new Promise((resolve) => wc.once('destroyed', resolve));
  wc.close({ waitForBeforeUnload: false });
  return closed;
}
function removeTab(t) {
  browserTabs.splice(browserTabs.indexOf(t), 1);
  t.owner.tabs.splice(t.owner.tabs.indexOf(t), 1);
  t.owner.selectedTabs.delete(t.id);
}
function replaceTabView(t) {
  releaseTabView(t);
  if (browserTabs.includes(t)) attachTabView(t);
}
function closeTab(id, options = {}) {
  const t = browserTabs.find((t) => t.id === id);
  if (!t || t.closing) return t?.closeTask;
  if (t.pinned && !options.force) {
    update(
      'Sabit sekmeyi kapatmak için önce sabitlemeyi kaldır veya sağ tık menüsünü kullan.',
    );
    return;
  }
  t.closing = true;
  t.closeTask = finishCloseTab(t);
  return t.closeTask;
}
async function finishCloseTab(t) {
  const { id } = t;
  captureTrace.closed(t);
  await byteRecording.abort(t, 'Sekme kapatıldı; geçici kayıt temizlendi.');
  mediaTargeting?.closed(t);
  const owner = t.owner, index = owner.tabs.indexOf(t), { closedTabs } = owner;
  if (!t.private && !t.laterReview)
    closedTabs.push({
      url: t.url,
      title: t.title,
      private: false,
      pinned: !!t.pinned,
      home: t.home,
      internal: t.internal,
      group: t.group,
    });
  if (closedTabs.length > 20) closedTabs.shift();
  removeTab(t);
  t.epoch++;
  owner.workspace.closed(t);
  releaseTabView(t);
  // Select the replacement synchronously, before cleanup awaits can overlap another close.
  if (id === owner.activeTabId && !owner.closing) {
    if (owner.tabs.length) {
      const next = owner.tabs[Math.min(index, owner.tabs.length - 1)];
      void switchTab(next.id).catch((e) => update(e.message));
    } else if (!closing) await createTab(undefined, { private: false, animate: false }, owner);
  }
  update();
  await cancelTabAnalysis(t);
  if (t.private) {
    captureBridge.release(t.session);
    await t.privacy.clear();
    saved.groups = saved.groups.filter(
      (g) => !g.private || browserTabs.some((tab) => tab.group === g.id),
    );
  }
  rememberTabs();
  update();
}
function zoomWheel(tab, direction) {
  if (
    tab.id === tab.owner.activeTabId &&
    ['in', 'out'].includes(direction) &&
    (tab.lastWheelDirection !== direction || Date.now() - (tab.lastWheel || 0) > 80)
  ) {
    tab.lastWheel = Date.now();
    tab.lastWheelDirection = direction;
    zoomPage(direction, tab);
  }
}
function zoomPage(value, t) {
  if (!t || t.home || t.internal) return;
  const wc = t.view.webContents,
    current = wc.getZoomFactor(),
    factor =
      value === 'reset'
        ? 1
        : typeof value === 'number'
          ? value
          : Math.max(
              0.25,
              Math.min(3, Math.round((current + (value === 'out' ? -0.1 : 0.1)) * 100) / 100),
            );
  (t.privacy?.library || browserLibrary).zoom(t.url, factor);
  for (const tab of browserTabs)
    if (tab.session === t.session && origin(tab.url) === origin(t.url))
      contents(tab)?.setZoomFactor(factor);
  update();
}
const probe = require('./media-preloads').MEDIA_PRELOADS
  .map((name) => fs.readFileSync(path.join(__dirname, name), 'utf8'))
  .join('\n');
async function scanFrames(t) {
  if (t.scanning || t.sleeping || t.home || t.internal || !t.media.enabled || !contents(t))
    return;
  t.scanning = true;
  const epoch = t.epoch;
  const modeEpoch = t.downloadModeEpoch;
  frameDocuments.prune(t.view.webContents);
  try {
    for (const frame of t.view.webContents.mainFrame.framesInSubtree.slice(0, 30)) {
      const documentId = t.mediaDocuments?.get(frame.frameTreeNodeId)?.id;
      if (!http(frame.url) && !http(frame.origin)) continue;
      try {
        await evaluateFrame(frame, probe);
        const data = await evaluateFrame(
          frame,
          "(()=>({entries:performance.getEntriesByType('resource').slice(-400).map(e=>({url:e.name,observedAt:performance.timeOrigin+e.startTime,statusCode:e.responseStatus||200,source:'history'})),fallback:true}))()",
        );
        if (epoch !== t.epoch || modeEpoch !== t.downloadModeEpoch) return;
        if (!frameDocuments.valid(t, t.view.webContents, frame, documentId)) continue;
        capture.observed(t.media, data, frame.frameTreeNodeId, documentId);
        // The isolated preload owns stable player identities, including shadow DOM players.
      } catch {}
    }
    update();
  } catch {
    // Navigation can dispose mainFrame while its child list is being read; retry next scan.
  } finally {
    t.scanning = false;
  }
}

function cookieStore(tab) {
  if (tab?.internal === 'history' && tab.cookieContextId) {
    const owner = browserTabs.find((t) => t.id === tab.cookieContextId && t.private);
    if (!owner) throw Error('Gizli sekme kapatıldı; çerezleri temizlendi.');
    return owner.privacy.cookies;
  }
  return tab?.privacy?.cookies || browserCookieStore;
}
function cancelImageSelection(tab) {
  const pick = tab?.imageSelection;
  if (!pick) return;
  tab.imageSelection = null;
  if (pick.phase === 'picking') imageCapture.cancel(pick.wc, pick.id);
  update();
}
function currentImageSelection(tab, pick) {
  return !closing && isImageMode(tab) && !tab.closing && !tab.home && !tab.internal &&
    tab.imageSelection === pick && activeTab(tab.owner) === tab &&
    contents(tab) === pick.wc && pick.wc.getURL() === pick.pageURL;
}
async function startImageSelection(tab, wc, mode) {
  if (!['manual', 'area'].includes(mode)) throw Error('Geçersiz görsel seçme yöntemi.');
  if (tab?.private) throw Error('Gizli sekmelerde görsel yakalama kapalı.');
  const pageURL = wc?.getURL();
  if (!tab || tab.home || tab.internal || tab.owner.browserOverlay ||
      !imageCapture.imageURL(pageURL) || wc.isLoadingMainFrame())
    throw Error('Görsel seçmek için yüklenmiş bir web sayfası aç.');
  const existing = tab.imageSelection;
  cancelImageSelection(tab);
  if (existing?.mode === mode) return;
  if (activeTab(tab.owner) !== tab || contents(tab) !== wc || wc.getURL() !== pageURL) return;
  const pick = { id: crypto.randomUUID(), mode, phase: 'picking', wc, pageURL };
  tab.imageSelection = pick;
  wc.focus();
  update(mode === 'area' ? 'Görseller için bir alan çiz.' : 'İndireceğin görsellere tıkla.');
  void imageCapture.selectImages(wc, mode, pick.id).then(async (selection) => {
    if (!currentImageSelection(tab, pick)) return;
    if (!selection?.items.length) return cancelImageSelection(tab);
    const referer = imageCapture.imageURL(pageURL), userAgent = wc.getUserAgent();
    const asEntry = ({ url, label, thumbnail }) => ({ id: crypto.randomUUID(), url, label, thumbnail, referer, userAgent });
    if (selection.action === 'collect') {
      const collection = tab.imageCollection || [];
      if (collection.length + selection.items.length > imageCapture.MAX_IMAGES) {
        cancelImageSelection(tab);
        return update(`Koleksiyon en fazla ${imageCapture.MAX_IMAGES} görsel alır.`);
      }
      await imageCapture.collectionThumbnails(wc, selection);
      if (!currentImageSelection(tab, pick)) return;
      cancelImageSelection(tab);
      for (const item of selection.items) collection.push(asEntry(item));
      tab.imageCollection = collection;
      return update(`Koleksiyonda ${collection.length} görsel var. Başka bir sayfaya geçip seçime devam edebilirsin.`);
    }
    pick.phase = 'folder';
    pick.entries = selection.items.map(asEntry);
    update();
  }).catch(() => {
    if (!currentImageSelection(tab, pick)) return;
    cancelImageSelection(tab);
    update('Görsel seçimi açılamadı. Sayfayı yenileyip tekrar dene.');
  });
}
function openImageReview(tab, wc, mode, entries) {
  if (!isImageMode(tab) || tab.private || !entries?.length ||
      tab.home || tab.internal || !imageCapture.imageURL(wc?.getURL())) return;
  cancelImageSelection(tab);
  tab.imageSelection = {
    id: crypto.randomUUID(), mode, phase: 'folder', wc, pageURL: wc.getURL(), entries,
  };
  update();
}
function requireImageReview(tab, id) {
  const pick = tab?.imageSelection;
  if (!pick || pick.phase !== 'folder' || pick.id !== id || !currentImageSelection(tab, pick))
    throw Error('Görsel seçimi değişti. Görselleri yeniden seç.');
  return pick;
}
function imageReview(tab, id) {
  const pick = requireImageReview(tab, id);
  return {
    folder: pick.mode === 'retry' ? path.basename(tab.imageRetry.directory) : '',
    entries: pick.entries.map(({ id, url, label, thumbnail, reason, order }) => ({
      id, title: imageDownload.imageTitle(url), label, thumbnail, reason, order,
    })),
  };
}
function orderedImageEntries(pick, ids) {
  if (pick.mode !== 'collection' || ids === undefined) return pick.entries;
  if (!Array.isArray(ids) || !ids.length || ids.length > pick.entries.length || new Set(ids).size !== ids.length)
    throw Error('En az bir görsel bırak ve sıralamayı yeniden dene.');
  const available = new Map(pick.entries.map((entry) => [entry.id, entry]));
  const entries = ids.map((id) => available.get(id));
  if (entries.includes(undefined)) throw Error('Koleksiyon değişti. Yeniden açıp tekrar dene.');
  return entries;
}
async function startImageDownload(tab, data) {
  const pick = requireImageReview(tab, data.id);
  const entries = orderedImageEntries(pick, data.entries);
  const retry = pick.mode === 'retry' ? tab.imageRetry : null;
  if (imageBatch) throw Error('Önceki görsel indirmesi sürüyor.');
  const job = { owner: tab.owner, controller: new AbortController() };
  const openDirectory = async () => {
    if (!retry) return imageDownload.createFolder(app.getPath('downloads'), data.name);
    await imageDownload.lockRetryFolder(retry.directory, retry.identity);
    return retry.directory;
  };
  job.task = openDirectory();
  imageBatch = job;
  let directory, identity;
  try {
    directory = await job.task;
    identity = retry?.identity || await imageDownload.folderIdentity(directory);
    if (job.controller.signal.aborted || !currentImageSelection(tab, pick))
      throw Error('Görsel indirmesi iptal edildi veya seçim değişti.');
  } catch (error) {
    if (directory) await imageDownload.releaseFolder(directory, !retry);
    imageBatch = null;
    update();
    throw error;
  }
  const initial = retry?.progress || { saved: 0, duplicates: 0, failed: 0, total: entries.length };
  const reportProgress = imageProgress.begin(directory, initial);
  reportProgress({ saved: 0, duplicates: 0, failed: 0 });
  const options = {
    onProgress: reportProgress,
    session: tab.session,
    signal: job.controller.signal,
    seen: retry ? retry.seen : pick.mode === 'collection' ? new Set() : null,
  };
  if (pick.mode === 'collection') tab.imageCollection = null;
  cancelImageSelection(tab);
  update(`${entries.length} görsel indiriliyor…`);
  job.task = imageDownload.downloadImages(entries, directory, options).then(
    async ({ saved, duplicates, failed, remaining }) => {
      const stopped = options.signal.aborted;
      const retryEntries = retry ? remaining : failed;
      await imageDownload.releaseFolder(directory, !retry && stopped && !saved && !retryEntries.length);
      const progress = reportProgress({ saved, duplicates, failed: failed.length }, stopped ? 'stopped' : 'finished');
      if (retryEntries.length) tab.imageRetry = { directory, identity, seen: options.seen, entries: retryEntries, progress };
      else if (retry) tab.imageRetry = null;
      const folder = 'AkışGörsel / ' + path.basename(directory);
      const skipped = duplicates ? ` · ${duplicates} yinelenen atlandı` : '';
      const errors = failed.length ? ` · ${failed.length} başarısız. ${failed[0].reason}` : '';
      return stopped ? `Görsel indirmesi durduruldu. ${saved} görsel kaydedildi.`
        : `${saved} görsel kaydedildi · ${folder}${skipped}${errors}`;
    },
    async () => {
      reportProgress(null, 'error');
      await imageDownload.releaseFolder(directory);
      return 'Görseller kaydedilemedi.';
    },
  ).then((message) => {
    imageBatch = null;
    update(message);
  });
}
function addDownloadLater(pages) {
  const { added, duplicate, full } = later.add(saved.downloadLater, pages);
  if (added) {
    laterRevision++;
    save();
  }
  const result = added ? `${added} bağlantı Sonra indir listesine eklendi.`
    : duplicate ? 'Bağlantı zaten Sonra indir listesinde.' : 'Listeye eklenebilecek bir sayfa bulunamadı.';
  update(full ? result + ' Liste sınırına ulaşıldı.' : result);
  return added;
}
function removeDownloadLater(id) {
  const index = saved.downloadLater.findIndex((item) => item.id === id);
  if (index < 0) return;
  saved.downloadLater.splice(index, 1);
  laterRevision++;
  save();
  update('Bağlantı Sonra indir listesinden çıkarıldı.');
}
async function openDownloadLater(owner) {
  const existing = owner.tabs.find((tab) => tab.internal === 'download-later' && !tab.closing);
  if (!existing) return createTab(undefined, { internal: 'download-later' }, owner);
  owner.selectedTabs.clear();
  owner.selectedTabs.add(existing.id);
  await switchTab(existing.id);
  return existing.id;
}
async function reviewDownloadLater(owner, item) {
  if (owner.laterReviewBusy) return;
  if (!item) {
    await openDownloadLater(owner);
    update('İncelenecek başka bağlantı yok.');
    return;
  }
  owner.laterReviewBusy = true;
  update();
  try {
    let tab = owner.tabs.find((tab) => tab.laterReview && !tab.closing);
    if (!tab) {
      const id = await createTab(undefined, { background: true, animate: false, laterReview: true }, owner);
      tab = owner.tabs.find((tab) => tab.id === id);
    }
    if (!tab || tab.closing || !saved.downloadLater.includes(item)) return;
    tab.laterReview.id = item.id;
    owner.selectedTabs.clear();
    owner.selectedTabs.add(tab.id);
    await switchTab(tab.id);
    if (activeTab(owner) === tab && !tab.closing)
      void navigate(item.url, tab).catch((error) => update(error.message));
  } finally {
    owner.laterReviewBusy = false;
    update();
  }
}
async function command(name, data = {}, owner = mainWindow) {
  if (!owner || owner.closing || owner.win.isDestroyed()) throw Error('Pencere kapanıyor.');
  if (!identity.debug && typeof name === 'string' && (name.startsWith('captureTrace') || name === 'downloadsReports'))
    throw Error('Tanı araçları yalnız DEBUG sürümünde kullanılabilir.');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Geçersiz komut.');
  const t = activeTab(owner);
  if (typeof name === 'string' && (/^(?:media|capture|download)/.test(name) || name === 'sendPage'))
    throw Error('Video indirmek için Flowdown tarayıcısını aç.');
  const { win, workspace, controls, tools, tabs, selectedTabs, closedTabs } = owner,
    wc = contents(t);
  const handler = owner.routes.get(name) || commandRoutes.get(name);
  if (name === 'readerToggle') cancelImageSelection(t);
  if (handler) return handler(data, t, wc);
  switch (name) {
    case 'downloadLaterOpen':
      return openDownloadLater(owner);
    case 'downloadLaterAddLink': {
      const source = tabs.find((tab) => tab.id === data.tabId && !tab.closing);
      if (!source || source.private || source.home || source.internal) return;
      return addDownloadLater([{ url: data.url, title: data.title }]);
    }
    case 'downloadLaterAddTabs': {
      const ids = Array.isArray(data.ids) ? new Set(data.ids.slice(0, 256)) : selectedTabs;
      return addDownloadLater(tabs.filter((tab) => ids.has(tab.id) && !tab.closing && !tab.laterReview));
    }
    case 'downloadLaterList':
    case 'downloadLaterRemove':
    case 'downloadLaterReview': {
      if (t?.internal !== 'download-later') throw Error('Önce Sonra indir listesini aç.');
      if (name === 'downloadLaterList') return saved.downloadLater.slice();
      if (name === 'downloadLaterRemove') return removeDownloadLater(data.id);
      const item = data.id ? saved.downloadLater.find((entry) => entry.id === data.id) : saved.downloadLater[0];
      return reviewDownloadLater(owner, item);
    }
    case 'downloadLaterNext': {
      if (!t?.laterReview || owner.laterReviewBusy) return;
      const index = saved.downloadLater.findIndex((item) => item.id === t.laterReview.id);
      const next = saved.downloadLater[index + 1];
      if (data.remove === true) removeDownloadLater(t.laterReview.id);
      return reviewDownloadLater(owner, next);
    }
    case 'imageSelect':
      return startImageSelection(t, wc, data.mode);
    case 'imageCancel':
      if (data.id === undefined || t?.imageSelection?.id === data.id) cancelImageSelection(t);
      return;
    case 'imageDownload':
      return startImageDownload(t, data);
    case 'imageReview':
      return imageReview(t, data.id);
    case 'imageCollectionOpen':
      return openImageReview(t, wc, 'collection', t?.imageCollection);
    case 'imageRetryOpen':
      return openImageReview(t, wc, 'retry', t?.imageRetry?.entries);
    case 'imageCollectionClear':
      if (t?.imageSelection?.mode === 'collection' && t.imageSelection.id === data.id) {
        t.imageCollection = null;
        cancelImageSelection(t);
        update('Görsel koleksiyonu temizlendi.');
      }
      return;
    case 'imageDownloadStop':
      if (!t?.private && imageBatch?.owner === owner) imageBatch.controller.abort();
      return;
    case 'clearDataOpen':
      await command('historyOpen', {}, owner);
      await win.webContents.executeJavaScript('window.clearDataUI.open()');
      return;
    case 'downloadsOpen': {
      if (owner.browserOverlay) await win.webContents.executeJavaScript('window.browserUI.close()');
      let tab = tabs.find((t) => t.internal === 'downloads');
      if (!tab) {
        const id = await createTab(undefined, { internal: 'downloads', private: false }, owner);
        tab = tabs.find((t) => t.id === id);
      }
      await switchTab(tab.id);
      downloads.refresh().catch((e) => update(e.message));
      return tab.id;
    }
    case 'state':
      return payload(owner);
    case 'navigate':
      if (/^akis:\/\/(?:downloads|download-later)\/?$/i.test(String(data.input).trim())) throw Error('Videolar için Flowdown tarayıcısını aç.');
      if (/^akis:\/\/history\/?$/i.test(String(data.input).trim()))
        return command('historyOpen', {}, owner);
      return navigate(data.input, t);
    case 'homeSearch':
      return navigate(searchTarget(data.query), t);
    case 'cookiesOpen':
    case 'historyOpen': {
      const section = name === 'cookiesOpen' ? 'cookies' : 'history',
        cookieContextId = section === 'cookies' && t?.private ? t.id : '';
      if (owner.browserOverlay) await win.webContents.executeJavaScript('window.browserUI.close()');
      let history = tabs.find((tab) => tab.internal === 'history');
      if (!history) {
        const id = await createTab(undefined, {
          internal: 'history',
          title: 'Geçmiş',
          private: false,
        }, owner);
        history = tabs.find((tab) => tab.id === id);
      }
      history.historySection = section;
      history.cookieContextId = cookieContextId;
      await switchTab(history.id);
      update();
      return history.id;
    }
    case 'historySection':
      if (t.internal !== 'history' || !['history', 'cookies'].includes(data.section))
        throw Error('Geçersiz geçmiş bölümü.');
      t.historySection = data.section;
      if (data.section === 'history') t.cookieContextId = '';
      update();
      return;
    case 'openURLTab':
      return createTab(data.url, {
        background: data.background === true,
        private: t?.private,
      }, owner);
    case 'tabPrivate':
      return createTab(undefined, { private: true }, owner);
    case 'tabNormal':
      return createTab(undefined, { private: false }, owner);
    case 'tabNew':
      return data.group
        ? controls.newGroupTab(data.group)
        : createTab(undefined, { group: t?.private ? '' : t?.group, private: false }, owner);
    case 'tabSwitch':
      if (!tabs.some((tab) => tab.id === String(data.id))) return;
      selectedTabs.clear();
      selectedTabs.add(String(data.id));
      await switchTab(String(data.id));
      if (data.focusTabs === true) win.webContents.focus();
      return;
    case 'tabClose':
      if (!tabs.some((tab) => tab.id === String(data.id))) return;
      return closeTab(String(data.id), { force: data.force === true });
    case 'tabOverview':
      return tools.command('tabSearchOpen');
    case 'tabMove':
      return controls.move(data);
    case 'tabDetach':
      return detachTabs(owner, data);
    case 'stopLoading':
      if (t) t.loadFailed = true;
      wc?.stop();
      update();
      return;
    case 'tabReopen': {
      const old = closedTabs.pop();
      if (old)
        return createTab(old.home || old.internal ? undefined : old.url, {
          group: old.group,
          internal: old.internal,
          pinned: old.pinned,
        }, owner);
      return;
    }
    case 'home':
      cancelImageSelection(t);
      t.reader = null;
      workspace?.resetFind(t);
      workspace?.clearSplit();
      clearMediaHighlight();
      if (t.private) {
        await cancelTabAnalysis(t);
        if (wc) {
          await wc.loadURL('about:blank');
          wc.navigationHistory.clear();
        }
        await t.privacy.clear();
        t.url = '';
        t.title = 'Yeni sekme';
        t.media = capture.state({ evidenceEnabled: mediaEvidenceEnabled });
        t.media.enabled = false;
        t.epoch++;
        cdpNetwork.reset(wc);
        cdpFrames.get(wc)?.reset();
      }
      t.internal = '';
      t.home = true;
      t.pendingURL = null;
      rememberTabs();
      showBrowser(false, owner);
      update('Bir adres yaz veya Google’da ara.');
      return;
    case 'back':
      if (t.home && http(t.url)) {
        t.home = false;
        await switchTab(t.id);
      } else if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      return;
    case 'forward':
      if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
      return;
    case 'reload':
      if (!t.home) wc.reload();
      return;
    case 'visible':
      showBrowser(data.visible, owner);
      return;
    case 'bounds':
      if ([data.x, data.y, data.width, data.height].every(Number.isFinite)) {
        const size = win.getContentBounds();
        owner.bounds = {
          x: Math.max(0, Math.min(size.width, Math.round(data.x))),
          y: Math.max(0, Math.min(size.height, Math.round(data.y))),
          width: Math.max(0, Math.min(size.width, Math.round(data.width))),
          height: Math.max(0, Math.min(size.height, Math.round(data.height))),
        };
        layoutViews(owner);
      }
      return;
    case 'browserOverlay':
      owner.browserOverlay = !!data.open;
      showBrowser(owner.visible, owner);
      return;
    case 'browserZoom':
      return zoomPage(data.value, t);
    default:
      throw Error('Bilinmeyen tarayıcı komutu.');
  }
}
function pageMessage(event, report) {
  return { ok: false };
}
function installCapture(captureSession = browserSession) {
  captureBridge.attach(captureSession);
}
function restartCapture(wc) {
  if (!cdpShadowEnabled || !wc || wc.isCrashed()) throw Error('Önce sayfayı yeniden yükle.');
  if (wc.isDevToolsOpened()) throw Error('Önce geliştirici araçlarını kapat.');
  cdpFrames.release(wc);
  cdpNetwork.release(wc);
  cdpConnections.release(wc);

  diagnostics.record('capture-unavailable');
  update();
}
function resumeCapture(tab) {
  const wc = contents(tab);
  if (!wc) return;

  for (const frame of wc.mainFrame.framesInSubtree.slice(0, 30)) {
    try {
      const document = tab.mediaDocuments?.get(frame.frameTreeNodeId);
      if (document && frameDocuments.valid(tab, wc, frame, document.id))
        frame.send('akis:page-state', { op: 'media-updated' });
    } catch {}
  }
}
async function shutdown() {
  if (closing) return;
  closing = true;
  imageBatch?.controller.abort();
  await imageBatch?.task.catch(() => {});
  captureTrace.discard();
  await byteRecording.close();
  cdpFrames.close();
  frameDocuments.close();
  cdpNetwork.close();
  cdpConnections.close();
  mediaTargeting?.close();
  for (const owner of browserWindows.values()) stopWindow(owner);
  adblock?.close();
  downloads?.close();
  clearTimeout(saveTimer);
  clearTimeout(librarySaveTimer);
  clearTimeout(updateTimer);
  snapshotTabs();
  save();
  for (const t of browserTabs)
    for (const controller of t.manifestRequests || [])
      controller.abort(Error('Tarayıcı kapanıyor.'));
  for (const child of workers) if (child.kind !== 'downloads-clear-history') stopWorker(child);
  try {
    await browsingData?.onExit();
  } catch (error) {
    console.error('Çıkış temizliği tamamlanamadı: ' + error.message);
  }
  for (const tab of browserTabs)
    if (tab.private) {
      releaseTabView(tab);
      await cancelTabAnalysis(tab);
      captureBridge.release(tab.session);
      await tab.privacy.clear();
    }
  captureBridge.release(browserSession);
  await browserCookieStore.close();
  await browserExtensions.discard();
  try {
    await stateWriter.flush();
  } catch {
    // The writer reported the failure and retained the last valid file.
  }
  for (const owner of browserWindows.values()) {
    for (const tab of owner.tabs) tab.view?.webContents.close({ waitForBeforeUnload: false });
    owner.win.destroy();
  }
  app.quit();
}

function ownsGroup(owner, group) {
  return !browserTabs.some((tab) => tab.group === group.id && tab.owner !== owner);
}

function createWindow(placement = {}) {
  const win = new BrowserWindow({
    show: false,
    width: 1380,
    height: 900,
    minWidth: 1040,
    minHeight: 650,
    title: browserLanguage.text(identity.title),
    icon: path.join(root, 'icon.ico'),
    backgroundColor: '#10151e',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#202124', symbolColor: '#e8eaed', height: 44 },
    ...placement,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const owner = {
    win,
    tabs: [],
    closedTabs: [],
    selectedTabs: new Set(),
    activeTabId: '',
    activationSequence: 0,
    bounds: { x: 200, y: 150, width: 900, height: 600 },
    visible: true,
    browserOverlay: false,
    ready: false,
    closing: false,
  };
  const openTab = (url, options) => createTab(url, options, owner);
  const run = (name, data) => command(name, data, owner);
  const controls = require('./browser-controls').createControls({
    getWin: () => win,
    tabs: owner.tabs,
    selectedTabs: owner.selectedTabs,
    pendingLinkDownloads,
    ownsGroup: (group) => ownsGroup(owner, group),
    getSaved: () => saved,
    library: browserLibrary,
    getSession: () => browserSession,
    createTab: openTab,
    switchTab,
    closeTab,
    rememberTabs,
    save,
    update,
    command: run,
    payload: () => payload(owner),
    handleGroupShortcut: (event, input, group) => handleGroupShortcut(event, input, owner, group),
    testing,
    src: __dirname,
  });
  const workspace = require('./workspace').createWorkspace({
    prepareCapture: prepareWorkerCapture,
    tabs: owner.tabs,
    library: browserLibrary,
    getWin: () => win,
    active: () => activeTab(owner),
    update,
    rememberTabs,
    save,
    createTab: openTab,
    switchTab,
    relayout: () => showBrowser(owner.visible, owner),
    mediaState: () => capture.state({ evidenceEnabled: mediaEvidenceEnabled }),
    clearHighlight: clearMediaHighlight,
    replaceView: replaceTabView,
    releaseView: releaseTabView,
  });
  const tools = require('./browser-tools').createBrowserTools({
    tabs: owner.tabs,
    getSaved: () => saved,
    getWin: () => win,
    active: () => activeTab(owner),
    createTab: openTab,
    switchTab,
    save,
    update,
    rememberTabs,
    workspace,
    src: __dirname,
    testing,
  });
  owner.controls = controls;
  owner.workspace = workspace;
  owner.tools = tools;
  owner.routes = mergeCommands(
    delegateCommands(workspace, [
      'findClose',
      'findOpen',
      'findSearch',
      'findStep',
      'splitClose',
      'splitMenu',
      'splitRatio',
      'splitSet',
      'splitSwap',
      'tabKeepAwake',
      'tabPin',
      'tabSleep',
    ]),
    delegateCommands(tools, [
      'readerToggle',
      'sessionDelete',
      'sessionRename',
      'sessionRestore',
      'sessionSave',
      'sessionsOpen',
      'tabSearchOpen',
      'toolsClose',
      'toolsFocus',
      'toolsState',
    ]),
    delegateCommands(controls, [
      'bookmarkMenu',
      'browserMenu',
      'managerOpen',
      'panelClose',
      'panelState',
      'panelAction',
      'tabMenuAction',
      'playbackAction',
      'playbackFocus',
      'recentDismiss',
      'recentMenu',
      'toolbarPanel',
    ]),
    delegateCommands(
      controls,
      [
        'groupCollapse',
        'groupClose',
        'groupMoveWindow',
        'groupRemove',
        'groupDelete',
        'groupDrop',
        'groupMenu',
        'groupNew',
        'groupRename',
        'groupSelect',
        'tabGroup',
        'tabMenu',
        'tabSelect',
      ],
      'groupCommand',
    ),
  );
  const chrome = win.webContents;
  browserWindows.set(chrome.id, owner);
  keys(chrome);
  chrome.on('will-navigate', (event) => event.preventDefault());
  chrome.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', (event) => {
    event.preventDefault();
    closeBrowserWindow(owner).catch((error) => {
      if (closing) app.exit(1);
      else update(error.message);
    });
  });
  return owner;
}

async function loadWindow(owner) {
  await owner.win.loadFile(path.join(__dirname, 'index.html'));
  browserLanguage.connect(owner.win);
  if (owner.win.isDestroyed()) throw Error('Pencere kapanıyor.');
  owner.ready = true;
  owner.controls.start();
  owner.workspace.start();
}

function stopWindow(owner) {
  owner.workspace.close();
  owner.controls.close();
  owner.tools.close();
}

function discardWindow(owner) {
  stopWindow(owner);
  browserWindows.delete(owner.win.webContents.id);
  if (mainWindow === owner) mainWindow = browserWindows.values().next().value;
  owner.win.destroy();
}

async function closeBrowserWindow(owner) {
  if (closing || owner.closing) return;
  if (![...browserWindows.values()].some((other) => other !== owner && !other.closing))
    return shutdown();
  owner.closing = true;
  try {
    await Promise.all([...owner.tabs].map((tab) => closeTab(tab.id, { force: true })));
  } finally {
    discardWindow(owner);
    rememberTabs();
    update();
  }
}

async function detachTabs(source, data) {
  const fromGroup = typeof data.group === 'string';
  const ids = new Set(fromGroup
    ? source.tabs.filter((tab) => tab.group === data.group && tab.group).map((tab) => tab.id)
    : Array.isArray(data.ids) ? data.ids : []);
  if (!ids.size || ids.size > source.tabs.length || source.detaching) return;
  if (!fromGroup && (!Number.isFinite(data.x) || !Number.isFinite(data.y))) return;
  const box = source.win.getBounds();
  const point = fromGroup ? { x: box.x + 40, y: box.y + 45 }
    : { x: Math.round(data.x), y: Math.round(data.y) };
  const area = screen.getDisplayNearestPoint(point).workArea;
  const width = Math.min(1120, area.width), height = Math.min(780, area.height);
  const destination = createWindow({
    width, height,
    minWidth: Math.min(800, width),
    minHeight: Math.min(520, height),
    x: Math.max(area.x, Math.min(point.x - 30, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(point.y - 18, area.y + area.height - height)),
  });
  source.detaching = true;
  try {
    await loadWindow(destination);
    const moving = source.tabs.filter((tab) => ids.has(tab.id) && !tab.closing);
    if (closing || source.closing || moving.length !== ids.size)
      throw Error('Taşınacak sekmeler değişti.');
    const sourceActive = activeTab(source);
    const nextActive = moving.includes(sourceActive) ? sourceActive : moving[0];
    const originalIndex = source.tabs.indexOf(nextActive);
    const completeGroups = new Set(moving.map((tab) => tab.group));
    for (const tab of source.tabs)
      if (!ids.has(tab.id)) completeGroups.delete(tab.group);
    for (const tab of moving) {
      cancelImageSelection(tab);
      if (tab.view) {
        tab.view.setVisible(false);
        source.win.contentView.removeChildView(tab.view);
        destination.win.contentView.addChildView(tab.view);
      }
      source.tabs.splice(source.tabs.indexOf(tab), 1);
      source.selectedTabs.delete(tab.id);
      tab.owner = destination;
      if (!completeGroups.has(tab.group)) tab.group = '';
      tab.animateOpen = false;
      destination.tabs.push(tab);
      destination.selectedTabs.add(tab.id);
      source.workspace.closed(tab);
    }
    if (source.tabs.length) {
      const replacement = source.tabs.includes(sourceActive)
        ? sourceActive
        : source.tabs[Math.min(originalIndex, source.tabs.length - 1)];
      if (replacement !== sourceActive) void switchTab(replacement.id).catch((e) => update(e.message));
      else showBrowser(source.visible, source);
    }
    const activating = switchTab(nextActive.id);
    if (!testing) destination.win.show();
    if (!source.tabs.length) await closeBrowserWindow(source);
    await activating;
    rememberTabs();
    update();
    return destination.win.id;
  } catch (error) {
    if (!destination.tabs.length && !destination.win.isDestroyed()) discardWindow(destination);
    throw error;
  } finally {
    source.detaching = false;
  }
}

async function start() {

  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  try {
    saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    saved = {};
  }
  saved.bookmarks = Array.isArray(saved.bookmarks)
    ? saved.bookmarks.filter((b) => http(b.url)).slice(-2000)
    : [];
  saved.downloadLater = later.restore(saved.downloadLater);
  saved.groups = Array.isArray(saved.groups)
    ? saved.groups
        .filter((g) => typeof g.id === 'string' && typeof g.name === 'string')
        .slice(0, 20)
    : [];
  const oldTabs = saved.browser?.tabs?.map((t) => t.group) || [];
  browserLibrary = new BrowserLibrary(saved, () => {
    if (closing) return;
    clearTimeout(librarySaveTimer);
    librarySaveTimer = setTimeout(save, 150);
    update();
  });
  adblock = new (require('./adblock').Adblock)(
    browserLibrary,
    app.getPath('userData'),
    browserTabs,
    update,
  );
  if (!testing) adblock.startUpdates();
  browserSession = session.fromPartition('persist:akisgorsel-browser');
  browserLanguage.attachSession(browserSession);

  Menu.setApplicationMenu(null);
  mainWindow = createWindow();
  browserPermissions = new (require('./browser-permissions').BrowserPermissions)(
    browserLibrary,
    {
      tabs: () => browserTabs,
      changed: () => {
        save();
        update();
      },
      prompt: async (request) => {
        const answer = await dialog.showMessageBox(getWindow(browserTabs.find((tab) => contents(tab)?.id === request.webContentsId)), {
          type: 'question',
          title: 'Site izni',
          message: request.site + ' şu izni istiyor: ' + request.labels.join(', '),
          buttons: ['İzin ver', 'Engelle'],
          defaultId: 1,
          cancelId: 1,
          checkboxLabel: 'Bu site için kararımı hatırla',
          checkboxChecked: true,
        });
        return { allow: answer.response === 0, remember: answer.checkboxChecked };
      },
    },
  );
  browserPermissions.install(browserSession);
  browserCookieStore = new (require('./browser-cookies').BrowserCookies)(
    browserSession,
    browserLibrary,
    app.getPath('userData'),
    safeStorage,
  );
  await browserCookieStore.restore();
  downloads = require('./downloads').createDownloads({
    worker: (message) =>
      worker(message, null, { allowClosing: message.op === 'downloads-clear-history' }),
    update,
    root,
    getWin: getWindow,
  });
  browsingData = require('./browsing-data').createBrowsingData({
    library: browserLibrary,
    session: browserSession,
    cookies: browserCookieStore,
    permissions: browserPermissions,
    downloads,
    save,
    update,
  });
  browserExtensions = new (require('./browser-extensions').BrowserExtensions)(
    browserSession,
    browserLibrary,
    app.getPath('userData'),
  );
  await browserExtensions.restore();
  ipcMain.handle('akis:command', async (event, name, data) => {
    if (closing) return { error: 'Tarayıcı kapanıyor.' };
    const owner = event.senderFrame?.url === uiURL
      ? browserWindows.get(event.sender.id)
      : [...browserWindows.values()].find((candidate) =>
          candidate.controls.authorized(event, name) || candidate.tools.authorized(event, name),
        );
    if (!owner) return { error: 'Yetkisiz istek.' };
    try {
      return { value: await command(name, data || {}, owner) };
    } catch (e) {

      update(e.message);
      return { error: e.message };
    }
  });
  ipcMain.handle('akis:page', async (event, message) => {
    try {
      return await pageMessage(event, message);
    } catch {
      return { ok: false };
    }
  });
  ipcMain.on('akis:site-protection', (event) => {
    try {
      const tab = tabsByContents.get(event.sender.id);
      event.returnValue = { enabled: !!tab && adblock.enabled(tab) };
    } catch {
      event.returnValue = { enabled: false };
    }
  });
  mediaTargeting = require('./media-target').createMediaTargeting({
    tabs: browserTabs,
    contents,
    getWin: getWindow,
    switchTab,
    clearHighlight: (tab) => clearMediaHighlight(null, tab),
    resumeCapture,
    isImageMode,
    update,
  });
  const {
    createLibraryCommands,
    createExtensionCommands,
    createProtectionCommands,
  } = require('./browser-commands');
  commandRoutes = mergeCommands(
    createLibraryCommands({
      saved,
      browserLibrary,
      browserCookieStore,
      browserPermissions,
      cookieStore,
      browsingData,
      save,
      update,
    }),
    createExtensionCommands({ getWin: getWindow, browserSession, browserExtensions, update }),
    createProtectionCommands({ adblock, command }),
    require('./browser-media-commands').createMediaCommands({
      capture,
      captureTrace,
      mediaPolicy,
      byteRecording,
      mediaTargeting,
      clearMediaHighlight,
      frameDocuments,
      analyzeMedia,
      sendMedia,
      cancelTabAnalysis,
      downloads,
      worker,
      update,
      restartCapture,
      resumeCapture,
      mediaEvidenceEnabled,
      getDownloadModeEpoch: (tab) => tab?.downloadModeEpoch || 0,
      setHighlightedFrame: (frame, tab) => {
        highlightedFrame = frame;
        highlightedTab = tab;
      },
    }),
    delegateCommands(downloads, [
      'downloadAction',
      'downloadDetails',
      'downloadFolder',
      'downloadOpen',
      'downloadRenew',
      'downloadRecapture',
      'downloadRecaptureCancel',
      'downloadSettings',
      'downloadsBulkAction',
      'downloadsConfig',
      'downloadsEngine',
      'downloadsPickFolder',
      'downloadsPower',
      'downloadsState',
    ]),
  );
  captureBridge = require('./browser-capture-bridge').createCaptureBridge({
    capture,
    byteRecording,
    isImageMode,
    tabsByContents,
    frameDocuments,
    cdpFrames,
    mediaTargeting,
    adblock,
    switchTab,
    linkMenu,
    zoomWheel,
    warmMedia,
    update,
  });

  await loadWindow(mainWindow);
  const previous = browserLibrary.data.restoreTabs ? browserLibrary.data.tabs : [],
    index = browserLibrary.data.activeIndex;
  if (previous.length) {
    for (let i = 0; i < previous.length; i++)
      await createTab(previous[i].url, {
        ...previous[i],
        group: oldTabs[i],
        lazy: true,
        background: true,
      });
    await switchTab(browserTabs[Math.min(Math.max(0, index), browserTabs.length - 1)].id);
  } else await createTab();
  restoring = false;
  rememberTabs();
  update();
  if (!testing) mainWindow.win.show();
  const closeFile = path.join(stateDir, 'browser-close.request');
  fs.rmSync(closeFile, { force: true });

  const interval = setInterval(() => {
    if (fs.existsSync(closeFile)) {
      fs.rmSync(closeFile, { force: true });
      shutdown().catch(() => app.exit(1));
    }
  }, 1000);
  interval.unref();
  if (testing)
    require('./debug-self-tests').run({
        cdpConnections,
        diagnostics,
        captureTrace,
        cdpNetwork,
        cdpFrames,
        frameDocuments,
        pageMessage,
        mediaTargeting,
        byteRecording,
        downloads,
        workerSet: workers,
        browserTools: mainWindow.tools,
        workspace: mainWindow.workspace,
        adblock,
        controls: mainWindow.controls,
        app,
        win: mainWindow.win,
        command,
        payload,
        saved,
        browserSession,
        browserLibrary,
        browserPermissions,
        browserCookieStore,
        browserExtensions,
        createTab,
        switchTab,
        closeTab,
        browserTabs: mainWindow.tabs,
        getView: () => activeTab().view,
        worker,
        stateDir,
        target,
        searchTarget,
        shutdown,
      });
}
if (!lock) app.quit();
else {
  app.on('second-instance', () => {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.show();
      win.restore();
      win.focus();
    }
  });
  app
    .whenReady()
    .then(start)
    .catch((e) => {
      if (!testing) reportFailure(e, 'startup');
      console.error(testing ? e.stack : diagnostics.error());
      app.exit(1);
    });
  app.on('window-all-closed', () => app.quit());
}
