"""Qt adapter for the supplied CloseShare Node server; no legacy server."""

import json
import pathlib
import subprocess
import threading
import uuid
import os
import ctypes


class Server:
    def __init__(self, folder, port=47821, host="0.0.0.0"):
        self.folder = pathlib.Path(folder)
        self.port = port
        self.host = host
        self._state = {}
        self._process = None
        self._pending = {}
        self._lock = threading.RLock()
        self._aliases = {}
        self._error = ""
        self._session = threading.Lock()

    def _launch(self):
        if self._process and self._process.poll() is None:
            return
        base = pathlib.Path(__file__).resolve().parent
        self._process = subprocess.Popen(
            [
                str(base.parent / "tools/yakinpaylas-node.exe"),
                str(base / "yakinpaylas/host.cjs"),
                str(self.folder),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        threading.Thread(target=self._read, args=(self._process,), daemon=True).start()

    def _read(self, process):
        try:
            for line in process.stdout:
                value = json.loads(line)
                with self._lock:
                    if "state" in value:
                        self._state = value["state"]
                        if os.name == "nt":
                            ctypes.windll.kernel32.SetThreadExecutionState(
                                0x80000000
                                | (
                                    1
                                    if (
                                        self._state.get("connections", 0) > 0
                                        or any(
                                            t["status"] == "running"
                                            for t in self._state.get("transfers", [])
                                        )
                                    )
                                    else 0
                                )
                            )
                    record = self._pending.get(value.get("reply"))
                    if record:
                        record.update(value)
                        record["event"].set()
        finally:
            if os.name == "nt":
                ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)
            with self._lock:
                self._state = {}
                self._error = "CloseShare motoru kapandı."
                for record in self._pending.values():
                    record["error"] = self._error
                    record["event"].set()

    def _request(self, op, **args):
        with self._session:
            self._launch()
            identifier = uuid.uuid4().hex
            record = {"event": threading.Event()}
            with self._lock:
                self._pending[identifier] = record
            try:
                self._process.stdin.write(json.dumps(dict(id=identifier, op=op, **args)) + "\n")
                self._process.stdin.flush()
                if not record["event"].wait(120):
                    raise OSError("CloseShare yanıt vermedi.")
                if record.get("error"):
                    raise OSError(record["error"])
                self._error = ""
                return record.get("result")
            finally:
                with self._lock:
                    self._pending.pop(identifier, None)

    @property
    def running(self):
        return bool(self._state.get("running"))

    @property
    def code(self):
        return self._state.get("code", "")

    @property
    def status(self):
        return (
            self._error
            or self._state.get("error")
            or ("QR eşleştirme hazır" if self.running else "Paylaşım kapalı")
        )

    @property
    def clients(self):
        return [
            t
            for t in self._state.get("transfers", [])
            if t["status"] in ("running", "paused", "interrupted", "waiting")
        ]

    def pairings(self):
        return self._state.get("pairings", [])

    def qr(self, uri):
        return self._request("qr", uri=uri)

    def start(self):
        self._request("start", port=self.port, host=self.host)
        self.port = self._state.get("port", self.port)

    def stop(self):
        if self._process and self._process.poll() is None:
            self._request("stop")

    def close(self):
        if self._process and self._process.poll() is None:
            self.stop()
            self._process.stdin.close()
            try:
                self._process.wait(5)
            except subprocess.TimeoutExpired:
                self._process.terminate()
            self._process.stdout.close()

    def add(self, path, id=None):
        key = str(pathlib.Path(path).resolve())
        item = self._request("add", path=key)
        if id:
            self._aliases[id] = item
        return item

    def remove(self, id):
        self._request("remove", item=self._aliases.get(id, id))

    def clear(self):
        self._request("clear")
        self._aliases.clear()

    def pause(self, id):
        self._request("pause", item=id)

    def resume(self, id):
        self._request("resume", item=id)

    def cancel(self, id):
        self._request("cancel", item=id)

    def items(self):
        return self._state.get("items", [])

    def history(self):
        return [
            dict(
                t,
                error=t.get("error", ""),
                confirmed=t.get(
                    "confirmed", t["status"] == "complete" and t["direction"] == "receive"
                ),
            )
            for t in self._state.get("transfers", [])
        ]
