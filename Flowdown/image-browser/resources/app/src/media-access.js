'use strict';
function accessError(status, withSession) {
  const gone = status === 410;
  const code = gone
    ? 'SOURCE_GONE'
    : !withSession
      ? 'SESSION_REQUIRED'
      : status === 401
        ? 'AUTH_EXPIRED'
        : 'ACCESS_DENIED';
  const message = gone
    ? 'Sunucu bu yayın adresine 410 (Gone) döndürdü; adresin süresi dolmuş veya erişim koşulları değişmiş olabilir. Sayfayı yenileyip videoyu oynat ve “Bu medyayı yakala” ile tekrar seç. Daha önce eklenmiş indirme varsa İndirilenler’de “Tarayıcıdan yeniden yakala” seçeneğini kullan.'
    : !withSession
      ? `Site erişimi reddetti (${status}). “Bu sitenin oturumunu kullan” seçeneğini açıp tekrar incele.`
      : status === 401
        ? 'Oturum geçersiz veya süresi dolmuş (401). Sitede yeniden oturum açıp medyayı yakala.'
        : 'Site bu isteğe izin vermiyor (403). Oturumu ve erişim iznini kontrol edip medyayı yeniden yakala.';
  return Object.assign(Error(message), { code, status });
}
function requestOrigin(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
      ? url.origin
      : '';
  } catch {
    return '';
  }
}
module.exports = { accessError, requestOrigin };
