import io
import random
import unittest
from collections import Counter
from contextlib import redirect_stdout
from itertools import product
from pathlib import Path

from bin.config import Config, parse_config
from bin.plan import Task
from bin.plan import Test as Script
from bin.scheduler import allocate, budget_minutes, schedule


def challenge(key, *names, image="base"):
    tests = tuple(
        Script(Path(name), private=name.startswith("solve"))
        for name in names or ("test",)
    )
    return Task(f"demo/{key}", image, False, tests)


def identifiers(tasks):
    return Counter(
        (task.key, script.identifier) for task in tasks for script in task.tests
    )


class AllocationTests(unittest.TestCase):
    def plan(self, tasks, config=None, workers=16, **options):
        config = config or Config()
        jobs = allocate(tasks, config=config, workers=workers, **options)

        self.assertEqual(
            jobs, allocate(reversed(tasks), config=config, workers=workers, **options)
        )
        self.assertLessEqual(len(jobs), 256)

        assigned = [task for job in jobs for task in job]
        self.assertEqual(identifiers(assigned), identifiers(tasks))

        for job in jobs:
            self.assertEqual(len({task.image for task in job}), 1)
            self.assertEqual(len(job), len({task.key for task in job}))

            if options.get("hosted", True):
                self.assertLessEqual(budget_minutes(job, config, workers), 360)

        return jobs

    def test_single_image_protected_first_wave(self):
        history = {"images": {"base": {"setup_seconds": 30, "pull_seconds": 60}}}
        images = {"base": {"estimate_bytes": 6 * 1024**3}}

        for scripts, expected, elapsed, download in (
            (("test",), 8, 150, 48),
            (("test", "solve"), 14, 324, 84),
        ):
            with self.subTest(scripts=scripts):
                tasks = [challenge(i, *scripts) for i in range(640)]
                log = io.StringIO()

                with redirect_stdout(log):
                    jobs = self.plan(
                        tasks, history=history, images=images, explain=True
                    )

                self.assertEqual(len(jobs), expected)
                self.assertIn(f"Estimated {elapsed}.0s", log.getvalue())
                self.assertIn(f"Known downloads {download}.00 GiB", log.getvalue())

    def test_small_push_expands_only_if_workers_can_help(self):
        tasks = [challenge(i) for i in range(80)]
        self.assertEqual(self.plan([]), [])
        self.assertEqual(len(self.plan(tasks[:12])), 1)
        self.assertEqual(len(self.plan(tasks)), 5)

        config = parse_config("scheduler: {max-parallel: 2}")
        self.assertEqual(len(self.plan(tasks, config)), 2)

    def test_manual_and_classic_sizing(self):
        tasks = [challenge(i) for i in range(120)]

        for settings, options in (
            ("mode: classic", {}),
            ("target-jobs: 20", {"target_jobs": 20}),
            ("challenges-per-job: 15", {"challenges_per_job": 15}),
        ):
            with self.subTest(settings=settings):
                config = parse_config(f"scheduler: {{{settings}}}")
                self.assertEqual(self.plan(tasks, config), schedule(tasks, **options))

    def test_image_count_and_explicit_isolation_can_exceed_parallelism(self):
        tasks = [challenge(i, image=f"image:{i}") for i in range(20)]
        tasks += [challenge("other", image="image:0")]

        config = parse_config(
            """
            scheduler: {max-parallel: 4}
            modules:
              demo:
                challenges:
                  other: {isolate: true}
            """
        )
        self.assertEqual(len(self.plan(tasks, config)), 21)

    def test_hour_long_solve_keeps_all_five_attempts(self):
        config = parse_config("runtime: {solve-timeout: 3600}")
        for names, expected in (
            (("solve",), [313]),
            (("test", "solve"), [63, 313]),
            (("solve", "solve_b"), [313, 313]),
        ):
            with self.subTest(names=names):
                jobs = self.plan([challenge("one", *names)], config)
                actual = [budget_minutes(job, config, 16) for job in jobs]
                self.assertCountEqual(actual, expected)

    def test_per_script_override_and_shorter_sibling(self):
        config = parse_config(
            """
            modules:
              demo:
                challenges:
                  one:
                    solves:
                      solve_b:
                        attempts: 2
                        timeout: 5400
            """
        )
        tasks = [challenge("one", "test", "solve_a", "solve_b")]

        jobs = self.plan(tasks, config)
        self.assertEqual(len(jobs), 1)
        self.assertEqual(budget_minutes(jobs[0], config, 16), 296)

    def test_unlimited_scripts_separated_from_other_work(self):
        config = parse_config("runtime: {solve-timeout: 0}")
        tasks = [
            challenge("one", "solve", "solve_b"),
            challenge("two"),
            challenge("three", "test", "solve_c"),
        ]
        jobs = self.plan(tasks, config)
        self.assertTrue(any(budget_minutes(job, config, 16) == 0 for job in jobs))

        for job in jobs:
            solved = {script.is_solve for task in job for script in task.tests}
            self.assertEqual(len(solved), 1)

    def test_unlimited_script_keeps_bounded_siblings_together(self):
        config = parse_config(
            """
            modules:
              demo:
                challenges:
                  one:
                    solves:
                      solve_a: {timeout: 0}
                  two:
                    solve-timeout: 0
            """
        )
        jobs = self.plan(
            [challenge("one", "test", "solve_a", "solve_b"), challenge("two", "solve")],
            config,
        )

        self.assertEqual(len(jobs), 2)
        self.assertCountEqual(
            [budget_minutes(job, config, 16) for job in jobs], [115, 0]
        )

    def test_zero_does_not_restore_a_default_timeout(self):
        tasks = [challenge(i) for i in range(8)]
        for field in ("timeout-minutes", "init-timeout", "test-timeout"):
            with self.subTest(field=field):
                config = parse_config(f"runtime: {{{field}: 0}}")
                for job in self.plan(tasks, config):
                    self.assertEqual(budget_minutes(job, config, 16), 0)

    def test_fixed_timeout_emits_warning_without_changing_attempts(self):
        config = parse_config("runtime: {timeout-minutes: 25}")
        output = io.StringIO()

        with redirect_stdout(output):
            self.assertEqual(budget_minutes([challenge(1)], config, 1), 25)

        self.assertIn("Estimated budget 63m", output.getvalue())

    def test_indivisible_budget_is_diagnosed_on_hosted_runner(self):
        config = parse_config("runtime: {solve-timeout: 5400}")
        tasks = [challenge("one", "solve")]

        with self.assertRaisesRegex(
            ValueError, r"demo/one/private/solve.*360m.*maximum 3 full attempts"
        ):
            self.plan(tasks, config)

        self.assertEqual(self.plan(tasks, config, hosted=False), [tasks])
        self.assertEqual(budget_minutes(tasks, config, 1, hosted=False), 463)

    def test_exact_boundary_uses_ceil_and_accounts_for_init(self):
        config = parse_config("runtime: {solve-timeout: 4170}")
        self.assertEqual(budget_minutes([challenge(1, "solve")], config, 1), 360)

        config = parse_config("runtime: {solve-timeout: 4171}")
        with self.assertRaisesRegex(ValueError, "361m"):
            self.plan([challenge(1, "solve")], config)

    def test_worker_budget_and_manual_sizing(self):
        config = parse_config("scheduler: {target-jobs: 1}")
        jobs = self.plan([challenge(i) for i in range(32)], config, workers=1)
        self.assertEqual([len(job) for job in jobs], [6, 6, 6, 6, 6, 2])

    def test_matrix_capacity_and_independent_scripts(self):
        config = parse_config("runtime: {solve-timeout: 3600}")
        tasks = [challenge(i, "solve", "solve_b") for i in range(128)]
        self.assertEqual(len(self.plan(tasks, config, workers=1)), 256)

        with self.assertRaisesRegex(ValueError, "256-job"):
            self.plan([*tasks, challenge("extra", "solve")], config, workers=1)

    def test_skewed_durations_cannot_displace_a_feasible_retry_budget(self):
        tasks = [challenge(i) for i in range(256 * 6)]
        history = {"scripts": {"demo/8/public/test": 500}}

        jobs = self.plan(tasks, workers=1, history=history)

        self.assertEqual(len(jobs), 256)
        self.assertTrue(all(len(job) == 6 for job in jobs))
        self.assertEqual(jobs[0][0].key, "demo/8")

    def test_skewed_history_starts_expensive_scripts_first(self):
        tasks = [challenge(i) for i in range(20)]
        history = {"scripts": {"demo/9/public/test": 500, "demo/8/public/test": 450}}
        jobs = self.plan(tasks, workers=2, history=history)
        self.assertEqual(jobs[0][0].key, "demo/9")
        self.assertEqual(jobs[1][0].key, "demo/8")

    def test_many_images_use_bounded_search(self):
        tasks = [
            challenge(f"{i}-{j}", image=f"image:{i}")
            for i in range(10)
            for j in range(24)
        ]

        jobs = self.plan(tasks, workers=2)
        self.assertGreaterEqual(len(jobs), 20)


