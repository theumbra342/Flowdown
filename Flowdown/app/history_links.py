"""Keep resumable URLs under the current Windows account, outside visible history fields."""

import base64
import dataclasses
import json
from functools import lru_cache

import auth
from media_redaction import redact


def display_link(value):
    if not value:
        return ""
    if any(part in value for part in ("?", "#", "@")):
        return redact(value)
    return value


@lru_cache(maxsize=256)
def seal(identifier, url, referer):
    raw = json.dumps([identifier, url, referer], ensure_ascii=False).encode("utf-8")
    return base64.b64encode(auth.protect(raw)).decode("ascii")


def encode(job):
    row = dataclasses.asdict(job)
    row["protected_links"] = seal(job.id, job.url, job.referer)
    # No query, userinfo, path or source frame in shareable history fields.
    row["url"] = redact(job.url)
    row["referer"] = redact(job.referer)
    row["log"] = [redact(line) for line in job.log]
    for field in ("title", "error", "diagnostic"):
        row[field] = redact(row[field])
    return row


def restore(value):
    if "protected_links" not in value:
        return value
    try:
        payload = base64.b64decode(value["protected_links"], validate=True)
        identifier, url, referer = json.loads(auth.unprotect(payload))
        if identifier != value["id"] or not all(isinstance(v, str) for v in (url, referer)):
            raise ValueError("job mismatch")
        return {**value, "url": url, "referer": referer}
    except Exception as error:
        # Never rewrite someone else's queue using the redacted placeholders.
        raise RuntimeError(
            "Kuyruk bağlantıları bu Windows hesabıyla açılamadı. Geçmiş korundu."
        ) from error
