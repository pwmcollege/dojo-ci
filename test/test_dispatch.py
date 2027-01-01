import io
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from threading import Barrier, Event
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))

from config import Config
from dispatch import ScriptQueue
from plan import Task, Test
from report import Attempt
from runner import Runner, prepare_images
from scheduler import budget_minutes
from workers import QueueBudget


def challenge(*names):
    scripts = tuple(
        Test(Path(name), name.startswith("solve"), 5, 600, 30) for name in names
    )
    return Task("demo/one", "fixture", False, scripts)


class DispatchTests(unittest.TestCase):
    def test_idle_worker_steals_before_slow_sibling_finishes(self):
        task = challenge("test", "test_b", "test_c", "test_d")
        times = dict(zip((test.identifier for test in task.tests), [1, 2, 3, 10]))
        scripts = {f"{task.key}/{name}": seconds for name, seconds in times.items()}
        queue = ScriptQueue([task], 2, {"scripts": scripts}, shared=True)

        first = queue.take()
        second = queue.take()
        self.assertEqual((first.index, second.index), (3, 2))

        first.attempts.append(Attempt("checked"))
        self.assertIsNone(queue.finish(first))
        stolen = queue.take()

        self.assertEqual(stolen.worker, first.worker)
        self.assertEqual(stolen.index, 1)
        self.assertEqual(queue.challenges[task.key].remaining, 3)

    def test_tight_budget_keeps_scripts_in_planned_order(self):
        task = challenge("test", "solve")
        history = {"scripts": {"demo/one/private/solve": 500}}
        queue = ScriptQueue([task], 8, history, shared=False)
        self.assertEqual(queue.capacity, 1)

        first = queue.take()
        self.assertEqual(first.index, 0)
        self.assertFalse(queue)

        first.attempts.append(Attempt("failed"))
        first.retry = True
        self.assertIsNone(queue.finish(first))
        self.assertIs(queue.take(), first)

        first.retry = False
        first.attempts.append(Attempt("checked"))
        self.assertIsNone(queue.finish(first))
        self.assertEqual(queue.take().index, 1)

    def test_two_waves_fit_with_full_retry_budget(self):
        tasks = [challenge("test", "solve") for _ in range(15)]
        config = Config()
        timeout = budget_minutes(tasks, config, 16)

        budget = QueueBudget.for_job(tasks, config, 16, timeout)
        self.assertTrue(budget.defer_retries)

    def test_throttling_leaves_setup_allowance_intact(self):
        tasks = [challenge("test") for _ in range(16)]
        with patch("workers.monotonic", return_value=0):
            budget = QueueBudget.for_job(tasks, Config(), 16, 63, elapsed=15)

        self.assertEqual(budget.full_speed_at, 30)

    def test_disk_reservation_uses_simultaneous_scripts(self):
        with patch("runner.ensure_image") as ensure:
            prepare_images(
                [challenge("test", "solve", "solve_b")],
                pull_policy="missing",
                disk_cleanup="never",
                disk_reserve_gib="auto",
                workers=8,
            )

        self.assertEqual(ensure.call_args.kwargs["workers"], 3)


class ConcurrentTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("time", "logs", "status"):
            (self.root / name).mkdir()

        self.engine = Mock()
        self.runner = Runner(self.root, self.root, 5, 600, engine=self.engine)
        self.enterContext(redirect_stdout(io.StringIO()))
        self.enterContext(redirect_stderr(io.StringIO()))

    def test_siblings_overlap_but_report_once_in_discovery_order(self):
        barrier = Barrier(3, timeout=5)
        released = Event()
        task = challenge("test", "test_slow", "solve")
        meta = {}

        def launch(dojo, task, test, env, output):
            barrier.wait()

            if test.is_solve:
                released.set()
            else:
                self.assertTrue(released.wait(timeout=5))

            self.engine.discard.assert_not_called()
            Path(env["TIMING_FILE"]).write_text("init 2\nscript 3\n")
            Path(env["VERDICT_FILE"]).write_text(
                "solved" if test.is_solve else "checked"
            )
            return 0

        self.engine.run.side_effect = launch
        results = list(self.runner.run([task], 8, metadata=meta))

        self.assertEqual(meta["workers"], 3)
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0].verdict, "solved")
        self.assertEqual(results[0].solve_seconds, 3)
        self.assertEqual(
            [row.identifier for row in results[0].tests],
            [test.identifier for test in task.tests],
        )
        self.engine.discard.assert_called_once_with(self.root, task.key)

    def test_script_names_cannot_overwrite_another_attempt(self):
        task = challenge("test_a", "test_a.failure", "test_a.init", "test_a%2Einit")

        def launch(dojo, task, test, env, output):
            Path(env["INIT_LOG"]).write_text("init")
            Path(env["VERDICT_FILE"]).write_text("checked")
            output.write(test.path.name)
            return 0

        self.engine.run.side_effect = launch
        (result,) = self.runner.run([task], 4)
        names = [file.read_text() for file in (self.root / "logs").iterdir()]
        self.assertCountEqual(
            names, ["init"] * 4 + [test.path.name for test in task.tests]
        )
        self.assertEqual(result.verdict, "checked")

    def test_infrastructure_error_preserves_successful_sibling(self):
        task = challenge("test", "solve")

        def advance(runner, progress):
            if progress.index == 0:
                raise OSError("fixture")

            success = Attempt("solved", script=1)
            progress.attempts.append(success)
            return success

        with patch.object(Runner, "advance", advance):
            (result,) = self.runner.run([task], 2)

        self.assertEqual(result.verdict, "failed")
        self.assertEqual(result.tests[0].details[0].reason, "infrastructure")
        self.assertEqual(result.tests[1].verdict, "solved")
        self.engine.discard.assert_called_once_with(self.root, task.key)
