from collections import deque
from dataclasses import dataclass, field
from heapq import heapreplace
from operator import itemgetter

from estimates import Estimates
from plan import Task
from report import Attempt, Result, TestResult


@dataclass(slots=True)
class Progress:
    task: Task
    index: int
    attempts: list[Attempt] = field(default_factory=list)
    seconds: float = 0.0
    retry: bool = False
    worker: int = 0

    @property
    def test(self):
        return self.task.tests[self.index]

    def result(self):
        return TestResult(
            self.test.path.name,
            self.attempts[-1].verdict,
            round(self.seconds, 6),
            len(self.attempts),
            self.test.scope,
            tuple(self.attempts),
        )


class Challenge:
    def __init__(self, task):
        self.task = task
        self.tests = [None] * len(task.tests)
        self.remaining = len(task.tests)

    def finish(self, progress):
        self.tests[progress.index] = progress.result()
        self.remaining -= 1

        if self.remaining:
            return None

        tests = tuple(self.tests)
        return Result(
            self.task.key,
            Result.test_verdict(tests),
            round(sum(test.seconds for test in tests), 6),
            max(test.attempts for test in tests),
            tests,
        )


def assign_scripts(tasks, capacity, timings):
    """Give each worker a longest-first queue balanced by estimated load."""
    estimates = Estimates(timings)
    scripts = [
        Progress(task, index) for task in tasks for index in range(len(task.tests))
    ]

    if estimates.empty:
        return [deque(scripts[i::capacity]) for i in range(capacity)]

    ordered = [
        (estimates.script_seconds(item.task, item.test), item) for item in scripts
    ]
    ordered.sort(key=itemgetter(0), reverse=True)

    queues = [deque() for _ in range(capacity)]
    loads = [(0, worker) for worker in range(capacity)]

    for seconds, item in ordered:
        elapsed, worker = loads[0]
        queues[worker].append(item)
        heapreplace(loads, (elapsed + seconds, worker))

    return queues


class ScriptQueue:
    """Only the dispatcher mutates the queues, including work stolen by idle workers."""

    def __init__(self, tasks, workers, timings, shared):
        self.shared = shared
        self.challenges = {task.key: Challenge(task) for task in tasks}
        self.ready = deque()

        if shared:
            self.unstarted = sum(len(task.tests) for task in tasks)
            self.capacity = min(workers, self.unstarted)
            self.queues = assign_scripts(tasks, self.capacity, timings)
            self.idle = deque(range(self.capacity))
        else:
            self.capacity = min(workers, len(tasks))
            self.ready.extend(Progress(task, 0) for task in tasks)
            self.unstarted = 0

    def __bool__(self):
        return bool(self.unstarted or self.ready)

    def take(self):
        if not self.unstarted:
            return self.ready.popleft()

        worker = self.idle.popleft()
        queue = self.queues[worker]
        if not queue:
            # The worker finished early. Steal from the longest remaining queue.
            queue = max(self.queues, key=len)

        self.unstarted -= 1
        progress = queue.popleft()
        progress.worker = worker
        return progress

    def finish(self, progress):
        if self.shared and self.unstarted:
            self.idle.append(progress.worker)

        if progress.retry:
            if self.shared:
                self.ready.append(progress)
            else:
                self.ready.appendleft(progress)
            return None

        challenge = self.challenges[progress.task.key]
        result = challenge.finish(progress)
        if result:
            del self.challenges[progress.task.key]
        elif not self.shared:
            self.ready.appendleft(Progress(progress.task, progress.index + 1))

        return result
