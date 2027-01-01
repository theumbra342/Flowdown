'use strict';
// Shared by the media picker and download queue; no network or queue mutations here.
(() => {
  function schedule(settings = {}, now = Date.now()) {
    if (!settings.schedule_enabled) return { blocked: false, text: 'Başlangıç: Hemen' };
    const stamp = Number(settings.schedule_start) * 1000;
    if (!Number.isFinite(stamp) || stamp <= now)
      return {
        blocked: true,
        text: 'Başlangıç saati geçmişte veya boş. Yeni bir saat seç ya da zamanlamayı kapat.',
      };
    return {
      blocked: false,
      text: 'Başlangıç: ' + new Date(stamp).toLocaleString('tr-TR'),
    };
  }
  function issue(message) {
    const text = String(message?.message || message || '').toLowerCase();
    const matches = (pattern) => pattern.test(text);
    if (matches(/başlangıç|zamanlamayı/))
      return {
        kind: 'schedule',
        title: 'İndirme zamanlaması geçersiz',
        solution: 'Gelecekte bir saat seç veya hemen indirmek için zamanlamayı kapat.',
      };
    if (matches(/drm|sample-aes/))
      return {
        kind: 'unsupported',
        title: 'Bu koruma türü desteklenmiyor',
        solution: 'Bu içerik için indirme başlatılamıyor. Tekrar denemek korumayı kaldırmaz.',
      };
    if (
      message?.code === 'EXTRACTOR_PAGE_GONE' ||
      matches(/(?:video sayfasını okurken|unable to download webpage)[^\n]*410/)
    )
      return {
        kind: 'extractor-page',
        title: 'yt-dlp video sayfasını okuyamadı (410)',
        solution:
          'Bu hata oynayan medyanın bağlantısının eskidiğini kanıtlamaz. Videoyu tarayıcıda oynat; oturum paylaşımına izin veriyorsan medya menüsünde “Bu sitenin oturumunu kullan” seçeneğiyle yeniden incele.',
      };
    if (matches(/doğrulanamadı|eşleşmiyor|başka video|kimlik.*(değiş|uyuş)/))
      return {
        kind: 'identity',
        title: 'Seçilen video doğrulanamadı',
        solution:
          'Yanlış içerik indirilmemesi için işlem durdu. Sayfada istediğin videoyu oynatıp “Bu medyayı yakala” ile yeniden seç.',
      };
    if (matches(/410|süresi dol|geçersizleş|expired/))
      return {
        kind: 'expired',
        title: 'Medya bağlantısı artık geçerli olmayabilir',
        solution:
          'Sayfayı yenile, videoyu oynat ve kaynağı yeniden yakala. İçerik kaldırılmışsa bağlantı yenilemek yeterli olmaz.',
      };
    if (matches(/401|403|forbidden|oturum.*(gerek|geçersiz)|erişim.*(redd|ist)|sign in|login/))
      return {
        kind: 'access',
        title: 'Site erişim izni istiyor veya isteği reddediyor',
        solution:
          'Sayfanın tarayıcıda açıldığını kontrol et. Gerekliyse siteye giriş yap; kendi isteğinle “Bu sitenin oturumunu kullan” seçeneğini açıp yeniden yakala.',
      };
    if (matches(/429|çok fazla istek/))
      return {
        kind: 'rate',
        title: 'Site geçici istek sınırı uyguladı',
        solution:
          'Bir süre bekle. Sonra yeniden dene; gerekirse indirme ayarlarından bağlantı sayısını azalt.',
      };
    if (matches(/404|not found|bulunamadı/) && !matches(/video|medya|phantomjs|ffmpeg/))
      return {
        kind: 'missing',
        title: 'Kaynak bulunamadı',
        solution:
          'İçeriğin sayfada hâlâ açıldığını kontrol et. Silinen bir dosya tekrar denemeyle geri gelmez.',
      };
    if (matches(/disk|no space|permission denied|erişim engellendi|kayıt klasörü|yazma izni/))
      return {
        kind: 'storage',
        title: 'Dosya kaydedilemedi',
        solution:
          'Kayıt klasörünün yazılabilir olduğunu ve yeterli boş alan bulunduğunu kontrol et. Mevcut indirmenin klasörü yeni indirme ayarlarıyla değişmez.',
      };
    if (matches(/ffmpeg|birleştir|mux/))
      return {
        kind: 'merge',
        title: 'İndirme veya birleştirme tamamlanamadı',
        solution:
          'Ayrıntılardaki hata kaydını kontrol et. Disk alanı ve FFmpeg dosyaları sorunluysa düzeltip tekrar dene; kayıtları kaldırma.',
      };
    if (
      matches(
        /timeout|zaman aşım|bağlantı.*(sıfır|kesil)|connection.*(reset|refused)|curl.?35|ağa ulaşılamadı/,
      )
    )
      return {
        kind: 'network',
        title: 'Kaynakla bağlantı kurulamadı veya kesildi',
        solution:
          'İnternet bağlantısını ve sayfanın açıldığını kontrol edip yeniden dene. Sorun sürerse kaynağı tarayıcıdan yeniden yakala.',
      };
    if (matches(/medya bulun|video bulun|çözülemiyor|phantomjs|unable to extract|unsupported url/))
      return {
        kind: 'capture',
        title: 'İndirilebilir kaynak çözülemedi',
        solution:
          'Videoyu oynatıp yeniden seç. Başka bir tespit yöntemi deneyebilirsin; her site ve yayın biçimi desteklenmeyebilir.',
      };
    return {
      kind: 'unknown',
      title: 'İşlem tamamlanamadı',
      solution:
        'Aşağıdaki hata ayrıntısını kontrol et. Sorunu giderdikten sonra yeniden dene; aynı hatada ayrıntı kaydını paylaşabilirsin.',
    };
  }
  function renderIssue(node, message, handlers = {}) {
    node.replaceChildren();
    if (!message) return;
    const info = issue(message),
      add = (tag, text) => {
        const child = document.createElement(tag);
        child.textContent = text;
        node.append(child);
        return child;
      };
    add('strong', info.title);
    add('p', info.solution);
    if (document.body.dataset.debug === 'true') {
    const details = add('details', '');
    const summary = document.createElement('summary');
    summary.textContent = 'Hata ayrıntısı';
    details.append(summary);
    const raw = document.createElement('p');
    raw.textContent = String(message?.message || message);
    raw.style.userSelect = 'text';
    details.append(raw);
    const copy = add('button', 'Hata ayrıntısını kopyala');
    copy.type = 'button';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(raw.textContent);
        copy.textContent = 'Kopyalandı';
      } catch {
        details.open = true;
        copy.textContent = 'Kopyalanamadı; hata metnini seçerek kopyala';
      }
    };
    }
    const choices =
      info.kind === 'schedule'
        ? [
            ['disableSchedule', 'Zamanlamayı kapat'],
            ['settings', 'Başlangıç saatini değiştir'],
          ]
        : ['identity', 'expired', 'access', 'capture', 'extractor-page'].includes(info.kind)
          ? [
              ['recapture', 'Tarayıcıdan yeniden yakala'],
              ['renew', 'Bağlantıyı yenile'],
              ['retry', 'Yeniden incele'],
            ]
          : info.kind === 'unsupported'
            ? []
            : [
                ['retry', 'Tekrar dene'],
                ['settings', 'İndirme ayarlarını aç'],
              ];
    for (const [key, label] of choices) {
      if (!handlers[key]) continue;
      const b = add('button', label);
      b.type = 'button';
      b.onclick = async () => {
        b.disabled = true;
        try {
          await handlers[key]();
        } catch (error) {
          renderIssue(node, error, handlers);
        } finally {
          b.disabled = false;
        }
      };
    }
  }
  const dayFormatter = new Intl.DateTimeFormat('tr-TR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  function day(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0)
      return { key: 'legacy', label: 'Tarihi bilinmeyen eski indirmeler' };
    const date = new Date(seconds * 1000);
    if (!Number.isFinite(date.getTime()))
      return { key: 'legacy', label: 'Tarihi bilinmeyen eski indirmeler' };
    return {
      key: [date.getFullYear(), date.getMonth(), date.getDate()].join('-'),
      label:
        (date.toDateString() === new Date().toDateString() ? 'Bugün · ' : '') +
        dayFormatter.format(date),
    };
  }
  const api = { schedule, issue, renderIssue, day };
  if (typeof module !== 'undefined') module.exports = api;
  else window.downloadPresentation = api;
})();
