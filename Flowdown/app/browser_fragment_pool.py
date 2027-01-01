"""Ordered fragment results with bounded pending work, not one Future per segment."""

from collections import deque
from concurrent.futures import ThreadPoolExecutor
import time


class FragmentPool(ThreadPoolExecutor):
    def map(self, fn, *iterables, timeout=None, chunksize=1):
        deadline = None if timeout is None else time.monotonic() + timeout
        source = iter(zip(*iterables))
        pending = deque()

        def submit():
            try:
                args = next(source)
            except StopIteration:
                return False
            pending.append(self.submit(fn, *args))
            return True

        try:
            for _ in range(self._max_workers * 2):
                if not submit():
                    break
            while pending:
                future = pending.popleft()
                yield future.result(
                    None if deadline is None else max(0, deadline - time.monotonic())
                )
                submit()
        finally:
            for future in pending:
                future.cancel()
