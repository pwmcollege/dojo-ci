import subprocess
import sys
import tarfile
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from threading import Barrier, Event
from unittest.mock import patch

from bin import archive

CLI = Path(__file__).resolve().parents[1] / "bin" / "challenge-tar.py"


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.dojo = Path(temp.name).resolve() / "dojo"
        self.key = "sample/first"
        self.directory = self.dojo / self.key
        self.directory.mkdir(parents=True)

        self.archives = archive.Archives(enabled=True)
        self.addCleanup(self.archives.close)

    def command(self):
        return subprocess.run(
            [sys.executable, CLI, self.directory, self.dojo],
            capture_output=True,
            check=False,
        )

    def test_memory_and_streaming_archives_match(self):
        plain = self.directory / "plain"
        plain.write_bytes(b"\x00\xff" * 18000)
        plain.chmod(0o751)

        nested = self.directory / "nested"
        nested.mkdir()
        (nested / "file").write_text("sample")
        self.directory.joinpath(".metadata").touch()

        long_name = "a" * 120
        (self.directory / long_name).write_text("PAX header")

        shared = self.dojo / "shared"
        shared.mkdir()
        (shared / "tool").write_text("tool")
        (self.directory / "linked").symlink_to("../../shared/tool")
        (self.directory / "tools").symlink_to("../../shared")

        payload = self.archives.get(self.dojo, self.key)
        cli = self.command()

        self.assertEqual(cli.returncode, 0, cli.stderr)
        self.assertEqual(cli.stdout, payload)

        with tarfile.open(fileobj=BytesIO(payload)) as tar:
            self.assertEqual(
                tar.getnames(),
                [
                    ".metadata",
                    long_name,
                    "linked",
                    "nested",
                    "nested/file",
                    "plain",
                    "tools",
                    "tools/tool",
                ],
            )
            self.assertEqual(tar.getmember("plain").mode, 0o751)
            self.assertEqual(tar.extractfile("plain").read(), plain.read_bytes())
            self.assertTrue(tar.getmember("linked").isfile())
            self.assertEqual(tar.extractfile("linked").read(), b"tool")
            self.assertTrue(tar.getmember("tools").isdir())
            self.assertEqual(tar.extractfile("tools/tool").read(), b"tool")

    def test_container_root_and_cli_have_distinct_layouts(self):
        (self.directory / "data").write_text("sample")
        flat = self.archives.get(self.dojo, self.key)
        rooted = self.archives.get(self.dojo, self.key, prefix="challenge")

        self.assertIs(
            self.archives.get(self.dojo, self.key, prefix="challenge/"), rooted
        )

        with tarfile.open(fileobj=BytesIO(flat)) as tar:
            self.assertEqual(tar.getnames(), ["data"])

        with tarfile.open(fileobj=BytesIO(rooted)) as tar:
            self.assertEqual(tar.getnames(), ["challenge", "challenge/data"])
            root = tar.getmember("challenge")
            self.assertTrue(root.isdir())
            self.assertEqual((root.uid, root.gid, root.mode), (0, 0, 0o755))
            self.assertEqual(tar.extractfile("challenge/data").read(), b"sample")

        self.archives.discard(self.dojo, self.key)
        self.assertEqual(self.archives._size, 0)

    def test_empty_challenge_still_has_a_container_directory(self):
        payload = self.archives.get(self.dojo, self.key, prefix="challenge")
        with tarfile.open(fileobj=BytesIO(payload)) as tar:
            self.assertEqual(tar.getnames(), ["challenge"])

    def test_archive_failure_does_not_poison_a_retry(self):
        link = self.directory / "link"
        link.symlink_to(self.dojo.parent / "outside")
        with self.assertRaisesRegex(OSError, "symlink escapes the dojo root"):
            self.archives.get(self.dojo, self.key)

        cli = self.command()
        self.assertNotEqual(cli.returncode, 0)
        self.assertIn(b"symlink escapes the dojo root", cli.stderr)

        link.unlink()
        link.write_text("regular file")
        self.assertTrue(self.archives.get(self.dojo, self.key))

    def test_missing_challenge(self):
        self.directory.rmdir()
        with self.assertRaisesRegex(NotADirectoryError, "not a directory"):
            self.archives.get(self.dojo, self.key)

        cli = self.command()
        self.assertNotEqual(cli.returncode, 0)
        self.assertIn(b"not a directory", cli.stderr)

    def test_cache_lifetime_and_disabled_mode(self):
        source = self.directory / "data"
        source.write_text("first")

        uncached = archive.Archives(enabled=False)
        before = uncached.get(self.dojo, self.key)
        cached = self.archives.get(self.dojo, self.key)
        self.assertEqual(cached, before)

        source.write_text("second")
        after = uncached.get(self.dojo, self.key)
        self.assertNotEqual(after, before)
        self.assertIs(self.archives.get(str(self.dojo), self.key), cached)

        self.archives.discard(self.dojo, self.key)
        self.assertEqual(self.archives.get(self.dojo, self.key), after)

    def test_same_key_in_different_dojos(self):
        other = self.dojo.parent / "other"
        (other / self.key).mkdir(parents=True)
        (other / self.key / "file").touch()

        one = self.archives.get(self.dojo, self.key)
        two = self.archives.get(other, self.key)
        self.assertNotEqual(one, two)

        self.archives.discard(self.dojo, self.key)
        self.assertIs(self.archives.get(other, self.key), two)

    def test_parallel_jobs_share_only_identical_builds(self):
        both_started = Barrier(2)

        def build(dojo, key, prefix):
            both_started.wait(timeout=5)
            return key.encode()

        keys = [self.key, "demo/other"] * 32
        with (
            patch.object(archive, "build_archive", side_effect=build) as builder,
            ThreadPoolExecutor(max_workers=8) as pool,
        ):
            jobs = [pool.submit(self.archives.get, self.dojo, key) for key in keys]
            results = [job.result(timeout=10) for job in jobs]

        self.assertEqual(builder.call_count, 2)
        for index, key in enumerate(keys):
            self.assertEqual(results[index], key.encode())
            self.assertIs(results[index], results[index % 2])

    def test_discard_during_build_does_not_restore_stale_data(self):
        started = Event()
        finish = Event()

        def build(dojo, key, prefix):
            started.set()
            self.assertTrue(finish.wait(timeout=5))
            return b"old"

        with (
            patch.object(archive, "build_archive", side_effect=build),
            ThreadPoolExecutor(max_workers=1) as pool,
        ):
            previous = pool.submit(self.archives.get, self.dojo, self.key)
            self.assertTrue(started.wait(timeout=5))
            self.archives.discard(self.dojo, self.key)
            finish.set()
            self.assertEqual(previous.result(timeout=5), b"old")

        self.assertNotEqual(self.archives.get(self.dojo, self.key), b"old")

    @patch.object(archive, "CACHE_BYTES", 2 * tarfile.RECORDSIZE)
    def test_evicts_oldest_payload_by_bytes(self):
        for key in ("demo/two", "demo/three", "demo/large"):
            (self.dojo / key).mkdir(parents=True)
        (self.dojo / "demo/large/file").write_bytes(b"x" * archive.CACHE_BYTES)

        one = self.archives.get(self.dojo, self.key)
        two = self.archives.get(self.dojo, "demo/two")
        self.assertIs(self.archives.get(self.dojo, self.key), one)

        self.archives.get(self.dojo, "demo/three")
        self.assertIs(self.archives.get(self.dojo, self.key), one)
        self.assertIsNot(self.archives.get(self.dojo, "demo/two"), two)

        large = self.archives.get(self.dojo, "demo/large")
        self.assertGreater(len(large), archive.CACHE_BYTES)
        self.assertIsNot(self.archives.get(self.dojo, "demo/large"), large)
        self.assertEqual(self.archives._size, archive.CACHE_BYTES)

    @patch.object(archive, "CACHE_BYTES", 64 * 1024)
    def test_many_challenges_do_not_accumulate_in_memory(self):
        def build(dojo, key, prefix):
            return key.encode() * 1000

        with patch.object(archive, "build_archive", build):
            for index in range(2000):
                self.archives.get(self.dojo, f"demo/{index}")

        retained = sum(map(len, self.archives._cached.values()))
        self.assertGreater(retained, 0)
        self.assertLessEqual(retained, archive.CACHE_BYTES)
        self.assertEqual(self.archives._size, retained)
        self.assertFalse(self.archives._pending)

        self.archives.close()
        self.assertEqual(self.archives._size, 0)
        self.assertFalse(self.archives._cached)
