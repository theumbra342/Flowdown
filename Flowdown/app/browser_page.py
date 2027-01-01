"""Read-only Chromium page handoff for legacy site extractors; never execute their JS."""

import io
import time
from urllib.parse import urlsplit

import browser_sites

MAX_HTML = 512 * 1024


class ChromiumPageRequired(ValueError):
    code = "CHROMIUM_PAGE_REQUIRED"

    def __init__(self, reason="LEGACY_JS"):
        self.reason = reason
        super().__init__(
            (
                "yt-dlp site sayfasını isterken TLS bağlantısı sıfırlandı. "
                if reason == "TLS_RESET"
                else "yt-dlp video sayfasını okurken 410 (Gone) aldı. Açık Chromium sekmesinin sayfa bilgisi gerekiyor. "
                if reason == "PAGE_GONE"
                else "Bu site PhantomJS yerine açık Chromium sekmesinin sayfa bilgisini istiyor. "
            )
            + "Videoyu tarayıcıda oynat; tarayıcının medya menüsünde Bu sitenin oturumunu kullan seçeneğiyle yeniden incele."
        )


def same_video(left, right):
    a, b = urlsplit(browser_sites.resource(left)), urlsplit(browser_sites.resource(right))
    identity = browser_sites.identity(left)
    return (
        a.scheme == b.scheme
        and a.netloc == b.netloc
        and identity is not None
        and identity["site"] == "pornhub"
        and identity == browser_sites.identity(right)
    )


def validate(page, url):
    if (
        not isinstance(page, dict)
        or type(page.get("version")) is not int
        or page["version"] != 1
        or not isinstance(page.get("html"), str)
        or not 0 < len(page["html"].encode("utf-8")) <= MAX_HTML
        or type(page.get("capturedAt")) not in (int, float)
        or not 0 <= time.time() * 1000 - page["capturedAt"] < 30000
        or not same_video(page.get("url"), url)
    ):
        raise ValueError("Chromium sayfası seçilen videoyla eşleşmiyor veya süresi doldu.")
    return page


def install(page):
    """Adapt only the known HTML-based legacy caller, inside one short-lived CLI process."""
    from yt_dlp.extractor.pornhub import PornHubBaseIE
    from yt_dlp.networking import Response

    validate(page, page.get("url") if isinstance(page, dict) else "")
    original = PornHubBaseIE._download_webpage_handle

    def loaded_page(extractor, url, *args, **kwargs):
        target = getattr(url, "url", url)
        if (
            isinstance(target, str)
            and same_video(page["url"], target)
            and kwargs.get("data") is None
            and getattr(url, "data", None) is None
        ):
            body = page["html"].encode("utf-8")
            return page["html"], Response(
                io.BytesIO(body), target, {"Content-Type": "text/html; charset=utf-8"}
            )
        return original(extractor, url, *args, **kwargs)

    PornHubBaseIE._download_webpage_handle = loaded_page
