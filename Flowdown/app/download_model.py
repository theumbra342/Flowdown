"""Download data, URL validation and metadata presentation; no workers or UI."""

from __future__ import annotations
import re
import urllib.parse
from media_redaction import redact
from dataclasses import dataclass, field


def valid_url(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("HTTP veya HTTPS bağlantısı gir.")
    value = value.strip()
    p = urllib.parse.urlsplit(value)
    try:
        p.port
    except ValueError:
        raise ValueError("Bağlantının portu geçersiz.") from None
    if (
        p.scheme.lower() not in ("http", "https")
        or not p.hostname
        or p.username
        or p.password
        or any(ord(c) < 32 for c in value)
    ):
        raise ValueError(
            "HTTP veya HTTPS bağlantısı gir. Kullanıcı adı/parola içeren linkler desteklenmez."
        )
    return value


def safe_name(value: str) -> str:
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", value).strip(" .")[:150]
    if not value:
        value = "dosya"
    if re.match(r"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", value, re.I):
        value = "_" + value
    return value


def human_bytes(n):
    if n is None:
        return "Bilinmiyor"
    n = float(n)
    for suffix in ("B", "KB", "MB", "GB", "TB"):
        if abs(n) < 1024 or suffix == "TB":
            return f"{n:.1f} {suffix}"
        n /= 1024


def video_choices(info: dict) -> list[dict]:
    """Bind explicit quality/language rows to exact extractor format IDs."""
    formats = [
        f
        for f in info.get("formats", [])
        if not f.get("has_drm") and re.fullmatch(r"[\w.-]+", str(f.get("format_id", "")))
    ]
    audios = sorted(
        (f for f in formats if f.get("acodec") not in (None, "none") and f.get("vcodec") == "none"),
        key=lambda f: (f.get("abr") or 0, f.get("tbr") or 0),
        reverse=True,
    )
    languages = {}
    for audio in audios:
        languages.setdefault(audio.get("language") or "und", audio)
    audio_choices = list(languages.values())[:8]
    choices = [
        {
            "label": "En iyi kalite • Otomatik seçim",
            "format": "bv*+ba/b",
            "size": None,
            "audio": False,
            "audioMode": "Otomatik",
            "qualitySource": "site",
        }
    ]
    for f in sorted(
        formats,
        key=lambda f: (f.get("height") or 0, f.get("fps") or 0, f.get("tbr") or 0),
        reverse=True,
    ):
        if f.get("vcodec") == "none":
            continue
        separate = f.get("acodec") in (None, "none")
        for audio in (audio_choices or [None]) if separate else [None]:
            size = f.get("filesize") or f.get("filesize_approx")
            estimated = not f.get("filesize")
            if audio:
                audio_size = audio.get("filesize") or audio.get("filesize_approx")
                size = size + audio_size if size and audio_size else None
                estimated |= not audio.get("filesize")
            quality = str(f["height"]) + "p" if f.get("height") else "Çözünürlük bilinmiyor"
            if f.get("fps"):
                quality += " / " + str(int(f["fps"])) + " FPS"
            language = (audio or f).get("language") or ""
            codec = str(f.get("vcodec") or "")
            audio_codec = (audio or f).get("acodec") or ""
            mode = (
                "Görüntü + ayrı ses"
                if audio
                else "Sessiz video"
                if f.get("acodec") == "none"
                else "Ses bilgisi bilinmiyor"
                if separate
                else "Görüntü + ses"
            )
            label = " • ".join(
                v
                for v in [
                    quality,
                    codec,
                    f.get("ext"),
                    language,
                    mode,
                    ("≈ " if size and estimated else "") + human_bytes(size),
                ]
                if v
            )
            choices.append(
                {
                    "label": label,
                    "format": str(f["format_id"])
                    + ("+" + str(audio["format_id"]) if audio else ""),
                    "size": size,
                    "size_estimated": bool(estimated),
                    "height": f.get("height"),
                    "audio": False,
                    "bitrate": (f.get("tbr") or 0)
                    + ((audio.get("abr") or audio.get("tbr") or 0) if audio else 0),
                    "language": language,
                    "videoCodec": codec,
                    "audioCodec": "" if audio_codec == "none" else audio_codec,
                    "audioMode": mode,
                    "qualitySource": "site",
                }
            )
            if len(choices) >= 248:
                break
        if len(choices) >= 248:
            break
    muxed_audio = next(
        (f for f in formats if f.get("acodec") != "none" and f.get("vcodec") != "none"),
        None,
    )
    for audio in audio_choices or ([muxed_audio] if muxed_audio else []):
        language = audio.get("language") or ""
        choices.append(
            {
                "label": "Yalnız ses • MP3 / 192 kbps" + (" • " + language if language else ""),
                "format": str(audio["format_id"]),
                "audio": True,
                "size": int(info["duration"] * 24000) if info.get("duration") else None,
                "size_estimated": True,
                "language": language,
                "audioCodec": "mp3",
                "audioMode": "Yalnız ses (MP3 dönüşümü)",
                "qualitySource": "site",
            }
        )
    return choices


def tls_reset(message):
    value = str(message).lower()
    return bool(re.search(r"\bcurl:\s*\(35\)", value)) and any(
        text in value for text in ("connection was reset", "connection reset", "recv failure")
    )


def friendly_error(message):
    value = str(message).lower()
    if tls_reset(message):
        return (
            "yt-dlp bağlantısı TLS kurulurken sıfırlandı (curl 35). "
            "Video sayfası uygulamanın tarayıcısında açılıyorsa Bu sitenin oturumunu kullan "
            "seçeneğiyle yeniden incele. Hata indirme başladıktan sonra oluştuysa "
            "İndirilenler’de Tarayıcıdan yeniden yakala seçeneğini kullan."
        )
    if "phantomjs not found" in value:
        return (
            "yt-dlp bu sitenin JavaScript kontrolünde PhantomJS istiyor. "
            "Videoyu uygulamanın tarayıcısında yeniden oynatıp Bu medyayı yakala ile seç; "
            "Tarayıcı yöntemini ve Bu sitenin oturumunu kullan seçeneğini kullan. "
            "PhantomJS kurulması gerekmiyor."
        )
    if "10051" in value or "network is unreachable" in value:
        return "Hedef ağa ulaşılamadı (10051). Ağ rotası veya VPN/proxy yapılandırması bağlantıyı etkiliyor olabilir."
    if "drm" in value:
        return "Bu yayın DRM korumalı; desteklenmiyor."
    if "unsupported url" in value or "unable to extract" in value or "no video" in value:
        return "Bu sayfadan video bulunamadı. Motoru güncelle veya Brave uzantısından medya yakalamayı dene. Her site desteklenmeyebilir."
    if any(
        x in value
        for x in ("sign in", "login", "log in", "private video", "members-only", "authentication")
    ):
        return "Bu içerik oturum veya hesap erişimi istiyor. YouTube/X için uzantıdan oturumla yeniden gönder."
    if "403" in value or "forbidden" in value:
        return "Site erişimi reddetti (403). Oturum, süresi dolmuş link veya site engeli olabilir."
    if "401" in value:
        return "Oturum geçersiz veya gerekli (401). Desteklenen sitelerde oturumu yeniden gönder."
    if "404" in value:
        return "İçerik bulunamadı (404). Link silinmiş veya süresi dolmuş olabilir."
    if any(x in value for x in ("timed out", "timeout")):
        return "Kaynak siteye bağlantı zaman aşımına uğradı. Daha sonra tekrar dene."
    if "429" in value:
        return "Site çok fazla istek nedeniyle sınır uyguladı (429). Bir süre bekleyip tekrar dene."
    return redact(message)[-1800:] or "Video bilgileri alınamadı."


@dataclass
class Job:
    id: str
    url: str
    kind: str
    title: str
    folder: str
    filename: str
    format: str = "bv*+ba/b"
    audio: bool = False
    container: str = "mkv"
    connections: int = 8
    rate_kib: int = 0
    total: int | None = None
    etag: str = ""
    modified: str = ""
    auth_id: str = ""
    aria_stage: str = ""
    aria_signature: str = ""
    direct_engine: str = "aria2"
    direct_ipv4: bool = False
    video_engine: str = "auto"
    video_ipv4: bool = False
    recovery_attempts: int = 0
    recovery_origin: str = ""
    diagnostic: str = ""
    generic: bool = False
    referer: str = ""
    user_agent: str = ""
    status: str = "queued"
    downloaded: int = 0
    speed: float = 0
    percent: float = 0
    eta: float | None = None
    active_connections: int = 0
    error: str = ""
    path: str = ""
    log: list[str] = field(default_factory=list)
    request: str = ""
    start_at: float = 0
    auto_share: bool = False
    tablet_delivered: bool = False
    source: str = "program"
    request_id: str = ""
    native_manifest: str = ""
    native_protocol: str = ""
    extractor_plan: str = ""
    live: bool = False
    live_finish: bool = False
    recorded_seconds: float = 0
    created_at: float = 0  # Seconds since epoch; zero denotes a legacy record with no date.
