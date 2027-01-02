from dataclasses import dataclass
from heapq import heapify, heapreplace
from itertools import chain
from math import ceil, inf, isfinite, prod

if __package__:
    from .budgets import available_seconds, minutes, script_limits, shared_seconds
    from .estimates import Estimates, measured
    from .job_queue import Candidate, Job, Neighborhood, completion, evaluate
else:
    from budgets import available_seconds, minutes, script_limits, shared_seconds
    from estimates import Estimates, measured
    from job_queue import Candidate, Job, Neighborhood, completion, evaluate

GIB = 1024**3
EXACT_SEARCH_SIZE = 65_536
LOCAL_SEARCH_SIZE = 1_536


def tolerance(settings):
    if settings.objective == "speed":
        return 0

    if settings.objective == "economy":
        return max(15, settings.tolerance_percent)

    return settings.tolerance_percent


class Forecast:
    def __init__(self, workers, budgets, history, images, *, config):
        estimates = Estimates(history)
        auto_workers = not config.scheduler.workers

        self.workers = workers
        self.budgets = budgets
        self.config = config
        self.history = history
        self.images = images
        self.timeout = config.runtime.timeout_minutes
        self.scripts = {}
        self.limits = {}
        self.capacity = {}
        self.duration = {}
        self.startup = {}
        self.unlock_seconds = {}
        self.download = {}

        # Only images with sibling scripts need a second, per-script forecast.
        shared_images = set()
        if workers > 1:
            shared_images = {task.image for task in budgets if len(task.tests) > 1}

        for task in budgets:
            if task.image in shared_images:
                self.duration[task], self.scripts[task] = estimates.durations(task)
                self.limits[task] = tuple(
                    script_limits(task, test, config) for test in task.tests
                )
            elif len(task.tests) == 1:
                self.duration[task] = estimates.script_seconds(task, task.tests[0])
            else:
                self.duration[task], _ = estimates.durations(task)

            if task.image in self.startup:
                continue

            info = history.get("images", {}).get(task.image, {})
            metadata = images.get(task.image, {})

            # Concurrency history informs execution estimates only. The retry
            # budget always uses the configured worker count.
            hint = measured(metadata.get("worker_hint", info.get("worker_hint")), 0)
            capacity = int(hint) if auto_workers and hint >= 1 else workers
            self.capacity[task.image] = min(workers, capacity)

            size = metadata.get("estimate_bytes")
            size = measured(size, measured(info.get("estimate_bytes"), None))

            # Use the observed pull rate for cold images until this image has timings.
            setup = measured(
                info.get("plain_setup_seconds"), measured(info.get("setup_seconds"), 30)
            )
            with_unlock = measured(info.get("unlock_setup_seconds"), setup)
            self.unlock_seconds[task.image] = max(0, with_unlock - setup)
            pull = measured(info.get("pull_seconds"), None)
            if pull is None:
                pull = 23 * size / GIB if size is not None else 38

            self.startup[task.image] = setup + pull
            self.download[task.image] = size or 0

    def with_budgets(self, budgets):
        return Forecast(
            self.workers, budgets, self.history, self.images, config=self.config
        )

    def startup_time(self, tasks):
        image = tasks[0].image
        extra = self.unlock_seconds[image]
        if extra and any(task.needs_unlock for task in tasks):
            return self.startup[image] + extra

        return self.startup[image]

    def can_share(self, tasks, budget):
        if not budget or not self.timeout:
            return True

        timeout = minutes(budget) if self.timeout == "auto" else self.timeout
        limits = chain.from_iterable(self.limits[t] for t in tasks)
        return shared_seconds(limits, self.workers) <= available_seconds(timeout)

    def script_time(self, tasks):
        durations = [seconds for task in tasks for seconds in self.scripts[task]]
        capacity = self.capacity[tasks[0].image]
        if len(durations) <= capacity:
            return max(durations)

        durations.sort(reverse=True)

        # The first wave starts together. A later script can extend the
        # longest one only if the other workers stay busy long enough.
        peak = durations[0]
        if sum(durations) + (capacity - 1) * durations[capacity] <= capacity * peak:
            return peak

        return completion(durations, capacity)

    def job(self, tasks):
        image = tasks[0].image
        budget = completion([self.budgets[t] for t in tasks], self.workers)

        if tasks[0] in self.scripts and self.can_share(tasks, budget):
            execution = self.script_time(tasks)
        else:
            execution = completion(
                [self.duration[t] for t in tasks], self.capacity[image]
            )

        return Job(
            tasks, self.startup_time(tasks) + execution, self.download[image], budget
        )


