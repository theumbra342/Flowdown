'use strict';

function createMediaCommands({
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
  resumeCapture = () => {},
  mediaEvidenceEnabled,
  getDownloadModeEpoch = () => 0,
  setHighlightedFrame,
}) {
  return new Map(
    Object.entries({
      async mediaExtensionless(data, tab) {
        return mediaPolicy.set(tab, data.enabled);
      },
      async captureTraceStart(_data, tab) {
        return captureTrace.start(tab);
      },
      async captureTraceStop() {
        return captureTrace.stop();
      },
      async captureTraceExport() {
        if (captureTrace.info().state === 'recording') captureTrace.stop();
        return captureTrace.export();
      },
      async captureTraceDiscard() {
        captureTrace.discard();
        return { ok: true };
      },
      async mediaRecordStart(_data, tab) {
        return byteRecording.start(tab);
      },
      async mediaRecordSave(_data, tab) {
        return byteRecording.save(tab);
      },
      async mediaRecordStop(_data, tab) {
        return byteRecording.stop(tab);
      },
      async mediaRecordDiscard(_data, tab) {
        await byteRecording.abort(tab, 'Kayıt kullanıcı tarafından iptal edildi.');
        update();
      },
      async captureToggle(data, tab) {
        tab.media.enabled = data.enabled === true;
        if (tab.media.enabled) resumeCapture(tab);
        else await byteRecording.abort(tab, 'Medya gözlemi kapatıldı.');
        update();
      },
      async captureClear(data, tab) {
        await byteRecording.abort(tab, 'Medya listesi temizlendi.');
        mediaTargeting.clear(tab);
        clearMediaHighlight();
        tab.mediaScope = '';
        const enabled = tab.media.enabled;
        tab.media = capture.state({ evidenceEnabled: mediaEvidenceEnabled });
        tab.media.enabled = enabled;
        mediaPolicy?.apply(tab);
        captureTrace?.bind(tab);
        tab.selected = '';
        update();
      },
      async mediaMethod(data, tab) {
        if (!['auto', 'browser', 'ytdlp'].includes(data.method))
          throw Error('Geçersiz tespit yöntemi.');
        tab.analysisMethod = data.method;
        tab.analysisGeneration = (tab.analysisGeneration || 0) + 1;
        for (const item of tab.media.items) item.analysisPending?.clear();
        await cancelTabAnalysis(tab);
        update();
      },
      async mediaAnalyze(data, tab) {
        return analyzeMedia(
          data.id,
          data.withSession === true,
          data.refresh === true,
          false,
          data.method || tab.analysisMethod || 'auto',
          tab,
        );
      },
      async mediaScopeClear(data, tab) {
        mediaTargeting.clear(tab);
        update();
      },
      async mediaHighlight(data, tab, contents) {
        clearMediaHighlight();
        if (data.id && !tab.home && !tab.internal) {
          const item = capture.publicMedia(tab.media).find((i) => i.id === data.id),
            raw = tab.media.items.find((i) => i.id === data.id);
          const target = mediaTargeting.reconcile(tab);
          if (!item || !raw || (target && target.itemId !== item.id)) return;
          const frame = contents.mainFrame.framesInSubtree.find(
            (f) => f.frameTreeNodeId === item.frameId,
          );
          const document = tab.mediaDocuments?.get(item.frameId);
          const player = tab.media.players.find(
            (p) => p.frameId === item.frameId && p.id === item.playerId,
          );
          if (
            frame &&
            document &&
            player &&
            frameDocuments.valid(tab, contents, frame, document.id)
          ) {
            setHighlightedFrame(frame, tab);
            frame.send('akis:media-highlight', {
              playerId: item.playerId,
              documentId: document.id,
              playerSrc: player.src,
            });
          }
        }
      },
      async captureRestart(data, tab, contents) {
        return restartCapture(contents);
      },
      async mediaSend(data, tab) {
        const result = await sendMedia(data.id, data.token, data.index, data.renewJobId, tab);
        if (result.renewed) downloads.clearRenewal?.();
        downloads.refresh().catch(() => {});
        update(result.message);
        return result;
      },
      async sendPage(data, tab, contents) {
        if (tab.home || tab.internal) throw Error('Önce bir video sayfası aç.');
        const modeEpoch = getDownloadModeEpoch(tab);
        const cookies =
          data.withSession === true ? await tab.session.cookies.get({ url: tab.url }) : [];
        const beforeStart = () => {
          if (modeEpoch !== getDownloadModeEpoch(tab))
            throw Error('İndirme modu değişti; işlemi yeniden başlat.');
        };
        const result = await worker({
          op: 'page',
          url: tab.url,
          referer: tab.url,
          userAgent: contents.getUserAgent(),
          cookies,
          withSession: data.withSession === true,
        }, null, { beforeStart });
        update(result.message);
        return result;
      },
    }),
  );
}

module.exports = { createMediaCommands };
