"""Bounded cookie scope derived from the selected manifest's resource graph."""

import itertools
import hashlib
import urllib.parse
import browser_streams

MAX_HOSTS = 64


def targets(metadata, hint=None, *, selector=None, extractor_info=None):
    urls = {}

    def add(value):
        if not value:
            return
        value = browser_streams.address(value)
        host = urllib.parse.urlsplit(value).hostname
        urls.setdefault(host, value)
        if len(urls) > MAX_HOSTS:
            raise ValueError("Yayının oturum alan adı sınırı aşıldı.")

    add(metadata.get("url"))
    add(metadata.get("responseURL"))
    if metadata.get("extractorPlan"):
        import browser_extractor

        info = (
            extractor_info
            if extractor_info is not None
            else browser_extractor.unseal(metadata["extractorPlan"])["info"]
        )
        formats = info["formats"] if selector is None else browser_extractor.select(info, selector)
        for item in formats:
            for key in ("url", "manifest_url", "fragment_base_url"):
                add(item.get(key))
            for fragment in item.get("fragments", []):
                add(
                    urllib.parse.urljoin(
                        item.get("fragment_base_url") or item["url"],
                        fragment.get("url") or fragment.get("path") or "",
                    )
                )
    plan = metadata.get("nativeManifest") or {}
    add(plan.get("url"))

    def track_targets(item):
        add(item.get("url"))
        if item.get("hls_media_playlist_data"):
            parsed = browser_streams.hls(item["hls_media_playlist_data"], item["url"])
            for part in parsed["segments"]:
                add(part["url"])
                add((part.get("key") or {}).get("url"))
                initialization = part.get("initialization") or {}
                add(initialization.get("url"))
                add((initialization.get("key") or {}).get("url"))
        add(item.get("sampleURL"))
        add(item.get("initialization"))
        if item.get("parts"):
            for part in item["parts"]:
                track_targets(part)
        elif item.get("indexRange"):
            return  # Index, init and media ranges have the same bounded URL scope.
        elif item.get("segments"):
            for url in item["segments"]:
                add(url)
        elif item.get("protocol") == "http_dash_segments":
            # Number/Time substitution changes the path, not the authority. No giant expansion.
            for fragment in itertools.islice(browser_streams.fragments(item), 2):
                add(fragment["url"])

    ids = selector.split("+") if selector is not None else None
    for item in plan.get("formats", []):
        if ids is not None and item["id"] not in ids:
            continue
        track_targets(item)
    for document in (hint or {}).get("manifestDocuments") or []:
        add(document.get("url"))
        add(document.get("requestURL"))
        if str(document.get("text", "")).lstrip("\ufeff \n\r").startswith("#EXTM3U"):
            parsed = browser_streams.hls(document["text"], document["url"])
            for part in parsed["segments"]:
                add(part.get("url"))
                add((part.get("key") or {}).get("url"))
                init = part.get("initialization") or {}
                add(init.get("url"))
                add((init.get("key") or {}).get("url"))
    return list(urls.values())


def transfer_choices(metadata, choices, hint=None):
    """Keep per-choice credential scopes and finite playlist identity, without URL expansion."""
    extractor_info = None
    if metadata.get("extractorPlan"):
        import browser_extractor

        extractor_info = browser_extractor.unseal(metadata["extractorPlan"])["info"]
    playlists = [
        manifests(metadata, choice.get("format", ""), extractor_info=extractor_info)
        for choice in choices
    ]
    hashes = {}
    documents = [
        {
            "url": (hint or {}).get("manifestURL") or metadata.get("url"),
            "text": (hint or {}).get("manifestText"),
        },
        *((hint or {}).get("manifestDocuments") or []),
    ]
    selected_urls = {url for group in playlists for url in group}
    if not metadata.get("live"):
        for document in documents:
            text = document.get("text")
            if not isinstance(text, str) or "#EXT-X-ENDLIST" not in text:
                continue
            digest = hashlib.sha256(text.removeprefix("\ufeff").encode("utf-8")).hexdigest()
            for url in (document.get("url"), document.get("requestURL")):
                if url in selected_urls:
                    hashes[url] = digest
    return {
        "sessionTargetsByChoice": [
            targets(metadata, selector=choice.get("format", ""), extractor_info=extractor_info)
            for choice in choices
        ],
        "sessionManifests": playlists,
        "sessionManifestHashes": hashes,
    }


def manifests(metadata, selector, *, extractor_info=None):
    if metadata.get("extractorPlan"):
        import browser_extractor

        info = (
            extractor_info
            if extractor_info is not None
            else browser_extractor.unseal(metadata["extractorPlan"])["info"]
        )
        return list(
            dict.fromkeys(
                item["url"]
                for item in browser_extractor.select(info, selector)
                if item.get("protocol") == "m3u8_native"
            )
        )
    ids = selector.split("+")
    return [
        item["url"]
        for item in (metadata.get("nativeManifest") or {}).get("formats", [])
        if item.get("protocol") == "m3u8_native"
        and item["id"] in ids
    ]
