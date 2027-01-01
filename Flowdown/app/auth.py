"""Site-scoped browser sessions. Windows DPAPI at rest; short-lived Netscape jars."""

from __future__ import annotations
import contextlib
import ctypes
import http.cookiejar
import json
import os
import pathlib
import re
import tempfile
import time
import urllib.parse
import urllib.request
import uuid
from build_identity import STATE_FOLDER

MAGIC = b"AKIS-DPAPI-1\n"


def state_directory():
    return (
        pathlib.Path(os.getenv("LOCALAPPDATA", str(pathlib.Path.home() / ".local/share")))
        / STATE_FOLDER
    )


def normalized_host(url):
    p = urllib.parse.urlsplit(url)
    if (
        p.scheme not in ("http", "https")
        or not p.hostname
        or p.username
        or p.password
        or any(ord(c) < 32 for c in url)
    ):
        raise ValueError("Geçersiz web bağlantısı.")
    return p.hostname.encode("idna").decode("ascii").lower()


def domain_matches(cookie, host):
    domain = str(cookie.get("domain", "")).lstrip(".").lower()
    if not domain or not re.fullmatch(r"[a-z0-9.-]+", domain):
        return False
    # A browser cannot legitimately issue a single-label public-suffix cookie.
    if "." not in domain and domain not in ("localhost", host):
        return False
    return host == domain or (not cookie.get("hostOnly", False) and host.endswith("." + domain))


def validate_cookies(cookies, host):
    if not isinstance(cookies, list) or len(cookies) > 1000:
        raise ValueError("Çerez listesi geçersiz veya çok büyük.")
    result = []
    for c in cookies:
        if not isinstance(c, dict):
            raise ValueError("Geçersiz çerez kaydı.")
        if c.get("partitionKey") or not domain_matches(c, host):
            continue
        name = c.get("name", "")
        value = c.get("value", "")
        path = c.get("path", "/")
        if not all(isinstance(v, str) for v in (name, value, path)):
            raise ValueError("Geçersiz çerez alanı.")
        if (
            any(ch in name + value + path for ch in ("\r", "\n", "\t", "\0"))
            or len(name) > 4096
            or len(value) > 16384
        ):
            raise ValueError("Çerez alanı desteklenmiyor.")
        if not path.startswith("/"):
            raise ValueError("Geçersiz çerez yolu.")
        expires = c.get("expirationDate", 0)
        try:
            expires = max(0, int(expires or 0))
        except (ValueError, TypeError, OverflowError):
            raise ValueError("Geçersiz çerez süresi.")
        if expires and expires < time.time():
            continue
        result.append(
            {
                "domain": str(c["domain"]).lower(),
                "hostOnly": bool(c.get("hostOnly", False)),
                "name": name,
                "value": value,
                "path": path,
                "secure": bool(c.get("secure", False)),
                "httpOnly": bool(c.get("httpOnly", False)),
                "expirationDate": expires,
            }
        )
    return result


