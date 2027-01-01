'use strict';
const { evaluateFrame } = require('./frame-documents');
function videoId(value) {
  try {
    const u = new URL(value);
    if (!/^https?:$/.test(u.protocol) || !/(^|\.)youtube(?:-nocookie)?\.com$/.test(u.hostname))
      return null;
    const id =
      u.pathname === '/watch'
        ? u.searchParams.get('v')
        : /^\/(?:embed|shorts)\/([\w-]{11})/.exec(u.pathname)?.[1];
    return /^[\w-]{11}$/.test(id || '') ? id : null;
  } catch {
    return null;
  }
}
// Only the current public player response and selected fields cross the renderer boundary.
const READ = `(()=>{
 const r=document.querySelector('#movie_player')?.getPlayerResponse?.()||window.ytInitialPlayerResponse;
 if(!r?.streamingData?.serverAbrStreamingUrl)return null;
 const c=window.ytcfg?.get?.('INNERTUBE_CONTEXT')?.client||{};
 const config=r.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig;
 const formats=(r.streamingData.adaptiveFormats||[]).slice(0,96).map(f=>({itag:f.itag,lastModified:f.lastModified,xtags:f.xtags,mimeType:f.mimeType,bitrate:f.bitrate,width:f.width,height:f.height,fps:f.fps,contentLength:f.contentLength,approxDurationMs:f.approxDurationMs,audioQuality:f.audioQuality,audioTrack:f.audioTrack,audioChannels:f.audioChannels}));
 return JSON.stringify({version:1,videoId:r.videoDetails?.videoId,title:r.videoDetails?.title,duration:r.videoDetails?.lengthSeconds,live:!!r.videoDetails?.isLiveContent,drm:!!r.streamingData.drmFamilies?.length,playability:r.playabilityStatus?.status,url:r.streamingData.serverAbrStreamingUrl,config,formats,clientInfo:{clientName:Number(window.ytcfg?.get?.('INNERTUBE_CONTEXT_CLIENT_NAME')||1),clientVersion:c.clientVersion,osName:c.osName,osVersion:c.osVersion,hl:c.hl,gl:c.gl},visitorData:c.visitorData});
})()`;
async function readSabrPage(tab, item, withSession, { lookup, validate }) {
  const id = videoId(item.url) || videoId(item.referer);
  if (!withSession || !id) return null;
  validate();
  const record = lookup(tab, item.frameId);
  const player = tab.media.players.find(
    (p) => p.frameId === item.frameId && p.id === item.sourcePlayerId,
  );
  const documentId = item.documentId || player?.documentId;
  if (
    !record ||
    !documentId ||
    record.documentId !== documentId ||
    videoId(record.frame.url) !== id
  )
    throw Error('SABR oynatıcısının belgesi doğrulanamadı; yeniden seç.');
  const text = await evaluateFrame(record.frame, READ, 2000);
  validate();
  if (lookup(tab, item.frameId)?.documentId !== documentId)
    throw Error('SABR sayfası değişti.');
  if (text == null) return null;
  if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024)
    throw Error('SABR sayfa bilgisi çok büyük.');
  const data = JSON.parse(text);
  if (data.videoId !== id) throw Error('SABR başka video döndürdü.');
  return { ...data, capturedAt: Date.now() };
}
module.exports = { readSabrPage, videoId };
