"""Short-lived quality selections, bound to the captured URL and request context."""

import json
import os
import pathlib
import re
import time
import uuid

QUALITY_TTL_SECONDS = 600
MAX_QUALITY_RECORDS = 80
MAX_CHOICES = 256


def store(message, directory, choices, *, metadata=None, session_id="", session_targets=None):
    """Persist one selection record for either browser, with the same lifetime limits."""
    folder = pathlib.Path(directory) / "browser-quality"
    folder.mkdir(parents=True, exist_ok=True)
    for file in folder.glob("*.json"):
        try:
            if time.time() - file.stat().st_mtime > QUALITY_TTL_SECONDS:
                file.unlink()
        except OSError:
            pass
    if len(list(folder.glob("*.json"))) >= MAX_QUALITY_RECORDS:
        raise ValueError("Çok fazla analiz var; birkaç dakika sonra tekrar dene.")
    token = uuid.uuid4().hex
    record = {
        "created": time.time(),
        "url": message["url"],
        "referer": message.get("referer", ""),
        "userAgent": message.get("userAgent", ""),
        "origin": message.get("origin", ""),
        "choices": choices[:MAX_CHOICES],
    }
    if metadata is not None:
        record.update(metadata=metadata, local_session=session_id)
    if session_targets is not None:
        record["session_targets"] = session_targets
    temporary = folder / (token + ".tmp")
    temporary.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, folder / (token + ".json"))
    return token


def analyze(message, directory):
    import core
    import media_details

    metadata = core.analyze(
        message["url"], user_agent=message.get("userAgent", ""), referer=message.get("referer", "")
    )
    choices = (
        metadata.get("choices")
        if metadata["kind"] == "video"
        else [{"label": "Orijinal dosya", "size": metadata.get("size")}]
    )
    if not choices:
        raise ValueError("İndirilebilir kalite bulunamadı.")
    choices = choices[:MAX_CHOICES]
    token = store(message, directory, choices)
    return {
        "ok": True,
        "token": token,
        "title": str(metadata.get("title", "Video"))[:300],
        **media_details.public_details(metadata, choices),
    }


def load_selection(message, directory):
    """Read once, then bind the record to its URL, headers, age and chosen index."""
    token = message.get("qualityToken")
    index = message.get("qualityIndex")
    if (
        not isinstance(token, str)
        or not re.fullmatch(r"[0-9a-f]{32}", token)
        or type(index) is not int
    ):
        raise ValueError("Kaliteyi yeniden incele.")
    record = json.loads(
        (pathlib.Path(directory) / "browser-quality" / (token + ".json")).read_text(
            encoding="utf-8"
        )
    )
    if not 0 <= time.time() - record["created"] < QUALITY_TTL_SECONDS or any(
        record.get(key, "") != message.get(key, "")
        for key in ("url", "referer", "userAgent", "origin")
    ):
        raise ValueError("Medya bağlantısı değişti; kaliteyi yeniden incele.")
    if not 0 <= index < len(record["choices"]):
        raise ValueError("Geçersiz kalite seçimi.")
    choice = record["choices"][index]
    return record, {"format": choice.get("format", ""), "audio": choice.get("audio") is True}


def selected(message, directory):
    # Keep the native extension's public interface unchanged.
    return load_selection(message, directory)[1]


def matching_index(choices, selected):
    """Never silently replace an unavailable requested format with the best one."""
    return next(
        (
            i
            for i, c in enumerate(choices)
            if c.get("format", "") == selected.get("format", "")
            and (c.get("audio") is True) == (selected.get("audio") is True)
        ),
        None,
    )
