'use strict';
const CATEGORIES = ['history', 'cookies', 'cache', 'downloads', 'siteSettings', 'hostedData'];
const PERIODS = {
  quarter: 15 * 60000,
  hour: 3600000,
  day: 86400000,
  week: 7 * 86400000,
  month: 28 * 86400000,
  all: Infinity,
};
const clean = (value) =>
  Object.fromEntries(CATEGORIES.map((key) => [key, value?.[key] === true]));
function range(period, now = Date.now()) {
  if (!Object.hasOwn(PERIODS, period)) throw Error('Geçersiz temizleme aralığı.');
  return { since: period === 'all' ? 0 : Math.max(0, now - PERIODS[period]), until: now };
}
function createBrowsingData({
  library,
  session,
  cookies,
  permissions,
  downloads,
  save,
  update,
}) {
  let pending = null;
  async function perform(selection, period, allTimeSiteData) {
    const chosen = clean(selection),
      span = range(period);
    if (!Object.values(chosen).some(Boolean))
      throw Error('Temizlenecek en az bir veri türü seç.');
    const unscoped = ['cookies', 'cache', 'siteSettings', 'hostedData'].filter(
      (key) => chosen[key],
    );
    if (period !== 'all' && unscoped.length && !allTimeSiteData)
      throw Error(
        'Çerez, site verisi, önbellek ve site ayarları tüm zamanlardan temizlenir. Bu kapsamı onayla.',
      );
    const removed = {};
    try {
      // Clear the queue first. A service error must not silently erase browser data.
      if (chosen.downloads) removed.downloads = (await downloads.clearHistory(span)).removed;
      const dataTypes = [
        ...(chosen.cookies ? ['cookies', 'localStorage', 'indexedDB', 'webSQL'] : []),
        ...(chosen.cache ? ['cache'] : []),
        ...(chosen.hostedData ? ['serviceWorkers', 'fileSystems'] : []),
      ];
      if (dataTypes.length) {
        await session.clearData({ dataTypes });
        if (chosen.cookies) await cookies.save();
      }
      if (chosen.history) {
        const before = library.data.history.length;
        library.data.history = library.data.history.filter(
          (h) => h.time < span.since || h.time > span.until,
        );
        removed.history = before - library.data.history.length;
        if (period === 'all') {
          library.data.dismissedRecent = [];
          library.data.siteIcons = {};
        }
      }
      if (chosen.siteSettings) {
        for (const key of ['permissions', 'zoom', 'adblockSites']) library.data[key] = {};
        for (const key of ['adblockExceptions', 'extensionlessSites']) library.data[key] = [];
        permissions.once.clear();
      }
      save();
      update();
      return {
        removed,
        unscoped,
        message: 'Seçilen veriler temizlendi. İndirilen dosyalar ve devam eden işler korundu.',
      };
    } catch (error) {
      save();
      update();
      throw Error(
        'Temizleme tamamen bitmedi; bazı seçili veriler temizlenmiş olabilir. ' +
          error.message,
      );
    }
  }
  function apply(selection, period, allTimeSiteData = false) {
    if (pending) return Promise.reject(Error('Temizleme sürüyor.'));
    pending = perform(selection, period, allTimeSiteData).finally(() => {
      pending = null;
    });
    return pending;
  }
  return {
    apply,
    async info() {
      return {
        exit: clean(library.data.clearOnExit),
        history: library.data.history.length,
        cookies: (await session.cookies.get({})).length,
        siteSettings: new Set([
          ...Object.keys(library.data.permissions),
          ...Object.keys(library.data.adblockSites),
        ]).size,
      };
    },
    setExit(value) {
      library.data.clearOnExit = clean(value);
      save();
      return clean(value);
    },
    async onExit() {
      // Finish an explicit clear first, then apply the complete saved exit policy.
      if (pending) await pending.catch(() => {});
      const selection = clean(library.data.clearOnExit);
      if (Object.values(selection).some(Boolean)) return apply(selection, 'all', true);
    },
  };
}
module.exports = { CATEGORIES, PERIODS, clean, range, createBrowsingData };
