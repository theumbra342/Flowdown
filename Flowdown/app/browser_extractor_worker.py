"""Bundled yt-dlp CLI with browser cookie policy and bounded fragment scheduling."""

import hashlib
import json
import os
from pathlib import Path
import auth
import browser_sidx
import browser_streams
import yt_dlp
from yt_dlp.cookies import YoutubeDLCookieJar
from yt_dlp.downloader.fragment import FragmentFD
from yt_dlp.downloader.hls import HlsFD
from yt_dlp.networking import Request
from browser_fragment_pool import FragmentPool

_cookie_init = YoutubeDLCookieJar.__init__
_append = FragmentFD.download_and_append_fragments
_hls_download = HlsFD.real_download
_urlopen = yt_dlp.YoutubeDL.urlopen


def checked_open(self, request):
    response = _urlopen(self, request)
    if getattr(request, "url", None) in getattr(self, "_akis_strict_ranges", ()):
        try:
            return browser_sidx.checked_response(response, getattr(request, "headers", {}))
        except browser_streams.Unsupported as error:
            return self.report_error(str(error))
    return response


def cookie_init(self, *args, **kwargs):
    _cookie_init(self, *args, **kwargs)
    self.set_policy(auth.cookie_policy())


def bounded(self, ctx, fragments, info, **options):
    if info.get("protocol") == "m3u8_native":
        completed = ctx.get("fragment_index", 0)
        fragments = (fragment for fragment in fragments if fragment["frag_index"] > completed)
    if options.get("tpe") is not None:
        return _append(self, ctx, fragments, info, **options)
    count = max(1, min(16, int(self.params.get("concurrent_fragment_downloads", 1))))
    with FragmentPool(max_workers=count, thread_name_prefix="akis-extractor") as pool:
        return _append(self, ctx, fragments, info, **options, tpe=pool)


def checked_hls(self, filename, info):
    """A changed VOD playlist cannot append onto this generation's older fragments."""
    info = dict(info)
    text = info.get("hls_media_playlist_data")
    if text is None:
        with self.ydl.urlopen(
            Request(info["url"], headers=info.get("http_headers") or {})
        ) as response:
            data = response.read(1024 * 1024 + 1)
            if len(data) > 1024 * 1024:
                return self.report_error("HLS liste sınırı aşıldı.")
            text = data.decode("utf-8-sig")
            info["url"] = response.url
    if "#EXT-X-ENDLIST" not in text:
        return self.report_error("Canlı HLS bu adımda desteklenmiyor; tamamlanmış kayıt seç.")
    info["hls_media_playlist_data"] = text
    if "#EXT-X-BYTERANGE:" in text or "#EXT-X-MAP:" in text and "BYTERANGE=" in text:
        parsed = browser_streams.hls(text, info["url"])
        strict = getattr(self.ydl, "_akis_strict_ranges", set())
        for segment in parsed["segments"]:
            for fragment in (segment, segment.get("initialization") or {}):
                if fragment.get("byte_range"):
                    target = fragment["url"]
                    extra = info.get("extra_param_to_segment_url")
                    if extra:
                        target = target + ("&" if "?" in target else "?") + extra
                    strict.add(Request(target).url)
        self.ydl._akis_strict_ranges = strict
    fingerprint = hashlib.sha256((info["url"] + "\n" + text).encode()).hexdigest()
    checkpoint = Path(filename + ".akis-hls.json")
    if checkpoint.exists():
        if json.loads(checkpoint.read_text(encoding="utf-8")).get("sha256") != fingerprint:
            return self.report_error(
                "Yayın listesi değişmiş. Eski parçalar korunuyor; videoyu yeniden yakala."
            )
    elif Path(filename + ".part").exists() and Path(filename + ".part").stat().st_size:
        return self.report_error("Eski HLS parçalarının kimliği doğrulanamadı; yeniden yakala.")
    else:
        temporary = checkpoint.with_suffix(".tmp")
        temporary.write_text(json.dumps({"sha256": fingerprint}), encoding="utf-8")
        os.replace(temporary, checkpoint)
    return _hls_download(self, filename, info)


if __name__ == "__main__":
    import sys

    if "--akis-chromium-page" in sys.argv:
        import browser_page

        sys.argv.remove("--akis-chromium-page")
        data = sys.stdin.buffer.read(4 * browser_page.MAX_HTML + 1)
        if len(data) > 4 * browser_page.MAX_HTML:
            raise ValueError("Chromium sayfa aktarımı çok büyük.")
        browser_page.install(json.loads(data))
    YoutubeDLCookieJar.__init__ = cookie_init
    FragmentFD.download_and_append_fragments = bounded
    HlsFD.real_download = checked_hls
    yt_dlp.YoutubeDL.urlopen = checked_open
    yt_dlp.main()
