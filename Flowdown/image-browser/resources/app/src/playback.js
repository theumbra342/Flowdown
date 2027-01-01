'use strict';
// Runs inside the page; its registry contains DOM media elements only, never a privileged bridge.
function inspect(action) {
  const key = '__akisPlaybackRegistry23';
  if (!window[key])
    Object.defineProperty(window, key, {
      value: { ids: new WeakMap(), sequence: 0 },
      writable: false,
    });
  const registry = window[key],
    elements = Array.from(document.querySelectorAll('audio,video')).slice(0, 50);
  for (const element of elements)
    if (!registry.ids.has(element)) registry.ids.set(element, String(++registry.sequence));
  const ranges = (element) => {
    let min = 0,
      max = Number.isFinite(element.duration) ? element.duration : 0;
    try {
      if (element.seekable.length) {
        const start = element.seekable.start(0),
          end = element.seekable.end(element.seekable.length - 1);
        if (end > start) {
          min = start;
          max = end;
        }
      }
    } catch {}
    return { min, max };
  };
  if (action) {
    const element = elements.find((e) => registry.ids.get(e) === action.id);
    if (!element) throw Error('Oynatıcı artık bu sayfada değil.');
    const range = ranges(element);
    switch (action.op) {
      case 'play':
        return element.play().then(() => true);
      case 'pause':
        element.pause();
        return true;
      case 'seek':
        if (!Number.isFinite(action.value) || range.max <= range.min)
          throw Error('Bu yayında süre değiştirilemiyor.');
        element.currentTime = Math.max(range.min, Math.min(range.max, action.value));
        return true;
      case 'mute':
        element.muted = !element.muted;
        return true;
      case 'volume':
        if (!Number.isFinite(action.value)) throw Error('Geçersiz ses seviyesi.');
        element.volume = Math.max(0, Math.min(1, action.value));
        return true;
      case 'pip':
        if (element.tagName !== 'VIDEO' || !document.pictureInPictureEnabled)
          throw Error('Bu oynatıcı küçük pencereyi desteklemiyor.');
        return document.pictureInPictureElement === element
          ? document.exitPictureInPicture()
          : element.requestPictureInPicture().then(() => true);
      default:
        throw Error('Geçersiz medya işlemi.');
    }
  }
  return elements
    .filter((e) => e.currentSrc && (!e.paused || e.currentTime > 0 || e.played.length))
    .map((e) => ({
      id: registry.ids.get(e),
      title: String(navigator.mediaSession?.metadata?.title || e.title || document.title).slice(
        0,
        200,
      ),
      artist: String(navigator.mediaSession?.metadata?.artist || '').slice(0, 150),
      playing: !e.paused && !e.ended,
      current: Number.isFinite(e.currentTime) ? e.currentTime : 0,
      live: !Number.isFinite(e.duration),
      ...ranges(e),
      volume: e.volume,
      muted: e.muted,
      video: e.tagName === 'VIDEO',
      pip: e.tagName === 'VIDEO' && !!document.pictureInPictureEnabled,
    }));
}
const source = '(' + inspect.toString() + ')';
class Playback {
  constructor(tabs, changed) {
    this.tabs = tabs;
    this.changed = changed;
    this.items = [];
    this.targets = new Map();
    this.busy = false;
    this.audible = false;
  }
  async poll() {
    if (this.busy) return;
    this.busy = true;
    const items = [],
      targets = new Map();
    try {
      await Promise.allSettled(
        this.tabs.map(async (tab) => {
          const wc = tab.view?.webContents;
          if (
            !wc ||
            wc.isDestroyed() ||
            tab.sleeping ||
            ((tab.home || tab.internal) && !wc.isCurrentlyAudible()) ||
            (!tab.media.players.length && !wc.isCurrentlyAudible())
          )
            return;
          const epoch = tab.epoch;
          await Promise.allSettled(
            wc.mainFrame.framesInSubtree
              .slice(0, 30)
              .filter((f) => /^https?:/.test(f.url))
              .map(async (frame) => {
                let timer;
                try {
                  const records = await Promise.race([
                    frame.executeJavaScript(source + '()'),
                    new Promise((_, reject) => {
                      timer = setTimeout(() => reject(Error('timeout')), 1200);
                    }),
                  ]);
                  if (tab.epoch !== epoch || !this.tabs.includes(tab) || !Array.isArray(records))
                    return;
                  for (const p of records.slice(0, 50)) {
                    if (!p || typeof p.id !== 'string') continue;
                    const key = tab.id + ':' + epoch + ':' + frame.frameTreeNodeId + ':' + p.id;
                    const record = {
                      key,
                      tabId: tab.id,
                      title: String(p.title || tab.title).slice(0, 200),
                      site: new URL(tab.url).hostname,
                      artist: String(p.artist || '').slice(0, 150),
                      playing: p.playing === true,
                      audible: wc.isCurrentlyAudible(),
                      current: Number.isFinite(p.current) ? p.current : 0,
                      min: Number.isFinite(p.min) ? p.min : 0,
                      max: Number.isFinite(p.max) ? p.max : 0,
                      live: p.live === true,
                      muted: p.muted === true,
                      volume: Number.isFinite(p.volume) ? p.volume : 1,
                      video: p.video === true,
                      pip: p.pip === true,
                    };
                    items.push(record);
                    targets.set(key, { tab, frame, id: p.id, epoch });
                  }
                } catch {
                } finally {
                  clearTimeout(timer);
                }
              }),
          );
        }),
      );
      items.sort(
        (a, b) => Number(b.playing) - Number(a.playing) || Number(b.audible) - Number(a.audible),
      );
      const audible = this.tabs.some((tab) => {
        const wc = tab.view?.webContents;
        return (
          wc && !wc.isDestroyed() && !tab.sleeping && wc.isCurrentlyAudible() && !wc.isAudioMuted()
        );
      });
      const changed =
        audible !== this.audible || JSON.stringify(items) !== JSON.stringify(this.items);
      this.audible = !!audible;
      this.items = items;
      this.targets = targets;
      if (changed) this.changed();
    } finally {
      this.busy = false;
    }
  }
  async action(data) {
    const target = this.targets.get(data.key);
    if (
      !target ||
      !this.tabs.includes(target.tab) ||
      target.tab.epoch !== target.epoch ||
      !target.tab.view ||
      target.tab.view.webContents.isDestroyed()
    )
      throw Error('Medya değişti; menüyü yeniden aç.');
    if (!['play', 'pause', 'seek', 'mute', 'volume', 'pip'].includes(data.op))
      throw Error('Geçersiz medya işlemi.');
    const result = await target.frame.executeJavaScript(
      source + '(' + JSON.stringify({ id: target.id, op: data.op, value: data.value }) + ')',
      true,
    );
    await this.poll();
    return result;
  }
}
module.exports = { Playback, inspect };
