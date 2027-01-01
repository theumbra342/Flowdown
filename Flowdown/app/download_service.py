"""One authenticated, per-user queue owner shared by Qt and Electron."""

from pathlib import Path
import base64
import contextlib
import hmac
import http.server
import json
import os
import secrets
import subprocess
import sys
import threading
import time
import urllib.request
import auth
import core
import state_io
import features
from build_identity import DEBUG, LAUNCHER_MUTEX

PROTOCOL = 1
MAX = 2 * 1024 * 1024


def legacy_launcher_running():
    if os.name != "nt":
        return False
    import ctypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenMutexW.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_wchar_p]
    kernel.OpenMutexW.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = kernel.OpenMutexW(0x00100000, False, LAUNCHER_MUTEX)
    if handle:
        kernel.CloseHandle(handle)
        return True
    return False


def atomic(path, value):
    temporary = path.with_name(path.name + "." + secrets.token_hex(6) + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, path)


@contextlib.contextmanager
def owner_lock(directory):
    import msvcrt

    file = (directory / "download-owner.lock").open("a+b")
    file.seek(0)
    if not file.read(1):
        file.write(b"0")
        file.flush()
    file.seek(0)
    try:
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        file.close()
        yield False
        return
    try:
        yield True
    finally:
        file.seek(0)
        msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)
        file.close()


def validated_settings(value, previous=None):
    out = dict(previous or {})
    limits = {"parallel": (1, 10), "connections": (1, 16), "rate": (0, 1000000)}
    for name, (lo, hi) in limits.items():
        if name in value:
            v = value[name]
            if type(v) is not int or not lo <= v <= hi:
                raise ValueError("Geçersiz indirme ayarı: " + name)
            out[name] = v
    if "folder" in value:
        v = value["folder"]
        if not isinstance(v, str) or not v.strip() or "\0" in v:
            raise ValueError("Geçersiz kayıt klasörü.")
        out["folder"] = str(Path(v).expanduser().resolve())
    if "container" in value:
        if value["container"] not in ("mkv", "mp4"):
            raise ValueError("Geçersiz video biçimi.")
        out["container"] = value["container"]
    for name in ("auto_tablet", "schedule_enabled"):
        if name in value:
            if type(value[name]) is not bool:
                raise ValueError("Geçersiz ayar: " + name)
            out[name] = value[name]
    if "schedule_start" in value:
        v = value["schedule_start"]
        if not state_io.finite(v) or not 0 <= v <= 4102444800:
            raise ValueError("Geçersiz başlangıç zamanı.")
        out["schedule_start"] = v
    return out


