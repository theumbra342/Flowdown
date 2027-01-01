'use strict';
const crypto = require('node:crypto');
// Keep continuity across init generations; actual gaps still end the clip.
function createRecordingWindow() {
  const contracts = new Map(),
    timelines = new Map(),
    seen = new Map();
  function inspect(packet) {
    const contract = [...(packet.types || [])].sort().join(',');
    if (contracts.has(packet.bufferId) && contracts.get(packet.bufferId) !== contract)
      return 'Oynatıcının iz türü değişti; önceki aralık korundu.';
    const fragments = packet.fragments || [];
    if (fragments.length) {
      const key = JSON.stringify([packet.bufferId, packet.generation, fragments]);
      const hash = crypto.createHash('sha256').update(Buffer.from(packet.bytes)).digest('hex');
      if (seen.has(key))
        return seen.get(key) === hash
          ? ''
          : 'Aynı zamandaki parçanın içeriği değişti; önceki aralık korundu.';
      const next = new Map(timelines);
      for (const f of fragments) {
        const track = packet.bufferId + ':' + (f.type || f.id),
          previous = next.get(track);
        if (previous && Math.abs(f.start - previous.end) > 0.08)
          return 'Oynatma zamanında boşluk veya sıra değişimi görüldü; boşluktan önceki aralık korundu.';
        next.set(track, { start: previous?.start ?? f.start, end: f.end });
      }
      for (const [track, interval] of next) timelines.set(track, interval);
      seen.set(key, hash);
      if (seen.size > 512) seen.delete(seen.keys().next().value);
    }
    contracts.set(packet.bufferId, contract);
    return '';
  }
  return { inspect };
}
module.exports = { createRecordingWindow };
