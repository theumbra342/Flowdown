"""Continuous low-speed observation. No timers or network calls in this module."""

import time

THRESHOLD = 1024 * 1024
SECONDS = 60
MAX_REPAIRS = 2


class SlowDownload(RuntimeError):
    pass


class Watch:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.since = None
        self.sample_at = None
        self.speed = 0
        self.limit_noted = False
        self.exhausted = False

    def sample(self, speed):
        self.speed = max(0, float(speed or 0))
        self.sample_at = self.clock()

    def tick(self, single, active, rate_kib=0):
        now = self.clock()
        if not single or not active:
            self.since = None
            return None
        if rate_kib and rate_kib <= THRESHOLD / 1024:
            self.since = None
            if not self.limit_noted:
                self.limit_noted = True
                return "limited"
            return None
        if self.exhausted or self.sample_at is None:
            return None
        speed = self.speed if now - self.sample_at < 5 else 0
        if speed >= THRESHOLD:
            self.since = None
            return None
        if self.since is None:
            self.since = now
        if now - self.since > SECONDS:
            self.since = None
            return "slow"
        return None