class Group:
    def __init__(self, tasks, forecast, limit):
        image = tasks[0].image
        self.forecast = forecast
        self.workers = forecast.workers
        self.capacity = forecast.capacity[image]
        self.startup = forecast.startup[image]
        self.download = forecast.download[image]

        self.tasks = sorted(tasks, key=lambda t: (-forecast.duration[t], t.key))
        self.seconds = [forecast.duration[t] for t in self.tasks]
        self.budgets = [forecast.budgets[t] for t in self.tasks]
        self.same_budget = self.budgets.count(self.budgets[0]) == len(tasks)
        self.uniform = self.same_budget and self.seconds[0] == self.seconds[-1]
        self.by_budget = self.tasks

        if not self.same_budget:
            self.by_budget = sorted(self.tasks, key=lambda t: -forecast.budgets[t])

        self.multiple = tasks[0] in forecast.scripts and any(
            len(t.tests) > 1 for t in tasks
        )
        self.uniform_limits = False
        self.uniform_time = None
        self.peaks = self.seconds
        self.maximum = ceil(len(tasks) / self.capacity)

        if self.multiple:
            self.prepare_scripts()

        # No job count below this bound can fit all the requested attempts.
        if self.same_budget and isfinite(limit) and self.budgets[0]:
            per_worker = limit // self.budgets[0]
            self.minimum = ceil(len(tasks) / (per_worker * self.workers))
        else:
            self.minimum = max(1, ceil(sum(self.budgets) / (limit * self.workers)))

    def prepare_scripts(self):
        scripts = self.forecast.scripts
        limits = self.forecast.limits
        self.peaks = [max(scripts[t]) for t in self.tasks]

        # Leave room to split another job if its scripts need a second wave.
        self.largest = max(len(t.tests) for t in self.tasks)
        width = max(1, self.capacity // self.largest)
        self.maximum = ceil(len(self.tasks) / width)

        if self.forecast.timeout not in ("auto", 0):
            return

        first = self.tasks[0]
        policies = limits[first]
        self.uniform_limits = len(set(policies)) == 1 and all(
            limits[t] == policies for t in self.tasks
        )

        if self.uniform_limits and self.uniform:
            times = scripts[first]
            if len(set(times)) == 1 and all(scripts[t] == times for t in self.tasks):
                self.uniform_time = times[0]

    def can_share(self, tasks, budget):
        return self.uniform_limits or (
            self.multiple and self.forecast.can_share(tasks, budget)
        )

    def round_robin(self, count):
        jobs = []

        for index in range(count):
            tasks = self.tasks[index::count]
            if self.same_budget:
                budget = ceil(len(tasks) / self.workers) * self.budgets[0]
            else:
                budget = completion(self.budgets[index::count], self.workers)

            if self.uniform_time is not None:
                waves = ceil(len(tasks) * self.largest / self.capacity)
                elapsed = waves * self.uniform_time
            elif self.can_share(tasks, budget):
                if len(tasks) * self.largest <= self.capacity:
                    elapsed = max(self.peaks[index::count])
                else:
                    elapsed = self.forecast.script_time(tasks)
            elif self.uniform:
                elapsed = ceil(len(tasks) / self.capacity) * self.seconds[0]
            else:
                elapsed = completion(self.seconds[index::count], self.capacity)

            startup = self.forecast.startup_time(tasks)
            jobs.append(Job(tasks, startup + elapsed, self.download, budget))

        return jobs

    def distribute(self, count, limit=inf):
        # Each worker receives one task before anyone receives a second.
        first_wave = self.capacity * count
        if self.uniform or first_wave >= len(self.tasks):
            return self.round_robin(count)

        batches = [self.tasks[i:first_wave:count] for i in range(count)]
        slots = [(self.seconds[i], i) for i in range(first_wave)]
        heapify(slots)

        reserved = []
        maximum = inf
        width = min(self.workers, ceil(len(self.tasks) / count))

        if self.same_budget:
            if self.budgets[0] and isfinite(limit):
                maximum = width * (limit // self.budgets[0])
        else:
            for index in range(count):
                loads = self.budgets[index:first_wave:count]
                loads.extend([0] * (width - self.capacity))
                heapify(loads)
                reserved.append(loads)

        # The slot index preserves worker and job order for simultaneous finishes.
        for i in range(first_wave, len(self.tasks)):
            seconds, slot = slots[0]
            batch = slot % count

            if len(batches[batch]) >= maximum:
                return self.round_robin(count)

            batches[batch].append(self.tasks[i])
            heapreplace(slots, (seconds + self.seconds[i], slot))

            if reserved:
                loads = reserved[batch]
                heapreplace(loads, loads[0] + self.budgets[i])

        elapsed = [0] * count
        if not self.uniform_limits:
            for seconds, slot in slots:
                batch = slot % count
                elapsed[batch] = max(elapsed[batch], seconds)

        jobs = []
        for index, tasks in enumerate(batches):
            if reserved:
                budget = max(reserved[index])
            else:
                budget = ceil(len(tasks) / width) * self.budgets[0]

            seconds = elapsed[index]
            if self.can_share(tasks, budget):
                seconds = self.forecast.script_time(tasks)

            startup = self.forecast.startup_time(tasks)
            jobs.append(Job(tasks, startup + seconds, self.download, budget))

        return jobs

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

    def feasible(self, count, limit):
        jobs = self.distribute(count, limit)

        if any(job.budget > limit for job in jobs):
            return self.fit_by_budget(count, limit)

        return jobs

    def profiles(self, maximum, limit):
        for count in range(self.minimum, min(self.maximum, maximum) + 1):
            if jobs := self.feasible(count, limit):
                yield jobs

    def search(self, settings, floor, maximum, limit, stats):
        # Every job runs at least its first task's longest script. Together
        # those scripts and total work give lower bounds on runner time.
        work = sum(self.seconds) / self.capacity
        by_duration = 0
        by_budget = 0
        bound = inf
        maximum = min(maximum, self.maximum)

        for count in range(1, maximum + 1):
            by_duration += self.peaks[count - 1]
            if self.same_budget:
                by_budget = by_duration
            elif self.multiple:
                by_budget += max(self.forecast.scripts[self.by_budget[count - 1]])
            else:
                by_budget += self.forecast.duration[self.by_budget[count - 1]]

            if count < max(self.minimum, floor):
                continue

            required = count * self.startup + max(work, min(by_duration, by_budget))
            if required / settings.max_parallel > bound + 1e-9:
                stats.pruned += maximum - count + 1
                break

            if jobs := self.feasible(count, limit):
                candidate = evaluate(jobs, settings.max_parallel)
                bound = min(bound, candidate.elapsed * (1 + tolerance(settings) / 100))
                stats.evaluated += 1
                yield candidate


@dataclass
class SearchStats:
    method: str = "branch-and-bound"
    evaluated: int = 0
    pruned: int = 0


def branch_and_bound(profiles, parallel, matrix_limit, floor, slack, stats):
    """Prune by mandatory jobs, critical path and total available worker time."""
    choices = [[evaluate(jobs, len(jobs)) for jobs in options] for options in profiles]
    # Visit fixed groups once at the top of the tree. An unavoidable slow
    # job makes extra splits in faster groups unhelpful.
    choices.sort(
        key=lambda options: (len(options) > 1, -max(item.elapsed for item in options))
    )
    critical = max(min(item.elapsed for item in options) for options in choices)
    for options in choices:
        options.sort(
            key=lambda item: (
                max(critical, item.elapsed, item.runner_seconds / parallel),
                item.cost(),
            )
        )

    # Minimum jobs, maximum jobs, runner seconds and longest job still to add.
    suffix = [(0, 0, 0, 0)] * (len(choices) + 1)
    for index in reversed(range(len(choices))):
        low, high, work, longest = suffix[index + 1]
        options = choices[index]
        sizes = [len(option.jobs) for option in options]
        suffix[index] = (
            low + min(sizes),
            high + max(sizes),
            work + min(option.runner_seconds for option in options),
            max(longest, min(option.elapsed for option in options)),
        )

    fastest = inf
    fastest_work = inf
    selected = []

    def visit(index, count, work, longest):
        nonlocal fastest, fastest_work
        remaining_min, remaining_max, remaining_work, remaining_peak = suffix[index]

        minimum_work = work + remaining_work
        lower_bound = max(longest, remaining_peak, minimum_work / parallel)
        if (
            count + remaining_min > matrix_limit
            or count + remaining_max < floor
            or lower_bound > fastest * (1 + slack / 100) + 1e-9
            or (lower_bound >= fastest and minimum_work > fastest_work + 1e-9)
        ):
            stats.pruned += 1
            return

        if index == len(choices):
            result = evaluate(chain.from_iterable(selected), parallel)
            fastest, fastest_work = min(
                (fastest, fastest_work), (result.elapsed, result.runner_seconds)
            )
            stats.evaluated += 1
            yield result
            return

        for option in choices[index]:
            selected.append(option.jobs)
            yield from visit(
                index + 1,
                count + len(option.jobs),
                work + option.runner_seconds,
                max(longest, option.elapsed),
            )
            selected.pop()

    yield from visit(0, 0, 0, 0)


def neighbors(position, profiles, step):
    for index, (current, options) in enumerate(zip(position, profiles, strict=True)):
        for delta in (-step, step):
            next_index = current + delta
            if 0 <= next_index < len(options):
                yield (*position[:index], next_index, *position[index + 1 :]), (index,)

    if step != 1:
        return

    # A saturated matrix can only grow a slow group by shrinking a different one.
    growing = [i for i, value in enumerate(position) if value + 1 < len(profiles[i])]
    donors = [i for i, value in enumerate(position) if value]
    growing.sort(key=lambda i: -max(j.seconds for j in profiles[i][position[i]]))
    donors.sort(key=lambda i: max(j.seconds for j in profiles[i][position[i] - 1]))

    for slow in growing[:8]:
        for donor in donors[:8]:
            if slow != donor:
                changed = list(position)
                changed[slow] += 1
                changed[donor] -= 1
                yield tuple(changed), (slow, donor)


def expand(profiles, parallel, matrix_limit, floor=1, slack=3, stats=None):
    """Search at decreasing step sizes, then trade jobs between image groups."""
    stats = stats or SearchStats()
    stats.method = "local"
    sizes = [[len(jobs) for jobs in options] for options in profiles]
    peaks = [
        [max(job.seconds for job in jobs) for jobs in options] for options in profiles
    ]
    minimum_peak = list(map(min, peaks))

    def count(position):
        return sum(group[value] for group, value in zip(sizes, position, strict=True))

    seen = {}

    def assess(position, nearby=None, changed=()):
        if nearby is None:
            jobs = chain.from_iterable(
                group[value] for group, value in zip(profiles, position, strict=True)
            )
            candidate = evaluate(jobs, parallel)
        else:
            candidate = nearby.replace((i, profiles[i][position[i]]) for i in changed)

        seen[position] = candidate.elapsed, candidate.cost()
        stats.evaluated += 1
        return candidate

    # Splitting one of several equal bottlenecks may save no time until all
    # have been split. Seed local search at each attainable concurrency wave.
    seed = [0] * len(profiles)
    target = floor
    while (jobs := count(seed)) <= matrix_limit:
        if jobs >= target:
            yield assess(tuple(seed))
            target = (jobs // parallel + 1) * parallel

        growth = [
            (peaks[i][value] - minimum_peak[i], -sizes[i][value], i)
            for i, value in enumerate(seed)
            if value + 1 < len(profiles[i])
        ]
        if not growth:
            break

        _, _, index = max(growth)
        seed[index] += 1

    if not seen:
        return

    current = min(seen, key=seen.get)
    nearby = None

    for by_cost in (False, True):
        if by_cost:
            bound = min(score[0] for score in seen.values()) * (1 + slack / 100)
            current = min(
                (p for p in seen if seen[p][0] <= bound), key=lambda p: seen[p][1]
            )

        step = max(1, max(map(len, profiles)) // 4)
        budget = LOCAL_SEARCH_SIZE if by_cost else 2 * LOCAL_SEARCH_SIZE // 3

        while step and len(seen) < budget:
            best = current
            total = count(current)
            for position, changed in neighbors(current, profiles, step):
                delta = sum(
                    sizes[i][position[i]] - sizes[i][current[i]] for i in changed
                )
                if not floor <= total + delta <= matrix_limit:
                    continue
                if position not in seen:
                    # For small matrices direct evaluation costs less than building an index.
                    if len(profiles) >= 16 and (
                        nearby is None or nearby.position != current
                    ):
                        nearby = Neighborhood(profiles, current, parallel)

                    yield assess(position, nearby, changed)

                elapsed, cost = seen[position]
                if by_cost:
                    if elapsed <= bound and cost < seen[best][1]:
                        best = position
                elif seen[position] < seen[best]:
                    best = position

                if len(seen) >= budget:
                    break

            if best == current:
                step //= 2
            current = best


def candidates(groups, forecast, settings, floor, limit, matrix_limit, stats=None):
    stats = stats or SearchStats()
    pools = [Group(group, forecast, limit) for group in groups]
    spare = matrix_limit - sum(pool.minimum for pool in pools)
    if spare < 0:
        return

    if sum(pool.maximum for pool in pools) < floor:
        for pool in pools:
            pool.maximum = min(len(pool.tasks), floor)

    if len(pools) == 1:
        yield from pools[0].search(settings, floor, matrix_limit, limit, stats)
        return

    profiles = [list(pool.profiles(pool.minimum + spare, limit)) for pool in pools]
    if not all(profiles):
        return

    search = (
        branch_and_bound if prod(map(len, profiles)) <= EXACT_SEARCH_SIZE else expand
    )
    yield from search(
        profiles,
        settings.max_parallel,
        matrix_limit,
        floor=floor,
        slack=tolerance(settings),
        stats=stats,
    )


def choose(options, classic, tolerance_percent, *, refine=None):
    """Keep only schedules that improve elapsed time or cost as the bound tightens."""
    bound = classic.elapsed if classic else inf
    frontier = []

    if classic:
        options = chain(options, (classic,))

    for option in options:
        if option.elapsed > bound:
            continue

        cost = option.cost()
        if any(
            item.elapsed <= option.elapsed and item.cost() <= cost for item in frontier
        ):
            continue

        bound = min(bound, option.elapsed * (1 + tolerance_percent / 100))
        frontier = [
            item
            for item in frontier
            if item.elapsed <= bound
            and (item.elapsed < option.elapsed or item.cost() < cost)
        ]
        frontier.append(option)

    best = min(frontier, key=Candidate.cost, default=None)
    if refine is None:
        return best

    # Retain the original time bound when comparing repacked schedules.
    for option in refine(best):
        if option.elapsed <= bound:
            bound = min(bound, option.elapsed * (1 + tolerance_percent / 100))
            frontier.append(option)

    def rank(option):
        unlocks = sum(
            any(task.needs_unlock for task in job.tasks) for job in option.jobs
        )
        return (*option.cost(), unlocks)

    return min(
        (item for item in frontier if item.elapsed <= bound), key=rank, default=None
    )
