export function webUrl(raw) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Bir video web sayfası aç.');
  return url;
}
export function permissionPattern(raw) {
  const url = webUrl(raw);
  const host = url.hostname.toLowerCase();
  const root = ['youtube.com', 'x.com'].find((site) => host === site || host.endsWith(`.${site}`));
  if (!root) throw new Error('Oturum aktarımı yalnızca YouTube ve X için destekleniyor.');
  return `${url.protocol}//${root.includes('.') ? '*.' : ''}${root}/*`;
}
export function siteCookies(cookies, raw) {
  const host = webUrl(raw).hostname.toLowerCase();
  return cookies
    .filter((cookie) => {
      if (cookie.partitionKey) return false;
      const domain = cookie.domain.replace(/^\./, '').toLowerCase();
      return host === domain || (!cookie.hostOnly && host.endsWith(`.${domain}`));
    })
    .map(({ domain, name, value, path, secure, httpOnly, hostOnly, expirationDate }) => ({
      domain,
      name,
      value,
      path,
      secure,
      httpOnly,
      hostOnly,
      expirationDate,
    }));
}
export function requestPayload(tab, cookies, withSession, userAgent) {
  webUrl(tab.url);
  const payload = { op: 'send', url: tab.url, withSession: !!withSession };
  if (withSession) {
    permissionPattern(tab.url);
    payload.cookies = siteCookies(cookies, tab.url);
    payload.userAgent = userAgent;
    if (!payload.cookies.length)
      throw new Error(
        'Bu sayfa için çerez bulunamadı. Siteye giriş yap veya yalnızca linki gönder.',
      );
  }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > 450000)
    throw new Error('Bu sitenin oturumu aktarım sınırını aşıyor.');
  return payload;
}
