'use strict';
const { nativeIdentity } = require('./frame-documents');
const trace = require('./capture-trace');

// This bridge owns page IPC validation and the webRequest slots installed by this app.
// Sessions are weakly keyed; closing a private tab releases its listeners explicitly.
function createCaptureBridge({
  capture,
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
  byteRecording,
  isImageMode = () => false,
}) {
  const http = capture.http;
  const sessions = new WeakMap();
  async function pageMessage(event, report) {
    const tab = tabsByContents.get(event.sender.id);
    if (tab) trace.emit(tab.media, 'page-report');
    if (
      !tab ||
      tab.sleeping ||
      event.sender !== tab.view?.webContents ||
      !report ||
      typeof report !== 'object' ||
      !nativeIdentity(event.sender, event.senderFrame) ||
      (!http(event.senderFrame.url) && !http(event.senderFrame.origin))
    ) {
      if (tab) trace.emit(tab.media, 'page-native-rejected');
      return { ok: false };
    }
    const frame = event.senderFrame,
      frameId = frame.frameTreeNodeId;
    if (report.op === 'media-document') {
      return {
        ok: frameDocuments.register(tab, event.sender, frame, report.documentId, report.url),
      };
    }
    if (String(report.op).startsWith('media-')) {
      const document = tab.mediaDocuments?.get(frameId);
      if (
        !document ||
        document.id !== report.documentId ||
        document.epoch !== tab.epoch ||
        !frameDocuments.valid(tab, event.sender, frame, report.documentId) ||
        (report.player?.pageURL && report.player.pageURL !== frame.url)
      ) {
        trace.emit(tab.media, 'page-document-rejected');
        return { ok: false };
      }
      if (isImageMode(tab) && !['media-state', 'media-record'].includes(report.op))
        return { ok: false };
    }
    switch (report.op) {
      case 'media-record':
        return byteRecording.message(tab, event, report);
      case 'media-frame-proof':
        return { ok: cdpFrames.get(event.sender)?.ack(frame, report) === true };
      case 'tab-activity':
        if (report.dirty === true) tab.formDirty = true;
        return { ok: true };
      case 'adblock-style':
        return {
          ok: true,
          selectors: adblock.style(tab, http(frame.url) ? frame.url : tab.url, report),
        };
      case 'media-context':
        return { ok: mediaTargeting.context(tab, frameId, String(report.playerId || '')) };
      case 'media-state':
        if (!isImageMode(tab)) mediaTargeting.reconcile(tab);
        return capture.status(tab.media, frameId);
      case 'media-player':
        capture.player(
          tab.media,
          report.player,
          frameId,
          http(frame.url) ? frame.url : tab.url,
          report.documentId,
        );
        mediaTargeting.reconcile(tab);
        update();
        warmMedia(tab);
        return capture.status(tab.media, frameId);
      case 'media-observed':
        capture.observed(tab.media, report, frameId, report.documentId, null, (...args) =>
          cdpFrames.get(event.sender)?.workerTransfer?.(...args),
        );
        mediaTargeting.reconcile(tab);
        update();
        warmMedia(tab);
        return capture.status(tab.media, frameId);
      case 'media-open': {
        if (
          tab.mediaTarget &&
          (tab.mediaTarget.frameId !== frameId || tab.mediaTarget.playerId !== report.playerId)
        )
          mediaTargeting.clear(tab);
        const item = capture.preferred(tab.media, frameId, report.playerId);
        if (!item) return { ok: false, error: 'Önce videoyu oynat.' };
        tab.selected = item.id;
        tab.mediaScope = item.id;
        await switchTab(tab.id);
        if (isImageMode(tab)) return { ok: false };
        if (!tab.closing) tab.owner.win.webContents.send('akis:media-open', { scope: item.id });
        return { ok: true };
      }
      case 'link-menu':
        if (http(report.url)) linkMenu(report.url, tab);
        return { ok: true };
      case 'zoom-wheel':
        zoomWheel(tab, report.direction);
        return { ok: true };
      case 'pull-reload':
        if (!tab.home) tab.view.webContents.reload();
        return { ok: true };
      default:
        return { ok: false };
    }
  }
  function attach(captureSession) {
    if (sessions.has(captureSession)) return;

    adblock.attach(captureSession);
    const requests = new Map();
    const entry = { requests, download: null };
    sessions.set(captureSession, entry);
    captureSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const tab = tabsByContents.get(details.webContentsId);
      if (tab && !isImageMode(tab)) {
        trace.emit(tab.media, 'network-request');
        const headers = details.requestHeaders || {},
          header = (name) =>
            Object.entries(headers).find(
              ([headerName]) => headerName.toLowerCase() === name,
            )?.[1] || '';
        requests.set(details.id, {
          webContentsId: details.webContentsId,
          epoch: tab.epoch,
          referer: header('referer') || details.referrer || tab.url,
          origin: header('origin'),
          userAgent: header('user-agent') || tab.view.webContents.getUserAgent(),
        });
        if (requests.size > 4000) requests.delete(requests.keys().next().value);
      }
      callback({ requestHeaders: details.requestHeaders });
    });
    captureSession.webRequest.onHeadersReceived((details, callback) => {
      try {
        const tab = tabsByContents.get(details.webContentsId),
          requestContext = requests.get(details.id);
        if (tab && !isImageMode(tab)) {
          trace.emit(tab.media, 'network-response');
          const status = details.statusCode;
          trace.emit(
            tab.media,
            status >= 500
              ? 'http-server-error'
              : status >= 400
                ? 'http-client-error'
                : status >= 300
                  ? 'http-redirect'
                  : 'http-success',
          );
          if (requestContext && requestContext.epoch !== tab.epoch)
            trace.emit(tab.media, 'network-stale');
        }
        if (tab && !isImageMode(tab) && (!requestContext || requestContext.epoch === tab.epoch)) {
          const headers = Object.entries(details.responseHeaders || {}).map(
            ([name, values]) => ({
              name,
              value: Array.isArray(values) ? values[0] : values,
            }),
          );
          if (trace.listener(tab.media))
            trace.emit(
              tab.media,
              trace.mimeClass(
                headers.find((h) => h.name.toLowerCase() === 'content-type')?.value,
              ),
            );
          if (
            capture.observe(
              tab.media,
              { ...details, responseHeaders: headers },
              {
                frameId: nativeIdentity(tab.view.webContents, details.frame)?.frameId ?? null,
                title: tab.title,
                referer: requestContext?.referer || tab.url,
                origin: requestContext?.origin || '',
                userAgent: requestContext?.userAgent || tab.view.webContents.getUserAgent(),
              },
            )
          )
            update();
        }
      } finally {
        callback({ cancel: false });
      }
    });
    captureSession.webRequest.onCompleted((details) => requests.delete(details.id));
    captureSession.webRequest.onErrorOccurred((details) => {
      const tab = tabsByContents.get(details.webContentsId);
      if (tab) trace.emit(tab.media, 'network-failed');
      requests.delete(details.id);
    });
    entry.download = (_event, item, contents) => {
      const tab = tabsByContents.get(contents?.id);
      if (tab) tab.owner.workspace.trackDownload(tab, item);
      if (tab?.owner.controls.acceptDownload(item, contents)) return;
      item.cancel();
      if (!tab) return;
      if (isImageMode(tab)) return;
      const url = item.getURL(),
        mime = item.getMimeType();
      const media = capture.observe(
        tab.media,
        { url, statusCode: 200, responseHeaders: [{ name: 'Content-Type', value: mime }] },
        {
          frameId: contents.mainFrame.frameTreeNodeId,
          referer: tab.url,
          userAgent: contents.getUserAgent(),
        },
      );
      if (media) {
        tab.selected = media.id;
        switchTab(tab.id);
        tab.owner.win.webContents.send('akis:media-open');
        update();
      } else update('Bu tarayıcıda video ve ses indirmeye gönderilebilir.');
    };
    captureSession.on('will-download', entry.download);
  }

  function release(captureSession) {
    const entry = sessions.get(captureSession);
    if (!entry) return;
    sessions.delete(captureSession);
    entry.requests.clear();
    captureSession.removeListener('will-download', entry.download);
    for (const event of [
      'onBeforeSendHeaders',
      'onHeadersReceived',
      'onCompleted',
      'onErrorOccurred',
    ]) {
      captureSession.webRequest[event](null);
    }
  }
  function forget(captureSession, webContentsId) {
    const entry = sessions.get(captureSession);
    if (!entry) return;
    for (const [id, request] of entry.requests) {
      if (request.webContentsId === webContentsId) entry.requests.delete(id);
    }
  }
  return Object.freeze({ pageMessage, attach, release, forget });
}
module.exports = { createCaptureBridge };
