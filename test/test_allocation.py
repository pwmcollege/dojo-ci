import io
import random
import unittest
from collections import Counter
from contextlib import redirect_stdout
from dataclasses import replace
from itertools import product
from pathlib import Path

from bin import forecast, job_queue
from bin.config import Config, parse_config
from bin.estimates import Estimates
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
            (("test", "solve"), 16, 300, 96),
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

    def test_independent_scripts_can_fill_the_second_runner(self):
        config = parse_config("scheduler: {objective: speed}")
        tasks = [challenge(i, "test", "solve") for i in range(10)]
        jobs = self.plan(tasks, config, workers=16)
        self.assertEqual([len(job) for job in jobs], [5, 5])

        # Both halves now fit into a single wave, including all scripts.
        self.assertEqual(len(self.plan(tasks[:8], config, workers=16)), 1)

    def test_shared_execution_preserves_the_full_timeout_budget(self):
        task = challenge("one", "test", "solve")
        config = Config()
        history = {
            "scripts": {"demo/one/private/solve": 100, "demo/one/public/test": 5}
        }

        for timeout, execution in [("auto", 100), (0, 100), (60, 105)]:
            with self.subTest(timeout=timeout):
                config.runtime.timeout_minutes = timeout
                model = forecast.Forecast(2, {task: 6300}, history, {}, config=config)
                job = model.job([task])
                self.assertEqual(job.seconds - model.startup["base"], execution)
                self.assertEqual(job.budget, 6300)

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


def oracle(groups, parallel, tolerance=3):
    counts = [range(1, group[0] + 1) for group in groups]
    feasible = [score(choice, groups, parallel) for choice in product(*counts)]
    fastest = min(item[-1] for item in feasible)
    bound = min(fastest * (1 + tolerance / 100), feasible[0][-1])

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

                for objective, tolerance in (
                    ("balanced", 3),
                    ("speed", 0),
                    ("economy", 15),
                ):
                    config.scheduler.objective = objective

                    with self.subTest(
                        groups=groups, parallel=parallel, objective=objective
                    ):
                        jobs = allocate(
                            tasks,
                            config=config,
                            workers=1,
                            history=history,
                            images=images,
                        )

                        actual = Counter(int(job[0].image) for job in jobs)
                        counts = [actual[index] for index in range(count)]
                        self.assertEqual(
                            score(counts, groups, parallel),
                            oracle(groups, parallel, tolerance),
                        )
                        groups_checked += 1

        self.assertEqual(groups_checked, 90)


