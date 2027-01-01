'use strict';
// Describe the selected evidence, never every stream on a site.
function protocolInfo(item, player = {}) {
  const status = (kind, label, browser, explanation = '') => ({
    kind,
    label,
    browser,
    explanation,
  });
  if (player.drm || item.drm)
    return status('protected', 'Korumalı medya', false, 'DRM korumalı medya desteklenmiyor.');
  if (item.requiresValidation)
    return status(
      'opaque',
      'Uzantısız oynatıcı kaynağı',
      true,
      'Bu site için doğrulama açık. İndirmeden önce kaynağın dosya türü doğrulanacak.',
    );
  if (item.mime === 'application/vnd.yt-ump')
    return status(
      'ump',
      'UMP / özel ikili aktarım',
      false,
      'Yerel SABR için YouTube oynatıcısını seçip mevcut oturum izniyle incele. Diğer UMP türleri desteklenmeyebilir.',
    );
  if (item.requestMethod && item.requestMethod !== 'GET')
    return status(
      'non-get',
      'Özel istek: ' + item.requestMethod,
      false,
      'Bu istek GET olarak tekrar oynatılamaz. Mevcut oynatma kaydı veya yt-dlp seçeneğini kullan.',
    );
  if (['HLS', 'DASH'].includes(item.kind))
    return status(item.kind.toLowerCase(), 'Standart ' + item.kind, true);
  if (item.kind === 'Dosya') return status('direct', 'Doğrudan medya kaynağı', true);
  let youtube = false;
  try {
    youtube = /(^|\.)youtube\.com$/.test(new URL(player.pageURL || item.url).hostname);
  } catch {}
  if (youtube && (item.pageSource || player.src?.startsWith('blob:')))
    return status(
      'youtube-unresolved',
      'YouTube: SABR veya standart kaynak',
      false,
      'Mevcut oturum ile inceleme, oynatıcının SABR yapılandırmasını doğrular. Sunucu doğrulaması gerekiyorsa yt-dlp alternatifini dene.',
    );
  if (player.src?.startsWith('blob:akis-worker/'))
    return status(
      'worker',
      'Worker oynatıcısı',
      false,
      'Doğrulanmış HLS/DASH adresi gerekir. Worker ham bayt kaydı henüz desteklenmiyor.',
    );
  return status(
    'unresolved',
    'Kaynak eşleştirme bekleniyor',
    false,
    'Videoyu oynatıp yeniden yakala; ham kayıt veya yt-dlp alternatifini kullan.',
  );
}
module.exports = { protocolInfo };
