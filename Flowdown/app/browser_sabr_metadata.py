"""Exact SABR quality plans from the selected browser player, never site scraping."""

import base64
import json
import re
import time
from urllib.parse import urlsplit, parse_qs
import auth
import browser_streams as s
from browser_manifest import _choice


def captured(message):
    raw = (message.get("mediaHint") or {}).get("sabr")
    if raw is None:
        return None
    page = urlsplit(s.address(message["url"]))
    if not (page.hostname or "").endswith("youtube.com") and not (page.hostname or "").endswith(
        "youtube-nocookie.com"
    ):
        page = urlsplit(s.address(message.get("referer")))
    identifier = (
        parse_qs(page.query).get("v", [None])[0]
        if page.path == "/watch"
        else page.path.rstrip("/").split("/")[-1]
    )
    captured_at = raw.get("capturedAt") if isinstance(raw, dict) else None
    if (
        message.get("withSession") is not True
        or not isinstance(raw, dict)
        or not re.fullmatch(r"(?:[\w-]+\.)*youtube(?:-nocookie)?\.com", page.hostname)
        or not re.fullmatch(r"[\w-]{11}", identifier or "")
        or raw.get("videoId") != identifier
        or type(captured_at) not in (int, float)
        or not 0 <= time.time() * 1000 - captured_at < 30000
    ):
        raise ValueError("SABR oturumu veya seçilen video doğrulanamadı.")
    if raw.get("live") or raw.get("drm") or raw.get("playability") != "OK":
        raise ValueError(
            "Yerel SABR şu anda yalnız erişilebilir, korumasız sonlu videolar içindir."
        )
    endpoint = s.address(raw.get("url"))
    origin = urlsplit(endpoint)
    if (
        origin.scheme != "https"
        or not origin.hostname.endswith(".googlevideo.com")
        or origin.port not in (None, 443)
    ):
        raise ValueError("SABR sunucusu doğrulanamadı.")
    config = raw.get("config")
    if not isinstance(config, str) or not re.fullmatch(r"[A-Za-z0-9_+/=-]{1,65536}", config):
        raise ValueError("SABR oynatma yapılandırması eksik; videoyu yeniden oynat.")
    client = raw.get("clientInfo") or {}
    if (
        type(client.get("clientName")) is not int
        or not 1 <= client["clientName"] <= 10000
        or not isinstance(client.get("clientVersion"), str)
        or not 1 <= len(client["clientVersion"]) <= 200
    ):
        raise ValueError("SABR istemci bilgisi eksik.")
    client = {
        k: v
        for k, v in client.items()
        if k in ("clientName", "clientVersion", "osName", "osVersion", "hl", "gl")
        and (type(v) is int or isinstance(v, str) and len(v) <= 200)
    }
    formats = raw.get("formats")
    if not isinstance(formats, list) or not 1 <= len(formats) <= 96:
        raise ValueError("SABR kalite listesi geçersiz.")
    tracks, durations = [], []
    identities = set()
    for index, f in enumerate(formats):
        if not isinstance(f, dict):
            raise ValueError("SABR kalite kaydı geçersiz.")
        mime = str(f.get("mimeType", ""))
        match = re.fullmatch(r'(video|audio)/(mp4|webm);\s*codecs="([\w., -]{1,100})"', mime)
        if not match:
            continue
        itag = s.integer(f.get("itag"), lo=1, hi=65535)
        lmt = str(f.get("lastModified", ""))
        if not re.fullmatch(r"\d{1,20}", lmt):
            continue
        xtags = f.get("xtags") or ""
        if not isinstance(xtags, str) or len(xtags) > 2048:
            raise ValueError("SABR iz kimliği geçersiz.")
        identity = (itag, lmt, xtags)
        if identity in identities:
            raise ValueError("SABR iz kimlikleri belirsiz.")
        identities.add(identity)
        length = s.integer(f.get("contentLength"), default=0, hi=2**53 - 1)
        duration = s.integer(f.get("approxDurationMs"), lo=1, hi=86400000) / 1000
        durations.append(duration)
        track = dict(
            id="sabr-" + str(index),
            type=match[1],
            url=endpoint,
            protocol="sabr",
            itag=itag,
            lastModified=lmt,
            xtags=xtags,
            mimeType=mime,
            codecs=match[3],
            ext=match[2],
            bandwidth=s.integer(f.get("bitrate"), default=0),
            height=s.integer(f.get("height"), default=0, hi=16384),
            width=s.integer(f.get("width"), default=0, hi=16384),
            language=str((f.get("audioTrack") or {}).get("id", "")).split(".")[0][:40],
            contentLength=length,
            separateAudio=match[1] == "video",
        )
        tracks.append(track)
    videos = sorted(
        (t for t in tracks if t["type"] == "video"),
        key=lambda t: (t["height"], t["bandwidth"]),
        reverse=True,
    )
    audios = sorted(
        (t for t in tracks if t["type"] == "audio"), key=lambda t: t["bandwidth"], reverse=True
    )
    languages = {}
    for a in audios:
        languages.setdefault(a["language"], a)
    if not videos or not audios:
        raise ValueError("SABR için ayrı görüntü ve ses izleri bulunamadı.")
    duration = max(durations)
    if max(durations) - min(durations) > 0.35:
        raise ValueError("SABR iz süreleri eşleşmiyor.")
    choices = []
    for video in videos:
        for audio in list(languages.values())[:4]:
            c = _choice(video, audio, "SABR")
            c.update(
                size=video["contentLength"] + audio["contentLength"]
                if video["contentLength"] and audio["contentLength"]
                else None,
                qualitySource="observed",
            )
            choices.append(c)
    for audio in list(languages.values())[:4]:
        choices.append(_choice(audio, None, "SABR", audio=True))
    if len(choices) > 256:
        raise ValueError("SABR kalite sayısı sınırı aşıldı.")
    # No session config or visitor token is persisted in the plaintext quality cache.
    secret = json.dumps(
        {
            "config": config,
            "clientInfo": client,
            "visitorData": str(raw.get("visitorData") or "")[:8192],
        }
    ).encode()
    envelope = base64.b64encode(auth.protect(secret)).decode("ascii")
    plan = dict(
        version=5,
        kind="SABR",
        url=endpoint,
        videoId=identifier,
        duration=duration,
        formats=tracks,
        sabrConfig=envelope,
    )
    return dict(
        kind="video",
        url=message["url"],
        title=str(raw.get("title") or "Video")[:300],
        duration=duration,
        choices=choices,
        nativeManifest=plan,
        captured=True,
        capturedSabr=True,
        generic=False,
        site="Chromium SABR",
    )
