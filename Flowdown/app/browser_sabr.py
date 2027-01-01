"""Isolated local SABR transfer; use the common validated, atomic FFmpeg finish path."""

import base64
import http.cookiejar
import json
import queue
import subprocess
import threading
import uuid

import auth
import browser_tracks


def cookie_values(path):
    if not path:
        return []
    jar = http.cookiejar.MozillaCookieJar(str(path))
    jar.load(ignore_discard=True, ignore_expires=False)
    return [
        dict(
            domain=c.domain,
            includeSubdomains=c.domain_specified,
            path=c.path,
            expires=c.expires,
            name=c.name,
            value=c.value,
        )
        for c in jar
    ]


def command():
    import core

    return [
        str(core.ROOT / "tools/yakinpaylas-node.exe"),
        str(core.ROOT / "browser/resources/app/src/sabr-worker.mjs"),
    ]


def download(manager, job, plan, cookie_path=None, user_agent=""):
    import core

    if plan.get("kind") != "SABR" or plan.get("version") != 5:
        raise ValueError("SABR planı geçersiz.")
    selected = job.format.split("+")
    tracks = [t for t in plan["formats"] if t["id"] in selected]
    if len(tracks) != len(selected) or len(set(selected)) != len(selected):
        raise ValueError("SABR seçilen izler bulunamadı.")
    _, parts, _ = browser_tracks.prepare_parts(job)
    # No undocumented resume guarantee: each attempt starts fresh and cannot mix generations.
    attempt = parts / ("sabr-" + uuid.uuid4().hex)
    attempt.mkdir()
    outputs = {t["id"]: str(attempt / (str(i) + "." + t["ext"])) for i, t in enumerate(tracks)}
    secret = json.loads(auth.unprotect(base64.b64decode(plan["sabrConfig"], validate=True)))
    request = dict(
        plan={k: v for k, v in plan.items() if k != "sabrConfig"},
        secret=secret,
        outputs=outputs,
        cookies=cookie_values(cookie_path),
        userAgent=user_agent or job.user_agent,
        referer=job.referer,
        rate=job.rate_kib * 1024,
    )
    request["plan"]["formats"] = tracks
    data = json.dumps(request, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(data) > 1024 * 1024:
        raise ValueError("SABR iş isteği çok büyük.")
    manager._update(
        job,
        diagnostic="Yerel SABR aktarımı. Duraklatıp sürdürmek bu protokolde baştan başlatır.",
        downloaded=0,
        percent=0,
    )
    proc = subprocess.Popen(
        command(),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        **core.process_options(),
    )
    messages = queue.Queue(maxsize=64)
    stopped = threading.Event()

    def read():
        try:
            for raw in iter(lambda: proc.stdout.readline(8193), b""):
                if len(raw) > 8192:
                    raise ValueError("SABR işçi yanıtı çok büyük.")
                value = json.loads(raw)
                while not stopped.is_set():
                    try:
                        messages.put(value, timeout=0.1)
                        break
                    except queue.Full:
                        pass
        except Exception:
            if not stopped.is_set():
                messages.put({"error": "SABR işçi yanıtı okunamadı."}, timeout=1)

    reader = threading.Thread(target=read, daemon=True)
    reader_started = False
    complete, failure = False, None
    try:
        reader.start()
        reader_started = True
        proc.stdin.write(data)
        proc.stdin.close()
        while proc.poll() is None or reader.is_alive() or not messages.empty():
            if job.request:
                core.stop_process(proc)
                return
            try:
                value = messages.get(timeout=0.1)
            except queue.Empty:
                manager._check_slow(job)
                continue
            if "error" in value:
                failure = value["error"]
            elif "complete" in value:
                complete = True
            elif "progress" in value:
                p = value["progress"]
                manager._update(
                    job, downloaded=p["downloaded"], speed=p["speed"], percent=p["percent"]
                )
        if failure or proc.wait() or not complete:
            raise ValueError(failure or "SABR aktarımı tamamlanmadı; parçalar korundu.")
    finally:
        stopped.set()
        if proc.poll() is None:
            core.stop_process(proc)
        if reader_started:
            reader.join(timeout=4)
        proc.stdout.close()
        if not proc.stdin.closed:
            proc.stdin.close()
    if not job.request:
        from pathlib import Path

        browser_tracks.finish(
            manager, job, plan, tracks, [Path(outputs[t["id"]]) for t in tracks], parts
        )
        manager._update(job, diagnostic="")
