import shutil
from dataclasses import dataclass
from math import inf
from pathlib import Path
from statistics import median
from time import monotonic

from budgets import available_seconds, script_limits, shared_seconds
from job_queue import completion


@dataclass(frozen=True)
class QueueBudget:
    defer_retries: bool = True
    full_speed_at: float = inf

    @classmethod
    def for_job(cls, tasks, config, workers, minutes, elapsed=0):
        if not minutes or not tasks:
            return cls()

        limits = []
        costs = []

        for task in tasks:
            scripts = [script_limits(task, test, config) for test in task.tests]
            limits.extend(scripts)
            costs.append(sum(attempts * seconds for attempts, seconds in scripts))

        bound = shared_seconds(limits, workers)
        available = available_seconds(minutes, elapsed)
        defer = bound <= available
        reserved = bound if defer else completion(costs, workers)
        slack = available - reserved

        return cls(defer, monotonic() + max(0, slack))


def cpu_ticks():
    try:
        with Path("/proc/stat").open() as stream:
            values = [int(value) for value in stream.readline().split()[1:9]]
        return sum(values), values[3] + values[4]
    except (OSError, IndexError, ValueError):
        return None


def memory_available():
    try:
        with Path("/proc/meminfo").open() as stream:
            fields = {}
            for line in stream:
                key, value, *_ = line.split()
                if key in ("MemAvailable:", "MemTotal:"):
                    fields[key] = int(value)
                    if len(fields) == 2:
                        return fields["MemAvailable:"] / fields["MemTotal:"]
    except (OSError, ValueError, ZeroDivisionError):
        pass

    return None


def disk_capacity(store, write_bytes):
    if store and write_bytes:
        try:
            return max(1, int(shutil.disk_usage(store).free / write_bytes))
        except OSError:
            pass

    return None


class WorkerLimit:
    """Control new launches without interrupting running containers."""

    def __init__(self, capacity, history, metadata):
        self.capacity = capacity
        self.limit = min(capacity, max(1, int(history.get("worker_hint") or capacity)))
        self.startup = history.get("startup_seconds")
        self.write_bytes = history.get("write_bytes_per_worker")

        storage = metadata.get("storage", {})
        snapshot = (
            storage.get("ready") or storage.get("after_pull") or storage.get("before")
        )
        self.store = snapshot.get("store") if snapshot else None

        self.samples = []
        self.rate = None
        self.previous = cpu_ticks()
        self.updated = monotonic()
        self.limit = min(self.limit, self.available())

    def available(self):
        capacity = disk_capacity(self.store, self.write_bytes) or self.capacity
        free = memory_available()

        if free is not None and free < 0.1:
            capacity = min(capacity, max(1, self.capacity // 2))

        return capacity

    def observe(self, setup):
        if setup is not None:
            self.samples.append(setup)

    def adjust(self):
        now = monotonic()
        elapsed = now - self.updated
        if elapsed < 1:
            return self.limit

        ticks = cpu_ticks()
        busy = False
        if self.previous and ticks:
            total = ticks[0] - self.previous[0]
            idle = ticks[1] - self.previous[1]
            busy = total > 0 and idle < 0.05 * total

        self.previous = ticks
        self.updated = now
        available = self.available()
        slower = False

        if self.samples:
            rate = len(self.samples) / elapsed
            startup = median(self.samples)
            self.samples.clear()

            if self.startup and self.rate:
                slower = rate < 0.9 * self.rate and (
                    busy or startup > 1.5 * self.startup
                )

            self.startup = startup if not self.startup else (startup + self.startup) / 2
            self.rate = rate

        if slower:
            self.limit = max(1, self.limit - max(1, self.limit // 4))
        elif not busy or not self.rate:
            self.limit = min(self.capacity, self.limit + 1)

        self.limit = min(self.limit, available)
        return self.limit
