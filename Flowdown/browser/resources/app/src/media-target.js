'use strict';
const { Menu } = require('electron'),
  crypto = require('node:crypto'),
  capture = require('./media-capture');
const { describeEvidence } = require('./media-feedback');
// A manual selection never falls back to an unrelated candidate or a generic page URL.
exports.createMediaTargeting = (ctx) => {
  let menu = null,
    menuCount = 0,
    lastContext = null;
  const player = (t, frameId, id) =>
    t.media.players.find((p) => p.frameId === frameId && p.id === id);
  const frame = (t, id) =>
    ctx.contents(t)?.mainFrame.framesInSubtree.find((f) => f.frameTreeNodeId === id);
  function reconcile(t) {
    const target = t?.mediaTarget;
    if (!target) return null;
    if (target.epoch !== t.epoch) {
      clear(t);
      return null;
    }
    const p = player(t, target.frameId, target.playerId);
    target.itemId = '';
    target.evidence = '';
    target.strength = 'none';
    target.label = '';
    if (!p) {
      target.status = 'missing';
      target.message = 'Seçtiğin oynatıcı kaldırıldı. Medyayı yeniden sağ tıkla seç.';
    } else if (
      (target.documentId && p.documentId !== target.documentId) ||
      (target.src && p.src !== target.src) ||
      (target.title && p.title && target.title !== p.title) ||
      (target.duration &&
        p.duration &&
        Math.abs(target.duration - p.duration) > Math.max(2, target.duration * 0.01))
    ) {
      target.status = 'changed';
      target.message = 'Oynatıcının kaynağı değişti. Yanlış videoyu indirmemek için yeniden seç.';
    } else if (p.drm) {
      target.status = 'protected';
      target.message = 'Bu oynatıcı DRM korumalı; indirme desteklenmiyor.';
    } else {
      if (!target.src && p.src) target.src = p.src;
      if (!target.duration && p.duration) target.duration = p.duration;
      p.strict = true;
      const item = capture.preferred(t.media, target.frameId, target.playerId);
      if (t.media.evidenceEnabled) {
        Object.assign(target, describeEvidence(p.evidence));
        if (target.status === 'ready' && item && !item.pageSource) {
          target.itemId = item.id;
          target.evidence = p.match;
        }
      } else if (item && !item.pageSource) {
        target.status = 'ready';
        target.itemId = item.id;
        target.evidence = p.match || 'direct';
        target.strength = 'strong';
        target.message = 'Seçtiğin oynatıcının medya kaynağı doğrulandı.';
      } else {
        Object.assign(target, describeEvidence(null));
      }
    }
    t.mediaScope = target.itemId || 'target:' + target.token;
    t.selected = target.itemId;
    return target;
  }
  function info(t) {
    const target = reconcile(t);
    return target
      ? {
          token: target.token,
          status: target.status,
          title: target.title,
          playerType: target.playerType,
          sourceType: target.src?.startsWith('blob:') ? 'Parçalı yayın' : 'Doğrudan kaynak',
          message: target.message,
          evidence: target.evidence || '',
          itemId: target.itemId,
          strength: target.strength,
          label:
            target.label ||
            {
              changed: 'Kaynak değişti',
              missing: 'Oynatıcı kaldırıldı',
              protected: 'DRM korumalı',
            }[target.status] ||
            '',
        }
      : null;
  }
  async function select(t, frameId, id, expected) {
    if (ctx.isImageMode?.(t)) throw Error('Bu işlem için video indirme moduna geç.');
    const p = player(t, frameId, id),
      f = frame(t, frameId);
    if (
      !ctx.tabs.includes(t) ||
      t.epoch !== expected.epoch ||
      !p ||
      !f ||
      f.url !== expected.frameURL ||
      p.src !== expected.src ||
      (expected.documentId && p.documentId !== expected.documentId)
    )
      throw Error('Oynatıcı değişti. Medyayı yeniden sağ tıkla seç.');
    clear(t);
    t.media.enabled = true;
    ctx.resumeCapture?.(t);
    p.strict = true;
    p.eligible = !!p.src;
    t.mediaTarget = {
      token: crypto.randomUUID(),
      epoch: t.epoch,
      frameId,
      playerId: id,
      documentId: p.documentId || '',
      src: p.src,
      title: p.title || 'Seçilen medya',
      duration: p.duration,
      playerType: p.playerType || 'HTML medya',
      created: Date.now(),
      status: 'waiting',
      itemId: '',
    };
    f.send('akis:media-select', { playerId: id, token: t.mediaTarget.token });
    reconcile(t);
    await ctx.switchTab(t.id);
    if (ctx.isImageMode?.(t) || !t.mediaTarget) return null;
    ctx.update();
    ctx.getWin(t).webContents.send('akis:media-open', { target: t.mediaTarget.token });
    return info(t);
  }
  function context(t, frameId, id) {
    if (ctx.isImageMode?.(t)) return false;
    const p = player(t, frameId, id),
      f = frame(t, frameId);
    if (!p || !f) return false;
    const expected = { epoch: t.epoch, src: p.src, frameURL: f.url, documentId: p.documentId },
      at = Date.now();
    lastContext = { tabId: t.id, frameId, src: p.src, at };
    const run = (fn) => () =>
      Promise.resolve()
        .then(fn)
        .catch((e) => ctx.update(e.message));
    menu = require('./browser-language').buildMenu(Menu, [
      {
        label: 'Bu medyayı yakala',
        enabled: !p.drm,
        click: run(() => select(t, frameId, id, expected)),
      },
      { label: p.drm ? 'DRM korumalı medya' : p.title || 'Seçilen medya', enabled: false },
      { label: p.playerType || 'HTML medya oynatıcısı', enabled: false },
      { type: 'separator' },
      {
        label: 'Bulunan medyaları göster',
        click: run(async () => {
          clear(t);
          await ctx.switchTab(t.id);
          if (!t.closing) ctx.getWin(t).webContents.send('akis:media-open');
        }),
      },
    ]);
    menuCount++;
    menu.popup({ window: ctx.getWin(t) });
    return true;
  }
  function nativeContext(t, params) {
    const frameId = params.frame?.frameTreeNodeId;
    if (!Number.isInteger(frameId)) return false;
    if (
      lastContext?.tabId === t.id &&
      lastContext.frameId === frameId &&
      lastContext.src === params.srcURL &&
      ['video', 'audio'].includes(params.mediaType) &&
      Date.now() - lastContext.at < 700
    )
      return true;
    if (!['video', 'audio'].includes(params.mediaType) || !params.srcURL) return false;
    const candidates = t.media.players.filter(
      (p) => p.frameId === frameId && p.src === params.srcURL,
    );
    return candidates.length === 1 ? context(t, frameId, candidates[0].id) : false;
  }
  function clear(t) {
    if (!t) return;
    const target = t.mediaTarget;
    ctx.clearHighlight?.(t);
    if (target) {
      const p = player(t, target.frameId, target.playerId);
      if (p) p.strict = false;
      try {
        frame(t, target.frameId)?.send('akis:media-select', { clear: true });
      } catch {}
    }
    t.mediaTarget = null;
    t.mediaScope = '';
    ctx.update();
  }
  function closed(t) {
    clear(t);
    if (lastContext?.tabId === t.id) {
      try {
        menu?.closePopup(ctx.getWin(t));
      } catch {}
      menu = null;
      lastContext = null;
    }
  }
  return {
    context,
    nativeContext,
    select,
    reconcile,
    info,
    clear,
    closed,
    close: () => {
      try {
        menu?.closePopup(ctx.getWin());
      } catch {}
      menu = null;
      lastContext = null;
    },
    getMenu: () => menu,
    getMenuCount: () => menuCount,
  };
};
