"""Queue utilities: validation, space estimates, source identity and shutdown."""

import os
import pathlib
import shutil
import subprocess
import urllib.parse

MIN_FREE = 100 * 1024 * 1024


def links(text):
    import core

    result = []
    seen = set()
    for number, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            url = core.valid_url(line)
        except ValueError:
            raise ValueError(f"{number}. satır geçerli bir HTTP/HTTPS linki değil.") from None
        if url not in seen:
            seen.add(url)
            result.append(url)
    if not result:
        raise ValueError("Her satıra bir link yaz.")
    if len(result) > 100:
        raise ValueError("Bir kerede en fazla 100 farklı link ekle.")
    return result


def matches(job, text="", status="all"):
    if status == "active" and job["status"] not in ("active", "merging"):
        return False
    if status not in ("all", "active") and job["status"] != status:
        return False
    host = urllib.parse.urlsplit(job["url"]).hostname or ""
    return text.strip().casefold() in (job["title"] + " " + job["filename"] + " " + host).casefold()


def needed(job):
    total = job.total
    if not total:
        return MIN_FREE
    return max(0, int(total) - job.downloaded) * (2 if job.kind == "video" else 1)


def check_space(job, jobs=()):
    folder = pathlib.Path(job.folder)
    free = shutil.disk_usage(folder).free
    device = folder.stat().st_dev
    reserve = needed(job)
    for other in jobs:
        if other.id == job.id or other.status not in ("queued", "active", "merging"):
            continue
        try:
            if pathlib.Path(other.folder).stat().st_dev == device:
                reserve += needed(other)
        except OSError:
            continue
    if free < reserve:
        import core

        raise ValueError(
            "Yeterli disk alanı yok. Boş: "
            + core.human_bytes(free)
            + " • Gerekli (tahmini): "
            + core.human_bytes(reserve)
        )
    return free, reserve


def source_matches(job, metadata):
    old = urllib.parse.urlsplit(job.url)
    new = urllib.parse.urlsplit(metadata["url"])
    if (old.scheme, old.hostname, old.port, old.path) != (
        new.scheme,
        new.hostname,
        new.port,
        new.path,
    ):
        return False
    if not job.total or metadata.get("size") != job.total:
        return False
    if job.etag and not job.etag.startswith("W/"):
        return metadata.get("etag") == job.etag
    return bool(job.modified and metadata.get("modified") == job.modified)


def shutdown_ready(jobs, ids, busy=False):
    if busy or not ids:
        return False
    group = [j for j in jobs if j["id"] in ids]
    return len(group) == len(ids) and all(
        job["status"] == "complete" and (not job.get("auto_share") or job.get("tablet_delivered"))
        for job in group
    )


def shutdown_windows():
    if os.name != "nt":
        raise RuntimeError("Bilgisayarı kapatma yalnızca Windows’ta kullanılabilir.")
    subprocess.run(
        ["shutdown.exe", "/s", "/t", "0"], check=True, creationflags=subprocess.CREATE_NO_WINDOW
    )
