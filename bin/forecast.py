from dataclasses import dataclass
from heapq import heapreplace
from itertools import chain, product
from math import ceil, isfinite, prod
from statistics import median

GIB = 1024**3
EXACT_SEARCH_SIZE = 8192


def measured(value, fallback):
    if type(value) in (int, float) and isfinite(value) and value >= 0:
        return value

    return fallback


def completion(durations, parallel):
    """Simulate a queue where the first free worker takes the next item."""
    slots = [0] * min(len(durations), parallel)

    for seconds in durations:
        heapreplace(slots, slots[0] + seconds)

    return max(slots, default=0)


@dataclass(frozen=True)
class Job:
    tasks: list
    seconds: float
    download: int
    budget: int


@dataclass(frozen=True)
class Candidate:
    jobs: list[Job]
    elapsed: float
    runner_seconds: float
    download: int

    def cost(self):
        return self.runner_seconds, self.download, len(self.jobs), self.elapsed


def evaluate(jobs, parallel):
    # The hosted queue can start jobs in a different order from the matrix.
    ordered = sorted(jobs, key=lambda job: -job.seconds)
    seconds = [job.seconds for job in ordered]
    elapsed = max(completion(seconds, parallel), completion(seconds[::-1], parallel))

    return Candidate(
        ordered, elapsed, sum(seconds), sum(job.download for job in ordered)
    )


class Forecast:
    def __init__(self, workers, budgets, history, images):
        scripts = history.get("scripts", {})
        observed = [value for value in scripts.values() if measured(value, None)]
        typical = median(observed) if len(observed) >= 3 else 12

        self.workers = workers
        self.budgets = budgets
        self.duration = {}
        self.startup = {}
        self.download = {}

        for task in budgets:
            self.duration[task] = sum(
                measured(scripts.get(f"{task.key}/{test.identifier}"), None) or typical
                for test in task.tests
            )

            if task.image in self.startup:
                continue

            info = history.get("images", {}).get(task.image, {})
            size = images.get(task.image, {}).get("estimate_bytes")
            size = measured(size, measured(info.get("estimate_bytes"), None))

            # Use the observed pull rate for cold images until this image has timings.
            setup = measured(info.get("setup_seconds"), 30)
            pull = measured(info.get("pull_seconds"), None)
            if pull is None:
                pull = 23 * size / GIB if size is not None else 38

            self.startup[task.image] = setup + pull
            self.download[task.image] = size or 0

    def job(self, tasks):
        image = tasks[0].image
        execution = completion([self.duration[t] for t in tasks], self.workers)
        budget = completion([self.budgets[t] for t in tasks], self.workers)

        return Job(
            tasks,
            self.startup[image] + execution,
            self.download[image],
            budget,
        )


