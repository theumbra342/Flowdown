"""Incremental committed-prefix hashes for the existing ordered fragment transport."""

import hashlib
import json
import os
from file_retry import retry_locked
from pathlib import Path
from collections import deque

MAX_STATE = 65536


def atomic(path, value):
    data = json.dumps(value, separators=(",", ":")).encode()
    if len(data) > MAX_STATE:
        raise ValueError("Devam günlüğü sınırı aşıldı.")
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("wb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    retry_locked(os.replace, temporary, path)


class FragmentCheckpoint:
    def __init__(self, output, fingerprint):
        self.output = Path(output)
        self.partial = Path(str(output) + ".part")
        self.state = Path(str(output) + ".ytdl")
        self.file = output.with_suffix(output.suffix + ".integrity.json")
        self.fingerprint = fingerprint
        self.digest = hashlib.sha256()
        self.offset = 0
        self.pending = deque()
        for path in (self.output, self.partial, self.state, self.file):
            if path.is_symlink() or path.is_junction():
                raise ValueError("Devam dosyası bağlantı içeremez.")
        if self.file.exists():
            if self.file.stat().st_size > MAX_STATE:
                raise ValueError("Devam günlüğü çok büyük.")
            record = json.loads(self.file.read_text(encoding="utf-8"))
            size = record.get("bytes")
            # A stopped worker can have renamed the track before committing
            # its final journal. Verify it and recover only as a partial track.
            renamed = (
                not record.get("complete") and not self.partial.exists() and self.output.is_file()
            )
            source = self.output if record.get("complete") or renamed else self.partial
            if (
                record.get("identity") != fingerprint
                or type(size) is not int
                or size < 0
                or not source.is_file()
                or source.stat().st_size < size
            ):
                raise ValueError("Devam kimliği veya dosya aralığı değişti; yeni indirme başlat.")
            self._read(source, size)
            if self.digest.hexdigest() != record.get("sha256"):
                raise ValueError(
                    "İndirilen parçaların özeti değişti; farklı baytlar karıştırılmadı."
                )
            if record.get("complete"):
                if source.stat().st_size != size:
                    raise ValueError("Tamamlanan iz boyutu değişti.")
            else:
                checkpoint = record.get("checkpoint")
                if (
                    not isinstance(checkpoint, dict)
                    or type(
                        checkpoint.get("downloader", {}).get("current_fragment", {}).get("index")
                    )
                    is not int
                ):
                    raise ValueError("Parça devam sırası doğrulanamadı.")
                # A crash can leave an uncommitted append or a newer .ytdl behind.
                # Restore both to the same already-hashed prefix before yt-dlp opens it.
                if renamed:
                    self.output.rename(self.partial)
                    source = self.partial
                with source.open("r+b") as stream:
                    stream.truncate(size)
                atomic(self.state, checkpoint)
        elif self.output.exists() or (self.partial.exists() and self.partial.stat().st_size):
            raise ValueError(
                "Bayt doğrulama günlüğü olmayan eski indirme sürdürülemez; yeni indirme başlat."
            )

    def _read(self, source, end):
        with source.open("rb") as stream:
            stream.seek(self.offset)
            while self.offset < end:
                chunk = stream.read(min(1048576, end - self.offset))
                if not chunk:
                    raise ValueError("Devam dosyasında eksik baytlar var.")
                self.digest.update(chunk)
                self.offset += len(chunk)

    def schedule(self, index):
        if type(index) is not int or index <= 0 or len(self.pending) >= 128:
            raise ValueError("Parça sırası/kuyruk sınırı geçersiz.")
        self.pending.append(index)

    def next_index(self):
        if not self.pending:
            raise ValueError("Yazılacak parçanın sırası bulunamadı.")
        return self.pending.popleft()

    def begin_append(self):
        # Persist an empty verified prefix before a pause can interrupt the first write.
        if (
            not self.offset
            and not self.file.exists()
            and self.partial.is_file()
            and not self.partial.stat().st_size
        ):
            atomic(
                self.file,
                {
                    "identity": self.fingerprint,
                    "bytes": 0,
                    "sha256": self.digest.hexdigest(),
                    "checkpoint": {"downloader": {"current_fragment": {"index": 0}}},
                },
            )

    def commit(self, ctx, fragment_index=None):
        if Path(ctx["tmpfilename"]).resolve() != self.partial.resolve():
            raise ValueError("Parça kayıt yolu değişti.")
        size = self.partial.stat().st_size
        if size < self.offset:
            raise ValueError("Parça dosyası kayıt sırasında küçüldü.")
        # Parallel progress mutates ctx.fragment_index ahead of ordered disk writes.
        # Own the actual iterator index instead; do not persist its racing progress state.
        index = ctx["fragment_index"] if fragment_index is None else fragment_index
        if type(index) is not int or index <= 0:
            raise ValueError("Parça devam sırası geçersiz.")
        checkpoint = {"downloader": {"current_fragment": {"index": index}}}
        self._read(self.partial, size)
        atomic(self.state, checkpoint)
        atomic(
            self.file,
            {
                "identity": self.fingerprint,
                "bytes": self.offset,
                "sha256": self.digest.hexdigest(),
                "checkpoint": checkpoint,
            },
        )

    def complete(self):
        self._read(self.output, self.output.stat().st_size)
        atomic(
            self.file,
            {
                "identity": self.fingerprint,
                "bytes": self.offset,
                "sha256": self.digest.hexdigest(),
                "complete": True,
            },
        )
