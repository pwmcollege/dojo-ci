from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, replace
from heapq import heappop, heapreplace
from math import ceil, inf
from typing import TYPE_CHECKING

if __package__:
    from . import forecast, job_queue, packing
    from .budgets import OVERHEAD_MINUTES, minutes, script_seconds
else:
    import forecast
    import job_queue
    import packing
    from budgets import OVERHEAD_MINUTES, minutes, script_seconds

if TYPE_CHECKING:
    from plan import Task

MATRIX_LIMIT = 256
TESTS_PER_JOB = 32
HOSTED_MINUTES = 360


def task_order(task):
    return -len(task.tests), task.key


def group_order(tasks):
    image = tasks[0].image
    preflight = any(task.privileged for task in tasks)
    key = tasks[0].key if len(tasks) == 1 else ""

    return image, preflight, key


def group_tasks(tasks, isolate, budget, parts=None):
    required = defaultdict(list)

    for task in tasks:
        if task.tests:
            separate = task.key if task.key in isolate else ""
            part = parts[task] if parts else 0
            required[task.image, separate, part].append(task)

    if len(required) > MATRIX_LIMIT:
        images = len({image for image, _, _ in required})

        if images > MATRIX_LIMIT:
            raise ValueError(
                f"{images} runnable images exceed the {MATRIX_LIMIT}-job matrix limit"
            )

        reason = (
            "Workload partitioning"
            if parts and any(i or unbounded for i, unbounded in parts.values())
            else "Isolation"
        )
        raise ValueError(
            f"{reason} requires {len(required)} jobs for {images} images "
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
        load, count, index = queue[0]
        batches[index].append(task)

        quota = size + 1 if index < extra else size

        if even_counts and count + 1 == quota:
            heappop(queue)
        else:
            heapreplace(queue, (load + len(task.tests), count + 1, index))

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
    return classic_schedule(groups, budget, target_jobs, challenges_per_job)


def classic_schedule(groups, budget, target_jobs, challenges_per_job):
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

    if not init_timeout or not test_timeout:
        return 0

    counts = [len(task.tests) for task in tasks]
    seconds = (
        job_queue.completion(counts, workers) * attempts * (init_timeout + test_timeout)
    )

    return minutes(seconds)


def budget_minutes(tasks, config, workers, hosted=True):
    requested = config.runtime.timeout_minutes

    if requested == 0:
        return 0

    if workers < 1:
        raise ValueError("Expected a positive worker count")

    durations = []

    for task in tasks:
        budgets = [script_seconds(task, test, config) for test in task.tests]
        if 0 in budgets:
            return 0 if requested == "auto" else requested

        durations.append(sum(budgets))

    estimate = minutes(job_queue.completion(durations, workers))
    if requested != "auto":
        if estimate > requested:
            print(f"Estimated budget {estimate}m  Timeout {requested}m")
        return requested

    if hosted and estimate > HOSTED_MINUTES:
        raise ValueError(f"Estimated budget {estimate}m exceeds {HOSTED_MINUTES}m")

    return estimate


def split_challenge(task, config, limit):
    if len(task.tests) == 1:
        budget = script_seconds(task, task.tests[0], config)
        if budget <= limit:
            yield task, budget
            return

    scripts = []
    seconds = 0
    unbounded = []

    for test in task.tests:
        budget = script_seconds(task, test, config)

        if not budget:
            unbounded.append(test)
            continue

        if budget > limit:
            attempts = (
                test.attempts or config.for_script(task.key, test.path.name).attempts
            )
            maximum = limit // (budget // attempts)
            raise ValueError(
                f"{task.key}/{test.identifier} needs {minutes(budget)}m "
                f"(hosted limit {HOSTED_MINUTES}m, maximum {maximum} full attempts)"
            )

        if seconds + budget > limit:
            yield replace(task, tests=tuple(scripts)), seconds
            scripts = []
            seconds = 0

        scripts.append(test)
        seconds += budget

    if scripts:
        part = (
            task
            if len(scripts) == len(task.tests)
            else replace(task, tests=tuple(scripts))
        )
        yield part, seconds

    # An uncapped script must not consume a sibling's entire job budget.
    for test in unbounded:
        yield replace(task, tests=(test,)), 0


def fit_jobs(jobs, budgets, workers, limit):
    for job in jobs:
        if len(job) <= workers or limit == inf:
            yield job
            continue

        costs = [budgets[task] for task in job]
        if costs.count(costs[0]) == len(job):
            capacity = workers * (limit // costs[0]) if costs[0] else len(job)
            for index in range(0, len(job), capacity):
                yield job[index : index + capacity]
            continue

        slots = [0] * workers
        start = 0
        for index, cost in enumerate(costs):
            if slots[0] + cost > limit:
                yield job[start:index]
                slots = [0] * workers
                start = index

            heapreplace(slots, slots[0] + cost)

        yield job[start:]


def allocate(
    tasks,
    *,
    config,
    workers,
    isolate=(),
    history=None,
    images=None,
    hosted=True,
    explain=False,
):
    if workers < 1:
        raise ValueError("Expected a positive worker count")

    settings = config.scheduler
    limit = (HOSTED_MINUTES - OVERHEAD_MINUTES) * 60 if hosted else inf
    isolated = set(isolate)
    parts = {}
    budgets = {}

    for task in tasks:
        if config.modules and config.isolated(task.key):
            isolated.add(task.key)

        counts = {True: 0, False: 0}
        for index, (part, budget) in enumerate(split_challenge(task, config, limit)):
            unbounded = budget == 0
            budgets[part] = budget
            parts[part] = (counts[unbounded], unbounded)
            counts[unbounded] += 1

            if explain and index:
                print(f"Split {task.key}  Part {index + 1}  Tests {len(part.tests)}")

    if not parts:
        return []

    target = settings.target_jobs
    size = settings.challenges_per_job
    slots = min(target or MATRIX_LIMIT, MATRIX_LIMIT)
    groups = group_tasks(parts, isolated, slots, parts)
    classic = classic_schedule(groups, slots, target, size)
    fitted = list(fit_jobs(classic, budgets, workers, limit))

    manual = settings.mode == "classic" or target or size
    if manual and len(fitted) <= MATRIX_LIMIT:
        if explain:
            print(f"Classic allocation  Jobs {len(fitted)}  Workers {workers}")

        return fitted

    model = forecast.Forecast(
        workers,
        budgets,
        history or {},
        images or {},
        config=config,
    )
    baseline = None

    if len(fitted) <= MATRIX_LIMIT:
        baseline = job_queue.evaluate(
            [model.job(job) for job in fitted], settings.max_parallel
        )

    # A single image should keep its useful first wave even when pulls are costly.
    floor = 1
    if len(model.startup) == 1:
        floor = min(len(classic), settings.max_parallel)

    stats = forecast.SearchStats()
    slack = forecast.tolerance(settings)
    repack = not manual and any(task.needs_unlock for task in parts)

    def optimize(groups, floor):
        options = forecast.candidates(
            groups, model, settings, floor, limit, MATRIX_LIMIT, stats
        )

        def alternatives(best):
            for candidate in packing.candidates(
                best, model, isolated, limit, floor, MATRIX_LIMIT
            ):
                stats.evaluated += 1
                yield candidate

        return forecast.choose(
            options, baseline, slack, refine=alternatives if repack else None
        )

    best = optimize(groups, floor)

    if best is None:
        # Under matrix pressure, optional runtime splits yield to mandatory jobs.
        required = group_tasks(parts, isolated, 0, parts)
        best = optimize(required, 1)

    if best is None:
        raise ValueError(
            f"Execution budgets exceed the {MATRIX_LIMIT}-job matrix limit"
        )

    jobs = job_queue.launch(best.jobs, settings.max_parallel)

    if explain:
        queues, loads = job_queue.lanes(jobs, settings.max_parallel)
        critical = queues[loads.index(max(loads))]
        path = " → ".join(f"#{index + 1:03}" for index in critical)
        print(
            f"Objective {settings.objective}  Search {stats.method}  "
            f"Schedules {stats.evaluated}  Pruned {stats.pruned}"
        )
        print(
            f"Jobs {len(jobs)}  Parallel {settings.max_parallel}  "
            f"Estimated {best.elapsed:.1f}s  Runner time {best.runner_seconds:.1f}s  "
            f"Known downloads {best.download / forecast.GIB:.2f} GiB"
        )
        print(f"Critical path {path}  {max(loads):.1f}s")

    return [job.tasks for job in jobs]
