"""Recover damaged local preferences/history without losing the original bytes."""

import json
import math
import pathlib
import time
import re


def finite(number):
    try:
        return type(number) in (int, float) and math.isfinite(number)
    except OverflowError:
        return False


def backup(path):
    path = pathlib.Path(path)
    try:
        target = path.with_name(path.stem + ".damaged-" + str(time.time_ns()) + path.suffix)
        with target.open("xb") as out:
            out.write(path.read_bytes())
        return target.name
    except OSError:
        return ""


def load(path, expected):
    path = pathlib.Path(path)
    if not path.exists():
        return expected(), ""
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, expected):
            raise ValueError("Geçersiz kayıt yapısı.")
        return value, ""
    except (OSError, ValueError):
        return expected(), backup(path) or "yedek alınamadı"


def preferences(path):
    value, damaged = load(path, dict)
    changed = False
    defaults = {"parallel": 3, "connections": 8, "rate": 0, "schedule_start": 0}
    limits = {
        "parallel": (1, 10),
        "connections": (1, 16),
        "rate": (0, 1000000),
        "schedule_start": (0, 4102444800),
    }
    for key, default in defaults.items():
        if key not in value:
            continue
        number = value[key]
        lo, hi = limits[key]
        if (
            not finite(number)
            or not lo <= number <= hi
            or key != "schedule_start"
            and int(number) != number
        ):
            value[key] = default
            changed = True
        elif key != "schedule_start":
            value[key] = int(number)
    for key in ("download_parallel_v2", "auto_tablet", "schedule_enabled"):
        if key in value and type(value[key]) is not bool:
            value[key] = False
            changed = True
    if "folder" in value and (
        not isinstance(value["folder"], str)
        or not value["folder"].strip()
        or "\0" in value["folder"]
    ):
        value.pop("folder")
        changed = True
    if "theme" in value and value["theme"] not in ("dark", "light"):
        value["theme"] = "dark"
        changed = True
    if changed and not damaged:
        damaged = backup(path) or "yedek alınamadı"
    return value, damaged


def valid_job(job):
    if (
        type(job.live) is not bool
        or type(job.live_finish) is not bool
        or not finite(job.recorded_seconds)
        or not 0 <= job.recorded_seconds <= 86400
    ):
        return False
    if not isinstance(job.extractor_plan, str) or (
        job.extractor_plan and not re.fullmatch(r"[0-9a-f]{32}", job.extractor_plan)
    ):
        return False
    if job.extractor_plan and job.native_manifest:
        return False
    if (
        not isinstance(job.native_manifest, str)
        or job.native_manifest
        and not re.fullmatch(r"[0-9a-f]{32}", job.native_manifest)
    ):
        return False
    if not isinstance(job.source, str) or not isinstance(job.request_id, str):
        return False
    for key in (
        "id",
        "url",
        "kind",
        "title",
        "folder",
        "filename",
        "format",
        "container",
        "etag",
        "modified",
        "auth_id",
        "direct_engine",
        "video_engine",
        "recovery_origin",
        "diagnostic",
        "referer",
        "user_agent",
        "status",
        "error",
        "path",
        "request",
    ):
        if not isinstance(getattr(job, key), str):
            return False
    if not job.id or not job.folder or not job.filename or job.kind not in ("direct", "video"):
        return False
    if job.status not in (
        "queued",
        "active",
        "paused",
        "pausing",
        "cancelling",
        "cancelled",
        "complete",
        "error",
        "merging",
    ):
        return False
    for key, lo, hi in [
        ("connections", 1, 16),
        ("rate_kib", 0, 1000000),
        ("recovery_attempts", 0, 2),
        ("downloaded", 0, None),
        ("active_connections", 0, None),
    ]:
        number = getattr(job, key)
        if type(number) is not int or number < lo or hi is not None and number > hi:
            return False
    for key in ("speed", "percent", "start_at", "created_at"):
        number = getattr(job, key)
        if not finite(number) or number < 0:
            return False
    for number in (job.total, job.eta):
        if number is not None and not finite(number):
            return False
    if job.total is not None and job.total < 0:
        return False
    return isinstance(job.log, list) and all(isinstance(line, str) for line in job.log)
