"""Explicit native recapture; old bytes need an exact renewed-prefix proof to resume."""

import copy
import hashlib
import json
from pathlib import Path
import re
import contextlib
import shutil
import urllib.parse
import uuid
import auth
import browser_manifest_store
import browser_streams
from browser_resume import FragmentCheckpoint, MAX_STATE, atomic


def read(path):
    if path.is_symlink() or path.is_junction() or path.stat().st_size > MAX_STATE:
        raise ValueError("Yenileme günlüğü geçersiz.")
    return json.loads(path.read_text(encoding="utf-8"))


def shape(value):
    if isinstance(value, dict):
        return {
            k: (
                urllib.parse.urlsplit(v).path
                if k in ("media", "initialization") and isinstance(v, str)
                else shape(v)
            )
            for k, v in value.items()
            # Playlist bodies may contain rotating tokens. The committed-prefix proof
            # below still verifies actual bytes before accepting a renewed source.
            if k not in ("id", "resumeFrom", "origin", "hls_media_playlist_data")
        }
    if isinstance(value, list):
        return [shape(v) for v in value]
    if isinstance(value, str) and value.startswith(("http://", "https://")):
        # Permit rotating signed queries/CDN hosts, keeping the media path/layout stable.
        return urllib.parse.urlsplit(value).path
    return value


def page(value):
    p = urllib.parse.urlsplit(browser_streams.address(value))
    return urllib.parse.urlunsplit((p.scheme, p.netloc, p.path, p.query, ""))


def renew(manager, data):
    with manager.lock:
        job = next((j for j in manager.jobs if j.id == data.get("id")), None)
        metadata, choice = data.get("metadata", {}), data.get("choice", {})
        if (
            not job
            or manager.closed
            or job.id in manager.running
            or job.status not in ("paused", "error", "cancelled")
        ):
            raise ValueError("Önce yenilenecek indirmeyi duraklat.")
        if job.live or metadata.get("live"):
            raise ValueError("Bu yenileme yalnız sonlu indirmeler içindir.")
        if (
            page(job.referer) != page(metadata.get("referer", ""))
            or bool(choice.get("audio")) != job.audio
        ):
            raise ValueError("Seçilen sayfa veya ses/görüntü tercihi eski indirmeyle eşleşmiyor.")
        if getattr(job, "extractor_plan", ""):
            from browser_extractor_renewal import renew as renew_extractor

            return renew_extractor(manager, job, metadata, choice, data.get("auth_id") or "")
        if not job.native_manifest or not metadata.get("nativeManifest"):
            raise ValueError("Bu yenileme yalnız sonlu HLS/DASH indirmeleri içindir.")
        old = browser_manifest_store.load(manager.directory, job.native_manifest)
        new = browser_streams.selected_plan(metadata["nativeManifest"], choice.get("format", ""))
        if (
            old["kind"] != new["kind"]
            or abs(float(old["duration"]) - float(new["duration"])) > 0.05
        ):
            raise ValueError("Yayın türü/süresi değişmiş; eski parçalar korunuyor.")
        old_ids, new_ids = job.format.split("+"), choice["format"].split("+")
        if len(old_ids) != len(new_ids):
            raise ValueError("Seçilen kalite/ses sayısı eşleşmiyor.")
        remapped = []
        for old_id, new_id in zip(old_ids, new_ids):
            a = next(t for t in old["formats"] if t["id"] == old_id)
            b = next(t for t in new["formats"] if t["id"] == new_id)
            if a.get("protocol") not in ("m3u8_native", "http_dash_segments") or shape(a) != shape(
                b
            ):
                raise ValueError(
                    "Kalite, codec, dil veya parça yerleşimi değişmiş; yeni indirme ekle."
                )
            remapped.append({**b, "id": old_id})
        parts = Path(job.folder).resolve() / (job.filename + ".akis-parts")
        if parts.is_symlink() or parts.is_junction():
            raise ValueError("İz klasörü bağlantı içeremez.")
        if parts.exists() and read(parts / "owner.json").get("job") != job.id:
            raise ValueError("İz klasörü başka indirmeye ait.")
        previous = {}
        for index, track in enumerate(remapped):
            output = parts / (str(index) + "-" + track["id"] + "." + track.get("ext", "mp4"))
            identity = output.with_suffix(output.suffix + ".identity.json")
            if identity.exists():
                digest = read(identity).get("sha256", "")
                if not re.fullmatch(r"[0-9a-f]{64}", digest):
                    raise ValueError("Eski iz kimliği okunamadı.")
                previous[track["id"]] = digest
        selected_auth = data.get("auth_id") or ""
        if selected_auth:
            auth.read_session(manager.directory, selected_auth, metadata["url"])
        plan = {**new, "formats": remapped, "resumeFrom": previous}
        identifier = uuid.uuid4().hex
        browser_manifest_store.store(manager.directory, identifier, plan, job.format)
        before = {
            key: getattr(job, key)
            for key in (
                "native_manifest",
                "url",
                "auth_id",
                "referer",
                "user_agent",
                "status",
                "error",
                "request",
                "diagnostic",
            )
        }
        try:
            job.native_manifest = identifier
            job.url, job.auth_id = browser_streams.address(metadata["url"]), selected_auth
            job.referer, job.user_agent = metadata["referer"], metadata.get("user_agent", "")
            job.status, job.error, job.request = "paused", "", ""
            job.diagnostic = (
                "Yeni bağlantı seçildi; Devam sırasında kayıtlı baytlar yeniden doğrulanacak."
            )
            manager.persist(True)
        except Exception:
            for key, value in before.items():
                setattr(job, key, value)
            browser_manifest_store.discard(manager.directory, identifier)
            raise
        browser_manifest_store.discard(manager.directory, before["native_manifest"])
        if before["auth_id"] != selected_auth:
            auth.discard_transfer_session(manager.directory, before["auth_id"])
        manager.changed.set()
        return {"id": job.id, "renewed": True}


