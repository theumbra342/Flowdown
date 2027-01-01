"""Akış İndir download engine. No telemetry, shell commands, or remote UI."""

from __future__ import annotations
import dataclasses
import email.message
import hashlib
import json
import os
import pathlib
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import download_analysis
from download_progress import aria_progress
from media_redaction import redact
from download_model import (
    valid_url as valid_url,
    safe_name as safe_name,
    human_bytes as human_bytes,
    video_choices as video_choices,
    friendly_error as friendly_error,
    Job as Job,
)
import auth
from build_identity import DEBUG
import updater
import network
import http_download
import download_targets
import features
import slow_download
import state_io
import history_links
from file_retry import retry_locked

ROOT = pathlib.Path(__file__).resolve().parents[1]
USER_AGENT = "AkisIndir/1.16"


def probe_file(url: str, cookie_path=None, user_agent="", referer="") -> dict:
    url = valid_url(url)
    headers = {"User-Agent": user_agent or USER_AGENT, "Accept-Encoding": "identity"}
    if referer:
        headers["Referer"] = valid_url(referer)
    req = urllib.request.Request(url, headers=headers, method="HEAD")
    try:
        response = network.open_url(req, cookie_path, timeout=20)
    except urllib.error.HTTPError as e:
        if e.code not in (403, 405, 501):
            raise
        response = network.open_url(
            urllib.request.Request(url, headers={**headers, "Range": "bytes=0-0"}),
            cookie_path,
            timeout=20,
        )
    with response as r:
        headers = r.headers
        content_type = headers.get_content_type()
        message = email.message.Message()
        message["Content-Disposition"] = headers.get("Content-Disposition", "")
        name = (
            message.get_filename()
            or urllib.parse.unquote(pathlib.PurePosixPath(urllib.parse.urlsplit(r.url).path).name)
            or "dosya"
        )
        length = headers.get("Content-Length")
        cr = headers.get("Content-Range", "")
        if "/" in cr and cr.rsplit("/", 1)[1].isdigit():
            length = cr.rsplit("/", 1)[1]
        size = int(length) if length and length.isdigit() else None
        looks_file = (
            bool(message.get_filename())
            or content_type.startswith(("video/", "audio/", "image/"))
            or content_type
            in (
                "application/octet-stream",
                "application/zip",
                "application/pdf",
                "application/x-7z-compressed",
                "application/x-rar-compressed",
                "application/x-msdownload",
            )
        )
        if content_type in (
            "application/vnd.apple.mpegurl",
            "application/x-mpegurl",
            "application/dash+xml",
        ) or name.lower().endswith((".m3u8", ".mpd")):
            looks_file = False
        return {
            "kind": "direct",
            "title": safe_name(name),
            "filename": safe_name(name),
            "size": size,
            "mime": content_type,
            "etag": headers.get("ETag", ""),
            "modified": headers.get("Last-Modified", ""),
            "ranges": headers.get("Accept-Ranges", "") == "bytes" or r.status == 206,
            "looks_file": looks_file,
            "url": url,
        }


def tool(name: str) -> str:
    suffix = ".exe" if os.name == "nt" else ""
    local = ROOT / "tools" / (name + suffix)
    return str(local) if local.exists() else (shutil.which(name) or str(local))


