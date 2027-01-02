import os
import subprocess
import sys
import time

STARTUP_GRACE = 2.0
POLL_INTERVAL = 0.025
TCP_LISTEN = b"0A"


def children():
    # The container's PID 1 adopts background processes when .init exits.
    try:
        with open("/proc/1/task/1/children") as stream:
            return set(stream.read().split())
    except OSError:
        return set()


def running(pid):
    try:
        with open(f"/proc/{pid}/stat", "rb") as stream:
            state = stream.read().rpartition(b") ")[2][:1]
            return state not in (b"", b"Z", b"X")
    except OSError:
        return False


def listeners():
    """Read listening socket inodes without consuming a service's first connection."""
    sockets = set()
    for table in ("/proc/self/net/tcp", "/proc/self/net/tcp6"):
        try:
            with open(table, "rb") as stream:
                for line in stream:
                    fields = line.split()
                    if len(fields) >= 10 and fields[3] == TCP_LISTEN:
                        sockets.add(fields[9])
        except OSError:
            continue

    return sockets


def wait_for_service(previous_children, previous_listeners, deadline):
    while time.monotonic() < deadline:
        if not any(running(pid) for pid in children() - previous_children):
            return

        if listeners() - previous_listeners:
            return

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return

        time.sleep(min(POLL_INTERVAL, remaining))


def copy_log(log, size):
    offset = 0
    while offset < size:
        chunk = os.pread(log.fileno(), min(size - offset, 65536), offset)
        if not chunk:
            break

        sys.stdout.buffer.write(chunk)
        offset += len(chunk)


def initialize(command, limit):
    import tempfile

    previous_children = children()
    previous_listeners = listeners()

    # A service can inherit the log and keep writing after .init exits.
    with tempfile.TemporaryFile() as log:
        start = time.monotonic()
        status = subprocess.call(command, stdout=log, stderr=subprocess.STDOUT)
        size = os.fstat(log.fileno()).st_size

        if status == 0:
            deadline = time.monotonic() + STARTUP_GRACE
            if limit:
                deadline = min(deadline, start + limit)

            wait_for_service(previous_children, previous_listeners, deadline)

        elapsed = time.monotonic() - start
        copy_log(log, size)

    return status, elapsed


def main():
    phase, limit, *command = sys.argv[1:]
    if phase == "init":
        status, elapsed = initialize(command, int(limit))
    else:
        start = time.monotonic()
        status = subprocess.call(command, stderr=subprocess.STDOUT)
        elapsed = time.monotonic() - start

    print(phase, elapsed, file=sys.stderr)
    return status


if __name__ == "__main__":
    sys.exit(main())
