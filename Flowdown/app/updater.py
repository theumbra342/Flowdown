"""Manual Windows engine updates from the official yt-dlp stable release."""

import hashlib
import json
import os
import pathlib
import re
import subprocess
import tempfile
import urllib.parse
import urllib.request
import auth

API = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"
BASE = "https://github.com/yt-dlp/yt-dlp/releases/download/"


def current_engine(directory=None):
    directory = pathlib.Path(directory or auth.state_directory())
    try:
        state = json.loads((directory / "engine/current.json").read_text())
        version = state["version"]
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)+", version):
            return None
        path = directory / "engine" / version / "yt-dlp.exe"
        return path if path.is_file() else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def fetch(url, limit):
    req = urllib.request.Request(
        url, headers={"User-Agent": "AkisIndir/1.2", "Accept": "application/vnd.github+json"}
    )
    with urllib.request.urlopen(req, timeout=45) as r:
        if urllib.parse.urlsplit(r.url).scheme != "https":
            raise ValueError("Güvensiz güncelleme yönlendirmesi.")
        data = r.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Güncelleme dosyası boyut sınırını aşıyor.")
    return data


def update(directory=None, download=fetch, runner=None):
    if os.name != "nt" and runner is None:
        raise ValueError("Motor güncellemesi paketli Windows uygulaması içindir.")
    directory = pathlib.Path(directory or auth.state_directory())
    release = json.loads(download(API, 2 * 1024 * 1024))
    version = release.get("tag_name", "")
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)+", version):
        raise ValueError("Yayın sürümü doğrulanamadı.")
    base = BASE + version + "/"
    sums = download(base + "SHA2-256SUMS", 1024 * 1024).decode("utf-8")
    matches = re.findall(r"^([0-9a-fA-F]{64})\s+\*?yt-dlp\.exe\s*$", sums, re.M)
    if len(matches) != 1:
        raise ValueError("Yayıncı SHA-256 bilgisi bulunamadı.")
    data = download(base + "yt-dlp.exe", 100 * 1024 * 1024)
    if hashlib.sha256(data).hexdigest() != matches[0].lower():
        raise ValueError("Motor dosyası doğrulanamadı; mevcut motor korundu.")
    if not data.startswith(b"MZ"):
        raise ValueError("Windows motoru geçersiz.")
    target = directory / "engine" / version
    target.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix="candidate-", suffix=".exe", dir=target)
    candidate = pathlib.Path(name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if runner is None:
            result = subprocess.run(
                [str(candidate), "--version"],
                capture_output=True,
                text=True,
                timeout=30,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            if result.returncode:
                raise ValueError("Yeni motor çalıştırılamadı; mevcut motor korundu.")
            actual = result.stdout.strip()
        else:
            actual = runner(candidate)
        if actual != version:
            raise ValueError("Motor sürümü yayın bilgisiyle eşleşmiyor.")
        destination = target / "yt-dlp.exe"
        if not destination.exists():
            os.replace(candidate, destination)
        elif hashlib.sha256(destination.read_bytes()).hexdigest() != matches[0].lower():
            os.replace(candidate, destination)
        pointer = directory / "engine/current.json"
        temp = pointer.with_suffix(".tmp")
        temp.write_text(
            json.dumps({"version": version, "sha256": matches[0].lower()}), encoding="utf-8"
        )
        os.replace(temp, pointer)
        return version
    finally:
        candidate.unlink(missing_ok=True)


def reset(directory=None):
    (pathlib.Path(directory or auth.state_directory()) / "engine/current.json").unlink(
        missing_ok=True
    )