class Engine:
    def __init__(self, directory):
        self.directory = directory
        self.settings_path = directory / "download-settings.json"
        self.gate = threading.RLock()
        self.last_request = time.monotonic()
        self.maintenance = False
        self.maintenance_deadline = 0
        self.settings_revision = 0
        self.power_ids = set()
        self.power_deadline = 0
        self.busy_until = 0
        self.ui_ready_until = None
        self.reported_ui_busy = False
        self.shutdown_error = ""
        legacy, _ = state_io.preferences(directory / "settings.json")
        current, _ = state_io.load(self.settings_path, dict)
        defaults = {
            "folder": str(Path.home() / "Downloads" / "AkisIndir"),
            "parallel": 3,
            "connections": 8,
            "rate": 0,
            "container": "mkv",
            "auto_tablet": False,
            "schedule_enabled": False,
            "schedule_start": 0,
        }
        self.settings = validated_settings(
            {k: v for k, v in legacy.items() if k in defaults}, defaults
        )
        try:
            self.settings = validated_settings(current, self.settings)
        except ValueError:
            state_io.backup(self.settings_path)
        migration = directory / "download-migration.json"
        if not migration.exists():
            import shutil

            history = directory / "jobs.json"
            backup = ""
            if history.is_file():
                backup = "jobs-before-shared-" + str(time.time_ns()) + ".json"
                # Preserve the pre-migration bytes without a plaintext copy of signed links.
                backup += ".dpapi"
                atomic(
                    directory / backup,
                    {
                        "protected": base64.b64encode(auth.protect(history.read_bytes())).decode(
                            "ascii"
                        )
                    },
                )
            atomic(migration, {"protocol": PROTOCOL, "backup": backup, "created": time.time()})
        self.manager = core.Manager(directory, parallel=self.settings["parallel"])
        self.requests_path = directory / "download-requests.json"
        self.requests, _ = state_io.load(self.requests_path, dict)

    def status(self):
        jobs = self.manager.snapshot()
        for j in jobs:
            j["log"] = j["log"][-3:]
        return {
            "protocol": PROTOCOL,
            "nativeManifests": 5,
            "nativeRenewal": 1,
            "sessionChain": 1,
            "extractorGuard": 1,
            "extractorRenewal": 1,
            "pid": os.getpid(),
            "jobs": jobs,
            "settings": self.settings,
            "settingsRevision": self.settings_revision,
            "running": list(self.manager.running),
            "history_backup": self.manager.history_backup,
            "maintenance": self.maintenance,
            "power": {
                "enabled": bool(self.power_ids),
                "seconds": max(0, int(self.power_deadline - time.monotonic() + 0.999))
                if self.power_deadline
                else None,
                "error": self.shutdown_error,
            },
        }

    def dispatch(self, op, data):
        self.last_request = time.monotonic()
        with self.gate:
            if op == "register_recording":
                file = Path(data["path"]).resolve()
                duration = data.get("duration")
                if (
                    file.suffix.lower() not in (".mkv", ".mp4")
                    or not file.is_file()
                    or not file.stat().st_size
                    or not state_io.finite(duration)
                    or duration <= 0
                ):
                    raise ValueError("Doğrulanmış kayıt dosyası gerekli.")
                with self.manager.lock:
                    job = next(
                        (
                            j
                            for j in self.manager.jobs
                            if j.source == "browser-recording" and j.path == str(file)
                        ),
                        None,
                    )
                    if job is None:
                        job = core.Job(
                            id=secrets.token_hex(16),
                            url="https://capture.invalid/recording",
                            kind="video",
                            title=file.stem,
                            folder=str(file.parent),
                            filename=core.safe_name(file.stem),
                            container=file.suffix[1:].lower(),
                            source="browser-recording",
                            created_at=time.time(),
                        )
                        self.manager.jobs.append(job)
                    job.path, job.status, job.percent = str(file), "complete", 100
                    job.total = job.downloaded = file.stat().st_size
                    job.recorded_seconds = duration
                    job.diagnostic = (
                        "Blob dosyasının tamamı kaydedildi."
                        if data.get("complete") is True
                        else "Yalnız kaydedilen oynatma aralığı; tüm yayın olduğu varsayılmaz."
                    )
                    self.manager.persist(True)
                    self.manager.changed.set()
                return {"id": job.id}
            if op == "status":
                if "ui_busy" in data:
                    self.report_busy(data["ui_busy"])
                return self.status()
            if op == "settings":
                settings = validated_settings(data, self.settings)
                atomic(self.settings_path, settings)
                self.settings = settings
                self.settings_revision += 1
                if not self.maintenance:
                    self.manager.parallel = settings["parallel"]
                    self.manager.changed.set()
                return settings
            if op == "enqueue" and data.get("request_id"):
                existing = next(
                    (j for j in self.manager.jobs if j.request_id == data["request_id"]), None
                )
                if existing:
                    return {"id": existing.id, "duplicate": True}
            if op == "enqueue":
                if self.maintenance:
                    raise ValueError("Video motoru güncelleniyor; işlem bitince yeniden dene.")
                metadata = data["metadata"]
                choice = data.get("choice", {})
                options = validated_settings(data.get("options", {}), self.settings)
                if not isinstance(metadata, dict) or metadata.get("kind") not in (
                    "video",
                    "direct",
                ):
                    raise ValueError("Geçersiz video bilgisi.")
                core.valid_url(metadata["url"])
                if (
                    not isinstance(choice, dict)
                    or not isinstance(choice.get("format", ""), str)
                    or len(choice.get("format", "")) > 256
                ):
                    raise ValueError("Geçersiz kalite.")
                request = str(data.get("request_id", ""))
                if request and (
                    len(request) > 160 or not __import__("re").fullmatch(r"[\w:.-]+", request)
                ):
                    raise ValueError("Geçersiz istek kimliği.")
                existing = next(
                    (j for j in self.manager.jobs if request and j.request_id == request), None
                )
                if existing:
                    return {"id": existing.id, "duplicate": True}
                if request in self.requests:
                    old = self.requests[request]
                    if any(j.id == old for j in self.manager.jobs):
                        return {"id": old, "duplicate": True}
                start = options.get("schedule_start", 0) if options.get("schedule_enabled") else 0
                if options.get("schedule_enabled") and start <= time.time():
                    raise ValueError("Gelecekte bir başlangıç saati seç veya zamanlamayı kapat.")
                identifier = self.manager.add(
                    metadata,
                    choice,
                    options["folder"],
                    options["connections"],
                    options["rate"],
                    options["container"],
                    auth_id=data.get("auth_id", ""),
                    start_at=start,
                    auto_share=options.get("auto_tablet", False),
                    source=data.get("source", "program"),
                    request_id=request,
                )
                if self.power_ids:
                    self.power_ids.add(identifier)
                    self.power_deadline = 0
                if request:
                    self.requests[request] = identifier
                    self.requests = dict(list(self.requests.items())[-2000:])
                    atomic(self.requests_path, self.requests)
                return {"id": identifier, "duplicate": False}
            if op == "action":
                if data.get("action") not in ("pause", "resume", "cancel", "remove", "finish"):
                    raise ValueError("Geçersiz indirme işlemi.")
                job = next((j for j in self.manager.jobs if j.id == data.get("id")), None)
                if job is None:
                    raise ValueError("İndirme bulunamadı.")
                if data["action"] == "remove" and job.id in self.manager.running:
                    raise ValueError("Listeden kaldırmadan önce indirmeyi duraklat.")
                self.manager.action(job.id, data["action"])
                return True
            if op == "clear_history":
                since, until = data.get("since", 0), data.get("until", time.time())
                if not all(state_io.finite(v) and v >= 0 for v in (since, until)) or until < since:
                    raise ValueError("Geçersiz temizleme aralığı.")
                with self.manager.lock:
                    ids = {
                        j.id
                        for j in self.manager.jobs
                        if j.status in ("complete", "error", "cancelled")
                        and j.id not in self.manager.running
                        and (since == 0 or j.created_at >= since)
                        and j.created_at <= until
                    }
                    self.manager.jobs = [j for j in self.manager.jobs if j.id not in ids]
                    if ids & self.power_ids:
                        self.power_ids.clear()
                        self.power_deadline = 0
                    self.manager.persist(True)
                    self.manager.changed.set()
                    self.requests = {
                        key: value for key, value in self.requests.items() if value not in ids
                    }
                    atomic(self.requests_path, self.requests)
                    return {"removed": len(ids), "preserved": len(self.manager.jobs)}
            if op == "bulk_action":
                if data.get("action") not in ("pause", "resume"):
                    raise ValueError("Geçersiz toplu işlem.")
                ids = data.get("ids", [])
                if not isinstance(ids, list) or len(ids) > 10000:
                    raise ValueError("Geçersiz indirme listesi.")
                with self.manager.lock:
                    for job in list(self.manager.jobs):
                        if job.id in ids:
                            self.manager.action(job.id, data["action"])
                return True
            if op == "job":
                job = next((j for j in self.manager.snapshot() if j["id"] == data.get("id")), None)
                if job is None:
                    raise ValueError("İndirme bulunamadı.")
                return job
            if op == "job_settings":
                with self.manager.lock:
                    job = next((j for j in self.manager.jobs if j.id == data.get("id")), None)
                    if job is None:
                        raise ValueError("İndirme bulunamadı.")
                    if job.id in self.manager.running or job.status not in (
                        "queued",
                        "paused",
                        "error",
                        "cancelled",
                    ):
                        raise ValueError("Ayarları değiştirmeden önce indirmeyi duraklat.")
                    options = validated_settings(
                        data.get("options", {}),
                        {
                            "connections": job.connections,
                            "rate": job.rate_kib,
                            "container": job.container,
                            "schedule_enabled": job.start_at > time.time(),
                            "schedule_start": job.start_at,
                            "auto_tablet": job.auto_share,
                        },
                    )
                    job.connections = options["connections"]
                    job.rate_kib = options["rate"]
                    job.container = options["container"]
                    job.start_at = (
                        options["schedule_start"] if options.get("schedule_enabled") else 0
                    )
                    job.auto_share = options["auto_tablet"]
                    self.manager.persist(True)
                    self.manager.changed.set()
                    return True
            if op == "renew_native":
                import browser_renewal

                return browser_renewal.renew(self.manager, data)
            if op == "replace":
                self.manager.replace_url(
                    data["id"], data["metadata"], data["expected_url"], data.get("auth_id")
                )
                return True
            if op == "begin_update":
                with self.manager.lock:
                    if self.maintenance or self.manager.running:
                        raise ValueError("Önce etkin indirmeleri duraklat.")
                    self.maintenance = True
                    self.maintenance_deadline = time.monotonic() + 600
                    self.manager.parallel = 0
                    return True
            if op == "end_update":
                self.maintenance = False
                self.manager.parallel = self.settings["parallel"]
                self.manager.changed.set()
                return True
            if op == "busy":
                self.report_busy(data.get("busy", True))
                return True
            if op == "power":
                self.ui_ready_until = 0 if data.get("require_ui") and data.get("enabled") else None
                self.power_ids = (
                    {j.id for j in self.manager.jobs if j.status not in ("complete", "cancelled")}
                    if data.get("enabled") is True
                    else set()
                )
                self.power_deadline = 0
                self.shutdown_error = ""
                if data.get("enabled") is True and not self.power_ids:
                    raise ValueError("Önce kuyruğa indirme ekle.")
                return True
            raise ValueError("Bilinmeyen indirme komutu.")

    def idle_expired(self):
        now = time.monotonic()
        with self.gate, self.manager.lock:
            if (
                self.maintenance
                or self.power_deadline
                or now < self.busy_until
                or self.manager.running
                or any(job.status == "queued" for job in self.manager.jobs)
            ):
                self.last_request = now
                return False
            timeout = 90 if (self.directory / "gui-download-client.lock").exists() else 6
            return now - self.last_request > timeout

    def report_busy(self, busy):
        now = time.monotonic()
        self.reported_ui_busy = bool(busy)
        self.busy_until = now + 3 if busy else 0
        if self.ui_ready_until is not None:
            self.ui_ready_until = 0 if busy else now + 3
        if busy:
            self.power_deadline = 0

    def tick(self):
        if self.maintenance and time.monotonic() > self.maintenance_deadline:
            self.maintenance = False
            self.manager.parallel = self.settings["parallel"]
            self.manager.changed.set()
        if self.power_ids:
            ready = features.shutdown_ready(
                self.manager.snapshot(),
                self.power_ids,
                self.maintenance
                or self.reported_ui_busy
                or time.monotonic() < self.busy_until
                or (self.ui_ready_until is not None and time.monotonic() >= self.ui_ready_until),
            )
            if not ready:
                self.power_deadline = 0
            elif not self.power_deadline:
                self.power_deadline = time.monotonic() + 60
            elif time.monotonic() >= self.power_deadline:
                self.power_ids.clear()
                self.power_deadline = 0
                try:
                    features.shutdown_windows()
                except Exception as error:
                    self.shutdown_error = str(error)