def process_options():
    if os.name == "nt":
        return {"creationflags": subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


def ytdlp_base():
    python = ROOT / "runtime" / "python.exe"
    if os.name != "nt" or not python.exists():
        python = pathlib.Path(sys.executable)
    engine = updater.current_engine() if os.name == "nt" else None
    prefix = [str(engine)] if engine else [str(python), "-m", "yt_dlp"]
    result = prefix + [
        "--ignore-config",
        "--no-playlist",
        "--no-plugin-dirs",
        "--encoding",
        "utf-8",
        "--socket-timeout",
        "20",
        "--retries",
        "5",
        "--fragment-retries",
        "5",
    ]
    deno = pathlib.Path(tool("deno"))
    if deno.exists():
        result += ["--js-runtimes", "deno:" + str(deno)]
    return result


def analyze(
    url: str, mode="auto", cancel=None, cookie_path=None, user_agent="", referer=""
) -> dict:
    """Keep the public entry point; resolve process dependencies at call time."""
    return download_analysis.analyze(
        url,
        mode,
        cancel,
        cookie_path,
        user_agent,
        referer,
        probe_file=probe_file,
        ytdlp_base=ytdlp_base,
        process_options=process_options,
        stop_process=stop_process,
    )


class Rpc:
    def __init__(self, port, secret):
        self.url = f"http://127.0.0.1:{port}/jsonrpc"
        self.secret = secret
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def call(self, method, *params):
        body = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": "ak",
                "method": "aria2." + method,
                "params": ["token:" + self.secret, *params],
            }
        ).encode()
        req = urllib.request.Request(
            self.url, data=body, headers={"Content-Type": "application/json"}
        )
        with self.opener.open(req, timeout=3) as r:
            result = json.load(r)
        if "error" in result:
            raise RuntimeError(result["error"].get("message", "İndirme motoru hatası"))
        return result["result"]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def stop_process(proc):
    if proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
            timeout=15,
        )
    else:
        try:
            os.killpg(proc.pid, signal.SIGINT)
        except ProcessLookupError:
            return
    try:
        proc.wait(timeout=4)
    except subprocess.TimeoutExpired:
        if os.name != "nt":
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        else:
            proc.kill()
        proc.wait(timeout=4)


class AriaNetworkError(RuntimeError):
    pass


class EngineUnavailable(RuntimeError):
    pass


