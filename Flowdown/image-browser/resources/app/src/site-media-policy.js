'use strict';
const { origin } = require('./browser-library');

function createSiteMediaPolicy({ tabs, libraryFor, capture, cancel, clearTarget, update }) {
  function info(tab) {
    const available = !!tab && !tab.home && !tab.internal && !!origin(tab.url);
    return {
      available,
      enabled: available && libraryFor(tab).extensionless(tab.url),
      private: tab?.private === true,
    };
  }
  function apply(tab) {
    const enabled = info(tab).enabled;
    tab.media.allowOpaquePlayer = enabled;
    if (!enabled) tab.media.items = tab.media.items.filter((i) => !i.requiresValidation);
  }
  return {
    info,
    apply,
    async set(tab, enabled) {
      if (!info(tab).available || typeof enabled !== 'boolean')
        throw Error('Geçerli bir site ve aç/kapat seçimi gerekiyor.');
      const library = libraryFor(tab),
        site = origin(tab.url);
      library.extensionless(tab.url, enabled);
      for (const current of tabs()) {
        if (libraryFor(current) !== library || origin(current.url) !== site) continue;
        current.analysisGeneration = (current.analysisGeneration || 0) + 1;
        await cancel(current);
        clearTarget(current);
        current.media.items = current.media.items.filter((i) => !i.requiresValidation);
        apply(current);
        // Re-evaluate existing native player reports; the user needn't reload the site.
        for (const player of [...current.media.players])
          capture.player(
            current.media,
            player,
            player.frameId,
            player.pageURL,
            player.documentId,
          );
      }
      update();
      return info(tab);
    },
  };
}
module.exports = { createSiteMediaPolicy };
