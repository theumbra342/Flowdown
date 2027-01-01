'use strict';
const { qualityRevision } = require('./media-quality');
const { requestOrigin } = require('./media-access');
const sourceChanged = (message) => Object.assign(Error(message), { code: 'SOURCE_CHANGED' });

// Page/session lifetime and analysis caches live here; process scheduling lives in the pool.
function createMediaAnalysis({
  capture,
  activeTab,
  isActive = (tab) => activeTab()?.id === tab.id,
  contents,
  ownsTab,
  isClosing,
  workerPool,
  update,
  getTargeting,
  observedManifest = () => null,
  manifestText = (...args) => require('./stream-probe').manifestText(...args),
  opaqueProbe = (...args) => require('./opaque-media').probeOpaque(...args),
  sabrPage = () => null,
  chromiumPage = () => {
    throw Error('Chromium sayfa desteği kullanılamıyor.');
  },
  prepareTransferSession = (...args) =>
    require('./transfer-session').prepareTransferSession(...args),
}) {
  function current(tab, epoch, generation) {
    return (
      !isClosing() &&
      ownsTab(tab) &&
      contents(tab) &&
      tab.epoch === epoch &&
      (tab.analysisGeneration || 0) === generation
    );
  }
  async function cancelTabAnalysis(t) {
    for (const controller of t.manifestRequests || [])
      controller.abort(Error('Analiz iptal edildi.'));
    t.manifestRequests?.clear();
    clearTimeout(t.warmTimer);
    t.warmTimer = null;
    await workerPool.cancel(t, 'analyze');
  }
  function mediaItem(id, t = activeTab()) {
    if (!t?.media.enabled || t.sleeping)
      throw Error('Medya yakalama kapalı. Önce yeniden etkinleştir.');
    const selected = getTargeting()?.reconcile(t);
    if (selected && selected.itemId !== id)
      throw Error('Bu kaynak seçtiğin oynatıcıya ait değil. Medyayı yeniden yakala.');
    const item = t?.media.items.find((i) => i.id === id && !i.invalidAt);
    const publicItem = t && capture.publicMedia(t.media).find((i) => i.id === id);
    if (!item || !publicItem)
      throw Error('Video bağlantısı değişmiş. Sayfayı yenileyip yeniden oynat.');
    if (publicItem.drm) throw Error('DRM korumalı yayın desteklenmiyor.');
    return { t, item, publicItem };
  }
  // Bind an analysis to its document/player, not merely a reusable media URL.
  function requestContext(t, item, player) {
    return {
      url: item.url,
      referer: item.referer || player?.pageURL || t.url,
      userAgent: item.userAgent || t.view.webContents.getUserAgent(),
      origin: requestOrigin(item.origin),
    };
  }
  function sourceBinding(t, item, publicItem) {
    const player = t.media.players?.find(
      (p) => p.frameId === item.frameId && p.id === publicItem.playerId,
    );
    return JSON.stringify({
      ...requestContext(t, item, player),
      epoch: t.epoch,
      generation: t.analysisGeneration || 0,
      itemId: item.id,
      kind: item.kind,
      frameId: item.frameId,
      documentId: player?.documentId || item.documentId || item.documentProof?.documentId || '',
      etag: item.etag || '',
      modified: item.modified || '',
      proofConnection: item.documentProof?.connectionId || '',
      playerId: player?.id || '',
      playerSrc: player?.src || '',
      qualityRevision: qualityRevision(t.media, player),
      selectionToken: t.mediaTarget?.token || '',
    });
  }
  function assertSource(t, item, binding, epoch, generation) {
    if (!current(t, epoch, generation)) throw Error('Analiz iptal edildi.');
    const latest = mediaItem(item.id, t);
    if (latest.item !== item || sourceBinding(t, item, latest.publicItem) !== binding)
      throw sourceChanged('Oynatıcı veya kaynak değişti; medyayı yeniden incele.');
  }
  async function analyzeMedia(
    id,
    withSession = false,
    refresh = false,
    background = false,
    method = 'auto',
    tab = activeTab(),
  ) {
    if (!['auto', 'browser', 'ytdlp'].includes(method)) throw Error('Geçersiz tespit yöntemi.');
    const { t, item, publicItem } = mediaItem(id, tab),
      key = String(withSession) + (method === 'auto' ? '' : ':' + method),
      epoch = t.epoch,
      generation = t.analysisGeneration || 0;
    if (
      method !== 'ytdlp' &&
      item.requestMethod &&
      item.requestMethod !== 'GET' &&
      !require('./sabr-page').videoId(item.referer || item.url)
    )
      throw Error(
        'Bu kaynak ' +
          item.requestMethod +
          ' isteğiyle alındı. GET olarak tekrar indirilemez; desteklenen oynatma kaydı veya yt-dlp yöntemini kullan.',
      );
    const binding = sourceBinding(t, item, publicItem);
    const validate = () => assertSource(t, item, binding, epoch, generation);
    item.analysisCache ??= {};
    item.analysisPending ??= new Map();
    if (refresh) {
      delete item.analysisCache[key];
      if (item.analysis?.withSession === withSession) item.analysis = null;
      update();
    }
    if (
      !refresh &&
      item.analysisCache[key] &&
      item.analysisCache[key].binding === binding &&
      Date.now() - item.analysisCache[key].created < 570000
    ) {
      item.analysis = item.analysisCache[key];
      return item.analysis;
    }
    let pending = item.analysisPending.get(key);
    if (!pending || pending.binding !== binding) {
      pending = (async () => {
        const context = requestContext(
          t,
          item,
          t.media.players?.find((p) => p.frameId === item.frameId && p.id === publicItem.playerId),
        );
        const cookies = withSession ? await t.session.cookies.get({ url: item.url }) : [];
        const privateTempRoot = t.private ? await t.privacy.directory() : undefined;
        validate();
        let detected = null;
        if (item.requiresValidation && method !== 'ytdlp') {
          const player = t.media.players.find(
            (p) => p.id === publicItem.playerId && p.frameId === item.frameId,
          );
          if (
            background ||
            !t.media.allowOpaquePlayer ||
            !player ||
            player.eligible === false ||
            player.id !== item.sourcePlayerId ||
            player.src !== item.url ||
            player.documentId !== item.documentId
          )
            throw Error('Uzantısız kaynak için geçerli site ayarı ve seçili oynatıcı gerekiyor.');
          const controller = new AbortController();
          t.manifestRequests ??= new Set();
          t.manifestRequests.add(controller);
          try {
            detected = await opaqueProbe(t, { ...item, ...context }, withSession, {
              signal: controller.signal,
            });
          } finally {
            t.manifestRequests.delete(controller);
          }
          validate();
        }
        let manifest = null;
        if (method !== 'ytdlp') {
          const controller = new AbortController();
          t.manifestRequests ??= new Set();
          t.manifestRequests.add(controller);
          try {
            manifest = await manifestText(t, { ...item, ...context, ...detected }, withSession, {
              signal: controller.signal,
              observedManifest: (url) => observedManifest(t, url, item.frameId, withSession, item),
            });
          } finally {
            t.manifestRequests.delete(controller);
          }
        }
        validate();
        const mediaHint = {
          sabr:
            method === 'browser' && !background
              ? await sabrPage(
                  t,
                  { ...item, sourcePlayerId: publicItem.playerId || item.sourcePlayerId },
                  withSession,
                  validate,
                )
              : null,
          kind: detected?.kind || item.kind,
          playerCount: (t.media.players || []).filter(
            (p) => p.frameId === item.frameId && p.eligible !== false && p.src,
          ).length,
          mime: detected?.mime || item.mime,
          size: detected?.size ?? item.size,
          etag: detected?.etag || item.etag,
          modified: detected?.modified || item.modified,
          responseURL: detected?.responseURL,
          title: publicItem?.title || item.title,
          duration: publicItem?.duration,
          height: publicItem?.height,
          live: publicItem?.live,
          manifestText: manifest?.text,
          manifestURL: manifest?.url,
          manifestDocuments: manifest?.documents,
        };
        const request = {
          op: 'analyze',
          ...context,
          analysisMethod: method,
          mediaHint,
          withSession,
          cookies,
          private: t.private,
          ...(privateTempRoot ? { privateTempRoot } : {}),
        };
        if (
          method !== 'ytdlp' &&
          item.requestMethod &&
          item.requestMethod !== 'GET' &&
          !mediaHint.sabr
        )
          throw Error(
            'Bu özel aktarım için doğrulanmış SABR oynatıcısı ve mevcut oturum izni gerekiyor.',
          );
        let result;
        try {
          result = await workerPool.run(request, t);
        } catch (error) {
          if (background || error.code !== 'CHROMIUM_PAGE_REQUIRED') throw error;
          validate();
          const page = await chromiumPage(t, item, withSession, validate);
          validate();
          // Fresh cookies belong only to this selected URL; no automatic session opt-in.
          const freshCookies = withSession ? await t.session.cookies.get({ url: context.url }) : [];
          validate();
          result = await workerPool.run(
            { ...request, cookies: freshCookies, browserPage: page },
            t,
          );
        }
        validate();
        const analysis = {
          ...result,
          context,
          binding,
          qualityRevision: publicItem.qualityRevision,
          withSession,
          method,
          created: Date.now(),
        };
        item.analysisCache[key] = analysis;
        item.analysis = analysis;
        update();
        return analysis;
      })();
      pending.binding = binding;
      item.analysisPending.set(key, pending);
      pending
        .finally(() => {
          if (item.analysisPending.get(key) === pending) item.analysisPending.delete(key);
        })
        .catch(() => {});
    }
    try {
      return await pending;
    } catch (e) {
      if (!background && e.code === 'SOURCE_GONE' && !item.pageSource && t.epoch === epoch) {
        // A late failure from the previous player must not invalidate a replacement.
        try {
          validate();
        } catch {
          throw e;
        }
        item.invalidAt = Date.now();
        item.analysis = null;
        item.analysisCache = {};
        update(e.message);
      }
      throw e;
    }
  }
  async function sendMedia(id, token, index, renewJobId = '', tab = activeTab()) {
    const { t, item, publicItem } = mediaItem(id, tab);
    const analysis =
      Object.values(item.analysisCache || {}).find((a) => a.token === token) || item.analysis;
    if (analysis?.method !== 'ytdlp' && item.requestMethod && item.requestMethod !== 'GET')
      throw Error('Bu kaynak GET olarak tekrar indirilemez; medyayı yeniden seç.');
    if (
      !analysis ||
      analysis.token !== token ||
      Date.now() - analysis.created >= 570000 ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= analysis.choices.length
    )
      throw Error('Önce kaliteyi yeniden incele.');
    const binding = sourceBinding(t, item, publicItem),
      epoch = t.epoch,
      generation = t.analysisGeneration || 0;
    const validate = () => {
      assertSource(t, item, binding, epoch, generation);
      if (analysis.binding !== binding)
        throw sourceChanged('Kaynak değişti; kaliteyi yeniden incele.');
    };
    validate();
    const controller = new AbortController();
    t.manifestRequests ??= new Set();
    t.manifestRequests.add(controller);
    let transfer;
    try {
      transfer = await prepareTransferSession(t, analysis, index, {
        signal: controller.signal,
        observedManifest: (url) => {
          validate();
          return observedManifest(t, url, item.frameId, analysis.withSession, item);
        },
      });
    } finally {
      t.manifestRequests.delete(controller);
    }
    validate();
    // The immutable message owns its session after submission; tab cleanup must not kill it.
    return workerPool.run(
      {
        op: analysis.privateChoices ? 'private-send' : 'send',
        ...analysis.context,
        qualityToken: token,
        qualityIndex: index,
        renewJobId,
        ...transfer,
        ...(analysis.privateChoices
          ? {
              choice: analysis.privateChoices[index],
              metadata: analysis.privateMetadata,
            }
          : {}),
      },
      null,
      { beforeStart: validate },
    );
  }
  function warmMedia(t) {
    if (
      t.mediaTarget ||
      (t.analysisMethod && t.analysisMethod !== 'auto') ||
      isClosing() ||
      !isActive(t) ||
      t.home ||
      t.internal ||
      !ownsTab(t) ||
      !t.media.enabled ||
      t.warmTimer
    )
      return;
    t.warmTimer = setTimeout(() => {
      t.warmTimer = null;
      if (isClosing() || !isActive(t) || !ownsTab(t) || workerPool.workers.size >= 2)
        return;
      const item = capture
        .publicMedia(t.media)
        .find(
          (i) =>
            i.playing && !i.drm && !i.live && !i.requiresValidation && !t.warmAttempted?.has(i.id),
        );
      if (!item) return;
      t.warmAttempted ??= new Set();
      t.warmAttempted.add(item.id);
      analyzeMedia(item.id, false, false, true, 'auto', t)
        .catch(() => {})
        .finally(() => warmMedia(t));
    }, 120);
    t.warmTimer.unref();
  }

  return { mediaItem, analyzeMedia, sendMedia, warmMedia, cancelTabAnalysis };
}
module.exports = { createMediaAnalysis };
