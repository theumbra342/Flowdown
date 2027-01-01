"""Sequential HTTP alternate downloader with independent, validated partial files."""

import hashlib
import json
import os
import pathlib
import re
import time
import urllib.error
import urllib.request
import network


def download(manager, job, cookie_path=None, user_agent=""):
    import core

    out = pathlib.Path(job.folder) / job.filename
    part = out.with_name(out.name + "." + job.id[:8] + ".http.part")
    side = part.with_suffix(part.suffix + ".json")
    identity = hashlib.sha256(job.url.encode()).hexdigest()
    offset = 0
    record = {}
    if part.exists():
        try:
            record = json.loads(side.read_text())
            offset = part.stat().st_size
            if record["url_hash"] != identity:
                raise ValueError()
            validator = record.get("etag", "")
            if not (validator and not validator.startswith("W/")) and not record.get("modified"):
                raise ValueError()
        except (OSError, ValueError, KeyError, TypeError):
            manager._log(
                job,
                "HTTP parçaları güvenle devam ettirilemiyor; bu geçici dosya sıfırdan alınacak.",
            )
            offset = 0
            record = {}
    if offset and record.get("size") == offset:
        offset -= 1
        with part.open("r+b") as partial:
            partial.truncate(offset)
    headers = {
        "User-Agent": user_agent or job.user_agent or core.USER_AGENT,
        "Accept-Encoding": "identity",
    }
    if job.referer:
        headers["Referer"] = job.referer
    expected_etag = record.get("etag") or job.etag
    expected_modified = record.get("modified") or job.modified
    if expected_etag and not expected_etag.startswith("W/"):
        headers["If-Match"] = expected_etag
    elif expected_modified:
        headers["If-Unmodified-Since"] = expected_modified
    if offset:
        headers["Range"] = "bytes=" + str(offset) + "-"
        headers["If-Range"] = (
            expected_etag
            if expected_etag and not expected_etag.startswith("W/")
            else expected_modified
        )
    if job.request:
        return
    req = urllib.request.Request(job.url, headers=headers)
    try:
        response = network.open_url(
            req,
            cookie_path,
            on_ipv4=lambda: manager._log(job, "HTTP bağlantısı IPv4 ile yeniden deneniyor."),
            force_ipv4=job.direct_ipv4,
        )
    except urllib.error.HTTPError as e:
        if e.code == 412:
            raise RuntimeError(
                "Kaynak dosya değişmiş. Eski parçalarla birleştirmemek için yeni indirme ekle."
            ) from None
        raise
    with response as r:
        etag = r.headers.get("ETag", "")
        modified = r.headers.get("Last-Modified", "")
        if (expected_etag and etag and expected_etag != etag) or (
            not expected_etag and expected_modified and modified and expected_modified != modified
        ):
            raise RuntimeError("Kaynak dosya değişmiş. Yeni indirme ekle.")
        if r.headers.get_content_type() in ("text/html", "application/xhtml+xml"):
            raise RuntimeError("Sunucu dosya yerine web sayfası döndürdü; indirme tamamlanmadı.")
        if r.headers.get("Content-Encoding", "identity").lower() not in ("", "identity"):
            raise RuntimeError("Sunucu beklenmeyen içerik sıkıştırması döndürdü.")
        total = None
        if r.status == 206:
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", r.headers.get("Content-Range", ""))
            if not match or int(match[1]) != offset or int(match[2]) != int(match[3]) - 1:
                raise RuntimeError("Sunucu geçersiz devam aralığı döndürdü.")
            total = int(match[3])
            if record.get("size") and record["size"] != total:
                raise RuntimeError("Kaynak boyutu değişmiş. Yeni indirme ekle.")
        elif r.status == 200:
            if offset:
                manager._log(
                    job, "Sunucu devam aralığını kabul etmedi; HTTP dosyası sıfırdan alınıyor."
                )
            offset = 0
            length = r.headers.get("Content-Length", "")
            total = int(length) if length.isdigit() else None
        else:
            raise RuntimeError("Beklenmeyen HTTP yanıtı: " + str(r.status))
        state = {"url_hash": identity, "etag": etag, "modified": modified, "size": total}
        temp = side.with_suffix(side.suffix + ".tmp")
        temp.write_text(json.dumps(state), encoding="utf-8")
        os.replace(temp, side)
        # This file contains only contiguous HTTP bytes. aria2 sparse data is never appended.
        with part.open("ab" if offset else "wb") as f:
            done = offset
            started = time.monotonic()
            moved = 0
            sample_at = started
            sample_bytes = 0
            speed = 0
            while True:
                if job.request:
                    return
                block = r.read(65536)
                if not block:
                    break
                f.write(block)
                done += len(block)
                moved += len(block)
                if total is not None and done > total:
                    raise RuntimeError("Sunucu bildirdiğinden fazla veri gönderdi.")
                if job.rate_kib:
                    deadline = started + moved / (job.rate_kib * 1024)
                    while time.monotonic() < deadline:
                        if job.request:
                            return
                        time.sleep(max(0, min(0.05, deadline - time.monotonic())))
                sample_bytes += len(block)
                now = time.monotonic()
                elapsed = now - sample_at
                if elapsed >= 0.25:
                    speed = sample_bytes / max(elapsed, 0.001)
                    sample_at = now
                    sample_bytes = 0
                manager._update(
                    job,
                    total=total,
                    downloaded=done,
                    speed=speed,
                    percent=100 * done / total if total else 0,
                    eta=(total - done) / speed if total and speed else None,
                    active_connections=1,
                )
                if total is None or done < total:
                    manager._check_slow(job)
            f.flush()
        if job.request:
            return
        if total is not None and done != total:
            raise RuntimeError("HTTP indirmesi eksik kaldı; devam için tekrar dene.")
    # Exclusive publication protects a file created by another program after queueing.
    if os.path.lexists(out):
        raise RuntimeError("Hedef dosya var; üzerine yazılmadı. Yeni indirme ekle.")
    if os.path.lexists(out):
        raise RuntimeError("Hedef dosya var; üzerine yazılmadı. Yeni indirme ekle.")
    try:
        os.link(part, out)
    except FileExistsError:
        raise RuntimeError("Hedef dosya zaten var; üzerine yazılmadı. Yeni indirme ekle.") from None
    except OSError:
        # Some filesystems don't support hard links; reserve the destination exclusively.
        created = False
        try:
            with out.open("xb") as target, part.open("rb") as source:
                created = True
                import shutil

                shutil.copyfileobj(source, target, 262144)
        except Exception:
            if created:
                out.unlink(missing_ok=True)
            raise
    part.unlink()
    side.unlink(missing_ok=True)
    job.path = str(out)
