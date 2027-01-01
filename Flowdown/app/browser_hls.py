"""Resolve a bounded HLS playlist graph while retaining rendition-group identity."""

import browser_streams as s

MAX_DEPTH = 4
MAX_DOCUMENTS = 32


def selections(text, url, hint, duration, *, allow_live=False):
    if not isinstance(text, str):
        raise s.Unsupported(
            "HLS listesi okunamadı; oturumla yeniden incele veya yt-dlp yöntemini seç."
        )
    documents = {}
    entries = hint.get("manifestDocuments") or []
    if len(entries) > MAX_DOCUMENTS:
        raise s.Unsupported("HLS alt liste sayısı sınırı aşıldı.")
    consumed = len(text.encode("utf-8"))
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("text"), str):
            raise s.Unsupported("HLS alt liste kaydı geçersiz.")
        consumed += len(entry["text"].encode("utf-8"))
        canonical = s.address(entry.get("url"))
        documents[canonical] = entry
        if entry.get("requestURL"):
            documents[s.address(entry["requestURL"])] = entry
    if consumed > 1024 * 1024:
        raise s.Unsupported("HLS liste ağacının toplam boyut sınırı aşıldı.")
    formats, pairs, subtitles, durations = [], [], [], []
    audio_cache = {}
    visited = 0

    def audio_group(parsed, base, group):
        renditions = [item for item in parsed["audio"] if item.get("GROUP-ID") == group]
        if not renditions:
            raise s.Unsupported("HLS ses grubu bulunamadı.")
        audios = []
        for rendition in renditions:
            if not rendition.get("url"):
                continue  # In-band audio is carried by the variant itself.
            entry = documents.get(rendition["url"])
            target = entry["url"] if entry else rendition["url"]
            identity = (base, group, target, rendition.get("NAME"))
            if identity not in audio_cache:
                item = dict(
                    id="hls-a" + str(len(formats)),
                    type="audio",
                    url=target,
                    protocol="m3u8_native",
                    language=rendition.get("LANGUAGE") or "",
                    bandwidth=0,
                    ext="m4a",
                    default=rendition.get("DEFAULT") == "YES",
                )
                if entry:
                    parsed_audio = s.hls(entry["text"], target)
                    if not parsed_audio["live"] and not parsed_audio["variants"]:
                        item["hls_media_playlist_data"] = entry["text"]
                formats.append(item)
                audio_cache[identity] = item
            audios.append(audio_cache[identity])
        return sorted(audios, key=lambda item: not item["default"])[:8]

    def walk(body, base, attrs, audios, ancestors):
        nonlocal visited
        if base in ancestors or len(ancestors) > MAX_DEPTH:
            raise s.Unsupported("HLS listelerinde döngü veya iç içe derinlik sınırı var.")
        visited += 1
        if visited > 128:
            raise s.Unsupported("HLS liste ağacı sınırı aşıldı.")
        parsed = s.hls(body, base)
        subtitles.extend(
            {"language": r.get("LANGUAGE") or r.get("NAME", ""), "url": r["url"]}
            for r in parsed["subtitles"]
            if r.get("url")
        )
        if not parsed["variants"]:
            if parsed["live"] and not allow_live:
                raise s.Unsupported("HLS listesi henüz tamamlanmamış veya canlı.")
            durations.append(parsed["duration"])
            leaf(base, attrs, audios, body if not parsed["live"] else None)
            return
        # Keep audio IDs before video IDs, preserving existing quality-token ordering.
        groups = {}
        for variant in parsed["variants"]:
            if variant.get("AUDIO") and variant["AUDIO"] not in groups:
                groups[variant["AUDIO"]] = audio_group(parsed, base, variant["AUDIO"])
        for variant in sorted(
            parsed["variants"], key=lambda v: (v.get("height", 0), v["bandwidth"]), reverse=True
        ):
            inherited = {**attrs, **variant}
            selected_audio = groups[variant["AUDIO"]] if variant.get("AUDIO") else audios
            entry = documents.get(variant["url"])
            if entry:
                walk(entry["text"], entry["url"], inherited, selected_audio, ancestors | {base})
            else:
                leaf(variant["url"], inherited, selected_audio)

    def leaf(target, attrs, audios, body=None):
        item = dict(
            id="hls-v" + str(len(formats)),
            type="video",
            url=target,
            protocol="m3u8_native",
            height=attrs.get("height", 0),
            width=attrs.get("width", 0),
            bandwidth=attrs.get("bandwidth", 0),
            codecs=attrs.get("CODECS", ""),
            ext="mp4",
            separateAudio=bool(audios),
        )
        if body is not None:
            item["hls_media_playlist_data"] = body
        formats.append(item)
        pairs.extend((item, audio) for audio in audios) if audios else pairs.append((item, None))
        if len(formats) > s.MAX_FORMATS or len(pairs) > 256:
            raise s.Unsupported("HLS kalite/ses seçimi sınırı aşıldı.")

    walk(text, url, {}, [], set())
    if durations and not allow_live:
        duration = durations[0]
        if any(abs(value - duration) > 0.5 for value in durations):
            raise s.Unsupported("HLS kalite listeleri aynı sonlu süreyi kapsamıyor.")
    if not duration and not allow_live:
        raise s.Unsupported("HLS süresi belirlenemedi; videoyu oynatıp yeniden incele.")
    return formats, pairs, duration, subtitles
