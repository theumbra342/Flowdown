'use strict';
const path = require('node:path'),
  crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { createByteJournal, cleanupByteJournals, LIMITS } = require('./byte-journal');
const { observedLabel } = require('./media-quality');
const { createRecordingWindow } = require('./recording-window');
const { createPacketValidator } = require('./recording-packets');
// Own the user-selected lease, its native frame, disk journal and cleanup together.
function createByteRecording({
  stateDir,
  contents,
  ownsTab,
  frameDocuments,
  workerRecorder = () => null,
  targeting,
  update,
  run,
  pickOutput = async () => null,
  cancel = async () => {},
  refresh = async () => {},
}) {
  let active = null,
    staged = null,
    opening = false,
    closed = false;
  function valid(s) {
    const wc = contents(s.tab),
      target = s.tab.mediaTarget;
    const player = s.tab.media.players.find((p) => p.id === s.playerId && p.frameId === s.frameId);
    return (
      ownsTab(s.tab) &&
      !s.tab.closing &&
      wc &&
      !wc.isDestroyed() &&
      s.tab.epoch === s.epoch &&
      target?.token === s.selection &&
      player?.src === s.src &&
      !player.drm &&
      frameDocuments.valid(s.tab, wc, s.frame, s.documentId)
    );
  }
  const publicState = (s) =>
    s
      ? {
          ...s.journal.info(),
          kind: s.kind || '',
          complete: s.complete === true,
          interrupted: s.interrupted || '',
        }
      : null;
  function notify(s) {
    s.workerStop?.();
    try {
      s.frame.send('akis:record-control', { op: 'stop', documentId: s.documentId, token: s.token });
    } catch {}
  }
  async function discard(reason = 'Kayıt iptal edildi.', s = active) {
    if (!s || active !== s) return;
    clearTimeout(s.timer);
    active = null;
    s.tab.byteRecording = false;
    notify(s);
    s.tab.byteRecordingResult = { state: 'discarded', reason, bytes: 0, parts: 0 };
    update();
    await s.journal.discard(reason);
  }
  async function start(tab) {
    if (closed || opening || active || staged?.saving || staged?.picking)
      throw Error('Önce açık kaydı bitir veya iptal et.');
    const target = targeting().reconcile(tab),
      wc = contents(tab);
    const p =
      target &&
      tab.media.players.find((p) => p.id === target.playerId && p.frameId === target.frameId);
    const frame = wc?.mainFrame.framesInSubtree.find((f) => f.frameTreeNodeId === p?.frameId);
    if (
      !p ||
      !tab.media.enabled ||
      !tab.media.evidenceEnabled ||
      !frame ||
      p.drm ||
      !p.src.startsWith('blob:') ||
      (p.src.startsWith('blob:akis-worker/') && !workerRecorder(tab)) ||
      target.status === 'changed' ||
      !frameDocuments.valid(tab, wc, frame, p.documentId)
    )
      throw Error('Kaydetmek için korumasız Blob/MSE oynatıcısını yeniden seç.');
    opening = true;
    try {
      if (staged) {
        await staged.journal.discard();
        staged = null;
      }
      const journal = await createByteJournal(path.join(stateDir, 'capture-staging'));
      const s = {
        journal,
        window: createRecordingWindow(),
        tab,
        frame,
        frameId: p.frameId,
        documentId: p.documentId,
        playerId: p.id,
        src: p.src,
        selection: target.token,
        epoch: tab.epoch,
        token: crypto.randomUUID(),
        kind: '',
        complete: false,
        notified: 0,
        title: p.title,
        expectedTypes:
          tab.media.bindings
            ?.find((b) => b.frameId === p.frameId && b.playerSrc === p.src)
            ?.mse?.buffers.flatMap((b) => b.tracks.map((t) => t.type))
            .filter((t) => ['audio', 'video'].includes(t)) || [],
      };
      if (closed || !valid(s)) {
        await journal.discard();
        throw Error('Oynatıcı değişti; kayıt başlatılmadı.');
      }
      active = s;
      s.timer = setTimeout(() => {
        if (active === s && !s.kind)
          void discard('Kayıt gözlemcisi hazır olmadı; geçici dosyalar silindi.', s);
      }, 3000);
      tab.byteRecording = true;
      tab.byteRecordingResult = null;
      frame.send('akis:record-control', {
        op: 'start',
        documentId: s.documentId,
        playerId: p.id,
        playerSrc: p.src,
        token: s.token,
        worker: p.src.startsWith('blob:akis-worker/'),
        chunk: LIMITS.chunk,
        limit: LIMITS.disk,
      });
      if (p.src.startsWith('blob:akis-worker/')) {
        try {
          s.workerStop = await workerRecorder(tab)(
            p.src,
            p.frameId,
            p.documentId,
            s.token,
            (packet) =>
              message(
                tab,
                { sender: wc, senderFrame: frame },
                {
                  ...packet,
                  action: packet.op,
                  token: s.token,
                  documentId: s.documentId,
                },
              ),
          );
          if (active !== s || !valid(s)) {
            s.workerStop();
            throw Error('Worker kayıt bağlamı değişti.');
          }
        } catch (error) {
          await discard('Worker kaydı başlatılamadı.', s);
          throw error;
        }
      }
      update();
      return publicState(s);
    } finally {
      opening = false;
    }
  }
  async function stop(tab, { complete = false, interrupted = '' } = {}) {
    const s = active;
    if (!s || s.tab !== tab) throw Error('Bu sekmede açık kayıt yok.');
    if (s.finishing) return s.finishing;
    clearTimeout(s.timer);
    s.finishing = (async () => {
      if (!valid(s) || (s.kind === 'blob' && !complete)) {
        await discard('Kayıt tamamlanmadan kesildi; geçici parçalar silindi.');
        throw Error('Blob kaydı tamamlanmadı.');
      }
      s.stopping = true;
      notify(s);
      try {
        const result = await s.journal.finish();
        if (active !== s || !valid(s)) throw Error('Kayıt bağlamı değişti.');
        s.complete = complete;
        s.interrupted = interrupted;
        s.result = result;
        s.packets?.clear();
        active = null;
        staged = s;
        tab.byteRecording = false;
        tab.byteRecordingResult = {
          ...publicState(s),
          reason:
            interrupted ||
            (complete
              ? 'Blob bütünü geçici diske alındı.'
              : 'Gelecek oynatma parçaları kaydedildi; bütün videonun mevcut olduğu varsayılmaz.'),
        };
        update();
        return publicState(s);
      } catch (error) {
        await discard('Kayıt tamamlanamadı; geçici parçalar silindi.', s);
        throw error;
      }
    })();
    return s.finishing;
  }
  async function message(tab, event, report) {
    const s = active;
    if (
      !s ||
      s.tab !== tab ||
      report.token !== s.token ||
      event.sender !== contents(tab) ||
      event.senderFrame !== s.frame ||
      report.documentId !== s.documentId
    )
      return { ok: false };
    if (s.stopping) return { ok: false };
    if (!valid(s)) {
      await discard('Oynatıcı veya belge değişti.');
      return { ok: false };
    }
    try {
      if (report.action === 'started') {
        if (!['mse', 'blob'].includes(report.kind) || s.kind)
          throw Error('Kayıt başlangıcı geçersiz.');
        s.kind = report.kind;
        s.packets = createPacketValidator(s.kind);
        clearTimeout(s.timer);
        update();
        return { ok: true };
      }
      if (report.action === 'chunk' && s.kind) {
        const packet = s.packets.read(report);
        const interruption = s.kind === 'mse' && s.window.inspect(packet);
        if (interruption) {
          await stop(tab, { interrupted: interruption });
          return { ok: false };
        }
        await s.journal.append(packet);
        if (Date.now() - s.notified > 200) {
          s.notified = Date.now();
          update();
        }
        return { ok: true };
      }
      if (report.action === 'interrupted' && s.kind === 'mse' && s.journal.info().parts) {
        await stop(tab, {
          interrupted:
            'Oynatma kesildi; eldeki aralık korundu. Kaydedilmemiş süre geri getirilmiş sayılmaz.',
        });
        return { ok: false };
      }
      if (
        report.action === 'complete' &&
        s.kind === 'blob' &&
        Number.isSafeInteger(report.expectedBytes) &&
        report.expectedBytes === s.journal.info().bytes
      ) {
        await stop(tab, { complete: true });
        return { ok: true };
      }
      throw Error('Kayıt durduruldu.');
    } catch {
      await discard('Kayıt kesildi veya sınır aşıldı. Eksik veri tamamlanmış dosya sayılmadı.', s);
      return { ok: false };
    }
  }
  return Object.freeze({
    initialize: () => cleanupByteJournals(path.join(stateDir, 'capture-staging')),
    start,
    stop,
    async save(tab) {
      const s = staged;
      if (!s || s.tab !== tab) throw Error('Önce geçerli bir kayıt bitir.');
      if (s.saving) return s.saving;
      if (s.picking) throw Error('Dosya seçimi zaten açık.');
      let output;
      s.picking = true;
      try {
        output = await pickOutput(s.title);
      } finally {
        s.picking = false;
      }
      if (!output) return null;
      if (staged !== s || closed || !ownsTab(tab)) throw Error('Kayıt değişti veya kapatıldı.');
      s.saving = (async () => {
        tab.byteRecordingResult = {
          ...publicState(s),
          state: 'saving',
          reason: 'Kayıt doğrulanıyor ve birleştiriliyor…',
        };
        update();
        try {
          const plan = {
            version: 2,
            kind: s.kind,
            complete: s.complete,
            interrupted: !!s.interrupted,
            expectedTypes: [...new Set(s.expectedTypes)],
            entries: s.result.entries,
          };
          const body = JSON.stringify(plan);
          if (Buffer.byteLength(body) > 2097152)
            throw Error('Kayıt zaman çizgisi sınırı aşıldı; parçalar korundu.');
          await fs.writeFile(path.join(s.result.folder, 'plan.json'), body, {
            encoding: 'utf8',
          });
          const result = await run({ op: 'capture-mux', folder: s.result.folder, output }, tab);
          if (staged === s) {
            staged = null;
            await s.journal.discard();
            tab.byteRecordingResult = {
              state: 'saved',
              reason: result.reencoded
                ? 'Kalite/codec geçişleri ortak biçime dönüştürülerek kaydedildi.'
                : s.complete
                  ? 'Blob dosyası kaydedildi.'
                  : 'Kaydedilen oynatma aralığı dosyaya aktarıldı.',
              bytes: s.result.bytes,
              parts: s.result.parts,
            };
          }
          await refresh();
          return result;
        } finally {
          s.saving = null;
          if (staged === s)
            tab.byteRecordingResult = {
              ...publicState(s),
              reason: 'Birleştirme tamamlanmadı; geçici parçalar korundu.',
            };
          update();
        }
      })();
      return s.saving;
    },
    message,
    info(tab) {
      const p = tab?.mediaTarget;
      const player = tab?.media.players?.find(
        (v) => v.id === p?.playerId && v.frameId === p?.frameId,
      );
      return {
        observedQuality: tab ? observedLabel(tab.media, player) : '',
        current: active?.tab === tab ? publicState(active) : tab?.byteRecordingResult || null,
        canStart:
          !closed &&
          !opening &&
          !active &&
          !staged?.saving &&
          !staged?.picking &&
          tab?.media.enabled &&
          tab.media.evidenceEnabled &&
          !!p?.src?.startsWith('blob:') &&
          (!p.src.startsWith('blob:akis-worker/') || !!workerRecorder(tab)) &&
          !['protected', 'changed', 'missing'].includes(p.status),
      };
    },
    async abort(tab, reason) {
      if (active?.tab === tab) await discard(reason);
      if (staged?.tab === tab) {
        const s = staged;
        if (s.saving) {
          await cancel(tab);
          await s.saving?.catch(() => {});
        }
        staged = null;
        await s.journal.discard();
        tab.byteRecordingResult = null;
      }
      tab.byteRecordingResult = null;
    },
    staged: (tab) => (staged?.tab === tab ? staged.result : null),
    async close() {
      closed = true;
      await discard();
      if (staged) {
        const s = staged;
        if (s.saving) {
          await cancel(s.tab);
          await s.saving?.catch(() => {});
        }
        staged = null;
        await s.journal.discard();
      }
    },
  });
}
module.exports = { createByteRecording };
