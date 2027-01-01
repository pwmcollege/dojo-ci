import unittest
from collections import Counter
from pathlib import Path

from bin.plan import Task
from bin.plan import Test as Script
from bin.scheduler import estimate_minutes, schedule


def task(key, image="base", *, tests=1, privileged=False):
    scripts = tuple(Script(Path(f"test_{i}"), private=False) for i in range(tests))

    return Task(str(key), image, privileged, scripts)


class SchedulerTests(unittest.TestCase):
    def check_schedule(self, tasks, **options):
        jobs = schedule(tasks, **options)

        self.assertLessEqual(len(jobs), 256)
        self.assertEqual(jobs, schedule(reversed(tasks), **options))

        for job in jobs:
            self.assertEqual(len({item.image for item in job}), 1)

        self.assertCountEqual(
            [item.key for job in jobs for item in job],
            [item.key for item in tasks if item.tests],
        )

        return jobs

    def test_single_image_boundaries(self):
        for count, expected in (
            (0, 0),
            (1, 1),
            (31, 1),
            (32, 1),
            (33, 2),
            (100, 4),
            (256, 8),
            (257, 9),
            (640, 20),
            (8192, 256),
            (8193, 256),
        ):
            with self.subTest(count=count):
                jobs = self.check_schedule([task(i) for i in range(count)])
                self.assertEqual(len(jobs), expected)

                if jobs:
                    sizes = list(map(len, jobs))
                    self.assertLessEqual(max(sizes) - min(sizes), 1)

    def test_modules_share_each_image(self):
        tasks = [
            task(f"module-{m}/challenge-{n}", f"image:{n}")
            for m in range(20)
            for n in range(20)
        ]

        jobs = self.check_schedule(tasks)

        self.assertEqual([len(job) for job in jobs], [20] * 20)

    def test_distinct_image_references(self):
        images = ["host:5000/app", "host:5000/app:latest", "host:5000/app@sha256:abc"]
        tasks = [task(i, image) for i, image in enumerate(images)]

        jobs = self.check_schedule(tasks)

        self.assertEqual([job[0].image for job in jobs], images)

    def test_busy_image_alongside_small_ones(self):
        tasks = [task(i) for i in range(160)]
        tasks.extend(task(f"extra-{i}", f"extra:{i}") for i in range(19))

        jobs = self.check_schedule(tasks)

        self.assertEqual(Counter(map(len, jobs)), {32: 5, 1: 19})

    def test_automatic_weight_and_manual_size(self):
        tasks = [task(i, tests=4) for i in range(80)]

        automatic = self.check_schedule(tasks)
        manual = self.check_schedule(tasks, challenges_per_job=32)

        self.assertEqual([len(job) for job in automatic], [8] * 10)
        self.assertEqual([len(job) for job in manual], [27, 27, 26])

    def test_balances_script_counts_without_splitting_a_challenge(self):
        tasks = [task(n, tests=n) for n in [20, 15, 9, 5, 4, 3]]
        jobs = self.check_schedule(tasks)

        self.assertEqual(jobs[0], [tasks[0], tasks[3], tasks[5]])
        self.assertEqual(jobs[1], [tasks[1], tasks[2], tasks[4]])

    def test_manual_quota_with_uneven_weights(self):
        tasks = [task("slow", tests=9), *[task(i) for i in range(4)]]
        jobs = self.check_schedule(tasks, challenges_per_job=3)

        self.assertEqual([len(job) for job in jobs], [3, 2])

    def test_preflight_split_precedes_heavy_challenges(self):
        normal = task("normal")
        large = task("large", tests=32)
        special = task("special", privileged=True)
        tasks = [normal, large, special]

        self.assertEqual(self.check_schedule(tasks), [[large], [normal], [special]])
        self.assertEqual(
            self.check_schedule(tasks, target_jobs=2), [[large, normal], [special]]
        )
        self.assertEqual(len(self.check_schedule(tasks, target_jobs=1)), 1)

    def test_preflight_priority_uses_image_order(self):
        tasks = [
            task("a", "first"),
            task("b", "first", privileged=True),
            task("c", "second"),
            task("d", "second", privileged=True),
        ]

        jobs = self.check_schedule(tasks, target_jobs=3)

        self.assertEqual(jobs, [[tasks[0]], [tasks[1]], tasks[2:]])

    def test_largest_suite_gets_last_free_job(self):
        tasks = [task("a", tests=32), task("b", tests=500), task("c")]

        jobs = self.check_schedule(tasks, target_jobs=2)

        self.assertEqual(jobs, [[tasks[0], tasks[2]], [tasks[1]]])

    def test_explicit_isolation_exceeds_manual_target(self):
        tasks = [task(i) for i in range(32)]
        keys = [item.key for item in tasks[:9]]

        jobs = self.check_schedule(tasks, isolate=keys, target_jobs=4)

        self.assertEqual([len(job) for job in jobs], [23] + [1] * 9)
        self.assertEqual([job[0].key for job in jobs[1:]], keys)

    def test_untested_or_unselected_keys_take_no_slots(self):
        empty = task("empty", tests=0)
        ready = task("ready")

        jobs = self.check_schedule(
            [empty, ready], isolate=["empty", "outside"], target_jobs=20
        )

        self.assertEqual(jobs, [[ready]])
        self.assertEqual(schedule([empty], target_jobs=10), [])

    def test_target_uses_largest_work_per_job(self):
        tasks = [task(f"a-{i}", "a") for i in range(4)]
        tasks.extend(task(f"b-{i}", "b") for i in range(8))

        jobs = self.check_schedule(tasks, target_jobs=4)

        # A tie at four tests per job favors the larger image group.
        self.assertEqual([len(job) for job in jobs], [4, 3, 3, 2])

    def test_target_clamps_to_runnable_count_and_matrix_limit(self):
        tasks = [task(i) for i in range(640)]

        self.assertEqual(len(self.check_schedule(tasks, target_jobs=12)), 12)
        self.assertEqual(len(self.check_schedule(tasks[:3], target_jobs=12)), 3)
        self.assertEqual(len(self.check_schedule(tasks, target_jobs=300)), 256)

    def test_matrix_pressure_preserves_all_images(self):
        tasks = [
            task(f"{i}/{j}", f"base:{i:03}") for i in range(200) for j in range(64)
        ]

        jobs = self.check_schedule(tasks)

        self.assertEqual(Counter(map(len, jobs)), {32: 112, 64: 144})
        self.assertEqual(jobs[111][0].image, "base:055")
        self.assertEqual(jobs[112][0].image, "base:056")

    def test_required_images_take_priority_over_optional_splits(self):
        tasks = [task(i, f"base:{i}") for i in range(256)]
        special = task("special", "base:0", tests=40, privileged=True)

        jobs = self.check_schedule([*tasks, special])

        self.assertEqual(len(jobs), 256)
        self.assertEqual(jobs[0], [special, tasks[0]])

    def test_matrix_limit_distinguishes_images_and_manual_isolation(self):
        tasks = [task(i, f"base:{i}") for i in range(256)]

        self.assertEqual(len(self.check_schedule(tasks, target_jobs=512)), 256)

        with self.assertRaisesRegex(ValueError, "257 runnable images"):
            schedule([*tasks, task("extra", "other")])

        with self.assertRaisesRegex(ValueError, "Isolation requires 257 jobs"):
            schedule([*tasks, task("extra", "base:0")], isolate=["extra"])

    def test_invalid_sizing(self):
        for options in (
            {"target_jobs": -1},
            {"target_jobs": 1.5},
            {"challenges_per_job": -1},
            {"target_jobs": 2, "challenges_per_job": 4},
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                schedule([], **options)


class TimeoutTests(unittest.TestCase):
    def test_floor_rounding_and_uncapped_estimates(self):
        for count, workers, attempts, expected in (
            (1, 1, 1, 60),
            (1, 1, 5, 63),
            (32, 16, 5, 115),
            (32, 4, 5, 430),
        ):
            with self.subTest(count=count, workers=workers, attempts=attempts):
                minutes = estimate_minutes(
                    [task(i) for i in range(count)],
                    workers=workers,
                    attempts=attempts,
                    init_timeout=30,
                    test_timeout=600,
                )

                self.assertEqual(minutes, expected)

    def test_worker_assignment_follows_planned_order(self):
        tasks = [task("a"), task("b"), task("c", tests=4)]
        settings = {
            "workers": 2,
            "attempts": 1,
            "init_timeout": 30,
            "test_timeout": 1170,
        }

        self.assertEqual(estimate_minutes(tasks, **settings), 110)
        self.assertEqual(estimate_minutes(tasks[::-1], **settings), 90)
