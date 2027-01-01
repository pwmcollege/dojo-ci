import contextlib
import io
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))

import workers
from config import Config
from plan import Task, Test
from runner import Runner, read_timings
from scheduler import budget_minutes
from workers import QueueBudget, WorkerLimit


def task(name, attempts=1, timeout=3600):
    test = Test(Path("test"), False, attempts, timeout, 30)
    return Task(f"demo/{name}", "example", False, (test,))


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.clock = 0
        self.memory = 0.5
        self.idle = 30

        self.enterContext(patch("workers.monotonic", lambda: self.clock))
        self.enterContext(patch("workers.memory_available", lambda: self.memory))
        self.enterContext(
            patch(
                "workers.cpu_ticks", lambda: (100 * self.clock, self.idle * self.clock)
            )
        )

    def test_steady_throughput_at_saturation_keeps_all_workers(self):
        self.idle = 1
        limit = WorkerLimit(16, {}, {})

        for _ in range(20):
            for _ in range(8):
                limit.observe(0.05)
            self.clock += 1
            self.assertEqual(limit.adjust(), 16)

    def test_contention_reduces_launches_then_recovers(self):
        limit = WorkerLimit(8, {}, {})
        for _ in range(8):
            limit.observe(0.1)
        self.clock = 1
        self.assertEqual(limit.adjust(), 8)

        for _ in range(3):
            limit.observe(0.4)
        self.clock = 2
        self.assertEqual(limit.adjust(), 6)
        self.assertEqual(limit.adjust(), 6)

        self.clock = 3
        self.assertEqual(limit.adjust(), 7)
        self.clock = 4
        self.assertEqual(limit.adjust(), 8)

    def test_disk_and_memory_pressure(self):
        history = {"worker_hint": 7, "write_bytes_per_worker": 10}
        metadata = {"storage": {"ready": {"store": "/tmp"}}}
        disk = SimpleNamespace(free=35)

        with patch("workers.shutil.disk_usage", return_value=disk):
            limit = WorkerLimit(8, history, metadata)
            self.assertEqual(limit.limit, 3)

            disk.free = 1000
            self.clock = 2
            self.assertEqual(limit.adjust(), 4)

            self.clock = 3
            self.assertEqual(limit.adjust(), 5)

            self.memory = 0.05
            self.clock = 4
            self.assertEqual(limit.adjust(), 4)
            self.clock = 5
            self.assertEqual(limit.adjust(), 4)

    def test_hint_is_limited_to_available_slots(self):
        self.assertEqual(WorkerLimit(8, {"worker_hint": 17}, {}).limit, 8)
        self.assertEqual(WorkerLimit(8, {"worker_hint": 6}, {}).limit, 6)

    def test_short_failures_can_yield_when_budget_allows(self):
        tasks = [task("a", 3, 1), task("b", 1, 1)]
        budget = QueueBudget.for_job(tasks, Config(), 1, 60)
        self.assertTrue(budget.defer_retries)

    def test_long_retry_chain_keeps_its_worker(self):
        tasks = [task("a", 3), task("b"), task("c"), task("d")]
        timeout = budget_minutes(tasks, Config(), 2)
        self.assertEqual(timeout, 192)

        budget = QueueBudget.for_job(tasks, Config(), 2, timeout)
        self.assertFalse(budget.defer_retries)
        self.assertLessEqual(budget.full_speed_at, timeout * 60 - 3 * 3630)

    def test_throttling_cannot_consume_reserved_job_time(self):
        tasks = [task(str(i)) for i in range(8)]
        budget = QueueBudget.for_job(tasks, Config(), 8, 71, elapsed=600)
        self.assertLessEqual(budget.full_speed_at, 30)

        budget = QueueBudget.for_job(tasks, Config(), 8, 71, elapsed=800)
        self.assertEqual(budget.full_speed_at, 0)

    def test_explicit_zero_has_no_local_deadline(self):
        budget = QueueBudget.for_job([task("a")], Config(), 1, 0)
        self.assertEqual(budget, QueueBudget())


class QueueTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("time", "logs", "status"):
            (self.directory / name).mkdir()

        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.runner = Runner(self.directory, self.directory, 3, 600)

    def test_bad_timing_preserves_other_phases(self):
        path = self.directory / "stages"
        path.write_text("init bad\nscript 1.25\ncleanup nan\n")

        with contextlib.redirect_stderr(io.StringIO()):
            timing = read_timings(path, "checked", 3)

        self.assertIsNone(timing.init)
        self.assertIsNone(timing.cleanup)
        self.assertEqual(timing.script, 1.25)
        self.assertEqual(timing.setup, 1.75)

    def test_retry_queue_and_measured_time_exclude_waiting(self):
        calls = []
        clock = 0

        def launch(runner, task, test, env, output):
            nonlocal clock
            calls.append(task.key[-1])
            clock += 5 if task.key == "demo/a" else 40
            if len(calls) == 1:
                Path(env["FAILURE_FILE"]).write_text("init-timeout")
                return 124

            Path(env["VERDICT_FILE"]).write_text("checked")
            return 0

        for allow, expected in [(True, "aba"), (False, "aab")]:
            calls.clear()
            with (
                patch("runner.monotonic", lambda: clock),
                patch.object(Runner, "launch", launch),
            ):
                items = self.runner.run(
                    [task("a", 2), task("b")],
                    1,
                    budget=QueueBudget(defer_retries=allow),
                )
                results = {item.key: item for item in items}

            self.assertEqual("".join(calls), expected)
            test = results["demo/a"].tests[0]
            self.assertTrue(test.flaky)
            self.assertEqual(test.seconds, 10)
            self.assertEqual(test.details[0].reason, "init-timeout")
            self.assertEqual(test.details[1].reason, "")

    def test_manual_workers_bypass_pressure_sampling(self):
        def launch(runner, task, test, env, output):
            Path(env["VERDICT_FILE"]).write_text("checked")
            return 0

        with (
            patch.object(Runner, "launch", launch),
            patch("runner.WorkerLimit") as limit,
        ):
            results = list(self.runner.run([task("a"), task("b")], 2))
            self.assertEqual(len(results), 2)
            limit.assert_not_called()


class ResourceTests(unittest.TestCase):
    def test_sample_proc(self):
        with patch(
            "workers.Path.open",
            return_value=io.StringIO("cpu 11 22 33 44 55 66 77 88 99\n"),
        ):
            self.assertEqual(workers.cpu_ticks(), (396, 99))

        mem = "MemTotal: 200 kB\nMemFree: 40 kB\nMemAvailable: 100 kB\n"
        with patch("workers.Path.open", return_value=io.StringIO(mem)):
            self.assertEqual(workers.memory_available(), 0.5)

    def test_unknown_metrics(self):
        with patch("workers.Path.open", side_effect=OSError):
            self.assertIsNone(workers.cpu_ticks())
            self.assertIsNone(workers.memory_available())

        with patch("workers.shutil.disk_usage", side_effect=OSError):
            self.assertIsNone(workers.disk_capacity("/missing", 3000))