class ForecastTests(unittest.TestCase):
    def test_retry_probability_and_independent_variance(self):
        task = challenge("one", "test", "solve")
        profiles = {
            "demo/one/public/test": {"mean_seconds": 6, "deviation_seconds": 3},
            "demo/one/private/solve": {
                "mean_seconds": 10,
                "deviation_seconds": 0,
                "retry_rate": 0.5,
                "retry_seconds": 8,
            },
        }
        old = {"demo/one/private/solve": 50}

        # Expected time is 20 seconds. Combined standard deviation is 5 seconds.
        estimates = Estimates({"scripts": old, "profiles": profiles})
        self.assertEqual(estimates.durations(task)[0], 25)
        tests = tuple(replace(test, attempts=1) for test in task.tests)
        once = replace(task, tests=tests)
        self.assertEqual(estimates.durations(once)[0], 19)

    def test_legacy_and_missing_script_timings(self):
        task = challenge("example", "test", "solve")
        previous = {"demo/example/public/test": 8}
        estimates = Estimates({"scripts": previous})
        self.assertEqual(estimates.durations(task)[0], 20)

    def test_unseen_scripts_use_module_then_kind_then_global_history(self):
        scripts = {}
        for index in range(3):
            scripts[f"demo/{index}/private/solve"] = 100 + index
            scripts[f"second/{index}/private/solve"] = 300 + index
            scripts[f"demo/{index}/public/test"] = 2 + index

        estimates = Estimates({"scripts": scripts})
        local = challenge("new", "test", "solve")
        distant = replace(local, key="third/new")
        unknown = Script(Path("test"), private=True)

        self.assertEqual(estimates.durations(local), (104, (3, 101)))
        self.assertEqual(estimates.durations(distant), (204, (3, 201)))
        self.assertEqual(estimates.script_seconds(local, unknown), 101)

    def test_profiles_override_prior_timings_and_respect_one_attempt(self):
        task = challenge("one")
        name = "demo/one/public/test"
        profile = {
            "mean_seconds": 10,
            "deviation_seconds": 3,
            "retry_rate": 0.5,
            "retry_seconds": 8,
        }
        estimates = Estimates({"scripts": {name: 120}, "profiles": {name: profile}})
        test = task.tests[0]
        self.assertEqual(estimates.script_seconds(task, test), 19)
        self.assertEqual(estimates.script_seconds(task, replace(test, attempts=1)), 13)

    def test_retry_risk_changes_first_job_without_changing_budget(self):
        tasks = [challenge(i, image=str(i)) for i in range(2)]
        history = {
            "profiles": {
                "demo/0/public/test": {"mean_seconds": 60},
                "demo/1/public/test": {
                    "mean_seconds": 5,
                    "retry_rate": 0.5,
                    "retry_seconds": 90,
                },
            }
        }

        config = Config()
        jobs = allocate(tasks, config=config, workers=1, history=history)

        self.assertEqual(jobs[0][0].key, "demo/1")
        self.assertEqual([budget_minutes(job, config, 1) for job in jobs], [63, 63])

    def test_worker_hint_is_a_forecast_only_for_automatic_workers(self):
        tasks = [challenge(i) for i in range(8)]
        history = {"images": {"base": {"worker_hint": 2}}}
        config = Config()

        automatic = allocate(tasks, workers=16, history=history, config=config)
        self.assertEqual(len(automatic), 4)
        self.assertTrue(all(budget_minutes(job, config, 16) == 63 for job in automatic))

        config.scheduler.workers = 16
        fixed = allocate(tasks, workers=16, history=history, config=config)
        self.assertEqual(len(fixed), 1)

    def test_objectives_choose_distinct_job_counts(self):
        tasks = [challenge(i) for i in range(4)]
        history = {"scripts": {f"{task.key}/public/test": 1 for task in tasks}}
        config = Config()
        config.scheduler.max_parallel = 4

        for objective, expected in (("speed", 4), ("balanced", 2), ("economy", 1)):
            config.scheduler.objective = objective
            jobs = allocate(tasks, workers=1, history=history, config=config)
            self.assertEqual(len(jobs), expected)

        config.scheduler.tolerance_percent = 25
        self.assertEqual(forecast.tolerance(config.scheduler), 25)
        config.scheduler.target_jobs = 3
        self.assertEqual(len(allocate(tasks, workers=1, config=config)), 3)

    def test_exact_search_prunes_globally_slow_combinations(self):
        profiles = [
            [[job_queue.Job([], seconds, 0, 0)] for seconds in (1, 10, 20)]
            for _ in range(5)
        ]
        stats = forecast.SearchStats()
        results = list(forecast.branch_and_bound(profiles, 5, 256, 1, 3, stats))

        self.assertEqual(len(results), 1)
        self.assertEqual(stats.evaluated, 1)
        self.assertGreater(stats.pruned, 0)

    def test_local_search_crosses_equal_bottlenecks(self):
        config = parse_config("scheduler: {max-parallel: 16}")
        tasks = [
            challenge(f"{image}-{i}", image=f"img:{image}")
            for image in range(4)
            for i in range(20)
        ]
        log = io.StringIO()
        with redirect_stdout(log):
            jobs = allocate(tasks, workers=1, config=config, explain=True)

        self.assertEqual(
            Counter(job[0].image for job in jobs), {f"img:{i}": 4 for i in range(4)}
        )
        self.assertIn("Search local", log.getvalue())
        self.assertIn("Critical path", log.getvalue())

    def test_critical_path_swap_beats_longest_first(self):
        jobs = [job_queue.Job([], seconds, 0, 0) for seconds in (8, 7, 6, 5, 4)]
        self.assertEqual(max(job_queue.lanes(jobs, 2)[1]), 17)

        reordered = job_queue.launch(jobs, 2)
        self.assertEqual(max(job_queue.lanes(reordered, 2)[1]), 15)
        self.assertCountEqual(jobs, reordered)

    def test_job_order_never_increases_predicted_time(self):
        rng = random.Random(152)
        for _ in range(75):
            parallel = rng.randrange(1, 16)
            durations = [rng.randrange(1, 300) for _ in range(rng.randrange(1, 150))]
            jobs = [
                job_queue.Job([], seconds, 0, 0)
                for seconds in sorted(durations, reverse=True)
            ]

            ordered = job_queue.launch(jobs, parallel)
            self.assertCountEqual(map(id, ordered), map(id, jobs))
            self.assertLessEqual(
                queue_time([job.seconds for job in ordered], parallel),
                queue_time([job.seconds for job in jobs], parallel),
            )