class Client:
    remote = True

    def __init__(self, directory, start=True):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.info = None
        self.lock = threading.RLock()
        self.changed = threading.Event()
        self.last_status = {}
        self.last_status_at = 0
        self.closed = False
        try:
            self.call("status", retry=False)
        except (OSError, ValueError, RuntimeError):
            if not start:
                raise
            legacy = self.directory / "gui-running.lock"
            modern = self.directory / "gui-download-client.lock"
            if (
                legacy.exists()
                and (time.time() - legacy.stat().st_mtime < 4 or legacy_launcher_running())
                and not (modern.exists() and time.time() - modern.stat().st_mtime < 4)
            ):
                raise RuntimeError(
                    "Yeni indirme sistemini kullanmak için Flowdown ve tarayıcıyı tamamen kapatıp yeniden aç."
                )
            root = Path(__file__).resolve().parent.parent
            environment = os.environ.copy()
            environment.pop("ELECTRON_RUN_AS_NODE", None)
            with (
                (self.directory / "download-service.log").open("ab")
                if DEBUG
                else contextlib.nullcontext(subprocess.DEVNULL)
            ) as log:
                child = subprocess.Popen(
                    [
                        str(root / "runtime/python.exe"),
                        "-B",
                        "-X",
                        "utf8",
                        str(Path(__file__).resolve()),
                        str(self.directory),
                    ],
                    cwd=root,
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=log,
                    env=environment,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
                    | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
                )
            threading.Thread(target=child.wait, daemon=True).start()
            deadline = time.monotonic() + 12
            while True:
                try:
                    self.call("status", retry=False)
                    break
                except (OSError, ValueError, RuntimeError):
                    if time.monotonic() > deadline:
                        raise RuntimeError(
                            "İndirme motoru başlatılamadı. Programı tamamen kapatıp yeniden aç."
                            if not DEBUG
                            else "İndirme motoru başlatılamadı. download-service.log kaydını kontrol et."
                        )
                    time.sleep(0.08)

    def call(self, op, data=None, retry=True, *, timeout=15):
        for attempt in range(2 if retry else 1):
            try:
                if self.info is None:
                    info = json.loads(
                        (self.directory / "download-service.json").read_text(encoding="utf-8")
                    )
                    port = info["port"]
                    token = auth.unprotect(base64.b64decode(info["token"], validate=True)).decode(
                        "ascii"
                    )
                    if (
                        info.get("protocol") != PROTOCOL
                        or type(port) is not int
                        or not 1 <= port <= 65535
                        or len(token) != 64
                    ):
                        raise ValueError("İndirme servisi kaydı geçersiz.")
                    self.info = (port, token)
                port, token = self.info
                body = json.dumps({"op": op, "data": data or {}}, ensure_ascii=False).encode(
                    "utf-8"
                )
                request = urllib.request.Request(
                    "http://127.0.0.1:" + str(port) + "/rpc",
                    data=body,
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": "Bearer " + token,
                    },
                )
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open(request, timeout=timeout) as response:
                    payload = response.read(32 * 1024 * 1024 + 1)
                if len(payload) > 32 * 1024 * 1024:
                    raise RuntimeError("İndirme yanıtı çok büyük.")
                result = json.loads(payload)
                if not result.get("ok"):
                    raise RuntimeError(result.get("error", "İndirme işlemi başarısız."))
                if op == "status":
                    self.last_status = result["value"]
                    self.last_status_at = time.monotonic()
                return result["value"]
            except (OSError, ValueError):
                self.info = None
                if attempt + 1 >= (2 if retry else 1):
                    raise

    def status(self, cached=False):
        return (
            self.last_status
            if cached and time.monotonic() - self.last_status_at < 0.2
            else self.call("status")
        )

    def native_ready(
        self,
        required=1,
        *,
        session_chain=False,
        extractor_guard=False,
        native_renewal=False,
        extractor_renewal=False,
    ):
        def ready(state):
            return (
                int(state.get("nativeManifests") or 0) >= required
                and (not session_chain or state.get("sessionChain") == 1)
                and (not extractor_guard or state.get("extractorGuard") == 1)
                and (not native_renewal or state.get("nativeRenewal") == 1)
                and (not extractor_renewal or state.get("extractorRenewal") == 1)
            )

        state = self.status()
        if ready(state):
            return self
        if state.get("running") or any(
            j.get("status") in ("queued", "active", "merging", "pausing", "cancelling")
            for j in state.get("jobs", [])
        ):
            raise RuntimeError(
                "İndirme güncellemesi için mevcut indirmeleri duraklatıp yeniden dene; eski indirme servisi hâlâ çalışıyor."
            )
        # Idle old services may outlive the browser. Graceful shutdown preserves the queue.
        self.call("shutdown")
        descriptor = self.directory / "download-service.json"
        deadline = time.monotonic() + 8
        while descriptor.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        if descriptor.exists():
            raise RuntimeError("Eski indirme servisi kapanıyor; birkaç saniye sonra yeniden dene.")
        updated = Client(self.directory)
        if not ready(updated.status()):
            raise RuntimeError("İndirme servisi güncellenemedi.")
        return updated

    def snapshot(self):
        return self.status()["jobs"]

    @property
    def running(self):
        return {id: None for id in self.status(cached=True)["running"]}

    @property
    def history_backup(self):
        return self.status(cached=True).get("history_backup", "")

    @property
    def parallel(self):
        return self.status(cached=True)["settings"]["parallel"]

    @parallel.setter
    def parallel(self, value):
        self.call("settings", {"parallel": value})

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
        request_id="",
    ):
        import uuid

        return self.call(
            "enqueue",
            {
                "request_id": request_id or uuid.uuid4().hex,
                "metadata": metadata,
                "choice": choice,
                "auth_id": auth_id,
                "options": {
                    "folder": str(folder),
                    "connections": connections,
                    "rate": rate_kib,
                    "container": container,
                    "schedule_enabled": start_at > 0,
                    "schedule_start": start_at,
                    "auto_tablet": auto_share,
                },
            },
        )["id"]

    def action(self, id, action):
        return self.call("action", {"id": id, "action": action})

    def replace_url(self, id, metadata, expected_url, auth_id=None):
        return self.call(
            "replace",
            {"id": id, "metadata": metadata, "expected_url": expected_url, "auth_id": auth_id},
        )

    def persist(self, *args):
        pass

    def close(self):
        self.closed = True  # Queue survives closing either interface.


