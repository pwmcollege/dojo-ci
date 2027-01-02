import random
import unittest
from collections import Counter
from pathlib import Path

from bin.config import Config, parse_config
from bin.forecast import Forecast
from bin.plan import Task
from bin.plan import Test as Script
from bin.scheduler import allocate, budget_minutes


def challenge(index, public, private, *, privileged=False, image="base"):
    checks = [Script(Path(f"test_{i}"), private=False) for i in range(public)]
    solves = [
        Script(Path(f"solve_{i}"), private=True, needs_unlock=True)
        for i in range(private)
    ]
    return Task(f"module/c{index}", image, privileged, tuple(checks + solves))


def identifiers(tasks):
    return Counter(
        (task.key, script.identifier) for task in tasks for script in task.tests
    )


def unlock_count(jobs):
    return sum(any(task.needs_unlock for task in job) for job in jobs)


class PackingTests(unittest.TestCase):
    def plan(self, tasks, *, workers=16, config=None, **kwargs):
        config = config or Config()
        jobs = allocate(tasks, workers=workers, config=config, **kwargs)
        self.assertEqual(
            jobs, allocate(reversed(tasks), workers=workers, config=config, **kwargs)
        )
        self.assertLessEqual(len(jobs), 256)
        self.assertEqual(
            identifiers(tasks), identifiers(t for job in jobs for t in job)
        )
        for job in jobs:
            self.assertEqual(len(job), len({task.key for task in job}))
            self.assertEqual(len({task.image for task in job}), 1)
            self.assertLessEqual(budget_minutes(job, config, workers), 360)
        return jobs

    def test_long_budgets_fill_slots_across_script_positions(self):
        tasks = [challenge(i, 4 if i < 43 else 3, 1) for i in range(45)]
        tasks.extend(
            challenge(i, 5 if i < 69 else 4, int(i != 96), privileged=True)
            for i in range(45, 97)
        )
        config = parse_config("runtime: {test-timeout: 3600}")
        for workers, count, unlocks in ((16, 32, 7), (8, 64, 13)):
            with self.subTest(workers=workers):
                jobs = self.plan(tasks, config=config, workers=workers)
                self.assertEqual(len(jobs), count)
                self.assertEqual(unlock_count(jobs), unlocks)
                for job in jobs:
                    self.assertEqual(len({task.privileged for task in job}), 1)

    def test_small_mixed_push_keeps_one_runner(self):
        tasks = [challenge(1, 1, 1)]
        self.assertEqual(self.plan(tasks), [tasks])

    def test_manual_sizing_keeps_mixed_challenges_intact(self):
        tasks = [challenge(i, 2, 1) for i in range(12)]
        for setting in ("mode: classic", "target-jobs: 3", "challenges-per-job: 4"):
            config = parse_config(f"scheduler: {{{setting}}}")
            jobs = self.plan(tasks, config=config)
            self.assertCountEqual([t for job in jobs for t in job], tasks)

    def test_unlock_is_charged_once_per_job(self):
        plain = challenge(1, 1, 0)
        encrypted = [challenge(i, 0, 1) for i in (2, 3)]
        budgets = {task: 120 for task in [plain, *encrypted]}
        history = {
            "images": {
                "base": {
                    "pull_seconds": 15,
                    "setup_seconds": 25,
                    "plain_setup_seconds": 5,
                    "unlock_setup_seconds": 20,
                }
            }
        }
        model = Forecast(4, budgets, history, {}, config=Config())
        self.assertEqual(model.job([plain]).seconds, 32)
        self.assertEqual(model.job(encrypted).seconds, 47)
        self.assertEqual(model.job([plain, *encrypted]).seconds, 47)

    def test_slow_public_script_can_launch_before_encrypted_work(self):
        tasks = [challenge(1, 1, 0), challenge(2, 0, 1)]
        history = {
            "scripts": {"module/c1/public/test_0": 150, "module/c2/private/solve_0": 2}
        }
        config = parse_config("runtime: {test-timeout: 3600}")
        jobs = self.plan(tasks, workers=1, history=history, config=config)
        self.assertEqual(jobs[0], [tasks[0]])

    def test_matrix_pressure_respects_isolation(self):
        tasks = [challenge(i, 1, 1, image=f"image-{i}") for i in range(256)]
        jobs = self.plan(tasks, isolate={tasks[0].key})
        self.assertEqual(len(jobs), 256)
        self.assertTrue(all(len(job) == 1 for job in jobs))

    def test_mixed_retry_budgets_across_images(self):
        rng = random.Random(160)
        for _ in range(40):
            timeout = rng.choice([0, 600, 1200, 3600])
            workers = rng.choice([1, 2, 4, 8])
            config = parse_config(f"runtime: {{solve-timeout: {timeout}}}")
            tasks = [
                challenge(
                    i,
                    rng.randint(1, 5),
                    rng.randint(0, 2),
                    image=rng.choice(["a", "b"]),
                    privileged=bool(i % 5),
                )
                for i in range(rng.randint(2, 20))
            ]
            history = {
                "scripts": {
                    f"{key}/{script}": rng.random() * 100
                    for key, script in identifiers(tasks)
                }
            }
            jobs = self.plan(
                tasks,
                workers=workers,
                config=config,
                history=history,
                isolate={tasks[0].key},
            )
            for job in jobs:
                if any(task.key == tasks[0].key for task in job):
                    self.assertEqual(len(job), 1)
                if timeout == 0:
                    self.assertEqual(len({s.private for t in job for s in t.tests}), 1)