@contextlib.contextmanager
def proof_folder(output):
    folder = output.with_name(output.name + ".renew-check")
    owner = {"kind": "akis-renew-proof", "output": output.name}
    if (
        folder.is_symlink()
        or folder.is_junction()
        or folder.resolve().parent != output.parent.resolve()
    ):
        raise ValueError("Yenileme doğrulama klasörü geçersiz.")
    if folder.exists():
        if not folder.is_dir() or read(folder / "owner.json") != owner:
            raise ValueError("Yenileme doğrulama klasörü bu ize ait değil.")
        shutil.rmtree(folder)
    folder.mkdir()
    atomic(folder / "owner.json", owner)
    try:
        yield folder
    finally:
        shutil.rmtree(folder)


def verify_prefix(
    request,
    info,
    fmt,
    parsed,
    output,
    fingerprint,
    identity,
    parts,
    download,
    progress=lambda value: None,
):
    old = read(identity).get("sha256")
    if request.get("renewal") != old or parts:
        raise ValueError(
            "Yayın listesi değişmiş; yeniden yakalayıp aynı indirmeyi seç. Çok dönemli devam henüz desteklenmiyor."
        )
    integrity = output.with_suffix(output.suffix + ".integrity.json")
    if not integrity.exists():
        if output.exists() or (
            Path(str(output) + ".part").exists() and Path(str(output) + ".part").stat().st_size
        ):
            raise ValueError("Doğrulama günlüğü olmayan eski parçalar yeni kaynağa taşınamaz.")
        atomic(identity, {"sha256": fingerprint})
        return
    record = read(integrity)
    # Recover a crash between the two atomic journal replacements, without trusting unverified bytes.
    if record.get("identity") == fingerprint:
        FragmentCheckpoint(output, fingerprint)
        atomic(identity, {"sha256": fingerprint})
        return
    checkpoint = FragmentCheckpoint(output, old)
    size = checkpoint.offset
    index = (
        None
        if record.get("complete")
        else record.get("checkpoint", {})
        .get("downloader", {})
        .get("current_fragment", {})
        .get("index")
    )
    # No committed media to reuse after interruption during the first append.
    # FragmentCheckpoint already verified the empty digest and truncated the tail.
    if type(index) is int and index == 0 and size == 0:
        atomic(integrity, {**record, "identity": fingerprint})
        atomic(identity, {"sha256": fingerprint})
        return
    if index is not None and (type(index) is not int or not 1 <= index <= 100001):
        raise ValueError("Yenilenecek parça sırası geçersiz.")
    if (
        parsed
        and len({json.dumps(s.get("initialization"), sort_keys=True) for s in parsed["segments"]})
        > 1
    ):
        raise ValueError("Değişen HLS init nesilleri için yeni indirme başlat.")
    with proof_folder(output) as folder:
        target = folder / ("prefix" + output.suffix)
        proof = {
            **request,
            "output": str(target),
            "info": {**info, "formats": [copy.deepcopy(fmt)]},
            "renewal": "",
            "verifyPrefix": index,
            "verifyBytes": size,
        }
        progress({"status": "verifying", "downloaded_bytes": size})
        download(
            proof,
            lambda value: progress(
                {"status": "verifying", "downloaded_bytes": size, "speed": value.get("speed")}
            ),
        )
        digest, actual = hashlib.sha256(), 0
        with target.open("rb") as stream:
            while chunk := stream.read(1048576):
                digest.update(chunk)
                actual += len(chunk)
        if actual != size or digest.hexdigest() != record.get("sha256"):
            raise ValueError(
                "Yeni kaynağın kayıtlı kısmı farklı; eski parçalar korundu ve içerikler karıştırılmadı."
            )
    progress({"status": "downloading", "downloaded_bytes": size})
    atomic(integrity, {**record, "identity": fingerprint})
    atomic(identity, {"sha256": fingerprint})
