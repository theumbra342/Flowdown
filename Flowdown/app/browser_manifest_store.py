"""Encrypted native download plans and short-lived transport descriptions."""

import contextlib
import json
import os
import pathlib
import re
import tempfile
import time
import auth
import browser_streams


def path(directory, identifier):
    if not isinstance(identifier, str) or not re.fullmatch(r"[0-9a-f]{32}", identifier):
        raise ValueError("Yayın planı kimliği geçersiz.")
    return pathlib.Path(directory) / "manifest-plans" / (identifier + ".plan")


def store(directory, identifier, plan, selector):
    selected = browser_streams.selected_plan(plan, selector)
    data = json.dumps(selected, ensure_ascii=False).encode("utf-8")
    if len(data) > 1024 * 1024:
        raise ValueError("Yayın planı çok büyük.")
    target = path(directory, identifier)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix(".tmp")
    temporary.write_bytes(auth.MAGIC + auth.protect(data))
    os.replace(temporary, target)
    return identifier


def discard(directory, identifier):
    if identifier:
        path(directory, identifier).unlink(missing_ok=True)


def load(directory, identifier):
    data = path(directory, identifier).read_bytes()
    if not data.startswith(auth.MAGIC):
        raise ValueError("Yayın planı okunamadı; medyayı yeniden yakala.")
    return json.loads(auth.unprotect(data[len(auth.MAGIC) :]))


def purge_temporary(directory):
    # Called only after taking the service owner lock: no current download owns these.
    folder = pathlib.Path(directory) / "temporary-sessions"
    if folder.exists():
        for item in folder.glob("manifest-*.json"):
            try:
                if time.time() - item.stat().st_mtime > 300:
                    item.unlink()
            except OSError:
                pass


@contextlib.contextmanager
def prepared(directory, job):
    if not job.native_manifest:
        yield None
        return
    plan = load(directory, job.native_manifest)
    info = browser_streams.info_dict(plan, job.title, job.format, job.referer, job.user_agent)
    # Fragment URLs are generated only for selected tracks at download time.
    folder = pathlib.Path(directory) / "temporary-sessions"
    folder.mkdir(parents=True, exist_ok=True)
    fd, filename = tempfile.mkstemp(prefix="manifest-", suffix=".json", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(info, stream, ensure_ascii=False)
        yield filename
    finally:
        pathlib.Path(filename).unlink(missing_ok=True)
