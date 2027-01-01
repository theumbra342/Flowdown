"""Safe access errors shared by browser worker entry points."""

import re
from build_identity import DEBUG


def failure(error, with_session=False):
    if getattr(error, "code", None) == "CHROMIUM_PAGE_REQUIRED":
        return {"ok": False, "error": str(error), "code": error.code, "reason": error.reason}
    status = getattr(error, "status", None) or getattr(error, "code", None)
    if status not in (401, 403, 410):
        match = re.search(
            r"HTTP(?: Error)?[ :]*(401|403|410)\b|\b(410)\s*[:\-]?\s*Gone\b", str(error), re.I
        )
        status = int(next(g for g in match.groups() if g)) if match else None
    if status is None:
        return None
    if status == 410 and "unable to download webpage" in str(error).lower():
        code, text = (
            "EXTRACTOR_PAGE_GONE",
            "yt-dlp yardımcı yolu video sayfasını okurken 410 (Gone) aldı. "
            "Bu sonuç, oynayan videonun yayın adresinin süresinin dolduğunu göstermiyor. "
            + ("Tarayıcıyla yakalama sorunu için tanıyı başlatıp sayfayı yenile, videoyu oynat "
               "ve Bu medyayı yakala ile yeniden seç. Hata sürerse yeni tanıyı kaydet."
               if DEBUG else "Sayfayı yenile, videoyu oynat ve Bu medyayı yakala ile yeniden seç."),
        )
    elif status == 410:
        code, text = (
            "SOURCE_GONE",
            "Sunucu bu yayın adresine 410 (Gone) döndürdü; adresin süresi dolmuş veya erişim koşulları değişmiş olabilir. Sayfayı yenileyip videoyu oynat ve Bu medyayı yakala ile tekrar seç. Daha önce eklenmiş indirme varsa İndirilenler’de Tarayıcıdan yeniden yakala seçeneğini kullan.",
        )
    elif not with_session:
        code, text = (
            "SESSION_REQUIRED",
            f"Site erişimi reddetti ({status}). Bu sitenin oturumunu kullan seçeneğiyle yeniden incele.",
        )
    elif status == 401:
        code, text = (
            "AUTH_EXPIRED",
            "Oturum geçersiz veya süresi dolmuş (401). Sitede yeniden oturum açıp medyayı yakala.",
        )
    else:
        code, text = (
            "ACCESS_DENIED",
            "Site bu isteğe izin vermiyor (403). Oturumu ve erişim iznini kontrol et.",
        )
    return {"ok": False, "error": text, "code": code, "status": status}
