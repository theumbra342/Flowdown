"""LocalSend v2.2 sending/discovery using the public REST protocol and standard TLS."""

from __future__ import annotations
import concurrent.futures
import hashlib
import http.client
import http.server
import ipaddress
import json
import mimetypes
import os
import pathlib
import socket
import ssl
import subprocess
import threading
import time
import urllib.parse
import uuid

GROUP = "224.0.0.167"
PORT = 53317
PREFIX = "/api/localsend/v2"


class TransferError(OSError):
    pass


class PinRequired(TransferError):
    pass


class Cancelled(TransferError):
    pass


def host(value):
    address = ipaddress.ip_address(value)
    if (
        address.version != 4
        or not (address.is_private or address.is_link_local or address.is_loopback)
        or address.is_multicast
        or address.is_unspecified
    ):
        raise ValueError("Yerel ağdaki IPv4 adresini gir.")
    return str(address)


def fingerprint(value):
    return str(value or "").replace(":", "").replace(" ", "").lower()


def identity(directory):
    folder = pathlib.Path(directory) / "localsend-identity"
    cert = folder / "certificate.pem"
    key = folder / "private-key.pem"
    valid = False
    if cert.is_file() and key.is_file():
        try:
            info = ssl._ssl._test_decode_cert(str(cert))
            valid = ssl.cert_time_to_seconds(info["notAfter"]) > time.time() + 86400
            check = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            check.load_cert_chain(cert, key)
        except (OSError, ValueError, ssl.SSLError):
            pass
    if not valid:
        base = pathlib.Path(__file__).resolve().parent
        subprocess.run(
            [
                str(base.parent / "tools/yakinpaylas-node.exe"),
                str(base / "localsend_identity.cjs"),
                str(folder),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=20,
        )
    digest = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert.read_text(encoding="ascii"))).hexdigest()
    return cert, key, digest


def peer(info, address):
    if not isinstance(info, dict) or not str(info.get("version", "")).startswith("2."):
        raise ValueError("LocalSend 2.x cihazı bulunamadı.")
    protocol = info.get("protocol", "https")
    port = info.get("port", PORT)
    if protocol not in ("http", "https") or type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Geçersiz cihaz bağlantısı.")
    fp = fingerprint(info.get("fingerprint"))
    if not fp or len(fp) > 200:
        raise ValueError("Cihaz kimliği bulunamadı.")
    if protocol == "https" and (len(fp) != 64 or any(c not in "0123456789abcdef" for c in fp)):
        raise ValueError("Geçersiz cihaz sertifikası.")
    return {
        "host": host(address),
        "port": port,
        "protocol": protocol,
        "fingerprint": fp,
        "alias": str(info.get("alias", "LocalSend"))[:160],
        "deviceModel": str(info.get("deviceModel") or "")[:100],
        "version": str(info["version"])[:20],
        "seen": time.monotonic(),
    }


def stamp(st):
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


