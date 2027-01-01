import unittest
from itertools import chain
from pathlib import Path
from random import Random

from bin import forecast, job_queue
from bin.config import Config
from bin.plan import Task
from bin.plan import Test as Script


def group(seconds, budgets, *, workers=1, capacity=1, limit=600):
    script = Script(Path("test"), private=False)
    tasks = [
        Task(f"demo/{i:03}", "base", False, (script,)) for i in range(len(seconds))
    ]
    history = {
        "scripts": {
            f"{task.key}/public/test": value
            for task, value in zip(tasks, seconds, strict=True)
        },
        "images": {"base": {"worker_hint": capacity}},
    }
    reserved = dict(zip(tasks, budgets, strict=True))
    model = forecast.Forecast(workers, reserved, history, {}, config=Config())

    return forecast.Group(tasks, model, limit)


class GroupTests(unittest.TestCase):
    def test_common_budget_falls_back_when_one_worker_has_most_tasks(self):
        pool = group([500] + [1] * 11, [100] * 12)
        self.assertEqual([len(job.tasks) for job in pool.distribute(2)], [1, 11])

        jobs = pool.feasible(2, 600)
        self.assertEqual(
            [job.tasks for job in jobs], [pool.tasks[::2], pool.tasks[1::2]]
        )
        self.assertEqual([job.budget for job in jobs], [600, 600])
        self.assertEqual(jobs, [pool.forecast.job(job.tasks) for job in jobs])

    def test_unlimited_budget_preserves_earliest_finish(self):
        pool = group([500] + [1] * 11, [0] * 12)
        jobs = pool.feasible(2, 600)

        self.assertEqual([len(job.tasks) for job in jobs], [1, 11])
        self.assertEqual([job.budget for job in jobs], [0, 0])

    def test_worker_hints_do_not_reduce_budget_capacity(self):
        seconds = [8, 8, 7, 7, 2, 2, 1, 1, 1]
        budgets = [50, 70, 80, 20, 20, 25, 200, 150, 50]
        pool = group(seconds, budgets, workers=4, capacity=2)

        for count in (1, 2, 3, 5, 9):
            with self.subTest(count=count):
                jobs = pool.feasible(count, 600)
                self.assertEqual(jobs, [pool.forecast.job(job.tasks) for job in jobs])

        jobs = pool.feasible(2, 600)
        self.assertEqual(
            [job.tasks for job in jobs], [pool.tasks[::2], pool.tasks[1::2]]
        )


class QueueTests(unittest.TestCase):
    def test_completion_matches_first_free_worker(self):
        rng = Random(17)

        for parallel in (1, 2, 8, 16, 32):
            durations = []
            loads = [0] * parallel

            for _ in range(80):
                self.assertEqual(job_queue.completion(durations, parallel), max(loads))
                seconds = rng.choice([0, 0.1, 1, 2, 3.25])
                durations.append(seconds)
                loads[loads.index(min(loads))] += seconds

    def test_longest_script_shortcut_matches_queue_simulation(self):
        rng = Random(29)
        task = Task("demo/many", "base", False, ())
        model = forecast.Forecast(1, {}, {}, {}, config=Config())

        for parallel in (1, 2, 8, 16):
            model.capacity["base"] = parallel
            for size in range(1, 90):
                times = [rng.randint(1, 30) for _ in range(size)]
                times[-1] *= rng.choice((1, 2, 100))
                model.scripts[task] = times
                expected = job_queue.completion(sorted(times, reverse=True), parallel)
                self.assertEqual(model.script_time([task]), expected)

    def test_replacing_groups_matches_full_stable_sort_and_both_queues(self):
        profiles = []
        for group_id in range(50):
            seconds = 1 + group_id // 4
            single = job_queue.Job([group_id], seconds, 1, 90)
            split = [job_queue.Job([group_id, i], seconds / 2, 2, 45) for i in range(2)]
            profiles.append([[single], split])

        position = tuple(i % 2 for i in range(len(profiles)))
        for parallel in (1, 7, 16, 75, 256):
            nearby = job_queue.Neighborhood(profiles, position, parallel)

            for changed in ((0,), (2,), (49,), (31,), (31, 32), (15, 48), (0, 49)):
                with self.subTest(parallel=parallel, changed=changed):
                    selected = [
                        profile[i]
                        for profile, i in zip(profiles, position, strict=True)
                    ]
                    for index in changed:
                        selected[index] = profiles[index][1 - position[index]]

                    actual = nearby.replace((i, selected[i]) for i in changed)
                    expected = job_queue.evaluate(
                        chain.from_iterable(selected), parallel
                    )
                    self.assertEqual(actual, expected)
