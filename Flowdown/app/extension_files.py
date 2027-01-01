"""Preview and apply local extension changes without rewriting file contents."""

from dataclasses import dataclass
import os
from pathlib import Path
import stat

PART_LIMIT = 50 * 1024 * 1024


@dataclass(frozen=True)
class Entry:
    path: Path
    action: str
    identity: tuple
    size: int


@dataclass(frozen=True)
class Plan:
    folder: Path
    folder_id: tuple
    entries: tuple
    skipped: int


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def regular(info):
    return stat.S_ISREG(info.st_mode) and not getattr(info, 'st_file_attributes', 0) & (2 | 4 | 1024)


def reserved_paths(jobs):
    """Include paused/queued outputs too: their partial data is still needed."""
    result = set()
    for job in jobs:
        if job.get('status') == 'complete':
            continue
        if job.get('path'):
            result.add(Path(job['path']).resolve())
        if job.get('folder') and job.get('filename'):
            result.add((Path(job['folder']) / job['filename']).resolve())
    return result


def protected(path, reserved):
    for output in reserved:
        if path.parent == output.parent:
            for name in {output.name.lower(), output.stem.lower()}:
                if path.name.lower() == name or path.name.lower().startswith(name + '.'):
                    return True
    return False


def preview(folder, cleanup=True, reserved=(), cancel=None):
    folder = Path(folder).resolve(strict=True)
    info = folder.stat()
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError('Bir klasör seç.')
    entries, skipped = [], 0
    with os.scandir(folder) as files:
        for item in files:
            if cancel is not None and cancel.is_set():
                break
            path = folder / item.name
            try:
                info = path.stat(follow_symlinks=False)
                if not regular(info) or path.name.startswith('.') or protected(path, reserved):
                    skipped += 1
                    continue
                suffix = path.suffix.lower()
                if not suffix:
                    if os.path.lexists(str(path) + '.mp4'):
                        skipped += 1
                        continue
                    action = 'rename'
                elif cleanup and (suffix == '.aria2' or suffix == '.part' and info.st_size < PART_LIMIT):
                    action = 'trash'
                else:
                    continue
                entries.append(Entry(path, action, identity(info), info.st_size))
            except OSError:
                skipped += 1
    entries.sort(key=lambda entry: (entry.action, entry.path.name.casefold()))
    return Plan(folder, (folder.stat().st_dev, folder.stat().st_ino), tuple(entries), skipped)


def move_to_trash(path):
    from PySide6.QtCore import QFile

    if not QFile.supportsMoveToTrash():
        raise OSError('Bu konum Geri Dönüşüm Kutusu’nu desteklemiyor.')
    file = QFile(str(path))
    if not file.moveToTrash():
        raise OSError(file.errorString())
    return file.fileName()


def apply(plan, reserved=(), cancel=None, progress=None, trash=move_to_trash):
    folder = plan.folder.stat()
    if (folder.st_dev, folder.st_ino) != plan.folder_id:
        raise OSError('Seçilen klasör değişti; yeniden önizle.')
    renamed, removed, errors = [], [], []
    for number, entry in enumerate(plan.entries):
        if cancel is not None and cancel.is_set():
            break
        try:
            info = entry.path.stat(follow_symlinks=False)
            if not regular(info) or identity(info) != entry.identity or protected(entry.path, reserved):
                raise OSError('Dosya değişti veya tamamlanmamış bir indirmeye ait; atlandı.')
            if entry.action == 'rename':
                # Windows rename refuses an existing target, including one created after preview.
                if os.name != 'nt':
                    raise OSError('Bu uzantı aracı Windows için hazırlanmıştır.')
                os.rename(entry.path, str(entry.path) + '.mp4')
                renamed.append(str(entry.path))
            elif entry.action == 'trash':
                trash(entry.path)
                removed.append(str(entry.path))
            else:
                raise ValueError('Bilinmeyen işlem.')
        except (OSError, ValueError) as error:
            errors.append((str(entry.path), str(error)))
        if progress:
            progress(number + 1)
    return {'renamed': renamed, 'removed': removed, 'errors': errors,
            'cancelled': bool(cancel is not None and cancel.is_set())}
