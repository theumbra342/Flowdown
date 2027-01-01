"""Scoped live HTTP, shared rate budget and in-memory AES/init caches."""

from collections import OrderedDict
import json
import threading
import time
import urllib.error
import urllib.request
from Cryptodome.Cipher import AES
from Cryptodome.Util.Padding import unpad
import auth
import browser_sidx
import browser_streams as s

MAX_SEGMENT_BYTES = 16 * 1024 * 1024


class Interrupted(Exception):
    pass


class Fetcher:
    def __init__(self, job, cookie_path, user_agent, origin=""):
        self.job = job
        self.opener = auth.request_opener(cookie_path, ipv4=job.video_ipv4)
        self.headers = {
            "User-Agent": user_agent or job.user_agent or "AkisIndir/1.32",
            "Accept-Encoding": "identity",
            "Cache-Control": "no-cache",
        }
        if job.referer:
            self.headers["Referer"] = s.address(job.referer)
        if origin:
            from urllib.parse import urlsplit

            parsed = urlsplit(s.address(origin))
            if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
                raise ValueError("Geçersiz yayın kökeni.")
            self.headers["Origin"] = parsed.scheme + "://" + parsed.netloc
        self.abort = threading.Event()
        self.cache_lock = threading.RLock()
        self.rate_lock = threading.Lock()
        self.next_byte_time = time.monotonic()
        self.reset_cache()

    def check(self):
        if self.job.request or self.abort.is_set():
            raise Interrupted()

    def wait(self, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            self.check()
            time.sleep(min(0.1, max(0, end - time.monotonic())))

    def reset_cache(self):
        self.keys, self.inits = OrderedDict(), OrderedDict()

    def throttle(self, size):
        if not self.job.rate_kib:
            return
        with self.rate_lock:
            now = time.monotonic()
            start = max(now, self.next_byte_time)
            self.next_byte_time = start + size / (self.job.rate_kib * 1024)
        self.wait(max(0, start - now))

    def get(self, url, limit=MAX_SEGMENT_BYTES, span=None):
        headers = dict(self.headers)
        if span:
            headers["Range"] = f"bytes={span['start']}-{span['end'] - 1}"
        for attempt in range(3):
            self.check()
            try:
                with self.opener.open(
                    urllib.request.Request(s.address(url), headers=headers), timeout=5
                ) as response:
                    if span:
                        browser_sidx.checked_response(response, headers)
                    chunks, size = [], 0
                    while True:
                        self.check()
                        chunk = response.read(min(64 * 1024, limit + 1 - size))
                        if not chunk:
                            break
                        chunks.append(chunk)
                        size += len(chunk)
                        if size > limit:
                            raise s.Unsupported("Canlı yayın parça/belge boyut sınırı aşıldı.")
                        self.throttle(len(chunk))
                    expected = response.headers.get("Content-Length")
                    if expected and (not expected.isdigit() or int(expected) != size):
                        raise OSError("Canlı yayın yanıtı eksik geldi.")
                    return b"".join(chunks), response.geturl()
            except urllib.error.HTTPError as error:
                error.close()
                if error.code not in (404, 408, 425, 429, 500, 502, 503, 504) or attempt == 2:
                    raise s.Unsupported(
                        f"Canlı yayın kaynağı HTTP {error.code}. Parça atlanmadı; kayıt verileri korundu."
                    ) from None
            except (OSError, urllib.error.URLError) as error:
                if attempt == 2:
                    raise s.Unsupported(
                        "Canlı yayın aktarımı tamamlanamadı; parça atlanmadı ve kayıt korundu."
                    ) from error
            self.wait(0.25 * (attempt + 1))

    def decrypt(self, data, key):
        if not key:
            return data
        identity = (key["url"], key["epoch"])
        with self.cache_lock:
            if identity not in self.keys:
                value, _ = self.get(key["url"], 17)
                if len(value) != 16:
                    raise s.Unsupported("Canlı HLS AES anahtarı tam 16 bayt olmalı.")
                self.keys[identity] = value
                while len(self.keys) > 32:
                    self.keys.popitem(last=False)
            value = self.keys[identity]
        try:
            return unpad(AES.new(value, AES.MODE_CBC, bytes.fromhex(key["iv"])).decrypt(data), 16)
        except (ValueError, KeyError):
            raise s.Unsupported(
                "Canlı HLS AES çözümü başarısız; bozuk parça kayda eklenmedi."
            ) from None

    def segment(self, segment):
        init = segment.get("initialization")
        initial = b""
        if init:
            identity = json.dumps(init, sort_keys=True)
            with self.cache_lock:
                if identity not in self.inits:
                    value, _ = self.get(init["url"], span=init.get("byte_range"))
                    self.inits[identity] = self.decrypt(value, init.get("key"))
                    while len(self.inits) > 8:
                        self.inits.popitem(last=False)
                initial = self.inits[identity]
        value, _ = self.get(segment["url"], span=segment.get("byte_range"))
        value = self.decrypt(value, segment.get("key"))
        if not value:
            raise s.Unsupported("Canlı yayın parçası boş; kayda eklenmedi.")
        return initial, value
