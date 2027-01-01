"""Reuse metadata already observed by Chromium for a direct media response."""

import math
import re
import urllib.parse


def captured_metadata(message):
    hint = message.get("mediaHint")
    if not isinstance(hint, dict) or hint.get("kind") != "Dosya":
        return None
    # Never interpret manifests, page URLs or partial segments as whole files.
    path = urllib.parse.urlsplit(message["url"]).path.lower()
    if path.endswith((".m3u8", ".mpd", ".ts", ".m4s", ".aac", ".key")):
        return None
    mime = str(hint.get("mime", "")).split(";")[0].lower()
    if not (
        mime.startswith(("video/", "audio/"))
        or re.search(r"\.(mp4|webm|mkv|mov|mp3|m4a|ogg|wav)$", path)
    ):
        return None

    def number(key, maximum):
        value = hint.get(key)
        return (
            value
            if type(value) in (int, float) and math.isfinite(value) and 0 < value <= maximum
            else None
        )

    size = number("size", 10**16)
    height = number("height", 16384)
    duration = number("duration", 10**9)
    title = str(hint.get("title") or "Video")[:300]
    import mimetypes

    suffix = __import__("pathlib").PurePosixPath(path).suffix
    if suffix not in (".mp4", ".webm", ".mkv", ".mov", ".mp3", ".m4a", ".ogg", ".wav"):
        suffix = mimetypes.guess_extension(mime) or ".mp4"
    filename = title if title.lower().endswith(suffix) else title + suffix
    response_url = hint.get("responseURL")
    if response_url:
        from download_model import valid_url

        response_url = valid_url(response_url)
    validators = {key: str(hint.get(key) or "")[:512] for key in ("etag", "modified")}
    if any("\r" in v or "\n" in v for v in validators.values()):
        return None
    return {
        "kind": "direct",
        "url": message["url"],
        "title": title,
        "filename": filename,
        "size": int(size) if size else None,
        "duration": duration,
        "height": int(height) if height else None,
        "mime": mime,
        "captured": True,
        **({"responseURL": response_url} if response_url else {}),
        **validators,
    }
