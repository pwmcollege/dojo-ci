import tarfile
from collections import OrderedDict
from concurrent.futures import Future
from io import BytesIO
from pathlib import Path
from threading import Lock

CACHE_BYTES = 128 * 1024 * 1024


def write_archive(output, directory, root, *, prefix=""):
    directory = Path(directory).resolve()
    root = Path(root).resolve()

    if not directory.is_dir():
        raise NotADirectoryError(f"not a directory: {directory}")

    mode = "w" if output.seekable() else "w|"

    with tarfile.open(fileobj=output, mode=mode) as archive:
        if prefix:
            folder = tarfile.TarInfo(prefix)
            folder.type = tarfile.DIRTYPE
            folder.mode = 0o755
            folder.mtime = int(directory.stat().st_mtime)
            archive.addfile(folder)

        for path in sorted(directory.rglob("*")):
            name = path.relative_to(directory).as_posix()
            if prefix:
                name = f"{prefix}/{name}"

            if path.is_symlink():
                target = path.resolve()
                if not target.is_relative_to(root):
                    raise OSError(f"symlink escapes the dojo root: {path} -> {target}")

                archive.add(target, arcname=name)
            else:
                archive.add(path, arcname=name, recursive=False)


def build_archive(dojo, key, prefix):
    output = BytesIO()
    write_archive(output, dojo / key, dojo, prefix=prefix)
    return output.getvalue()


class Archives:
    def __init__(self, enabled):
        self.enabled = enabled
        self._lock = Lock()
        self._pending = {}
        self._cached = OrderedDict()
        self._size = 0

    def get(self, dojo, key, *, prefix=""):
        source = (Path(dojo).absolute(), key, prefix.strip("/"))

        if not self.enabled:
            return build_archive(*source)

        with self._lock:
            if source in self._cached:
                self._cached.move_to_end(source)
                return self._cached[source]

            future = self._pending.get(source)
            first = future is None
            if first:
                future = Future()
                self._pending[source] = future

        # Wait outside the lock so other challenges can build in parallel.
        if not first:
            return future.result()

        payload = None
        try:
            payload = build_archive(*source)
        except BaseException as error:
            future.set_exception(error)
            raise
        else:
            future.set_result(payload)
            return payload
        finally:
            with self._lock:
                if self._pending.get(source) is future:
                    del self._pending[source]
                    if payload is not None:
                        self._remember(source, payload)

    def _remember(self, source, payload):
        if len(payload) > CACHE_BYTES:
            return

        while self._size + len(payload) > CACHE_BYTES:
            _, oldest = self._cached.popitem(last=False)
            self._size -= len(oldest)

        self._cached[source] = payload
        self._size += len(payload)

    def discard(self, dojo, key):
        challenge = (Path(dojo).absolute(), key)

        with self._lock:
            for source in list(self._cached):
                if source[:2] == challenge:
                    self._size -= len(self._cached.pop(source))

            for source in list(self._pending):
                if source[:2] == challenge:
                    del self._pending[source]

    def close(self):
        with self._lock:
            self._pending.clear()
            self._cached.clear()
            self._size = 0
