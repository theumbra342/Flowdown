'use strict';
const { installMediaInit } = require('./media-init');
installMediaInit();
// Re-read container facts in the native owner. Page-provided timing/codec hints
// must not be the authority for what FFmpeg will later open.
function createPacketValidator(kind) {
  const readers = new Map();
  return {
    clear: () => readers.clear(),
    read(packet) {
      if (
        !/^(buffer:\d{1,12}|blob:1)$/.test(packet.bufferId) ||
        !(packet.bytes instanceof ArrayBuffer) ||
        !packet.bytes.byteLength ||
        packet.bytes.byteLength > 4194304
      )
        throw Error('Geçersiz native kayıt paketi.');
      if (!readers.has(packet.bufferId)) {
        if (readers.size >= 16) throw Error('Kayıt iz sınırı aşıldı.');
        readers.set(packet.bufferId, globalThis.__akisMediaInit.create());
      }
      const facts = readers.get(packet.bufferId).push(packet.bytes);
      if (facts.tracks.some((t) => t.protected)) throw Error('Korumalı kayıt verisi reddedildi.');
      if (facts.status !== 'ready' || !['mp4', 'webm'].includes(facts.format))
        throw Error('Kayıt kapsayıcısı native doğrulamadan geçmedi.');
      return {
        ...packet,
        format: facts.format,
        generation: facts.generation,
        init: facts.events.some((e) => e.kind === 'init'),
        types: [
          ...new Set(facts.tracks.map((t) => t.type).filter((t) => ['audio', 'video'].includes(t))),
        ],
        fragments:
          kind === 'blob'
            ? []
            : facts.events
                .filter((e) => e.kind === 'media')
                .flatMap((e) => e.tracks)
                .map((t) => ({
                  id: t.id,
                  type: facts.tracks.find((v) => v.id === t.id)?.type,
                  start: t.start,
                  end: t.end,
                  clock: t.clock,
                }))
                .slice(0, 32),
      };
    },
  };
}
module.exports = { createPacketValidator };
