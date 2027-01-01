from bisect import bisect_left
from dataclasses import dataclass
from heapq import heapify, heapreplace
from itertools import chain
from operator import attrgetter

CHECKPOINT_INTERVAL = 16


def completion(durations, parallel):
    """Simulate a queue where the first free worker takes the next item."""
    if len(durations) <= parallel:
        return max(durations, default=0)

    slots = list(durations[:parallel])
    heapify(slots)

    for seconds in durations[parallel:]:
        heapreplace(slots, slots[0] + seconds)

    return max(slots)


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
    ordered = sorted(jobs, key=attrgetter("seconds"), reverse=True)
    seconds = [job.seconds for job in ordered]
    if len(seconds) <= parallel:
        elapsed = seconds[0] if seconds else 0
    else:
        elapsed = completion(seconds, parallel)
        if seconds[0] != seconds[-1]:
            elapsed = max(elapsed, completion(seconds[::-1], parallel))

    return Candidate(
        ordered, elapsed, sum(seconds), sum(job.download for job in ordered)
    )


class QueuePrefixes:
    """Snapshot the worker heap every 16 jobs in one launch order."""

    def __init__(self, times, parallel):
        self.parallel = parallel
        self.states = []

        if len(times) <= parallel:
            return

        slots = [0] * parallel
        for start in range(0, len(times), CHECKPOINT_INTERVAL):
            self.states.append(slots.copy())
            for value in times[start : start + CHECKPOINT_INTERVAL]:
                heapreplace(slots, slots[0] + value)

    def finish(self, times, unchanged):
        checkpoint = min(unchanged // CHECKPOINT_INTERVAL, len(self.states) - 1)
        if checkpoint <= 0:
            return completion(times, self.parallel)

        slots = self.states[checkpoint].copy()
        for value in times[checkpoint * CHECKPOINT_INTERVAL :]:
            heapreplace(slots, slots[0] + value)

        return max(slots)


class Neighborhood:
    """Evaluate nearby schedules by replacing just the changed groups."""

    def __init__(self, profiles, position, parallel):
        self.position = position
        self.groups = [group[i] for group, i in zip(profiles, position, strict=True)]

        # Equal durations retain the same order as evaluate's stable sort.
        self.keys = sorted(
            (-job.seconds, group, index)
            for group, jobs in enumerate(self.groups)
            for index, job in enumerate(jobs)
        )
        self.jobs = [self.groups[group][i] for _, group, i in self.keys]
        self.download = sum(job.download for job in self.jobs)
        self.times = [job.seconds for job in self.jobs]
        self.forward = QueuePrefixes(self.times, parallel)
        self.reverse = QueuePrefixes(self.times[::-1], parallel)
        self.timings = {}

    def replace(self, changes):
        keys = self.keys.copy()
        jobs = self.jobs.copy()
        times = self.times.copy()
        front = back = len(keys)
        download = self.download

        for group, replacement in changes:
            for index, old in enumerate(self.groups[group]):
                rank = bisect_left(keys, (-old.seconds, group, index))
                download -= old.download
                keys.pop(rank)
                jobs.pop(rank)
                times.pop(rank)
                front = min(front, rank)
                back = min(back, len(keys) - rank)

            for index, job in enumerate(replacement):
                key = (-job.seconds, group, index)
                rank = bisect_left(keys, key)
                front = min(front, rank)
                back = min(back, len(keys) - rank)
                download += job.download
                keys.insert(rank, key)
                jobs.insert(rank, job)
                times.insert(rank, job.seconds)

        # Different image splits can generate the very same queue.
        signature = tuple(times)
        if signature not in self.timings:
            self.timings[signature] = max(
                self.forward.finish(times, front),
                self.reverse.finish(times[::-1], back),
            )

        return Candidate(jobs, self.timings[signature], sum(times), download)


def lanes(jobs, parallel):
    """Predict the ordered job indices on each concurrently active runner."""
    count = min(len(jobs), parallel)
    queues = [[] for _ in range(count)]
    slots = [(0, index) for index in range(count)]
    loads = [0] * count

    for index, job in enumerate(jobs):
        start, runner = slots[0]
        queues[runner].append(index)
        loads[runner] = start + job.seconds
        heapreplace(slots, (loads[runner], runner))

    return queues, loads


def launch(jobs, parallel):
    """Shorten the longest queue by moving or swapping jobs with another queue."""
    if parallel == 1 or len(jobs) <= parallel:
        return jobs

    queues, loads = lanes(jobs, parallel)
    initial = max(loads)

    for _ in range(8):
        slow = loads.index(max(loads))
        gain = 0

        for runner, queue in enumerate(queues):
            gap = loads[slow] - loads[runner]
            if gap <= 0:
                continue

            for first in queues[slow]:
                for second in chain(queue, (None,)):
                    delta = jobs[first].seconds - (
                        jobs[second].seconds if second is not None else 0
                    )
                    saving = min(delta, gap - delta)
                    if saving > gain:
                        gain = saving
                        move = first, second, runner, delta

        if gain <= 0:
            break

        first, second, runner, delta = move
        queues[slow].remove(first)
        queues[runner].append(first)
        if second is not None:
            queues[runner].remove(second)
            queues[slow].append(second)

        loads[slow] -= delta
        loads[runner] += delta

    if max(loads) < initial:
        starts = []
        for queue in queues:
            start = 0
            for index in sorted(queue):
                starts.append((start, index))
                start += jobs[index].seconds

        proposed = [jobs[index] for _, index in sorted(starts)]
        if completion([job.seconds for job in proposed], parallel) < initial:
            return proposed

    return jobs
