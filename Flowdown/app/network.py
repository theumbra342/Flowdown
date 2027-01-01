"""Per-request IPv4 fallback; no global DNS/socket changes or TLS weakening."""

import errno
import http.client
import socket
import urllib.error
import urllib.request


def route_error(error):
    reason = getattr(error, "reason", error)
    return getattr(reason, "errno", None) in (
        errno.ENETUNREACH,
        errno.EHOSTUNREACH,
        errno.EAFNOSUPPORT,
        10051,
        10065,
    ) or getattr(reason, "winerror", None) in (10051, 10065)


def ipv4_connect(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, **kwargs):
    last = None
    for family, kind, protocol, _, sockaddr in socket.getaddrinfo(
        address[0], address[1], socket.AF_INET, socket.SOCK_STREAM
    ):
        sock = None
        try:
            sock = socket.socket(family, kind, protocol)
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sockaddr)
            return sock
        except OSError as e:
            last = e
            if sock is not None:
                sock.close()
    if last:
        raise last
    raise OSError("Hedef için IPv4 adresi bulunamadı.")


class IPv4HTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = ipv4_connect


class IPv4HTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = ipv4_connect


class IPv4HTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, request):
        return self.do_open(IPv4HTTPConnection, request)


class IPv4HTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, request):
        return self.do_open(IPv4HTTPSConnection, request, context=self._context)


def open_url(request, cookie_path=None, timeout=20, on_ipv4=None, force_ipv4=False):
    import auth

    if force_ipv4:
        return auth.request_opener(cookie_path, ipv4=True).open(request, timeout=timeout)
    try:
        return auth.request_opener(cookie_path).open(request, timeout=timeout)
    except (OSError, urllib.error.URLError) as error:
        if not route_error(error):
            raise
        if on_ipv4:
            on_ipv4()
        return auth.request_opener(cookie_path, ipv4=True).open(request, timeout=timeout)