def serve(directory):
    directory = Path(directory).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    with owner_lock(directory) as owned:
        if not owned:
            return
        import browser_manifest_store

        browser_manifest_store.purge_temporary(directory)
        auth.purge_temporary(directory, min_age=300)
        engine = Engine(directory)
        token = secrets.token_hex(32)
        stop = threading.Event()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                if (
                    self.path != "/rpc"
                    or self.headers.get("Origin")
                    or self.headers.get("Host") != "127.0.0.1:" + str(self.server.server_port)
                    or not hmac.compare_digest(
                        self.headers.get("Authorization", ""), "Bearer " + token
                    )
                ):
                    self.send_error(403)
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= MAX:
                        raise ValueError("İstek çok büyük.")
                    request = json.loads(self.rfile.read(length))
                    op = request.get("op")
                    data = request.get("data", {})
                    if not isinstance(data, dict):
                        raise ValueError("Geçersiz istek.")
                    if op == "shutdown":
                        stop.set()
                        value = True
                    else:
                        value = engine.dispatch(op, data)
                    result = {"ok": True, "value": value}
                except Exception as error:
                    result = {"ok": False, "error": str(error)[-1000:]}
                payload = json.dumps(result, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        server.timeout = 0.5
        descriptor = directory / "download-service.json"
        atomic(
            descriptor,
            {
                "protocol": PROTOCOL,
                "port": server.server_port,
                "token": base64.b64encode(auth.protect(token.encode("ascii"))).decode("ascii"),
            },
        )
        try:
            while not stop.is_set():
                server.handle_request()
                engine.tick()
                if engine.idle_expired():
                    break
        finally:
            server.server_close()
            engine.manager.close()
            with contextlib.suppress(OSError):
                descriptor.unlink()


if __name__ == "__main__":
    serve(sys.argv[1])