def _dpapi(data, encrypt):
    if os.name != "nt":
        raise RuntimeError("Oturum şifrelemesi yalnızca Windows sürümünde kullanılabilir.")
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]

    def blob(value):
        buffer = ctypes.create_string_buffer(value)
        return Blob(len(value), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte))), buffer

    source, source_buffer = blob(data)
    entropy, entropy_buffer = blob(b"AkisIndir-cookie-v1")
    output = Blob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    function = crypt.CryptProtectData if encrypt else crypt.CryptUnprotectData
    function.restype = wintypes.BOOL
    if encrypt:
        function.argtypes = [
            ctypes.POINTER(Blob),
            wintypes.LPCWSTR,
            ctypes.POINTER(Blob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(Blob),
        ]
    else:
        function.argtypes = [
            ctypes.POINTER(Blob),
            ctypes.c_void_p,
            ctypes.POINTER(Blob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(Blob),
        ]
    if not function(
        ctypes.byref(source), None, ctypes.byref(entropy), None, None, 1, ctypes.byref(output)
    ):
        raise RuntimeError("Windows oturum şifrelemesi başarısız oldu.")
    try:
        return ctypes.string_at(output.pbData, output.cbData)
    finally:
        kernel.LocalFree.argtypes = [ctypes.c_void_p]
        kernel.LocalFree.restype = ctypes.c_void_p
        kernel.LocalFree(output.pbData)


def protect(data):
    return _dpapi(data, True)


def unprotect(data):
    return _dpapi(data, False)


def scoped_cookies(cookies, hosts):
    """Keep each cookie's original host-only/path/secure attributes across CDN scopes."""
    result = {}
    for host in hosts:
        for cookie in validate_cookies(cookies, host):
            result[(cookie["domain"], cookie["path"], cookie["name"])] = cookie
    return list(result.values())


def scope_hosts(url, scope_urls=None):
    if scope_urls is not None and (not isinstance(scope_urls, list) or len(scope_urls) > 64):
        raise ValueError("Geçersiz aktarım oturum kapsamı.")
    hosts = {normalized_host(url)}
    hosts.update(normalized_host(value) for value in scope_urls or [])
    if len(hosts) > 64:
        raise ValueError("Aktarım oturumu alan adı sınırı aşıldı.")
    return sorted(hosts)


def store_session(directory, url, cookies, user_agent="", *, scope_urls=None, transient=False):
    directory = pathlib.Path(directory)
    host = normalized_host(url)
    hosts = scope_hosts(url, scope_urls)
    cookies = scoped_cookies(cookies, hosts)
    if not cookies:
        raise ValueError(
            "Bu sayfa için kullanılabilir oturum çerezi bulunamadı. Önce siteye giriş yap veya yalnızca linki gönder."
        )
    if (
        not isinstance(user_agent, str)
        or len(user_agent) > 1024
        or "\r" in user_agent
        or "\n" in user_agent
    ):
        raise ValueError("Geçersiz tarayıcı bilgisi.")
    record = {
        "host": host,
        "hosts": hosts,
        "created": time.time(),
        "cookies": cookies,
        "user_agent": user_agent,
    }
    payload = json.dumps(record, ensure_ascii=False).encode("utf-8")
    sealed = protect(payload)
    vault = directory / ("transfer-sessions" if transient else "sessions")
    vault.mkdir(parents=True, exist_ok=True)
    id = uuid.uuid4().hex
    temp = vault / (id + ".tmp")
    temp.write_bytes(MAGIC + sealed)
    os.replace(temp, vault / (id + ".session"))
    return id


def read_session(directory, id, url=None):
    if not re.fullmatch(r"[0-9a-f]{32}", id):
        raise ValueError("Geçersiz oturum kimliği.")
    p = pathlib.Path(directory) / "sessions" / (id + ".session")
    if not p.exists():
        p = pathlib.Path(directory) / "transfer-sessions" / (id + ".session")
    try:
        data = p.read_bytes()
        if not data.startswith(MAGIC):
            raise ValueError()
        record = json.loads(unprotect(data[len(MAGIC) :]))
    except Exception:
        raise ValueError(
            "Kayıtlı oturum okunamadı veya silinmiş. Uzantıdan yeniden gönder."
        ) from None
    if url and normalized_host(url) != record["host"]:
        raise ValueError("Bu oturum başka bir site için kullanılamaz.")
    hosts = record.get("hosts", [record["host"]])
    if not isinstance(hosts, list) or not 1 <= len(hosts) <= 64:
        raise ValueError("Kayıtlı oturum kapsamı geçersiz.")
    record["cookies"] = scoped_cookies(record["cookies"], hosts)
    return record


def discard_transfer_session(directory, identifier):
    if not identifier or not re.fullmatch(r"[0-9a-f]{32}", identifier):
        return False
    file = pathlib.Path(directory) / "transfer-sessions" / (identifier + ".session")
    if not file.is_file():
        return False
    file.unlink()
    return True


def cookie_policy():
    return http.cookiejar.DefaultCookiePolicy(
        strict_ns_domain=http.cookiejar.DefaultCookiePolicy.DomainStrictNonDomain
    )


def netscape(record):
    lines = [
        "# Netscape HTTP Cookie File",
        "# Created locally by AkisIndir; temporary session file.",
    ]
    for c in record["cookies"]:
        domain = c["domain"]
        include = not c["hostOnly"]
        if include and not domain.startswith("."):
            domain = "." + domain
        if c["httpOnly"]:
            domain = "#HttpOnly_" + domain
        lines.append(
            "\t".join(
                [
                    domain,
                    "TRUE" if include else "FALSE",
                    c["path"],
                    "TRUE" if c["secure"] else "FALSE",
                    str(c["expirationDate"]),
                    c["name"],
                    c["value"],
                ]
            )
        )
    return "\n".join(lines) + "\n"


@contextlib.contextmanager
def cookie_file(directory, id, url):
    if not id:
        yield None, ""
        return
    record = read_session(directory, id, url)
    tempdir = pathlib.Path(directory) / "temporary-sessions"
    tempdir.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix="cookie-", suffix=".txt", dir=tempdir)
    p = pathlib.Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(netscape(record))
        yield str(p), record.get("user_agent", "")
    finally:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass


def request_opener(cookie_path=None, ipv4=False):
    handlers = []
    if ipv4:
        import network

        handlers = [network.IPv4HTTPHandler(), network.IPv4HTTPSHandler()]
    if not cookie_path:
        return urllib.request.build_opener(*handlers)
    jar = http.cookiejar.MozillaCookieJar(cookie_path, policy=cookie_policy())
    jar.load(ignore_discard=True, ignore_expires=True)
    # Netscape uses zero for browser-session cookies; CookieJar treats it as 1970.
    for cookie in list(jar):
        if cookie.expires == 0:
            cookie.expires = None
            cookie.discard = True
        elif cookie.is_expired():
            jar.clear(cookie.domain, cookie.path, cookie.name)
    return urllib.request.build_opener(*handlers, urllib.request.HTTPCookieProcessor(jar))


def purge_temporary(directory, min_age=0):
    folder = pathlib.Path(directory) / "temporary-sessions"
    if folder.exists():
        for p in folder.glob("cookie-*.txt"):
            if p.is_file():
                if min_age and time.time() - p.stat().st_mtime < min_age:
                    continue
                try:
                    p.unlink()
                except OSError:
                    pass


@contextlib.contextmanager
def aria_cookie_file(cookie_path):
    """aria2 treats #HttpOnly_ Netscape rows as comments. Keep conversion private."""
    if not cookie_path:
        yield None
        return
    original = pathlib.Path(cookie_path)
    fd, name = tempfile.mkstemp(prefix="cookie-aria-", suffix=".txt", dir=original.parent)
    temporary = pathlib.Path(name)
    try:
        lines = original.read_text(encoding="utf-8").splitlines()
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as output:
            output.write(
                "\n".join(line[10:] if line.startswith("#HttpOnly_") else line for line in lines)
                + "\n"
            )
        yield str(temporary)
    finally:
        temporary.unlink(missing_ok=True)


def clear_sessions(directory):
    count = 0
    folder = pathlib.Path(directory) / "sessions"
    if folder.exists():
        for p in folder.glob("*.session"):
            if re.fullmatch(r"[0-9a-f]{32}\.session", p.name):
                p.unlink()
                count += 1
    return count
