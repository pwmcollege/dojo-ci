from collections import Counter, defaultdict
from dataclasses import replace
from heapq import heapify, heappop, heappush
from math import ceil, inf

if __package__:
    from .budgets import script_seconds
    from .job_queue import evaluate
else:
    from budgets import script_seconds
    from job_queue import evaluate


def pool_key(task, budget, isolated):
    key = task.key if task.key in isolated else ""
    return task.image, task.privileged, key, budget == 0


def split_mixed(budgets, config, isolated):
    """Keep mandatory timeout splits intact when separating encrypted scripts."""
    parts = {}
    for task, budget in budgets.items():
        if task.key in isolated or len(task.tests) == 1:
            parts[task] = budget
            continue

        locked = tuple(test for test in task.tests if test.needs_unlock)
        if not locked or len(locked) == len(task.tests):
            parts[task] = budget
            continue

        plain = tuple(test for test in task.tests if not test.needs_unlock)
        locked_budget = sum(script_seconds(task, test, config) for test in locked)
        parts[replace(task, tests=locked)] = locked_budget
        parts[replace(task, tests=plain)] = budget - locked_budget

    return parts


def minimum_jobs(tasks, model, limit):
    # A job can hold at most one piece of any challenge.
    repeats = max(Counter(task.key for task in tasks).values())
    if limit == inf or not model.budgets[tasks[0]]:
        return repeats

    costs = [model.budgets[task] for task in tasks]
    if costs.count(costs[0]) == len(tasks):
        slots = model.workers * (limit // costs[0])
        return max(repeats, ceil(len(tasks) / slots))

    return max(repeats, ceil(sum(costs) / (limit * model.workers)))


def distribute(tasks, bins, model, *, weighted):
    """Hold each selected bin out of the heap until all siblings are placed."""
    siblings = defaultdict(list)
    for task in tasks:
        siblings[task.key].append(task)

    def priority(group):
        longest = max(model.duration[task] for task in group)
        return -len(group), -longest, group[0].key

    def rank(index, load):
        count = len(bins[index])
        return (load, count, index) if weighted else (count, load, index)

    used = [{task.key for task in batch} for batch in bins]
    loads = [sum(model.duration[t] for t in batch) for batch in bins]
    available = [rank(i, load) for i, load in enumerate(loads)]
    heapify(available)

    for group in sorted(siblings.values(), key=priority):
        pending = []
        for task in sorted(group, key=model.duration.get, reverse=True):
            while available and task.key in used[available[0][2]]:
                pending.append(heappop(available))

            if not available:
                return False

            _, _, index = heappop(available)
            bins[index].append(task)
            loads[index] += model.duration[task]
            pending.append(rank(index, loads[index]))

        for item in pending:
            heappush(available, item)

    return True


def pack(tasks, count, model, limit, *, weighted):
    bins = [[] for _ in range(count)]
    encrypted = [task for task in tasks if task.needs_unlock]
    plain = [task for task in tasks if not task.needs_unlock]

    if encrypted:
        # Reserve just enough unlock jobs at the chosen density. Plain tasks
        # can fill the remaining slots, including any in those same jobs.
        density = ceil(len(tasks) / count)
        width = max(
            minimum_jobs(encrypted, model, limit), ceil(len(encrypted) / density)
        )
        if not distribute(encrypted, bins[:width], model, weighted=weighted):
            return None

    if plain and not distribute(plain, bins, model, weighted=weighted):
        return None

    jobs = []
    for batch in bins:
        if not batch:
            return None

        batch.sort(
            key=lambda task: (-model.budgets[task], -model.duration[task], task.key)
        )
        job = model.job(batch)
        if job.budget > limit:
            return None
        jobs.append(job)

    return jobs


def layouts(model, counts, isolated, limit, floor, matrix_limit):
    pools = defaultdict(list)
    for task, budget in model.budgets.items():
        pools[pool_key(task, budget, isolated)].append(task)

    pools = dict(sorted(pools.items()))
    minimum = []
    current = []
    capacity = []
    for key, tasks in pools.items():
        low = minimum_jobs(tasks, model, limit)
        minimum.append(low)
        current.append(max(low, counts[key]))
        scripts = sum(len(task.tests) for task in tasks)
        width = ceil(scripts / model.capacity[key[0]])
        capacity.append(max(low, min(width, len(tasks))))

    # Count and time produce the same ordering for uniform workloads.
    strategies = (False,) if len(set(model.duration.values())) == 1 else (False, True)
    seen = set()
    for widths in (minimum, current, capacity):
        if not floor <= sum(widths) <= matrix_limit or tuple(widths) in seen:
            continue

        seen.add(tuple(widths))
        for weighted in strategies:
            jobs = []
            for tasks, count in zip(pools.values(), widths, strict=True):
                group = pack(tasks, count, model, limit, weighted=weighted)
                if not group:
                    break

                jobs.extend(group)
            else:
                yield evaluate(jobs, model.config.scheduler.max_parallel)


def candidates(best, model, isolated, limit, floor, matrix_limit):
    counts = Counter()
    if best:
        for job in best.jobs:
            task = job.tasks[0]
            counts[pool_key(task, model.budgets[task], isolated)] += 1

    budgets = model.budgets
    has_plain = any(not task.needs_unlock for task in budgets)
    has_splits = len({task.key for task in budgets}) < len(budgets)
    if has_plain or has_splits:
        yield from layouts(model, counts, isolated, limit, floor, matrix_limit)

    parts = split_mixed(budgets, model.config, isolated)
    if len(parts) != len(budgets):
        split = model.with_budgets(parts)
        yield from layouts(split, counts, isolated, limit, floor, matrix_limit)