class Group:
    def __init__(self, tasks, forecast, limit):
        image = tasks[0].image
        self.forecast = forecast
        self.workers = forecast.workers
        self.startup = forecast.startup[image]
        self.download = forecast.download[image]

        self.tasks = sorted(tasks, key=lambda t: (-forecast.duration[t], t.key))
        self.costs = [(forecast.duration[t], forecast.budgets[t]) for t in self.tasks]
        self.uniform = len(set(self.costs)) == 1
        self.by_budget = sorted(self.tasks, key=lambda t: -forecast.budgets[t])

        # No job count below this bound can fit all the requested attempts.
        total = sum(budget for _, budget in self.costs)
        self.minimum = max(1, ceil(total / (limit * self.workers)))
        self.maximum = ceil(len(tasks) / self.workers)

        budgets = {budget for _, budget in self.costs}
        if len(budgets) == 1 and isfinite(limit) and self.costs[0][1]:
            per_worker = limit // self.costs[0][1]
            self.minimum = ceil(len(tasks) / (per_worker * self.workers))

    def distribute(self, count):
        if self.uniform:
            seconds, budget = self.costs[0]
            jobs = []

            for index in range(count):
                tasks = self.tasks[index::count]
                waves = ceil(len(tasks) / self.workers)
                jobs.append(
                    Job(
                        tasks,
                        self.startup + waves * seconds,
                        self.download,
                        waves * budget,
                    )
                )

            return jobs

        batches = [[] for _ in range(count)]
        width = min(self.workers, ceil(len(self.tasks) / count))
        slots = [(0, worker, job) for worker in range(width) for job in range(count)]
        elapsed = [0] * count
        budgets = [[0] * width for _ in batches]

        # Longest first, on the earliest available worker across compatible jobs.
        for task, (duration, budget) in zip(self.tasks, self.costs, strict=True):
            seconds, worker, batch = slots[0]
            batches[batch].append(task)
            heapreplace(slots, (seconds + duration, worker, batch))
            elapsed[batch] = max(elapsed[batch], seconds + duration)

            reserved = budgets[batch]
            heapreplace(reserved, reserved[0] + budget)

        return [
            Job(tasks, self.startup + elapsed[i], self.download, max(budgets[i]))
            for i, tasks in enumerate(batches)
        ]

    def fit_by_budget(self, count, limit):
        # Fast scripts may have long retry budgets. Balance those budgets
        # before ruling out a job count that fits within the matrix.
        batches = [[] for _ in range(count)]
        width = min(self.workers, ceil(len(self.tasks) / count))
        slots = [(0, worker, job) for worker in range(width) for job in range(count)]

        for task in self.by_budget:
            reserved, worker, batch = slots[0]
            reserved += self.forecast.budgets[task]

            if reserved > limit:
                return []

            batches[batch].append(task)
            heapreplace(slots, (reserved, worker, batch))

        return [self.forecast.job(batch) for batch in batches]

    def profiles(self, maximum, limit):
        for count in range(self.minimum, min(self.maximum, maximum) + 1):
            jobs = self.distribute(count)

            if any(job.budget > limit for job in jobs):
                jobs = self.fit_by_budget(count, limit)

            if jobs:
                yield jobs


def expand(profiles, parallel, matrix_limit):
    """For large search spaces compare each possible next split against the entire queue."""
    current = [choices[0] for choices in profiles]
    positions = [0] * len(current)
    count = sum(map(len, current))

    if count > matrix_limit:
        return

    yield evaluate(chain.from_iterable(current), parallel)

    while count < matrix_limit:
        best = None

        for index, choices in enumerate(profiles):
            next_position = positions[index] + 1
            if next_position >= len(choices):
                continue

            replacement = choices[next_position]
            extra = len(replacement) - len(current[index])
            if count + extra > matrix_limit:
                continue

            changed = current.copy()
            changed[index] = replacement
            candidate = evaluate(chain.from_iterable(changed), parallel)
            yield candidate

            score = candidate.elapsed, candidate.cost()
            if best is None or score < best[0]:
                best = score, index, extra

        if best is None:
            break

        _, index, extra = best
        positions[index] += 1
        current[index] = profiles[index][positions[index]]
        count += extra


def candidates(groups, forecast, settings, floor, limit, matrix_limit):
    pools = [Group(group, forecast, limit) for group in groups]
    spare = matrix_limit - sum(pool.minimum for pool in pools)
    if spare < 0:
        return

    if sum(pool.maximum for pool in pools) < floor:
        for pool in pools:
            pool.maximum = min(len(pool.tasks), floor)

    profiles = [list(pool.profiles(pool.minimum + spare, limit)) for pool in pools]
    if not all(profiles):
        return

    if prod(map(len, profiles)) <= EXACT_SEARCH_SIZE:
        for combination in product(*profiles):
            if floor <= sum(map(len, combination)) <= matrix_limit:
                yield evaluate(chain.from_iterable(combination), settings.max_parallel)
        return

    for option in expand(profiles, settings.max_parallel, matrix_limit):
        if len(option.jobs) >= floor:
            yield option


def choose(options, classic, tolerance_percent):
    fastest = min(option.elapsed for option in options)
    bound = fastest * (1 + tolerance_percent / 100)

    if classic:
        bound = min(bound, classic.elapsed)

    return min(
        (option for option in options if option.elapsed <= bound), key=Candidate.cost
    )
