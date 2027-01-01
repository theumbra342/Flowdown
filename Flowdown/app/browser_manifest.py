"""Build native quality selections from manifests observed by the browser."""

import browser_streams as streams


def captured_manifest(message, *, explain=False):
    try:
        return _captured(message)
    except (streams.Unsupported, ValueError, TypeError, KeyError, OverflowError) as error:
        if explain:
            return None, str(error)
        return None


def _captured(message):
    hint = message.get("mediaHint")
    if not isinstance(hint, dict) or hint.get("kind") not in ("HLS", "DASH"):
        return None
    import browser_live_manifest

    live = browser_live_manifest.captured(message)
    if live:
        return live
    url = streams.address(hint.get("manifestURL") or message["url"])
    text = hint.get("manifestText")
    kind = hint["kind"]
    choices = []
    formats = []
    duration = streams.seconds(hint.get("duration"))
    subtitles = []
    if kind == "DASH":
        parsed = streams.dash(text, url)
        formats = parsed["formats"]
        duration = parsed["duration"]
        videos = sorted(
            (item for item in formats if item["type"] == "video"),
            key=lambda i: (i["height"], i["bandwidth"]),
            reverse=True,
        )
        audios = sorted(
            (item for item in formats if item["type"] == "audio"),
            key=lambda i: i["bandwidth"],
            reverse=True,
        )
        languages = {}
        for audio in audios:
            languages.setdefault(audio.get("language") or "und", audio)
        for video in videos:
            video["separateAudio"] = not any(
                codec in video.get("codecs", "") for codec in ("mp4a", "opus", "ac-3", "ec-3")
            )
            if languages:
                for audio in list(languages.values())[:8]:
                    choices.append(_choice(video, audio, kind))
            else:
                choices.append(_choice(video, None, kind))
        for audio in list(languages.values())[:8]:
            choices.append(_choice(audio, None, kind, audio=True))
    else:
        from browser_hls import selections

        formats, pairs, duration, subtitles = selections(text, url, hint, duration)
        choices = [_choice(video, audio, kind) for video, audio in pairs]
        choices.extend(
            _choice(audio, None, kind, audio=True) for audio in formats if audio["type"] == "audio"
        )
        if not any(choice["audio"] for choice in choices):
            choices.append(
                {
                    **choices[0],
                    "label": "Yalnız ses • MP3 / 192 kbps",
                    "audio": True,
                    "bitrate": None,
                    "size": None,
                    "height": 0,
                    "audioMode": "Yalnız ses (MP3 dönüşümü)",
                    "audioCodec": "mp3",
                    "videoCodec": "",
                }
            )
    if not choices or len(choices) > 256:
        raise streams.Unsupported("İndirilebilir kalite sayısı desteklenmiyor.")
    plan = {"version": 3, "kind": kind, "url": url, "duration": duration, "formats": formats}
    return {
        "kind": "video",
        "url": message["url"],
        "title": str(hint.get("title") or "Video")[:300],
        "duration": duration,
        "choices": choices,
        "generic": False,
        "captured": True,
        "capturedManifest": True,
        "nativeManifest": plan,
        "site": "Chromium " + kind,
        "subtitles": subtitles,
    }


def _choice(video, audio_track, kind, *, audio=False):
    height = video.get("height") or 0
    language = (audio_track or video).get("language") or ""
    if language.lower() == "und":
        language = ""
    label = (
        "Yalnız ses • MP3 / 192 kbps"
        if audio
        else (str(height) + "p" if height else "Çözünürlük bilinmiyor") + " • " + kind
    )
    if language:
        label += " • " + str(language)[:60]
    if not audio and video.get("separateAudio") and not audio_track:
        label += " • Sessiz video"
    bitrate = video.get("bandwidth", 0) + (
        (audio_track or {}).get("bandwidth", 0) if kind == "DASH" else 0
    )
    codecs = str(video.get("codecs") or "").split(",")
    audio_prefixes = ("mp4a", "opus", "ac-3", "ec-3", "vorbis", "flac")
    return {
        "label": label,
        "format": video["id"] + ("+" + audio_track["id"] if audio_track else ""),
        "audio": audio,
        "height": height,
        "size": None,
        "bitrate": None if audio else bitrate / 1000 if bitrate else None,
        "language": language,
        "videoCodec": ""
        if audio
        else ", ".join(
            c.strip() for c in codecs if c.strip() and not c.strip().startswith(audio_prefixes)
        ),
        "audioCodec": "mp3"
        if audio
        else (audio_track or {}).get("codecs", "")
        or ", ".join(c.strip() for c in codecs if c.strip().startswith(audio_prefixes)),
        "audioMode": "Yalnız ses (MP3 dönüşümü)"
        if audio
        else "Görüntü + ayrı ses"
        if audio_track
        else "Sessiz video"
        if video.get("separateAudio")
        else "Kaynak içindeki ses (varsa)",
        "qualitySource": "manifest",
    }
