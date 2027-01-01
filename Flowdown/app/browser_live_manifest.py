"""Live capture choices and bounded playlist snapshots, independent of transfer I/O."""

from xml.etree import ElementTree as ET
import browser_streams as s
import browser_live_dash


def captured(message):
    hint = message.get("mediaHint") or {}
    text, kind = hint.get("manifestText"), hint.get("kind")
    if not isinstance(text, str) or kind not in ("HLS", "DASH"):
        return None
    url = s.address(hint.get("manifestURL") or message["url"])
    if kind == "DASH":
        if len(text.encode()) > s.MAX_TEXT or "<!" in text:
            return None  # The regular parser supplies its existing XML rejection.
        try:
            dynamic = ET.fromstring(text).get("type") == "dynamic"
        except ET.ParseError:
            return None
        if not dynamic:
            return None
        parsed = browser_live_dash.parse(text, url)
        formats = []
        for item in parsed["formats"]:
            first = next(iter(item["segments"]), None)
            formats.append(
                {
                    **{k: v for k, v in item.items() if k != "segments"},
                    "sampleURL": first["url"] if first else None,
                    "initialization": first.get("initialization", {}).get("url") if first else None,
                }
            )
        epoch = parsed["epoch"]
    else:
        root = s.hls(text, url)
        leaves = [s.hls(d["text"], d["url"]) for d in hint.get("manifestDocuments") or []]
        media_lists = [entry for entry in [root, *leaves] if not entry["variants"]]
        live = (
            any(entry["live"] for entry in media_lists)
            # MSE can briefly report Infinity before metadata settles. A completed media
            # playlist is authoritative; the player hint is only a fallback without leaves.
            or (not media_lists and hint.get("live"))
        )
        if not live:
            return None
        if not root["variants"]:
            hls_snapshot(text, url)
        if any(not leaf["variants"] and not leaf.get("targetDuration") for leaf in leaves):
            raise s.Unsupported("Canlı HLS TARGETDURATION eksik.")
        from browser_hls import selections

        formats, pairs, _, _ = selections(text, url, hint, None, allow_live=True)
        epoch = None
    videos = [f for f in formats if f["type"] == "video"]
    audios = [f for f in formats if f["type"] == "audio"]
    choices = []
    from browser_manifest import _choice

    pair_map = {}
    if kind == "HLS":
        for video, audio in pairs:
            if audio:
                pair_map.setdefault(video["id"], []).append(audio)
    for video in videos:
        # HLS rendition group pairings are preserved by the resolver below.
        paired = audios[:8] if kind == "DASH" else []
        if kind == "HLS":
            paired = pair_map.get(video["id"], [])
        if paired:
            choices.extend(_choice(video, a, kind) for a in paired)
        else:
            choices.append(_choice(video, None, kind))
    for audio in audios[:8]:
        choices.append(_choice(audio, None, kind, audio=True))
    if not choices or len(choices) > 256:
        raise s.Unsupported("Canlı yayının kalite/ses seçimi desteklenmiyor.")
    for choice in choices:
        choice["label"] += " • Canlı kayıt"
    return {
        "kind": "video",
        "url": message["url"],
        "title": str(hint.get("title") or "Canlı yayın")[:300],
        "duration": None,
        "live": True,
        "choices": choices,
        "captured": True,
        "capturedManifest": True,
        "nativeManifest": {
            "version": 4,
            "live": True,
            "kind": kind,
            "url": url,
            "epoch": epoch,
            "formats": formats,
        },
        "site": "Chromium canlı " + kind,
    }


def hls_snapshot(text, url):
    parsed = s.hls(text, url)
    if parsed["variants"]:
        raise s.Unsupported("Kayıtta seçilen HLS kalite listesi değişti; yeniden yakala.")
    if len(parsed["segments"]) > 512:
        raise s.Unsupported("Canlı HLS pencere parça sınırı aşıldı.")
    if not parsed.get("targetDuration"):
        raise s.Unsupported("Canlı HLS TARGETDURATION eksik.")
    return {
        "segments": parsed["segments"],
        "ended": not parsed["live"],
        "interval": max(0.25, min(10, parsed["targetDuration"] / 2)),
        "epoch": None,
    }


def candidates(snapshot, state):
    """Only unseen consecutive identities. A rolled-out missing segment is an error."""
    segments = snapshot["segments"]
    if not segments:
        return []
    expected = state.get("next")
    if expected is not None and segments[0]["sequence"] > expected:
        raise s.Unsupported(
            "Canlı yayın penceresinde parça kayboldu; eksik kayıt tamamlandı sayılmadı. Kaydedilen bölüm korunuyor."
        )
    pending = [seg for seg in segments if expected is None or seg["sequence"] >= expected]
    return pending
