import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from bin.history import apply_measurements, read_history, timings
from bin.report import Result, TestResult


class HistoryTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(root) / "timings.json"
        self.previous = {
            "version": 1,
            "scripts": {"m/c/private/solve": 12},
            "images": {
                "img": {
                    "digest": "sha256:first",
                    "disk_bytes": 2048,
                    "write_bytes_per_worker": 100,
                    "pull_seconds": 30,
                }
            },
        }

    def test_disabled_missing_or_corrupt_history(self):
        self.assertFalse(read_history(None))
        self.assertFalse(read_history(self.path))

        for invalid in (
            "{",
            "null",
            "[]",
            '{"version":2}',
            '{"version":1,"scripts":[],"images":{}}',
            '{"version":1,"scripts":{"test":-1},"images":{}}',
            '{"version":1,"scripts":{},"images":{"img":{"disk_bytes":"unknown"}}}',
            '{"version":1,"scripts":{},"images":{"img":{"pull_seconds":NaN}}}',
        ):
            with self.subTest(invalid=invalid), redirect_stdout(io.StringIO()):
                self.path.write_text(invalid)
                self.assertEqual(read_history(self.path), {})

    def test_same_digest_reuses_disk_measurements_only(self):
        self.path.write_text(json.dumps(self.previous))
        data = read_history(self.path)
        images = {"img": {"digest": "sha256:first", "estimate_bytes": 400}}

        apply_measurements(data, images)

        self.assertEqual(images["img"]["disk_bytes"], 2048)
        self.assertEqual(images["img"]["write_bytes_per_worker"], 100)
        self.assertEqual(images["img"]["estimate_bytes"], 400)
        self.assertNotIn("pull_seconds", images["img"])

    def test_tag_moved_drops_stale_image_measurements(self):
        current = {"img": {"digest": "sha256:second"}}
        apply_measurements(self.previous, current)

        self.assertNotIn("img", self.previous["images"])
        self.assertNotIn("disk_bytes", current["img"])
        self.assertEqual(self.previous["scripts"]["m/c/private/solve"], 12)

    def test_scope_names_retry_smoothing_and_unselected_history(self):
        results = [
            Result(
                "m/c",
                "solved",
                84,
                2,
                (
                    TestResult("test", "checked", 4, 1, "public"),
                    TestResult("test", "checked", 8, 1, "private"),
                    TestResult("solve", "solved", 72, 2),
                ),
            )
        ]
        self.previous["scripts"]["m/other/public/test"] = 2
        data = timings(results, {}, {}, self.previous)

        self.assertEqual(data["scripts"]["m/c/public/test"], 4)
        self.assertEqual(data["scripts"]["m/c/private/test"], 8)
        self.assertEqual(data["scripts"]["m/c/private/solve"], 33)
        self.assertEqual(data["scripts"]["m/other/public/test"], 2)

    def test_cold_pull_median_excludes_runner_local_hits(self):
        batches = {
            str(index): {
                "image": "img",
                "pull_seconds": seconds,
                "pulled": seconds > 0,
                "setup_seconds": 20,
            }
            for index, seconds in enumerate([0, 0, 20, 30, 90])
        }

        data = timings([], batches, {"img": {"digest": "same"}}, {})
        self.assertEqual(data["images"]["img"]["pull_seconds"], 30)
        self.assertEqual(data["images"]["img"]["setup_seconds"], 20)
