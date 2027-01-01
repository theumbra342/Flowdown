"""Per-segment HLS AES-128 CBC; keys stay in memory, never in queue records."""

import collections
import threading
from Cryptodome.Cipher import AES
from Cryptodome.Util.Padding import unpad


def fragment_keys(parsed):
    """Canonical indices also make implicit IV correct after pause/resume."""
    result = {}
    index = 0
    previous_init = None
    for segment in parsed["segments"]:
        init = segment.get("initialization")
        if init and previous_init is None:
            index += 1
            result[index] = init.get("key")
            previous_init = init
        elif init and init != previous_init:
            raise ValueError("Değişen HLS init parçaları bu aktarımda desteklenmiyor.")
        index += 1
        result[index] = segment.get("key")
    return result


class SegmentDecryptor:
    def __init__(self, keys, fetch_key):
        self.keys = keys
        self.fetch_key = fetch_key
        self.cache = collections.OrderedDict()
        self.lock = threading.Lock()

    def __call__(self, fragment, data):
        if data is None:
            return None
        index = fragment.get("frag_index")
        if index not in self.keys:
            raise ValueError("HLS parça şifre bilgisi eşleşmiyor.")
        key_info = self.keys[index]
        if not key_info:
            return data
        identity = (key_info["url"], key_info["epoch"])
        with self.lock:
            key = self.cache.get(identity)
            if key is None:
                key = self.fetch_key(key_info["url"])
                if not isinstance(key, bytes) or len(key) != 16:
                    raise ValueError("HLS AES-128 anahtarı tam 16 bayt olmalı.")
                self.cache[identity] = key
                while len(self.cache) > 32:
                    self.cache.popitem(last=False)
            self.cache.move_to_end(identity)
        if not data or len(data) % 16:
            raise ValueError("Şifreli HLS parçasının blok uzunluğu geçersiz.")
        try:
            return unpad(
                AES.new(key, AES.MODE_CBC, bytes.fromhex(key_info["iv"])).decrypt(data), 16
            )
        except (ValueError, KeyError):
            raise ValueError("HLS AES-128 çözülemedi: anahtar, IV veya parça bozuk.") from None