class Client:
    def __init__(self, directory):
        self.directory = pathlib.Path(directory)
        self.cert, self.key, self.fingerprint = identity(directory)
        self.alias = "Flowdown · " + socket.gethostname()[:60]
        self.port = PORT
        self.peers = {}
        self.lock = threading.RLock()
        self.stopping = threading.Event()
        self.cancelled = threading.Event()
        self.http = None
        self.udp = None
        self.connections = set()
        self.progress = {"status": "idle", "done": 0, "total": 0, "message": ""}
        self._pending = set()
        self.pool = None

    def info(self):
        return {
            "alias": self.alias,
            "version": "2.2",
            "deviceModel": "Windows",
            "deviceType": "desktop",
            "fingerprint": self.fingerprint,
            "port": self.port,
            "protocol": "https",
            "download": False,
        }

    def remember(self, info, address):
        p = peer(info, address)
        if p["fingerprint"] == self.fingerprint:
            return
        with self.lock:
            if len(self.peers) >= 256 and p["fingerprint"] not in self.peers:
                return
            self.peers[p["fingerprint"]] = p

    def devices(self):
        with self.lock:
            return [dict(p) for p in self.peers.values() if time.monotonic() - p["seen"] < 75]

    def status(self):
        with self.lock:
            return dict(self.progress)

    def report(self, **values):
        with self.lock:
            self.progress.update(values)

    def start(self, port=PORT, discovery=True):
        if self.http:
            return
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def setup(self):
                super().setup()
                self.connection.settimeout(3)

            def reply(self, code, data=None):
                body = json.dumps(data or {}, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                self.reply(200, owner.info()) if self.path == PREFIX + "/info" else self.reply(404)

            def do_POST(self):
                if self.path != PREFIX + "/register":
                    self.reply(501)
                    return
                try:
                    length = int(self.headers.get("Content-Length", 0))
                    if not 0 < length <= 16384:
                        raise ValueError()
                    owner.remember(json.loads(self.rfile.read(length)), self.client_address[0])
                    self.reply(200, owner.info())
                except (ValueError, OSError):
                    self.reply(400)

        try:
            self.http = http.server.ThreadingHTTPServer(("0.0.0.0", port), Handler)
        except OSError:
            self.http = http.server.ThreadingHTTPServer(("0.0.0.0", 0), Handler)
        self.http.daemon_threads = True
        self.port = self.http.server_port
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(self.cert, self.key)
        self.http.socket = context.wrap_socket(self.http.socket, server_side=True)
        self.stopping.clear()
        threading.Thread(
            target=self.http.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True
        ).start()
        self.pool = concurrent.futures.ThreadPoolExecutor(
            max_workers=4, thread_name_prefix="LocalSend-discovery"
        )
        if discovery:
            try:
                self.udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
                self.udp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                self.udp.bind(("", PORT))
                self.udp.setsockopt(
                    socket.IPPROTO_IP,
                    socket.IP_ADD_MEMBERSHIP,
                    socket.inet_aton(GROUP) + socket.inet_aton("0.0.0.0"),
                )
                self.udp.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
                self.udp.settimeout(0.4)
                try:
                    for interface in {
                        item[4][0]
                        for item in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
                    }:
                        try:
                            self.udp.setsockopt(
                                socket.IPPROTO_IP,
                                socket.IP_ADD_MEMBERSHIP,
                                socket.inet_aton(GROUP) + socket.inet_aton(interface),
                            )
                        except OSError:
                            pass
                except OSError:
                    pass
                threading.Thread(target=self.listen, daemon=True).start()
                self.announce()
            except OSError:
                if self.udp:
                    self.udp.close()
                    self.udp = None
                self.report(message="Otomatik keşif açılamadı; cihazın IP adresini ekleyebilirsin.")

    def announce(self, response=False):
        if not self.udp:
            return
        data = json.dumps({**self.info(), "announce": not response}, ensure_ascii=False).encode(
            "utf-8"
        )
        interfaces = ["0.0.0.0"]
        try:
            interfaces += list(
                {
                    item[4][0]
                    for item in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
                    if ipaddress.ip_address(item[4][0]).is_private
                    and not ipaddress.ip_address(item[4][0]).is_loopback
                }
            )
        except OSError:
            pass
        for interface in interfaces:
            try:
                self.udp.setsockopt(
                    socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(interface)
                )
                self.udp.sendto(data, (GROUP, PORT))
            except OSError:
                pass

    def listen(self):
        last = time.monotonic()
        while not self.stopping.is_set():
            try:
                raw, (address, _) = self.udp.recvfrom(16385)
                if len(raw) > 16384:
                    continue
                info = json.loads(raw)
                p = peer(info, address)
                if p["fingerprint"] == self.fingerprint:
                    continue
                self.remember(info, address)
                if info.get("announce") is True:
                    self.announce(response=True)
                    with self.lock:
                        key = (address, p["port"])
                        if key in self._pending or len(self._pending) >= 16:
                            continue
                        self._pending.add(key)

                    def register(p=p, key=key):
                        try:
                            self.probe(p["host"], p["port"], p["protocol"], p["fingerprint"])
                        except (OSError, ValueError):
                            pass
                        finally:
                            with self.lock:
                                self._pending.discard(key)

                    self.pool.submit(register)
            except socket.timeout:
                pass
            except (ValueError, OSError, AttributeError, RuntimeError):
                if self.stopping.is_set():
                    break
            if time.monotonic() - last > 15:
                self.announce()
                last = time.monotonic()

    def connection(self, p, timeout=30, discovery=False, track=True):
        address = host(p["host"])
        port = p.get("port", PORT)
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Geçersiz port.")
        if p["protocol"] == "https":
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(self.cert, self.key)
            connection = http.client.HTTPSConnection(
                address, port, context=context, timeout=timeout
            )
        elif p["protocol"] == "http":
            connection = http.client.HTTPConnection(address, port, timeout=timeout)
        else:
            raise ValueError("Geçersiz protokol.")
        if track:
            with self.lock:
                self.connections.add(connection)
        try:
            connection.connect()
            actual = ""
            if p["protocol"] == "https":
                actual = hashlib.sha256(connection.sock.getpeercert(binary_form=True)).hexdigest()
                expected = fingerprint(p.get("fingerprint"))
                if not discovery or expected:
                    if expected != actual:
                        raise TransferError(
                            "Cihazın sertifikası değişmiş. Cihazları yenileyip yeniden seç."
                        )
            return connection, actual
        except Exception:
            self.release(connection)
            raise

    def release(self, connection):
        connection.close()
        with self.lock:
            self.connections.discard(connection)

    def request(self, p, route, data=None, timeout=30, discovery=False, track=True):
        connection, actual = self.connection(p, timeout, discovery, track)
        try:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8") if data is not None else b""
            connection.request(
                "POST",
                PREFIX + route,
                body,
                {"Content-Type": "application/json", "Content-Length": str(len(body))},
            )
            response = connection.getresponse()
            payload = response.read(262145)
            if len(payload) > 262144:
                raise TransferError("Cihaz yanıtı çok büyük.")
            if response.status == 401:
                raise PinRequired("Alıcı PIN istiyor. PIN’i girip yeniden gönder.")
            if response.status == 403:
                raise TransferError("Alıcı dosyaları kabul etmedi.")
            if response.status == 409:
                raise TransferError("Alıcı başka bir aktarımla meşgul.")
            if response.status == 422:
                raise TransferError("Alıcı dosya doğrulamasını başarısız buldu.")
            if response.status not in (200, 204):
                raise TransferError("LocalSend hatası: HTTP " + str(response.status))
            return (
                (json.loads(payload) if payload and response.status != 204 else {}),
                actual,
                response.status,
            )
        finally:
            self.release(connection)

    def probe(self, address, port=PORT, protocol="https", expected=""):
        p = {"host": host(address), "port": port, "protocol": protocol, "fingerprint": expected}
        data, actual, _ = self.request(
            p, "/register", self.info(), timeout=4, discovery=True, track=False
        )
        data.update(port=port, protocol=protocol)
        if actual:
            data["fingerprint"] = actual
        self.remember(data, address)
        return peer(data, address)

    def check(self):
        if self.cancelled.is_set() or self.stopping.is_set():
            raise Cancelled("Gönderim iptal edildi.")

    def send(self, p, paths, pin=""):
        self.cancelled.clear()
        entries = {}
        session_id = None
        total = 0
        done = 0
        try:
            paths = list(dict.fromkeys(pathlib.Path(x).resolve() for x in paths))
            if not paths or len(paths) > 1000:
                raise TransferError("1–1000 dosya seç.")
            for file in paths:
                self.check()
                with file.open("rb") as stream:
                    before = os.fstat(stream.fileno())
                    if not file.is_file():
                        raise TransferError("Normal bir dosya seç.")
                    self.report(
                        status="hashing", message="Doğrulanıyor: " + file.name, done=0, total=0
                    )
                    digest = hashlib.sha256()
                    while block := stream.read(1048576):
                        self.check()
                        digest.update(block)
                    if stamp(os.fstat(stream.fileno())) != stamp(before):
                        raise TransferError("Kaynak dosya değişti; yeniden gönder.")
                identifier = uuid.uuid4().hex
                entries[identifier] = {
                    "path": file,
                    "stamp": stamp(before),
                    "sha256": digest.hexdigest(),
                    "size": before.st_size,
                    "id": identifier,
                    "fileName": file.name,
                    "fileType": mimetypes.guess_type(file.name)[0] or "application/octet-stream",
                }
                total += before.st_size
            files = {
                key: {k: v for k, v in e.items() if k not in ("path", "stamp")}
                for key, e in entries.items()
            }
            self.report(
                status="waiting", message="Alıcının kabul etmesi bekleniyor…", done=0, total=total
            )
            self.check()
            suffix = "?" + urllib.parse.urlencode({"pin": pin}) if pin else ""
            result, _, status = self.request(
                p, "/prepare-upload" + suffix, {"info": self.info(), "files": files}, timeout=120
            )
            if status == 204:
                self.report(
                    status="complete",
                    message="Alıcı dosyaları zaten tamamladı.",
                    done=total,
                    total=total,
                )
                return {"sent": 0, "skipped": len(entries)}
            session_id = result.get("sessionId")
            tokens = result.get("files")
            if (
                not isinstance(session_id, str)
                or not 0 < len(session_id) <= 1024
                or not isinstance(tokens, dict)
                or not tokens
                or any(
                    k not in entries or not isinstance(v, str) or not 0 < len(v) <= 1024
                    for k, v in tokens.items()
                )
            ):
                raise TransferError("Geçersiz aktarım onayı.")
            total = sum(entries[k]["size"] for k in tokens)
            for key, token in tokens.items():
                self.check()
                entry = entries[key]
                self.report(
                    status="sending",
                    message="Gönderiliyor: " + entry["fileName"],
                    done=done,
                    total=total,
                )
                connection, _ = self.connection(p)
                try:
                    with entry["path"].open("rb") as stream:
                        if stamp(os.fstat(stream.fileno())) != entry["stamp"]:
                            raise TransferError("Kaynak dosya değişti; yeniden gönder.")
                        route = (
                            PREFIX
                            + "/upload?"
                            + urllib.parse.urlencode(
                                {"sessionId": session_id, "fileId": key, "token": token}
                            )
                        )
                        connection.putrequest("POST", route)
                        connection.putheader("Content-Type", "application/octet-stream")
                        connection.putheader("Content-Length", str(entry["size"]))
                        connection.endheaders()
                        sent = 0
                        digest = hashlib.sha256()
                        while sent < entry["size"]:
                            self.check()
                            block = stream.read(min(262144, entry["size"] - sent))
                            if not block:
                                raise TransferError("Kaynak dosya kısaldı.")
                            connection.send(block)
                            digest.update(block)
                            sent += len(block)
                            self.report(done=done + sent)
                        if (
                            digest.hexdigest() != entry["sha256"]
                            or stamp(os.fstat(stream.fileno())) != entry["stamp"]
                        ):
                            raise TransferError("Kaynak dosya değişti; yeniden gönder.")
                    response = connection.getresponse()
                    response.read(8192)
                    if response.status != 200:
                        raise TransferError("Dosya gönderilemedi: HTTP " + str(response.status))
                    done += entry["size"]
                finally:
                    self.release(connection)
            skipped = len(entries) - len(tokens)
            text = (
                str(len(tokens))
                + " dosya gönderildi."
                + ((" " + str(skipped) + " dosyayı alıcı seçmedi.") if skipped else "")
            )
            self.report(status="complete", message=text, done=done, total=total)
            return {"sent": len(tokens), "skipped": skipped}
        except Exception as error:
            if session_id:
                try:
                    self.request(
                        p,
                        "/cancel?" + urllib.parse.urlencode({"sessionId": session_id}),
                        timeout=2,
                        track=False,
                    )
                except (OSError, ValueError):
                    pass
            if self.cancelled.is_set():
                error = Cancelled("Gönderim iptal edildi.")
            self.report(
                status="cancelled" if isinstance(error, Cancelled) else "error", message=str(error)
            )
            raise error

    def cancel(self):
        self.cancelled.set()
        with self.lock:
            connections = list(self.connections)
        for c in connections:
            try:
                if c.sock:
                    c.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            c.close()

    def close(self):
        self.stopping.set()
        self.cancel()
        if self.udp:
            self.udp.close()
            self.udp = None
        if self.http:
            self.http.shutdown()
            self.http.server_close()
            self.http = None
        if self.pool:
            self.pool.shutdown(wait=False, cancel_futures=True)
            self.pool = None