class Manager:
    def __init__(self, state_dir: pathlib.Path, parallel=3):
        self.directory = pathlib.Path(state_dir)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.state_file = self.directory / "jobs.json"
        self.lock = threading.RLock()
        self.jobs = []
        self.running = {}
        self.closed = False
        self.parallel = max(1, min(10, int(parallel)))
        self.watches = {}
        self.changed = threading.Event()
        self.last_save = 0
        values, self.history_backup = state_io.load(self.state_file, list)
        damaged = False
        allowed = {f.name for f in dataclasses.fields(Job)}
        seen = set()
        for value in values:
            try:
                if not isinstance(value, dict):
                    raise ValueError("Geçersiz kayıt.")
                value = history_links.restore(value)
                j = Job(**{k: v for k, v in value.items() if k in allowed})
                if not state_io.valid_job(j) or j.id in seen:
                    raise ValueError("Geçersiz indirme alanı.")
                valid_url(j.url)
                seen.add(j.id)
                j.request = ""
                j.speed = 0
                if j.status in ("active", "queued", "pausing", "cancelling", "merging") and not (
                    j.status == "queued" and j.start_at > time.time()
                ):
                    j.status = "paused"
                self.jobs.append(j)
            except (ValueError, TypeError):
                damaged = True
        if damaged and not self.history_backup:
            self.history_backup = state_io.backup(self.state_file) or "yedek alınamadı"
        if not damaged and any("protected_links" not in v for v in values):
            self.persist(True)
        self.thread = threading.Thread(target=self._schedule, daemon=True)
        self.thread.start()

    def persist(self, force=False):
        with self.lock:
            if not force and time.monotonic() - self.last_save < 1:
                return
            payload = json.dumps(
                [history_links.encode(j) for j in self.jobs], ensure_ascii=False, indent=2
            )
            temp = self.state_file.with_suffix(".tmp")
            temp.write_text(payload, encoding="utf-8")
            retry_locked(os.replace, temp, self.state_file)
            self.last_save = time.monotonic()

    def snapshot(self):
        with self.lock:
            return [dataclasses.asdict(j) for j in self.jobs]

    def add(
        self,
        metadata,
        choice,
        folder,
        connections=8,
        rate_kib=0,
        container="mkv",
        auth_id="",
        start_at=0,
        auto_share=False,
        source="program",
        request_id="",
    ):
        folder = pathlib.Path(folder).expanduser().resolve()
        folder.mkdir(parents=True, exist_ok=True)
        if not 1 <= int(connections) <= 16 or int(rate_kib) < 0:
            raise ValueError("Geçersiz indirme ayarı")
        valid_url(metadata["url"])
        kind = metadata["kind"]
        id = uuid.uuid4().hex
        if auth_id:
            auth.read_session(self.directory, auth_id, metadata["url"])
        with self.lock:
            if self.closed:
                raise ValueError("Uygulama kapanıyor; yeni indirme eklenemez.")
            if request_id:
                for existing in self.jobs:
                    if existing.request_id == str(request_id):
                        return existing.id
            filename = safe_name(metadata.get("filename") or metadata["title"])
            # Video gets a stable per-job prefix for safe pause/resume and collision avoidance.
            if kind == "video":
                filename = safe_name(filename[:100] + " [" + id[:8] + "]")
            else:
                filename = download_targets.reserve(folder, filename, self.jobs)
            j = Job(
                id,
                metadata["url"],
                kind,
                metadata["title"],
                str(folder),
                filename,
                format=choice.get("format", "bv*+ba/b"),
                audio=choice.get("audio", False),
                container=container,
                connections=int(connections),
                rate_kib=int(rate_kib),
                total=choice.get("size", metadata.get("size")),
                etag=metadata.get("etag", ""),
                modified=metadata.get("modified", ""),
                auth_id=auth_id,
                generic=bool(metadata.get("generic")),
                live=(metadata.get("nativeManifest") or {}).get("live") is True,
                referer=valid_url(metadata["referer"]) if metadata.get("referer") else "",
                user_agent=metadata.get("user_agent", ""),
                created_at=time.time(),
            )
            j.start_at = max(0, float(start_at))
            j.auto_share = bool(auto_share)
            j.source = str(source)
            j.request_id = str(request_id)
            features.check_space(j, self.jobs)
            if metadata.get("nativeManifest"):
                import browser_manifest_store

                j.native_protocol = metadata["nativeManifest"].get("kind", "")
                j.native_manifest = browser_manifest_store.store(
                    self.directory, j.id, metadata["nativeManifest"], j.format
                )
            if metadata.get("extractorPlan"):
                import browser_extractor

                if metadata.get("nativeManifest"):
                    raise ValueError("Aynı indirme için iki farklı yayın planı olamaz.")
                j.extractor_plan = browser_extractor.store(
                    self.directory, j.id, metadata["extractorPlan"], j.format
                )
            self.jobs.append(j)
            self.persist(True)
            self.changed.set()
            return j.id

    def replace_url(self, id, metadata, expected_url, auth_id=None):
        with self.lock:
            if self.closed:
                raise ValueError("Uygulama kapanıyor.")
            j = next(j for j in self.jobs if j.id == id)
            if j.id in self.running or j.status not in ("paused", "error", "cancelled"):
                raise ValueError("Önce indirmeyi duraklat.")
            if j.url != expected_url:
                raise ValueError("Bağlantı başka bir işlemde değişti.")
            valid_url(metadata["url"])
            if j.kind != "direct" or metadata.get("kind") != "direct":
                raise ValueError(
                    "Bu yenileme doğrudan dosya bağlantıları içindir. Video sayfasında Devam / tekrar dene kullan."
                )
            out = pathlib.Path(j.folder) / j.filename
            parts = list(out.parent.glob(out.name + "." + j.id[:8] + ".http.part"))
            has_data = (
                j.downloaded > 0
                or bool(
                    j.aria_stage
                    and download_targets.stage(j)
                    and download_targets.stage(j).exists()
                )
                or any(p.stat().st_size > 0 for p in parts)
            )
            if has_data and not features.source_matches(j, metadata):
                raise ValueError(
                    "Kaynağın aynı olduğu doğrulanamadı. Eski parçalar korunuyor; yeni indirme ekle."
                )
            selected_auth = j.auth_id if auth_id is None else auth_id
            if selected_auth:
                auth.read_session(self.directory, selected_auth, metadata["url"])
            for part in parts:
                side = part.with_suffix(part.suffix + ".json")
                if side.exists():
                    record = json.loads(side.read_text())
                    record["url_hash"] = hashlib.sha256(metadata["url"].encode()).hexdigest()
                    temp = side.with_suffix(".tmp")
                    temp.write_text(json.dumps(record))
                    os.replace(temp, side)
            j.url = metadata["url"]
            j.auth_id = selected_auth
            j.etag = metadata.get("etag", "")
            j.modified = metadata.get("modified", "")
            j.total = metadata.get("size")
            j.referer = metadata.get("referer", j.referer)
            j.user_agent = metadata.get("user_agent", j.user_agent)
            j.error = ""
            j.request = ""
            j.status = "paused"
            self._log(j, "Medya bağlantısı yenilendi; devam etmek için Devam / tekrar dene.")
            self.persist(True)

    def action(self, id, action):
        with self.lock:
            j = next(j for j in self.jobs if j.id == id)
            if action == "finish":
                if not j.live or j.status in ("complete", "merging", "pausing", "cancelling"):
                    raise ValueError("Bu işlem devam eden canlı kayıt içindir.")
                j.live_finish = True
                if id not in self.running:
                    j.request, j.error, j.status = "", "", "queued"
                    j.start_at = 0
            elif action in ("pause", "cancel"):
                if j.status in ("complete", "error", "cancelled"):
                    return
                j.request = action
                if id not in self.running:
                    j.status = "paused" if action == "pause" else "cancelled"
                else:
                    j.status = "pausing" if action == "pause" else "cancelling"
            elif (
                action == "resume"
                and id not in self.running
                and j.status in ("paused", "error", "cancelled")
            ):
                j.request = ""
                j.error = ""
                j.status = "queued"
                j.recovery_attempts = 0
                j.recovery_origin = j.filename
                j.diagnostic = ""
            elif action == "remove" and id not in self.running:
                self.jobs.remove(j)
                auth.discard_transfer_session(self.directory, j.auth_id)
                if j.extractor_plan:
                    import browser_extractor

                    browser_extractor.discard(self.directory, j.extractor_plan)
                if j.native_manifest:
                    import browser_manifest_store

                    browser_manifest_store.discard(self.directory, j.native_manifest)
            self.persist(True)
            self.changed.set()

    def _update(self, j, **values):
        with self.lock:
            for k, v in values.items():
                setattr(j, k, v)
            watch = self.watches.get(j.id)
            if watch and "speed" in values:
                watch.sample(values["speed"])
            self.persist()

    def _log(self, j, line):
        if not DEBUG:
            return
        line = redact(line)
        with self.lock:
            j.log.append(line[-2000:])
            j.log = j.log[-60:]

    def _check_slow(self, j):
        with self.lock:
            watch = self.watches.get(j.id)
            if not watch or j.request or j.live or getattr(j, "native_protocol", "") == "SABR":
                return
            single = sum(x.id in self.running and x.status == "active" for x in self.jobs) == 1
            reason = watch.tick(single, j.status == "active", j.rate_kib)
            if reason == "limited":
                j.diagnostic = f"Hız sınırı {j.rate_kib} KB/sn: kullanıcı ayarı korunuyor; otomatik motor değişimi yapılmadı."
                self._log(j, j.diagnostic)
            elif reason == "slow":
                if j.recovery_attempts >= slow_download.MAX_REPAIRS:
                    watch.exhausted = True
                    j.diagnostic = "Hız kontrolü: iki kurtarma denemesi tamamlandı. Kaynak sunucu/ağ sınırı olabilir; mevcut indirme sürüyor."
                    self._log(j, j.diagnostic)
                else:
                    j.diagnostic = "Tek indirme 60 saniyeden uzun süredir 1 MB/sn altında. Otomatik hız kontrolü yapılıyor."
                    self._log(j, j.diagnostic)
                    raise slow_download.SlowDownload(j.diagnostic)

    def _fresh_recovery_name(self, j):
        with self.lock:
            self._fresh_recovery_name_locked(j)

    def _fresh_recovery_name_locked(self, j):
        # Different downloaders cannot safely append to one another's sparse partial files.
        original = j.recovery_origin or j.filename
        j.recovery_origin = original
        stem = pathlib.Path(original).stem if j.kind == "direct" else original
        suffix = pathlib.Path(original).suffix if j.kind == "direct" else ""
        i = 0
        while True:
            name = safe_name(
                stem + f" (Oto {j.recovery_attempts}" + (f"-{i}" if i else "") + ")" + suffix
            )
            occupied = any(
                x.id != j.id and x.folder == j.folder and x.filename == name for x in self.jobs
            )
            if not occupied and not list(
                pathlib.Path(j.folder).glob(__import__("glob").escape(name) + "*")
            ):
                break
            i += 1
        j.filename = name
        self._log(
            j,
            "Motor değişiminde eski parçalar korunuyor; farklı motorun parçaları ayrı dosya adıyla alınacak.",
        )

    def _repair_slow(self, j, cookie_path=None, user_agent=""):
        if j.request:
            return
        j.recovery_attempts += 1
        self._log(
            j,
            f"Hız teşhisi {j.recovery_attempts}/2: hız sınırı {str(j.rate_kib) + ' KB/sn' if j.rate_kib else 'yok'}, tek etkin indirme; hız {human_bytes(j.speed)}/sn, etkin bağlantı {j.active_connections}, bağlantı hedefi {j.connections}.",
        )
        if j.kind == "direct":
            try:
                metadata = probe_file(j.url, cookie_path, user_agent or j.user_agent, j.referer)
                if (
                    (j.etag and metadata.get("etag") and j.etag != metadata["etag"])
                    or (
                        not j.etag
                        and j.modified
                        and metadata.get("modified")
                        and j.modified != metadata["modified"]
                    )
                    or (j.total and metadata.get("size") and j.total != metadata["size"])
                ):
                    raise ValueError(
                        "Kaynak değişmiş; eski parçalarla devam edilmedi. Yeni indirme ekle."
                    )
                self._log(
                    j,
                    "Sunucu çok parçalı indirme desteği (HEAD): "
                    + ("bildiriyor" if metadata.get("ranges") else "bildirmiyor / bilinmiyor")
                    + ". Bu bilgi sunucu hız sınırını kanıtlamaz.",
                )
            except ValueError:
                raise
            except Exception as error:
                self._log(j, "Sunucu bilgisi okunamadı: " + friendly_error(error))
            if j.request:
                return
            j.direct_ipv4 = True
            if j.recovery_attempts == 1:
                action = "Bağlantı yeniden kuruluyor; IPv4 ile aynı motor üzerinden güvenli devam deneniyor."
            else:
                self._fresh_recovery_name(j)
                j.direct_engine = "http" if j.direct_engine == "aria2" else "aria2"
                action = "Alternatif " + j.direct_engine + " motoru ve IPv4 deneniyor."
        else:
            if j.request:
                return
            import browser_manifest_store

            tracks = j.native_manifest and browser_manifest_store.load(
                self.directory, j.native_manifest
            ).get("version") in (2, 3)
            if tracks:
                j.video_engine = "native"
                j.video_ipv4 = True
                j.connections = min(16, max(j.connections, 8 if j.recovery_attempts == 1 else 16))
                action = f"İz havuzları IPv4 ve {j.connections} bağlantı hedefiyle yeniden deneniyor; tamamlanan parçalar korunuyor."
            else:
                self._fresh_recovery_name(j)
                j.video_engine = (
                    "native"
                    if j.video_engine != "native" or not pathlib.Path(tool("aria2c")).exists()
                    else "aria2"
                )
                j.video_ipv4 = True
                if j.recovery_attempts == 2:
                    j.connections = min(16, max(j.connections, 16))
                action = f"Video bağlantısı yeniden çözümleniyor; {j.video_engine} motoru, IPv4 ve {j.connections} bağlantı hedefi deneniyor. Kalite ve oturum korunuyor."
        self._update(
            j,
            status="active",
            downloaded=0,
            speed=0,
            percent=0,
            eta=None,
            active_connections=0,
            diagnostic=action,
        )
        self._log(j, action)
        self.persist(True)

    def _schedule(self):
        while not self.closed:
            with self.lock:
                for j in self.jobs:
                    if len(self.running) >= self.parallel:
                        break
                    if (
                        j.status == "queued"
                        and j.id not in self.running
                        and j.start_at <= time.time()
                    ):
                        for watch in self.watches.values():
                            watch.since = None
                        j.status = "active"
                        j.request = ""
                        self.watches[j.id] = slow_download.Watch()
                        worker = threading.Thread(target=self._work, args=(j,), daemon=True)
                        self.running[j.id] = worker
                        worker.start()
            self.changed.wait(0.3)
            self.changed.clear()

    def _work(self, j):
        try:
            with self.lock:
                features.check_space(j, self.jobs)
            with auth.cookie_file(self.directory, j.auth_id, j.url) as (cookie_path, user_agent):
                while not j.request:
                    try:
                        if j.kind == "direct":
                            self._direct(j, cookie_path, user_agent)
                        else:
                            self._video(j, cookie_path, user_agent)
                        break
                    except slow_download.SlowDownload:
                        if j.request:
                            break
                        self._repair_slow(j, cookie_path, user_agent)
                        with self.lock:
                            self.watches[j.id] = slow_download.Watch()
                        features.check_space(j, self.jobs)
            with self.lock:
                if j.request:
                    j.status = "paused" if j.request == "pause" else "cancelled"
                else:
                    j.status = "complete"
                    j.percent = 100
                    j.error = ""
        except Exception as e:
            with self.lock:
                if j.request:
                    j.status = "paused" if j.request == "pause" else "cancelled"
                else:
                    j.status = "error"
                    j.error = friendly_error(e)[-1800:]
                    self._log(j, j.error)
                    import error_reports

                    error_reports.record(
                        "download",
                        e,
                        {
                            "kind": j.kind,
                            "protocol": j.native_protocol,
                            "engine": j.video_engine if j.kind == "video" else j.direct_engine,
                        },
                    )
        finally:
            with self.lock:
                if j.status == "complete" and auth.discard_transfer_session(
                    self.directory, j.auth_id
                ):
                    j.auth_id = ""
                j.speed = 0
                j.eta = None
                j.active_connections = 0
                self.running.pop(j.id, None)
                self.watches.pop(j.id, None)
                self.persist(True)
            self.changed.set()

    def _direct(self, j, cookie_path=None, user_agent=""):
        if j.direct_engine == "http":
            return http_download.download(self, j, cookie_path, user_agent)
        for ipv4 in (True,) if j.direct_ipv4 else (False, True):
            if j.request:
                return
            try:
                return self._direct_aria(j, cookie_path, user_agent, ipv4)
            except (AriaNetworkError, EngineUnavailable, OSError) as error:
                if (
                    isinstance(error, OSError)
                    and not isinstance(error, FileNotFoundError)
                    and not network.route_error(error)
                ):
                    raise
                if j.request:
                    return
                if (isinstance(error, AriaNetworkError) or network.route_error(error)) and not ipv4:
                    self._log(j, "aria2 ağ hatası aldı; IPv4 ile yeniden deneniyor.")
                    continue
                self._log(j, "aria2 bağlantısı kurulamadı; alternatif HTTP motoruna geçiliyor.")
                break
        with self.lock:
            out = pathlib.Path(j.folder) / j.filename
            if out.exists():
                j.filename = download_targets.reserve(
                    out.parent, j.filename, self.jobs, current=j, http=True
                )
                self._log(j, "Mevcut dosya korunuyor; HTTP indirmesi ayrı adla kaydedilecek.")
            j.direct_engine = "http"
            self._update(j, downloaded=0, speed=0, percent=0, active_connections=0, eta=None)
            self.persist(True)
        return http_download.download(self, j, cookie_path, user_agent)

    def _direct_aria(self, j, cookie_path=None, user_agent="", ipv4=False):
        with auth.aria_cookie_file(cookie_path) as compatible:
            return self._direct_aria_cookies(j, compatible, user_agent, ipv4)

    def _direct_aria_cookies(self, j, cookie_path=None, user_agent="", ipv4=False):
        out, resume = download_targets.prepare(j)
        if resume:
            current = probe_file(j.url, cookie_path, user_agent or j.user_agent, j.referer)
            if (j.etag and current.get("etag") and j.etag != current["etag"]) or (
                not j.etag
                and j.modified
                and current.get("modified")
                and j.modified != current["modified"]
            ):
                raise RuntimeError(
                    "Kaynak dosya değişmiş. Eski parçalarla birleştirmemek için yeni bir indirme ekle."
                )
        port = free_port()
        secret = secrets.token_hex(24)
        rpc = Rpc(port, secret)
        cmd = [
            tool("aria2c"),
            "--no-conf=true",
            "--no-netrc=true",
            "--enable-rpc=true",
            "--rpc-listen-all=false",
            "--rpc-listen-port=" + str(port),
            "--rpc-secret=" + secret,
            "--check-certificate=true",
            "--auto-save-interval=1",
            "--console-log-level=error",
            "--summary-interval=0",
            "--download-result=hide",
        ]
        if ipv4:
            cmd += ["--disable-ipv6=true"]
        if cookie_path:
            cmd += ["--load-cookies=" + cookie_path]
        proc = subprocess.Popen(
            cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **process_options()
        )
        try:
            for _ in range(50):
                if j.request:
                    return
                if proc.poll() is not None:
                    raise EngineUnavailable("Çok parçalı indirme motoru başlatılamadı.")
                try:
                    rpc.call("getVersion")
                    break
                except Exception:
                    time.sleep(0.1)
            else:
                raise EngineUnavailable("İndirme motoruna bağlanılamadı.")
            options = {
                "dir": j.folder,
                "out": out.name,
                "continue": "true" if resume else "false",
                "allow-overwrite": "false",
                "auto-file-renaming": "false",
                "file-allocation": "none",
                "max-connection-per-server": str(j.connections),
                "split": str(j.connections),
                "min-split-size": "1M",
                "max-tries": "5",
                "retry-wait": "3",
                "timeout": "30",
                "connect-timeout": "15",
                "max-download-limit": str(j.rate_kib) + "K" if j.rate_kib else "0",
                "header": ["Accept-Encoding: identity"],
                "user-agent": user_agent or j.user_agent or USER_AGENT,
            }
            if j.referer:
                options["referer"] = j.referer
            if j.etag:
                options["header"].append("If-Match: " + j.etag)
            elif j.modified:
                options["header"].append("If-Unmodified-Since: " + j.modified)
            gid = rpc.call("addUri", [j.url], options)
            while True:
                if j.request:
                    rpc.call("forcePause", gid)
                    return
                state = rpc.call("tellStatus", gid)
                total = int(state["totalLength"])
                done = int(state["completedLength"])
                speed = int(state["downloadSpeed"])
                self._update(
                    j,
                    total=total or j.total,
                    downloaded=done,
                    speed=speed,
                    percent=100 * done / total if total else 0,
                    eta=(total - done) / speed if total and speed else None,
                    active_connections=int(state.get("connections", 0)),
                )
                if state["status"] == "complete":
                    if not out.is_file() or (total and out.stat().st_size != total):
                        raise RuntimeError("Dosya tamamlanma kontrolünü geçemedi.")
                    if out.is_symlink() or (j.total and out.stat().st_size != j.total):
                        raise RuntimeError("Dosya boyutu doğrulanamadı.")
                    download_targets.publish(self, j, out)
                    return
                self._check_slow(j)
                if state["status"] == "error":
                    message = (
                        "İndirme hatası "
                        + state.get("errorCode", "")
                        + ": "
                        + state.get("errorMessage", "Sunucu bağlantıyı reddetti.")
                    )
                    if state.get("errorCode") == "1":
                        raise AriaNetworkError(message)
                    raise RuntimeError(message)
                time.sleep(0.25)
        finally:
            if proc.poll() is None:
                try:
                    rpc.call("shutdown")
                    proc.wait(timeout=5)
                except Exception:
                    stop_process(proc)

            if not j.path and out.exists():
                j.aria_signature = download_targets.signature(j, out)

    def video_command(
        self,
        j,
        cookie_path=None,
        user_agent="",
        info_path=None,
        *,
        selector=None,
        output_template=None,
    ):
        user_agent = user_agent or j.user_agent
        cookie_args = (
            (["--cookies", cookie_path] if cookie_path else [])
            + (["--user-agent", user_agent] if user_agent else [])
            + (["--referer", j.referer] if j.referer else [])
            + (["--force-generic-extractor"] if j.generic else [])
        )
        base = ytdlp_base()
        if j.extractor_plan:
            import browser_extractor

            base = browser_extractor.command_base()
        cmd = (
            base
            + cookie_args
            + [
                "--continue",
                "--no-skip-unavailable-fragments",
                "--concurrent-fragments",
                str(j.connections),
                "--newline",
                "--progress",
                "--progress-delta",
                "0.3",
                "--progress-template",
                "download:YP_PROGRESS:%(progress)j",
                "--print",
                "after_move:YP_FILE:%(filepath)j",
                "--no-simulate",
                "--windows-filenames",
                "--ffmpeg-location",
                str(ROOT / "tools")
                if os.name == "nt" and (ROOT / "tools" / "ffmpeg.exe").exists()
                else tool("ffmpeg"),
                "-f",
                selector or j.format,
                "-o",
                output_template
                or str(pathlib.Path(j.folder) / (j.filename.replace("%", "%%") + ".%(ext)s")),
            ]
        )
        aria = tool("aria2c")
        if j.video_ipv4:
            cmd += ["--force-ipv4"]
        if j.video_engine != "native" and pathlib.Path(aria).exists():
            cmd += [
                "--downloader",
                # yt-dlp's "http" group covers both HTTP and HTTPS.
                "http:" + aria,
                "--downloader-args",
                f"aria2c:-x {j.connections} -s {j.connections} -k 1M --file-allocation=none --auto-save-interval=1 --summary-interval=1 --human-readable=false --show-console-readout=false"
                + (" --disable-ipv6=true" if j.video_ipv4 else ""),
            ]
        if j.video_engine == "native":
            cmd += ["--downloader", "http:native"]
        if j.rate_kib:
            cmd += ["--limit-rate", str(j.rate_kib) + "K"]
        if j.audio:
            cmd += ["--extract-audio", "--audio-format", "mp3", "--audio-quality", "192K"]
        else:
            cmd += ["--merge-output-format", j.container, "--remux-video", j.container]
        if j.native_manifest or j.extractor_plan:
            if not info_path:
                raise ValueError("Yayın planı hazırlanmadı; medyayı yeniden yakala.")
            return cmd + ["--load-info-json", str(info_path)]
        return cmd + ["--", j.url]

    def _video(self, j, cookie_path=None, user_agent=""):
        import browser_manifest_store

        if j.extractor_plan:
            import browser_extractor

            return browser_extractor.download(self, j, cookie_path, user_agent)
        if j.native_manifest:
            plan = browser_manifest_store.load(self.directory, j.native_manifest)
            if plan.get("version") == 5 and plan.get("kind") == "SABR":
                import browser_sabr

                return browser_sabr.download(self, j, plan, cookie_path, user_agent)
            if plan.get("version") == 4 and plan.get("live"):
                import browser_live

                return browser_live.download(self, j, plan, cookie_path, user_agent)
            if plan.get("version") in (2, 3):
                import browser_tracks

                return browser_tracks.download(self, j, plan, cookie_path, user_agent)
        with browser_manifest_store.prepared(self.directory, j) as info_path:
            return self._video_process(j, cookie_path, user_agent, info_path)

    def _video_process(self, j, cookie_path=None, user_agent="", info_path=None, **options):
        cmd = self.video_command(j, cookie_path, user_agent, info_path, **options)
        lines = []
        last_path = ""
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            **process_options(),
        )

        def read():
            nonlocal last_path
            for line in proc.stdout:
                line = line.strip()
                if line.startswith("YP_PROGRESS:"):
                    try:
                        p = json.loads(line[len("YP_PROGRESS:") :])
                        total = p.get("total_bytes") or p.get("total_bytes_estimate")
                        done = p.get("downloaded_bytes") or 0
                        speed = p.get("speed") or 0
                        self._update(
                            j,
                            downloaded=done,
                            total=total or j.total,
                            speed=speed,
                            eta=p.get("eta"),
                            percent=100 * done / total if total else 0,
                            status="merging" if p.get("status") == "finished" else "active",
                        )
                    except (ValueError, TypeError):
                        pass
                elif line.startswith("YP_FILE:"):
                    try:
                        last_path = json.loads(line[len("YP_FILE:") :])
                    except ValueError:
                        pass
                else:
                    self._log(j, line)
                    progress = aria_progress(line)
                    if progress:
                        if not j.request:
                            progress["status"] = "active"
                        self._update(j, **progress)
                    if "[Merger]" in line or "[ExtractAudio]" in line or "[VideoRemuxer]" in line:
                        if not j.request:
                            self._update(j, status="merging", speed=0)
                    if "ERROR:" in line:
                        lines.append(line)

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        try:
            while proc.poll() is None:
                if j.request:
                    stop_process(proc)
                    return
                self._check_slow(j)
                time.sleep(0.15)
            reader.join(timeout=3)
            if j.request:
                return
            if proc.returncode:
                raise RuntimeError(
                    "\n".join(lines[-5:])
                    or "Video indirilemedi. Ayrıntılar düğmesinden motor günlüğünü kontrol et."
                )
            if not last_path or not pathlib.Path(last_path).is_file():
                raise RuntimeError("Motor tamamlandı fakat son dosya doğrulanamadı.")
            self._update(j, path=last_path, downloaded=pathlib.Path(last_path).stat().st_size)
        finally:
            if proc.poll() is None:
                stop_process(proc)
            reader.join(timeout=3)
            if proc.stdout:
                proc.stdout.close()

    def close(self):
        with self.lock:
            self.closed = True
            for j in self.jobs:
                if j.status == "queued" and j.start_at <= time.time():
                    j.status = "paused"
                if j.id in self.running:
                    j.request = "pause"
                    j.status = "pausing"
        self.changed.set()
        self.thread.join(timeout=2)
        deadline = time.monotonic() + 20
        while self.running and time.monotonic() < deadline:
            time.sleep(0.1)
        self.persist(True)
