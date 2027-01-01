'use strict';
const { evaluateFrame } = require('./frame-documents');
const MAX_HTML = 512 * 1024;
// Static read only: never evaluate extractor-provided JavaScript or navigate another page.
const SNAPSHOT = `(()=>{const html=document.documentElement?.outerHTML;return typeof html==='string'&&html.length<=${MAX_HTML}?html:null})()`;

function address(value) {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password)
    throw Error('Chromium sayfa adresi geçersiz.');
  url.hash = '';
  return url.href;
}

async function readChromiumPage(tab, item, withSession, { lookup, validate }) {
  validate();
  if (!withSession)
    throw Object.assign(
      Error(
        'Açık Chromium sayfasını kullanmak için oturum izni gerekiyor. Tarayıcının medya menüsünde “Bu sitenin oturumunu kullan” seçeneğiyle yeniden incele.',
      ),
      { code: 'SESSION_REQUIRED' },
    );
  if (item.kind !== 'Sayfa')
    throw Error('PhantomJS isteyen sayfayı tarayıcıda açıp videoyu yeniden seç.');
  const source = address(item.url);
  const record = lookup(tab, item.frameId);
  const documentId =
    item.documentId ||
    item.documentProof?.documentId ||
    tab.media.players.find(
      (player) => player.frameId === item.frameId && player.id === item.sourcePlayerId,
    )?.documentId;
  if (!record || !documentId || record.documentId !== documentId)
    throw Error('Seçilen sayfanın belgesi doğrulanamadı; videoyu yeniden yakala.');
  function current() {
    validate();
    const now = lookup(tab, item.frameId);
    if (
      !now ||
      now.documentId !== documentId ||
      now.frame !== record.frame ||
      now.epoch !== record.epoch ||
      address(record.frame.url) !== source
    )
      throw Error('Chromium sayfası değişti; eski sayfa bilgisi kullanılmadı.');
  }
  current();
  const html = await evaluateFrame(record.frame, SNAPSHOT, 2000);
  current();
  if (typeof html !== 'string' || !html || Buffer.byteLength(html, 'utf8') > MAX_HTML)
    throw Error(
      'Chromium sayfası okunamadı veya boyut sınırını aşıyor. Tarayıcıyla medya yakalamayı dene.',
    );
  return { version: 1, url: source, html, capturedAt: Date.now() };
}
module.exports = { readChromiumPage, MAX_HTML };
