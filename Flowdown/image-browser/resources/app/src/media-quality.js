'use strict';
// Stable observed format identity. Playback position, append counts and buffered ranges
// must not invalidate analysis every time another segment arrives.
function observedQuality(state, player) {
  const binding = state.bindings?.find(
    (b) =>
      b.frameId === player?.frameId &&
      b.playerSrc === player?.src &&
      (!player?.documentId || b.documentId === player.documentId),
  );
  return {
    width: player?.width || 0,
    height: player?.height || 0,
    buffers: (binding?.mse?.buffers || []).map((b) => ({
      id: b.id,
      generation: b.generation,
      mime: b.mime,
      status: b.status,
      tracks: b.tracks,
    })),
  };
}
function qualityRevision(state, player) {
  return JSON.stringify(observedQuality(state, player));
}
function observedLabel(state, player) {
  const observed = observedQuality(state, player),
    tracks = observed.buffers.flatMap((b) => b.tracks || []),
    height = tracks.find((t) => t.type === 'video' && t.height)?.height || observed.height,
    codecs = [...new Set(tracks.map((t) => t.codec).filter(Boolean))];
  return (
    (height ? height + 'p' : 'Çözünürlük bilinmiyor') +
    (codecs.length ? ' · ' + codecs.join(' + ') : '') +
    ' · Yalnız gözlenen oynatma; diğer kaliteler ve ses dili bilinmiyor'
  );
}
module.exports = { qualityRevision, observedLabel };
