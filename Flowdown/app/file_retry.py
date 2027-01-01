"""Bounded retries for short-lived Windows sharing violations."""

import time


def retry_locked(operation, *args):
    for delay in (0.02, 0.05, 0.1, 0.2, 0.4, None):
        try:
            return operation(*args)
        except PermissionError as error:
            if delay is None or getattr(error, "winerror", None) not in (5, 32, 33):
                raise
            time.sleep(delay)


def remove_verified_staging(parts):
    import os
    import shutil

    # A resumed directory can inherit the Windows read-only attribute.
    # Only clear it on this job's verified, non-reparse staging directory.
    if os.name == "nt":
        import stat

        if parts.stat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY:
            parts.chmod(stat.S_IWRITE)
    try:
        shutil.rmtree(parts)
    except PermissionError:
        # The marker may already be gone. Never retry recursive deletion without it.
        retry_locked(parts.rmdir)
