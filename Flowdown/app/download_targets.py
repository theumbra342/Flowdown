"""Direct download reservations and private aria2 staging on the destination volume."""

import hashlib
import os
import re
from pathlib import Path
import uuid

from file_retry import retry_locked


def key(folder, name):
    return os.path.normcase(os.path.realpath(os.path.join(folder, name))).casefold()


def reserve(folder, filename, jobs, *, current=None, http=False):
    # Called with the queue lock held, including during publication and fallback.
    reserved = {key(j.folder, j.filename) for j in jobs if j is not current}
    requested = Path(filename)
    index = 0 if http else 1
    candidate = filename
    while http or os.path.lexists(folder / candidate) or key(folder, candidate) in reserved:
        if http:
            label = "HTTP" + (f" {index}" if index else "")
            http = False
        else:
            label = str(index)
        candidate = f"{requested.stem} ({label}){requested.suffix}"
        index += 1
    return candidate


def stage(job):
    if not job.aria_stage or not re.fullmatch("[0-9a-f]{32}", job.aria_stage):
        return None
    return Path(job.folder) / (".akis-" + job.aria_stage + ".part")


def signature(job, part):
    # Never accept the presence or length of a partial as proof of ownership.
    digest = hashlib.sha256(job.id.encode())
    for file in [part, Path(str(part) + ".aria2")]:
        if not file.is_file() or file.is_symlink():
            return ""
        stat = file.stat()
        digest.update(f"{stat.st_dev}:{stat.st_ino}:{stat.st_size}:".encode())
        with file.open("rb") as stream:
            for chunk in iter(lambda: stream.read(2**20), b""):
                digest.update(chunk)
    return digest.hexdigest()


def prepare(job):
    part = stage(job)
    if part and job.aria_signature and signature(job, part) == job.aria_signature:
        return part, True
    while True:
        job.aria_stage = uuid.uuid4().hex
        part = stage(job)
        if not os.path.lexists(part) and not os.path.lexists(str(part) + ".aria2"):
            return part, False


def publish(manager, job, part):
    with manager.lock:
        while True:
            target = Path(job.folder)
            name = reserve(target, job.filename, manager.jobs, current=job)
            final = target / name
            try:
                # Windows rename fails atomically if a different process won the name.
                if os.name == "nt":
                    retry_locked(os.rename, part, final)
                else:
                    os.link(part, final)
                    part.unlink()
            except FileExistsError:
                continue
            job.filename = name
            job.path = str(final)
            job.aria_signature = job.aria_stage = ""
            break