def queue_time(durations, parallel):
    loads = [0] * parallel

    for duration in durations:
        first = loads.index(min(loads))
        loads[first] += duration

    return max(loads)


def score(counts, groups, parallel):
    seconds = []
    traffic = 0

    for jobs, (tasks, startup, per_test, size) in zip(counts, groups, strict=True):
        each, extra = divmod(tasks, jobs)
        for job in range(jobs):
            seconds.append(startup + (each + (job < extra)) * per_test)

        traffic += jobs * size

    seconds.sort()
    elapsed = max(
        queue_time(seconds, parallel), queue_time(reversed(seconds), parallel)
    )
    return sum(seconds), traffic, len(seconds), elapsed


def oracle(groups, parallel):
    counts = [range(1, group[0] + 1) for group in groups]
    feasible = [score(choice, groups, parallel) for choice in product(*counts)]
    fastest = min(item[-1] for item in feasible)
    bound = min(fastest * 1.03, feasible[0][-1])

    return min(item for item in feasible if item[-1] <= bound)


class MixedImageTests(unittest.TestCase):
    def test_small_allocations_match_exhaustive_queue_simulation(self):
        rng = random.Random(14)
        config = parse_config("runtime: {attempts: 1}")
        groups_checked = 0

        for count in range(2, 5):
            for _ in range(10):
                parallel = rng.randint(2, 8)
                config.scheduler.max_parallel = parallel
                tasks = []
                history = {"scripts": {}, "images": {}}
                images = {}
                groups = []

                for image in range(count):
                    size = rng.choice((1, 5, 10))
                    total = rng.randint(2, 7)
                    per_test = rng.choice((1, 20, 95))
                    setup = rng.randint(1, 40)

                    ref = str(image)
                    images[ref] = {"estimate_bytes": size * 1024**3}
                    history["images"][ref] = {"setup_seconds": setup}
                    groups.append((total, setup + size * 23, per_test, size))

                    for i in range(total):
                        task = challenge(f"{image}-{i}", image=ref)
                        tasks.append(task)
                        history["scripts"][f"{task.key}/public/test"] = per_test

                with self.subTest(groups=groups, parallel=parallel):
                    jobs = allocate(
                        tasks, config=config, workers=1, history=history, images=images
                    )

                    actual = Counter(int(job[0].image) for job in jobs)
                    counts = [actual[index] for index in range(count)]
                    self.assertEqual(
                        score(counts, groups, parallel), oracle(groups, parallel)
                    )
                    groups_checked += 1

        self.assertEqual(groups_checked, 30)
