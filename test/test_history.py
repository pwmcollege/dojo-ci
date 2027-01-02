import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from bin.history import apply_measurements, read_history, timings, write_timings
from bin.report import Attempt, Result, TestResult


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

    def test_setup_history_separates_jobs_that_unlock(self):
        batches = {
            "1": {"image": "img", "needs_unlock": False, "setup_seconds": 3},
            "2": {"image": "img", "needs_unlock": True, "setup_seconds": 12},
            "3": {"image": "img", "setup_seconds": 30},
        }
        data = timings([], batches, {}, self.previous)
        row = data["images"]["img"]
        self.assertEqual(row["plain_setup_seconds"], 3)
        self.assertEqual(row["unlock_setup_seconds"], 12)

        later = timings([], {"1": batches["1"]}, {}, data)
        self.assertEqual(later["images"]["img"]["unlock_setup_seconds"], 12)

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

    def test_same_digest_reuses_runtime_measurements(self):
        self.previous["images"]["img"].update(worker_hint=6, startup_seconds=8.5)
        self.path.write_text(json.dumps(self.previous))
        data = read_history(self.path)
        images = {"img": {"digest": "sha256:first", "estimate_bytes": 400}}

        apply_measurements(data, images)

        self.assertEqual(images["img"]["disk_bytes"], 2048)
        self.assertEqual(images["img"]["write_bytes_per_worker"], 100)
        self.assertEqual(images["img"]["worker_hint"], 6)
        self.assertEqual(images["img"]["startup_seconds"], 8.5)
        self.assertEqual(images["img"]["estimate_bytes"], 400)
        self.assertNotIn("pull_seconds", images["img"])

    def test_tag_moved_drops_stale_image_measurements(self):
        self.previous["images"]["img"].update(worker_hint=6, startup_seconds=8.5)
        current = {"img": {"digest": "sha256:second"}}
        apply_measurements(self.previous, current)

        self.assertNotIn("img", self.previous["images"])
        self.assertEqual(current["img"], {"digest": "sha256:second"})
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

        profiles = data["profiles"]
        self.assertEqual(profiles["m/c/public/test"]["mean_seconds"], 4)
        self.assertEqual(profiles["m/c/private/test"]["mean_seconds"], 8)
        self.assertEqual(profiles["m/c/private/solve"]["mean_seconds"], 36)
        self.assertEqual(profiles["m/c/private/solve"]["retry_seconds"], 36)
        self.assertNotIn("m/other/public/test", profiles)

    def test_profile_uses_first_attempt_and_all_retry_overhead(self):
        test = TestResult(
            "solve",
            "solved",
            52.75,
            3,
            details=(
                Attempt("failed", 1.5, 1.25, 30, 0.25, "timeout"),
                Attempt("failed", 1.5, 1.25, 10, 0.25, "script"),
                Attempt("solved", 1.5, 1.25, 2, 0.25),
            ),
        )
        results = [Result("m/c", "solved", test.seconds, 3, (test,))]

        write_timings(self.path.parent, results, {}, {"images": {}})
        history = read_history(self.path)

        self.assertEqual(
            history["profiles"]["m/c/private/solve"],
            {
                "mean_seconds": 33,
                "deviation_seconds": 0,
                "retry_rate": 1,
                "retry_seconds": 19.75,
            },
        )
        self.assertEqual(history["scripts"]["m/c/private/solve"], 35.1667)
        self.assertNotIn("details", self.path.read_text())

    def test_variability_and_conditional_retry_cost_roll_forward(self):
        key = "m/c/private/solve"
        fast = TestResult("solve", "solved", 8, 1)
        slow = TestResult(
            "solve",
            "solved",
            32,
            2,
            details=(Attempt("failed", script=16), Attempt("solved", script=15)),
        )
        late_retry = TestResult(
            "solve",
            "solved",
            19,
            2,
            details=(Attempt("failed", script=8), Attempt("solved", script=10)),
        )

        def measure(test, prior):
            result = Result("m/c", test.verdict, test.seconds, test.attempts, (test,))
            return timings([result], {}, {}, prior)

        first = measure(fast, {})
        second = measure(slow, first)
        third = measure(fast, second)
        fourth = measure(late_retry, third)

        self.assertEqual(first["profiles"][key]["retry_rate"], 0)
        self.assertEqual(second["profiles"][key]["mean_seconds"], 12)
        self.assertEqual(second["profiles"][key]["deviation_seconds"], 4)
        self.assertEqual(second["profiles"][key]["retry_rate"], 0.5)
        self.assertEqual(second["profiles"][key]["retry_seconds"], 16)
        self.assertEqual(third["profiles"][key]["deviation_seconds"], 3.464)
        self.assertEqual(third["profiles"][key]["retry_rate"], 0.25)
        self.assertEqual(third["profiles"][key]["retry_seconds"], 16)
        self.assertEqual(fourth["profiles"][key]["retry_rate"], 0.625)
        self.assertEqual(fourth["profiles"][key]["retry_seconds"], 12)

    def test_one_long_retry_eventually_stops_affecting_clean_runs(self):
        retry = TestResult(
            "solve",
            "solved",
            3601,
            2,
            details=(Attempt("failed", script=1), Attempt("solved", script=3600)),
        )
        first = Result("m/c", "solved", 3601, 2, (retry,))
        history = timings([first], {}, {}, {})

        clean = TestResult("solve", "solved", 1, 1)
        for _ in range(30):
            history = timings(
                [Result("m/c", "solved", 1, 1, (clean,))], {}, {}, history
            )

        profile = history["profiles"]["m/c/private/solve"]
        self.assertEqual(profile["mean_seconds"], 1)
        self.assertEqual(profile["retry_rate"], 0)
        self.assertEqual(profile["retry_seconds"], 0)

    def test_unselected_or_missing_scripts_do_not_change_estimates(self):
        check = TestResult("test", "checked", 3.123456, 1, "public")
        history = timings([Result("m/c", "checked", 4, 1, (check,))], {}, {}, {})
        self.assertEqual(history["profiles"]["m/c/public/test"]["mean_seconds"], 3.123)

        missing = TestResult("test", "missing", -1, 0, "public")
        results = [Result("m/c", "missing", tests=(missing,))]

        self.assertEqual(timings(results, {}, {}, history), history)
        self.assertEqual(timings([], {}, {}, history), history)

    def test_bad_or_missing_profiles_leave_legacy_measurements_intact(self):
        self.path.write_text(json.dumps(self.previous))
        self.assertEqual(read_history(self.path), self.previous)

        valid = {
            "mean_seconds": 10,
            "retry_rate": 0.3,
            "retry_seconds": 25,
            "deviation_seconds": 5,
        }
        for bad in (
            None,
            {},
            "invalid",
            {**valid, "retry_rate": 1.1},
            {**valid, "retry_seconds": -1},
            {**valid, "deviation_seconds": float("nan")},
            {**valid, "mean_seconds": True},
        ):
            with self.subTest(bad=bad):
                profiles = {"valid": valid, "invalid": bad}
                self.path.write_text(
                    json.dumps({**self.previous, "profiles": profiles})
                )
                data = read_history(self.path)

                self.assertEqual(data["profiles"], {"valid": valid})
                self.assertEqual(data["scripts"], self.previous["scripts"])
                self.assertEqual(data["images"], self.previous["images"])

    def test_worker_and_startup_estimates_ignore_unmeasured_jobs(self):
        batches = {
            "1": {"image": "img", "worker_hint": 8, "startup_seconds": 2.25},
            "2": {"image": "img", "worker_hint": 4, "startup_seconds": 2.5},
            "3": {"image": "img", "worker_hint": 6, "startup_seconds": 1.5},
            "4": {"image": "img"},
        }

        first = timings([], batches, {"img": {"digest": "same"}}, {})
        second = timings([], {"5": batches["4"]}, {"img": {"digest": "same"}}, first)

        self.assertEqual(first["images"]["img"]["worker_hint"], 6)
        self.assertEqual(first["images"]["img"]["startup_seconds"], 2.25)
        self.assertEqual(second["images"], first["images"])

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
