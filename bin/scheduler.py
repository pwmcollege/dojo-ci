from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from heapq import heappop, heappush
from math import ceil
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from plan import Task

MATRIX_LIMIT = 256
TESTS_PER_JOB = 32


def task_order(task):
    return -len(task.tests), task.key


def group_order(tasks):
    image = tasks[0].image
    preflight = any(task.privileged for task in tasks)
    key = tasks[0].key if len(tasks) == 1 else ""

    return image, preflight, key


def group_tasks(tasks, isolate, budget):
    required = defaultdict(list)

    for task in tasks:
        if task.tests:
            separate = task.key if task.key in isolate else ""
            required[task.image, separate].append(task)

    if len(required) > MATRIX_LIMIT:
        images = len({image for image, _ in required})

        if images > MATRIX_LIMIT:
            raise ValueError(
                f"{images} runnable images exceed the {MATRIX_LIMIT}-job matrix limit"
            )

        raise ValueError(
            f"Isolation requires {len(required)} jobs for {images} images "
            f"(matrix limit {MATRIX_LIMIT})"
        )

    # Reserve all required jobs before considering optional splits.
    spare = budget - len(required)
    groups = []

    for _, group in sorted(required.items()):
        if spare > 0 and len({task.privileged for task in group}) > 1:
            groups.append([task for task in group if not task.privileged])
            groups.append([task for task in group if task.privileged])
            spare -= 1
        else:
            groups.append(group)

    if spare > 0:
        heavy = [
            (task, group)
            for group in groups
            for task in group
            if len(task.tests) >= TESTS_PER_JOB
        ]

        for task, group in sorted(heavy, key=lambda pair: task_order(pair[0])):
            if len(group) == 1:
                continue

            group.remove(task)
            groups.append([task])
            spare -= 1

            if not spare:
                break

    return sorted(groups, key=group_order)


@dataclass
class Pool:
    tasks: list[Task]
    work: int
    requested: int
    jobs: int = 1

    def priority(self):
        return ceil(self.work / self.jobs), self.work


def size_pool(tasks, target_jobs, challenges_per_job):
    if challenges_per_job:
        return Pool(tasks, len(tasks), ceil(len(tasks) / challenges_per_job))

    work = sum(min(len(task.tests), TESTS_PER_JOB) for task in tasks)
    requested = len(tasks) if target_jobs else ceil(work / TESTS_PER_JOB)

    return Pool(tasks, work, requested)


def balance(pool, *, even_counts):
    batches = [[] for _ in range(pool.jobs)]
    size, extra = divmod(len(pool.tasks), pool.jobs)

    # Least pending tests first, then challenge count, then batch index.
    queue = [(0, 0, index) for index in range(pool.jobs)]

    for task in sorted(pool.tasks, key=task_order):
        load, count, index = heappop(queue)
        batches[index].append(task)

        quota = size + 1 if index < extra else size

        if even_counts and count + 1 == quota:
            continue

        heappush(queue, (load + len(task.tests), count + 1, index))

    return batches


def schedule(tasks, *, isolate=(), target_jobs=0, challenges_per_job=0):
    """Return ordered batches for the selected challenges that have tests."""
    for name, value in (
        ("target-jobs", target_jobs),
        ("challenges-per-job", challenges_per_job),
    ):
        if type(value) is not int or value < 0:
            raise ValueError(f"Invalid {name}: {value}")

    if target_jobs and challenges_per_job:
        raise ValueError("Conflicting inputs: target-jobs and challenges-per-job")

    budget = min(target_jobs or MATRIX_LIMIT, MATRIX_LIMIT)
    groups = group_tasks(tasks, set(isolate), budget)
    pools = [size_pool(group, target_jobs, challenges_per_job) for group in groups]

    # Equal priorities keep the original image and setup order.
    for _ in range(budget - len(pools)):
        candidates = (pool for pool in pools if pool.jobs < pool.requested)
        largest = max(candidates, key=Pool.priority, default=None)

        if largest is None:
            break

        largest.jobs += 1

    batches = []

    for pool in pools:
        batches.extend(balance(pool, even_counts=challenges_per_job > 0))

    return batches


def estimate_minutes(tasks, *, workers, attempts, init_timeout, test_timeout):
    """Estimate a job timeout before applying any runner-specific ceiling."""
    if workers < 1:
        raise ValueError("Expected a positive worker count")

    loads = [0] * min(workers, len(tasks))

    for task in tasks:
        earliest = heappop(loads)
        heappush(loads, earliest + len(task.tests))

    seconds = max(loads, default=0) * attempts * (init_timeout + test_timeout)

    return max(60, ceil(seconds / 60) + 10)
