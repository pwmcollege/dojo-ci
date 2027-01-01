import shutil
from contextlib import contextmanager
from dataclasses import dataclass
from math import ceil
from pathlib import Path
from threading import Event, Thread

GIB = 1024**3
DEFAULT_WORKER_BYTES = 128 * 1024**2


@dataclass(frozen=True)
class Space:
    transfer: int | None
    image: int | None
    reserve: int
    automatic: bool

    def needs_cleanup(self, free):
        return (self.image or 0) + self.reserve > free

    def insufficient(self, free):
        # A cold extraction or write estimate alone cannot prove a pull will fail.
        required = (self.transfer or 0) + (0 if self.automatic else self.reserve)
        return required > free


def estimate_space(snapshot, transfer, reserve_gib, workers, measurements):
    automatic = reserve_gib == "auto"
    if automatic:
        per_worker = measurements.get("write_bytes_per_worker") or DEFAULT_WORKER_BYTES
        reserve = per_worker * max(1, workers)
    else:
        reserve = round(reserve_gib * GIB)

    image = transfer
    if transfer:
        previous = measurements.get("disk_bytes")
        if previous:
            image = max(transfer, previous)
        elif snapshot and snapshot["store"] == "/var/lib/containerd":
            # The containerd store retains both compressed and extracted layers.
            # Until measured, budget one additional transfer size for extraction.
            image = 2 * transfer

    return Space(transfer, image, reserve, automatic)


def used_bytes(before, after):
    if not before or not after or before["device"] != after["device"]:
        return None

    return max(0, before["free_bytes"] - after["free_bytes"])


@contextmanager
def track_storage(metadata, *, pulling=False):
    storage = metadata.get("storage", {})
    before = storage.get("after_cleanup", storage.get("before"))
    start = before
    if not pulling:
        start = storage.get("ready") or storage.get("after_pull", before)

    if not before or not start or before["device"] != start["device"]:
        yield
        return

    path = Path(start["store"])
    minimum = start["free_bytes"]
    stop = Event()

    def sample():
        nonlocal minimum

        try:
            if path.stat().st_dev == start["device"]:
                minimum = min(minimum, shutil.disk_usage(path).free)
        except OSError:
            return

    def monitor():
        while not stop.wait(1):
            sample()

    thread = Thread(target=monitor, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join()
        sample()

        after = storage.get("after_pull")
        if pulling and after and after["device"] == before["device"]:
            minimum = min(minimum, after["free_bytes"])

        peak = before["free_bytes"] - minimum
        metadata["peak_bytes"] = max(metadata.get("peak_bytes") or 0, peak)
        if not pulling:
            workers = max(1, metadata.get("workers", 1))
            writes = start["free_bytes"] - minimum
            metadata["write_bytes_per_worker"] = ceil(writes / workers)
