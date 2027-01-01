"""Site identity adapters. Manifest syntax never belongs in this layer."""

from urllib.parse import urldefrag
from download_model import valid_url

# Reuse the installed extractor's URL grammar rather than another drifting regex.
SITE_EXTRACTORS = ("Youtube", "PornHub", "Vimeo", "Dailymotion", "Eporner")


def identity(url):
    from yt_dlp.extractor import get_info_extractor

    valid_url(url)
    for name in SITE_EXTRACTORS:
        extractor = get_info_extractor(name)
        # Youtube.suitable dispatches watch URLs containing `list` to YoutubeTab.
        # Here we need the selected video's identity, not the extraction route;
        # its URL grammar still requires a video ID and rejects playlist-only URLs.
        matches = extractor._match_valid_url(url) if name == "Youtube" else extractor.suitable(url)
        if matches:
            return {"site": name.lower(), "id": extractor._match_id(url)}
    return None


def resource(url):
    """Fragments are not sent over HTTP; queries (including signatures) are significant."""
    return urldefrag(valid_url(url))[0]


def binding(info, message):
    """Accept exact observed resources, or a single player on a recognized video page."""
    import math

    if info.get("_type", "video") != "video" or info.get("entries") is not None:
        raise ValueError("Birden fazla video döndü. İstediğin videoyu oynatıp yeniden yakala.")
    hint = message.get("mediaHint") or {}
    expected_duration, actual_duration = hint.get("duration"), info.get("duration")
    if all(
        type(v) in (int, float) and math.isfinite(v) and v > 0
        for v in (expected_duration, actual_duration)
    ):
        if abs(expected_duration - actual_duration) > max(2, expected_duration * 0.01):
            raise ValueError(
                "Bulunan videonun süresi seçtiğin oynatıcıyla eşleşmiyor; indirme engellendi."
            )
    source = resource(message["url"])
    formats = info.get("formats") or [info]
    matching = [
        str(f.get("format_id", ""))
        for f in formats
        if any(resource(f[key]) == source for key in ("url", "manifest_url") if f.get(key))
    ]
    key = {
        "site": str(info.get("extractor_key") or info.get("extractor") or "").lower(),
        "id": str(info.get("id") or ""),
    }
    if not key["site"] or not key["id"]:
        raise ValueError("Video kimliği doğrulanamadı. Tarayıcıyla yeniden yakala.")
    if matching:
        return {"kind": "resource", "identity": key, "formats": matching}
    if hint.get("kind") == "Sayfa" and hint.get("playerCount") == 1:
        expected = identity(source)
        if expected and expected == key:
            return {"kind": "site", "identity": key, "formats": []}
    raise ValueError(
        "yt-dlp sonucu seçtiğin oynatıcıyla doğrulanamadı. Başka video indirilmedi. "
        "Videoyu oynatıp ‘Bu medyayı yakala’ ile yeniden seç veya tarayıcı yöntemini kullan."
    )
