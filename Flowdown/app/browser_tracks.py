"""Independent audio/video fragment pools with a shared job and atomic final mux."""

import concurrent.futures
from contextlib import contextmanager
import json
import math
import os
import shutil
import pathlib
import subprocess
import threading
import time
import tempfile
import browser_streams
from file_retry import retry_locked, remove_verified_staging

VERIFYING = "Yeni kaynağın kayıtlı baytları doğrulanıyor; bu işlem ek trafik oluşturur."


def allocation(connections, rate_kib, tracks):
    count = len(tracks)
    if not 1 <= count <= 2 or not 1 <= connections <= 16:
        raise ValueError("İz havuzu ayarı geçersiz.")
    if count == 1:
        return [1 if rate_kib else connections], [rate_kib * 1024], 1
    audio = next((i for i, t in enumerate(tracks) if t["type"] == "audio"), None)
    if audio is None:
        raise ValueError("İki iz için ayrı görüntü ve ses gerekli.")
    budgets = [1, 1]
    if connections > 1:
        budgets[audio] = max(1, min(2, connections // 4))
        budgets[1 - audio] = connections - budgets[audio]
    rates = [0, 0]
    if rate_kib:
        # A single HTTP worker per limited track makes the aggregate rate meaningful.
        total = rate_kib * 1024
        if connections == 1:
            rates = [total, total]
        else:
            rates[audio] = max(1, total * budgets[audio] // connections)
            rates[1 - audio] = total - rates[audio]
        budgets = [1, 1]
    return budgets, rates, 1 if connections == 1 else 2


def download(manager, job, plan, cookie_path=None, user_agent=""):
    parts = pathlib.Path(job.folder).resolve() / (job.filename + ".akis-parts")
    pool = TrackPool(manager, job, plan, parts, cookie_path, user_agent)
    prepare_parts(job)
    pool.run()
    if not job.request:
        finish(manager, job, plan, pool.tracks, pool.outputs, parts)


def prepare_parts(job):
    folder = pathlib.Path(job.folder).resolve()
    parts = folder / (job.filename + ".akis-parts")
    if parts.is_symlink() or parts.resolve().parent != folder:
        raise ValueError("Geçersiz iz klasörü.")
    parts.mkdir(exist_ok=True)
    owner = parts / "owner.json"
    if owner.exists():
        if json.loads(owner.read_text()).get("job") != job.id:
            raise ValueError("İz klasörü başka bir indirmeye ait.")
    else:
        if any(parts.iterdir()):
            raise ValueError("İz klasöründe tanınmayan dosyalar var.")
        owner.write_text(json.dumps({"job": job.id}), encoding="utf-8")
    return folder, parts, owner


class TrackPool:
    """Own both worker processes, their progress, and sibling cancellation for one job."""

    def __init__(self, manager, job, plan, parts, cookie_path, user_agent):
        self.manager, self.job, self.plan = manager, job, plan
        self.cookie_path, self.user_agent = cookie_path, user_agent
        self.tracks = [
            next(track for track in plan["formats"] if track["id"] == identifier)
            for identifier in job.format.split("+")
        ]
        self.budgets, self.rates, self.parallel = allocation(
            job.connections, job.rate_kib, self.tracks
        )
        self.outputs = [
            parts / (str(i) + "-" + track["id"] + "." + track.get("ext", "mp4"))
            for i, track in enumerate(self.tracks)
        ]
        self.abort = threading.Event()
        self.lock = threading.Lock()
        self.states = [{} for _ in self.tracks]

    def run(self):
        self.manager._log(
            self.job,
            "Bağımsız iz havuzları: "
            + ", ".join(
                ("ses" if track["type"] == "audio" else "görüntü") + "=" + str(self.budgets[i])
                for i, track in enumerate(self.tracks)
            )
            + ". Ortak hız sınırı korunuyor.",
        )

        with concurrent.futures.ThreadPoolExecutor(
            max_workers=self.parallel, thread_name_prefix="akis-track"
        ) as executor:
            futures = [executor.submit(self.transfer, i) for i in range(len(self.tracks))]
            try:
                while not all(f.done() for f in futures):
                    if self.job.request:
                        self.abort.set()
                    for future in futures:
                        if future.done() and future.exception():
                            raise future.exception()
                    self.manager._check_slow(self.job)
                    time.sleep(0.1)
                for future in futures:
                    future.result()
            finally:
                self.abort.set()
                if self.job.diagnostic == VERIFYING:
                    self.manager._update(self.job, diagnostic="")

    def progress(self, index, value):
        with self.lock:
            self.states[index] = value
            diagnostic = self.job.diagnostic
            if any(v.get("status") == "verifying" for v in self.states):
                diagnostic = VERIFYING
            elif diagnostic == VERIFYING:
                diagnostic = ""
            done = sum(max(0, v.get("downloaded_bytes") or 0) for v in self.states)
            totals = [
                v.get("total_bytes")
                or v.get("total_bytes_estimate")
                or (v.get("downloaded_bytes") if v.get("status") == "complete" else None)
                for v in self.states
            ]
            total = (
                sum(totals)
                if all(type(v) in (float, int) and math.isfinite(v) and v > 0 for v in totals)
                else self.job.total
            )
            speed = sum(
                max(0, v.get("speed") or 0)
                for v in self.states
                if v.get("status") not in ("complete", "finished")
            )
            self.manager._update(
                self.job,
                diagnostic=diagnostic,
                downloaded=done,
                total=total,
                speed=speed,
                percent=min(95, 100 * done / total) if total else 0,
                eta=max(0, (total - done) / speed) if total and speed else None,
            )

    def _read(self, proc, index, errors, reader_errors):
        try:
            for raw in proc.stdout:
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("AKIS_TRACK:"):
                    try:
                        self.progress(index, json.loads(line[11:]))
                    except (ValueError, TypeError):
                        pass
                else:
                    errors.append(line[-1500:])
                    del errors[:-8]
        except Exception as error:
            reader_errors.append(error)
            self.abort.set()

    def transfer(self, index):
        track = self.tracks[index]
        info = browser_streams.info_dict(
            self.plan,
            self.job.title,
            track["id"],
            self.job.referer,
            self.user_agent or self.job.user_agent,
        )
        with track_cookies(self.cookie_path) as cookies:
            self._transfer_process(
                index,
                {
                    "info": info,
                    "output": str(self.outputs[index]),
                    "connections": self.budgets[index],
                    "rate": self.rates[index],
                    "cookies": str(cookies) if cookies else None,
                    "ipv4": self.job.video_ipv4,
                    "renewal": self.plan.get("resumeFrom", {}).get(track["id"], ""),
                },
            )

    def _transfer_process(self, index, request):
        import core

        proc = subprocess.Popen(
            [
                str(core.ROOT / "runtime/python.exe"),
                "-B",
                "-X",
                "utf8",
                str(core.ROOT / "app/browser_track_worker.py"),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            **core.process_options(),
        )
        errors = []
        reader_errors = []

        reader = threading.Thread(
            target=self._read, args=(proc, index, errors, reader_errors), daemon=True
        )
        reader_started = False
        try:
            reader.start()
            reader_started = True
            proc.stdin.write(json.dumps(request, ensure_ascii=False).encode("utf-8"))
            proc.stdin.close()
            self._wait_for_worker(proc, reader, index, errors, reader_errors)
        except Exception:
            self.abort.set()
            raise
        finally:
            if proc.poll() is None:
                core.stop_process(proc)
            if reader_started:
                reader.join(timeout=4)
            proc.stdout.close()
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.close()

    def _wait_for_worker(self, proc, reader, index, errors, reader_errors):
        import core

        while proc.poll() is None:
            if reader_errors:
                raise reader_errors[0]
            if self.abort.is_set() or self.job.request:
                core.stop_process(proc)
                return
            time.sleep(0.05)
        reader.join(timeout=4)
        if reader_errors:
            raise reader_errors[0]
        if self.job.request or self.abort.is_set():
            return
        if proc.returncode:
            raise ValueError(
                ("Ses" if self.tracks[index]["type"] == "audio" else "Görüntü")
                + " izi indirilemedi: "
                + "\n".join(errors)
            )
        if not self.outputs[index].is_file() or not self.outputs[index].stat().st_size:
            raise ValueError("İndirilen iz bulunamadı.")
        self.progress(
            index, {"status": "complete", "downloaded_bytes": self.outputs[index].stat().st_size}
        )


@contextmanager
def track_cookies(cookie_path):
    """Each track gets a private copy; even a failed copy/startup leaves no credentials."""
    if not cookie_path:
        yield None
        return
    fd, name = tempfile.mkstemp(
        prefix="cookie-track-", suffix=".txt", dir=pathlib.Path(cookie_path).parent
    )
    copy = pathlib.Path(name)
    try:
        os.close(fd)
        shutil.copyfile(cookie_path, copy)
        yield copy
    finally:
        copy.unlink(missing_ok=True)


def mux_command(job, tracks, outputs, temporary):
    import core

    extension = "mp3" if job.audio else job.container
    if extension not in ("mp3", "mkv", "mp4"):
        raise ValueError("Birleştirme biçimi geçersiz.")
    command = [core.tool("ffmpeg"), "-hide_banner", "-nostdin", "-loglevel", "warning", "-y"]
    for output in outputs:
        command += ["-i", str(output)]
    if job.audio:
        index = next((i for i, t in enumerate(tracks) if t["type"] == "audio"), 0)
        command += ["-map", str(index) + ":a:0", "-vn", "-c:a", "libmp3lame", "-b:a", "192k"]
    elif len(tracks) == 2:
        video = next(i for i, t in enumerate(tracks) if t["type"] == "video")
        audio = next(i for i, t in enumerate(tracks) if t["type"] == "audio")
        command += ["-map", str(video) + ":v:0", "-map", str(audio) + ":a:0", "-c", "copy"]
    else:
        command += ["-map", "0:v?", "-map", "0:a?", "-c", "copy"]
    selected_audio = next((t for t in tracks if t["type"] == "audio"), None)
    language = output_language((selected_audio or {}).get("language"))
    if language:
        command += ["-metadata" if job.audio else "-metadata:s:a:0", "language=" + language]
    if extension == "mp4":
        command += ["-movflags", "+faststart"]
    command += [str(temporary)]
    return command


def finish(manager, job, plan, tracks, outputs, parts):
    import core

    folder, owner = parts.parent, parts / "owner.json"

    manager._update(job, status="merging", speed=0, eta=None, percent=97)
    extension = "mp3" if job.audio else job.container
    final = folder / (job.filename + "." + extension)
    temporary = parts / ("final." + extension)
    command = mux_command(job, tracks, outputs, temporary)
    text = run_tool(command, job)
    if text.strip():
        manager._log(job, "FFmpeg: " + text[-1200:])
    if job.request:
        return
    if not temporary.is_file() or not temporary.stat().st_size:
        raise ValueError("Birleştirilmiş dosya boş.")
    probe = json.loads(
        run_tool(
            [
                core.tool("ffprobe"),
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,width,height,start_time,duration:stream_tags=DURATION,language:format=duration:format_tags=language",
                "-of",
                "json",
                str(temporary),
            ],
            job,
        )
    )
    if job.request:
        return
    validate_output(probe, job, plan, tracks)
    retry_locked(os.replace, temporary, final)
    manager._update(
        job, path=str(final), downloaded=final.stat().st_size, total=final.stat().st_size
    )

    # This is our exact UUID-scoped parts folder, never a user-selected arbitrary tree.
    try:
        if (
            not parts.is_symlink()
            and not parts.is_junction()
            and parts.resolve().parent == folder
            and json.loads(owner.read_text()).get("job") == job.id
        ):
            remove_verified_staging(parts)
    except OSError:
        manager._log(job, "Tamamlanan dosya doğrulandı; geçici iz klasörü şu anda silinemedi.")


def output_language(value):
    """FFmpeg containers use ISO-639-2; retain the full source label in the choice."""
    if not value:
        return ""
    from yt_dlp.utils import ISO639Utils

    primary = str(value).lower().split("-")[0]
    if primary == "und":
        return ""
    if len(primary) == 2:
        return ISO639Utils.short2long(primary) or ""
    return primary if len(primary) == 3 and primary.isalpha() else ""


def validate_output(probe, job, plan, tracks):
    types = {stream["codec_type"] for stream in probe.get("streams", [])}
    want_video = not job.audio and any(t["type"] == "video" for t in tracks)
    want_audio = job.audio or any(t["type"] == "audio" for t in tracks)
    if want_video and "video" not in types or want_audio and "audio" not in types:
        raise ValueError("Birleştirmede görüntü veya ses izi eksik; parçalar korundu.")
    video = next((t for t in tracks if t["type"] == "video"), {})
    if (
        want_video
        and video.get("height")
        and not any(
            s.get("codec_type") == "video"
            and s.get("height") == video["height"]
            and (not video.get("width") or s.get("width") == video["width"])
            for s in probe.get("streams", [])
        )
    ):
        raise ValueError("Çıktının çözünürlüğü seçilen kaliteyle eşleşmiyor; parçalar korundu.")
    audio = next((t for t in tracks if t["type"] == "audio"), {})
    language = output_language(audio.get("language"))
    if (
        want_audio
        and language
        and not (job.audio and probe.get("format", {}).get("tags", {}).get("language") == language)
        and not any(
            s.get("codec_type") == "audio" and s.get("tags", {}).get("language") == language
            for s in probe.get("streams", [])
        )
    ):
        raise ValueError("Çıktının ses dili etiketi seçilen izle eşleşmiyor; parçalar korundu.")
    if plan.get("version", 1) >= 3:
        from browser_parts import duration_check

        duration_check(probe, plan["duration"])


def run_tool(command, job, *, cwd=None):
    import core

    proc = subprocess.Popen(
        command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **core.process_options()
    )
    try:
        while True:
            try:
                output = proc.communicate(timeout=0.15)[0]
                break
            except subprocess.TimeoutExpired:
                if job.request:
                    core.stop_process(proc)
                    return "{}"
        if proc.returncode:
            raise ValueError(
                "FFmpeg/FFprobe işlemi başarısız: " + output.decode("utf-8", "replace")[-1500:]
            )
        return output.decode("utf-8", "replace")
    finally:
        if proc.poll() is None:
            core.stop_process(proc)
