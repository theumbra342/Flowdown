'use strict';

async function evaluateFrame(frame, expression, timeoutMs = 750) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000)
    throw TypeError('Invalid frame timeout');
  if (frame.isDestroyed() || frame.detached) throw Error('Frame no longer available');
  let timer;
  try {
    return await Promise.race([
      frame.executeJavaScript(expression),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(Error('Frame evaluation timed out'), { code: 'frame-timeout' }),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function nativeIdentity(contents, frame) {
  try {
    if (
      !frame ||
      contents.isDestroyed() ||
      frame.isDestroyed() ||
      frame.detached ||
      frame.top?.frameTreeNodeId !== contents.mainFrame.frameTreeNodeId
    )
      return null;
    return {
      frameId: frame.frameTreeNodeId,
      processId: frame.processId,
      routingId: frame.routingId,
    };
  } catch {
    return null;
  }
}
function createFrameDocuments({ update, clearTarget, clearHighlight, onDocument = () => {} }) {
  const views = new Map();
  let timer = null;
  function drop(tab, frameId) {
    tab.mediaDocuments?.delete(frameId);
    for (const key of ['players', 'bindings', 'items', 'segments'])
      tab.media[key] = tab.media[key].filter((row) => row.frameId !== frameId);
    if (!tab.media.items.some((row) => row.id === tab.selected)) tab.selected = '';
    clearHighlight(frameId);
    if (tab.mediaTarget?.frameId === frameId) clearTarget(tab);
    if (tab.mediaScope && !tab.media.items.some((row) => row.id === tab.mediaScope))
      tab.mediaScope = '';
  }
  function prune(contents) {
    const entry = views.get(contents);
    if (!entry || contents.isDestroyed()) return;
    const { tab, frames } = entry;
    let current;
    try {
      current = contents.mainFrame.framesInSubtree;
    } catch {
      return;
    }
    const live = new Map(
      current.slice(0, 512).flatMap((frame) => {
        const id = nativeIdentity(contents, frame);
        return id ? [[id.frameId, frame]] : [];
      }),
    );
    let changed = false;
    const known = new Set([
      ...frames.keys(),
      ...(tab.mediaDocuments?.keys() || []),
      ...['players', 'bindings', 'items', 'segments'].flatMap((key) =>
        tab.media[key].map((row) => row.frameId).filter(Number.isInteger),
      ),
    ]);
    for (const frameId of known) {
      const frame = live.get(frameId),
        stored = frames.get(frameId);
      const identity = nativeIdentity(contents, frame || stored?.frame);
      if (
        (!frame && current.length <= 512) ||
        !identity ||
        (stored &&
          (stored.processId !== identity.processId || stored.routingId !== identity.routingId))
      ) {
        frames.delete(frameId);
        drop(tab, frameId);
        changed = true;
      }
    }
    if (changed) update();
  }
  function bind(tab, contents) {
    if (views.has(contents)) return;
    const destroyed = () => release(contents);
    views.set(contents, { tab, frames: new Map(), destroyed });
    contents.once('destroyed', destroyed);
    if (!timer) {
      timer = setInterval(() => {
        for (const wc of views.keys()) prune(wc);
      }, 1000);
      timer.unref();
    }
  }
  function register(tab, contents, frame, documentId, url) {
    const identity = nativeIdentity(contents, frame),
      entry = views.get(contents);
    if (
      !entry ||
      entry.tab !== tab ||
      !identity ||
      typeof documentId !== 'string' ||
      !documentId ||
      documentId.length > 100 ||
      url !== frame.url
    )
      return false;
    prune(contents);
    tab.mediaDocuments ??= new Map();
    const previous = tab.mediaDocuments.get(identity.frameId);
    if (!previous && tab.mediaDocuments.size >= 512) return false;
    if (previous?.id !== documentId) drop(tab, identity.frameId);
    tab.mediaDocuments.set(identity.frameId, {
      id: documentId,
      epoch: tab.epoch,
      processId: identity.processId,
      routingId: identity.routingId,
    });
    entry.frames.set(identity.frameId, { ...identity, frame });
    onDocument(contents);
    return true;
  }
  function valid(tab, contents, frame, documentId) {
    const identity = nativeIdentity(contents, frame),
      doc = identity && tab.mediaDocuments?.get(identity.frameId);
    return (
      !!doc &&
      doc.id === documentId &&
      doc.epoch === tab.epoch &&
      doc.processId === identity.processId &&
      doc.routingId === identity.routingId
    );
  }
  function navigating(contents, inPlace, main, processId, routingId) {
    if (inPlace) return;
    const entry = views.get(contents);
    if (!entry) return;
    const ids = main
      ? [...entry.frames.keys()]
      : [...entry.frames.values()]
          .filter((frame) => frame.processId === processId && frame.routingId === routingId)
          .flatMap(({ frame }) => {
            try {
              return frame.framesInSubtree.map((f) => f.frameTreeNodeId);
            } catch {
              return [];
            }
          });
    for (const frameId of ids) {
      drop(entry.tab, frameId);
      entry.frames.delete(frameId);
    }
    if (ids.length) update();
  }
  function records(contents) {
    prune(contents);
    const entry = views.get(contents);
    if (!entry) return [];
    return [...entry.frames.values()]
      .filter((row) =>
        valid(entry.tab, contents, row.frame, entry.tab.mediaDocuments.get(row.frameId)?.id),
      )
      .map((row) => ({
        ...row,
        documentId: entry.tab.mediaDocuments.get(row.frameId).id,
        epoch: entry.tab.epoch,
      }));
  }
  function lookup(contents, frameId) {
    const entry = views.get(contents),
      row = entry?.frames.get(frameId);
    const doc = entry?.tab.mediaDocuments?.get(frameId);
    if (!row || !doc || !valid(entry.tab, contents, row.frame, doc.id)) return null;
    return { ...row, documentId: doc.id, epoch: entry.tab.epoch };
  }
  function release(contents) {
    const entry = views.get(contents);
    if (!entry) return;
    views.delete(contents);
    contents.removeListener('destroyed', entry.destroyed);
    entry.tab.mediaDocuments?.clear();
    entry.frames.clear();
    // No closed/sleeping view may retain private manifests, player URLs or cached analyses.
    for (const key of ['items', 'players', 'bindings', 'segments']) entry.tab.media[key] = [];
    entry.tab.selected = '';
    entry.tab.mediaScope = '';
    clearTarget(entry.tab);
    clearHighlight();
    if (!views.size) {
      clearInterval(timer);
      timer = null;
    }
  }
  return Object.freeze({
    bind,
    release,
    register,
    valid,
    prune,
    navigating,
    records,
    lookup,
    close() {
      for (const wc of views.keys()) release(wc);
    },
    snapshot: () => ({ views: views.size, timerActive: timer !== null }),
  });
}

module.exports = { nativeIdentity, createFrameDocuments, evaluateFrame };
