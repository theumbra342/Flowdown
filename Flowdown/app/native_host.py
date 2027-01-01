"""Chrome/Brave native messaging host. Binary framing only on stdout."""

import json
import os
import pathlib
import struct
import subprocess
import sys
import time
import uuid
import re
import auth
import browser_quality
from extension_identity import EXTENSION_ID, HOST_NAME as HOST_NAME

ROOT = pathlib.Path(__file__).resolve().parents[1]
MAX_MESSAGE = 512 * 1024
ALLOWED_ORIGIN = "chrome-extension://" + EXTENSION_ID + "/"


def read_message(stream):
    prefix = stream.read(4)
    if not prefix:
        return None
    if len(prefix) != 4:
        raise ValueError("Eksik mesaj başlığı.")
    length = struct.unpack("<I", prefix)[0]
    if length < 2 or length > MAX_MESSAGE:
        raise ValueError("Mesaj boyutu sınırı aşıldı.")
    data = bytearray()
    while len(data) < length:
        chunk = stream.read(length - len(data))
        if not chunk:
            raise ValueError("Eksik mesaj.")
        data.extend(chunk)
    result = json.loads(data)
    if not isinstance(result, dict):
        raise ValueError("Geçersiz mesaj.")
    return result


def write_message(stream, message):
    payload = json.dumps(message, ensure_ascii=False).encode("utf-8")
    stream.write(struct.pack("<I", len(payload)))
    stream.write(payload)
    stream.flush()


def handle(message, directory, launch=True):
    if message.get("op") == "ping":
        return {"ok": True, "version": "1.32.0"}
    if message.get("op") not in ("send", "analyze-media"):
        raise ValueError("Geçersiz işlem.")
    url = message.get("url", "")
    if not isinstance(url, str) or len(url) > 16384:
        raise ValueError("Geçersiz bağlantı.")
    host = auth.normalized_host(url)
    directory = pathlib.Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    referer = message.get("referer", "")
    agent = message.get("userAgent", "")
    if referer:
        auth.normalized_host(referer)
    if not isinstance(agent, str) or len(agent) > 1024 or any(ord(c) < 32 for c in agent):
        raise ValueError("Geçersiz tarayıcı bilgisi.")
    if message.get("op") == "analyze-media":
        try:
            return browser_quality.analyze(message, directory)
        except Exception as error:
            import core

            if re.search(r"HTTP(?: Error)?[ :]*410\b|\b410\s*[:\-]?\s*Gone\b", str(error), re.I):
                return {
                    "ok": False,
                    "code": "SOURCE_GONE",
                    "error": "Yayın bağlantısı sunucu tarafından reddedildi (410). Sayfayı yenileyip videoyu yeniden oynat; yeni bulunan bağlantıyı seç. Hata hemen tekrarlanırsa tarayıcı ile indirme motorunun erişim koşulları farklı olabilir.",
                }
            return {"ok": False, "error": core.friendly_error(error)[-800:]}
    selected = browser_quality.selected(message, directory) if "qualityToken" in message else None
    session = ""
    if message.get("withSession") is True:
        if not any(host == site or host.endswith("." + site) for site in ("youtube.com", "x.com")):
            raise ValueError("Oturum aktarımı yalnızca YouTube ve X için destekleniyor.")
        session = auth.store_session(
            directory, url, message.get("cookies"), message.get("userAgent", "")
        )
    # No silent reuse: plain-link messages explicitly contain an empty auth id.
    request = {
        "id": uuid.uuid4().hex,
        "url": url,
        "auth_id": session,
        "host": host,
        "created": time.time(),
        "media": message.get("media") is True,
        "quick_download": message.get("media") is True and message.get("quickDownload") is True,
        "referer": referer,
        "user_agent": agent,
    }
    if selected is not None:
        request.update(selected_quality=selected, quick_download=False)
    inbox = directory / "browser-inbox"
    inbox.mkdir(exist_ok=True)
    temp = inbox / (request["id"] + ".tmp")
    temp.write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, inbox / (request["id"] + ".json"))
    if launch and os.name == "nt":
        # The GUI launcher enforces one instance. A running GUI discovers inbox files.
        launch_lock = directory / "gui-running.lock"
        running = False
        if launch_lock.exists():
            try:
                running = time.time() - launch_lock.stat().st_mtime < 5
            except OSError:
                pass
        if not running:
            subprocess.Popen(
                [
                    str(
                        ROOT / "Flowdown.exe"
                        if (ROOT / "Flowdown.exe").is_file()
                        else ROOT / "AkisIndir.exe"
                    )
                ],
                cwd=ROOT,
                creationflags=subprocess.CREATE_NO_WINDOW,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
    return {
        "ok": True,
        "host": host,
        "session": bool(session),
        "message": "Seçtiğin kaliteyle indirme kuyruğa gönderildi."
        if selected is not None
        else "Analiz sonrası en iyi kaliteyle indirme kuyruğa eklenecek."
        if request["quick_download"]
        else "Link Flowdown’a gönderildi. Kaliteyi programda seç.",
    }


def main():
    if os.name == "nt":
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    if len(sys.argv) < 2 or sys.argv[1] != ALLOWED_ORIGIN:
        write_message(sys.stdout.buffer, {"ok": False, "error": "Uzantı kimliği doğrulanamadı."})
        return 1
    try:
        message = read_message(sys.stdin.buffer)
        if message is None:
            return 0
        response = handle(message, auth.state_directory())
        write_message(sys.stdout.buffer, response)
        return 0
    except Exception:
        # Never echo cookies or exception payloads through logs or errors.
        write_message(
            sys.stdout.buffer,
            {
                "ok": False,
                "error": "Link/oturum aktarılamadı. Sayfayı yenile, girişini kontrol et ve tekrar dene.",
            },
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
