import math
import os
import subprocess
import sys
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
from time import monotonic

from dispatch import ScriptQueue
from images import ensure_image
from plan import Task, Test
from report import FAILURE_REASONS, Attempt, Result
from workers import QueueBudget, WorkerLimit

BIN = Path(__file__).resolve().parent
NO_RETRY = 3


def prepare_images(
    tasks, *, pull_policy, disk_cleanup, disk_reserve_gib, metadata=None, workers=1
):
    capacity = min(workers, sum(len(task.tests) for task in tasks))
    images = []

    for image in sorted({task.image for task in tasks}):
        images.append(
            ensure_image(
                image,
                pull_policy=pull_policy,
                disk_cleanup=disk_cleanup,
                disk_reserve_gib=disk_reserve_gib,
                metadata=(metadata or {}).get(image),
                workers=capacity,
            )
        )

    return images


def check_runtime(tasks):
    for image in sorted({task.image for task in tasks if task.privileged}):
        print(f"Runtime check: {image}")
        subprocess.run([BIN / "preflight.sh", image], check=True)


def archive_attempt(logs, name, attempt):
    for suffix in (".log", ".init.log"):
        path = logs / f"{name}{suffix}"

        if path.exists():
            path.rename(logs / f"{name}.attempt-{attempt}{suffix}")


def read_verdict(key, status):
    value = status.read_text(errors="replace").strip() if status.exists() else ""

    if value in ("solved", "checked"):
        return value

    reason = f"invalid verdict {value!r}" if value else "no verdict"
    print(f"ERROR    {key}  ({reason}, exit 0)", file=sys.stderr)

    return "failed"


def read_timings(path, verdict, elapsed, reason=""):
    stages = {}

    if path.exists():
        for line in path.read_text(errors="replace").splitlines():
            phase, _, value = line.partition(" ")

            if phase not in ("init", "script", "cleanup"):
                print(line, file=sys.stderr)
                continue

            try:
                seconds = float(value.replace(",", "."))
            except ValueError:
                print(f"WARNING  Invalid {phase} duration", file=sys.stderr)
                continue

            if math.isfinite(seconds) and seconds >= 0:
                stages[phase] = round(seconds, 6)

        path.unlink()

    setup = max(0.0, elapsed - sum(stages.values()))
    return Attempt(verdict, setup=round(setup, 6), reason=reason, **stages)


@dataclass(frozen=True)
class Runner:
    dojo: Path
    results: Path
    attempts: int
    timeout: int
    init_timeout: int = 30
    engine: object = None

    def launch(self, task: Task, test: Test, env, output):
        if self.engine:
            return self.engine.run(self.dojo, task, test, env, output)

        process = subprocess.run(
            [BIN / "boot-and-run.sh", self.dojo, *task.arguments(test)],
            env=env,
            stdout=output,
            stderr=subprocess.STDOUT,
            check=False,
        )
        return process.returncode

    def advance(self, progress):
        task = progress.task
        test = progress.test
        attempt = len(progress.attempts) + 1
        name = task.key.replace("/", "~")

        if len(task.tests) > 1:
            # Keep script names distinct from the .init and .failure suffixes.
            script = test.path.name.replace("%", "%25").replace(".", "%2E")
            name += f".{test.scope}.{script}"

        logs = self.results / "logs"
        log = logs / f"{name}.log"
        init_log = logs / f"{name}.init.log"
        timings = self.results / "time" / f"{name}.stages"
        status = self.results / "status" / name
        failure = self.results / "status" / f"{name}.failure"

        if attempt > 1:
            archive_attempt(logs, name, attempt - 1)

        for path in (status, timings, failure):
            path.unlink(missing_ok=True)

        timeout = self.timeout if test.timeout is None else test.timeout
        init = self.init_timeout if test.init_timeout is None else test.init_timeout
        env = {
            **os.environ,
            "INIT_TIMEOUT": str(init),
            "TEST_TIMEOUT": str(timeout),
            "TEST_SCOPE": test.scope,
            "INIT_LOG": str(init_log),
            "TIMING_FILE": str(timings),
            "VERDICT_FILE": str(status),
            "FAILURE_FILE": str(failure),
        }

        started = monotonic()
        with log.open("w") as output:
            try:
                code = self.launch(task, test, env, output)
            except OSError as error:
                print(error, file=output)
                code = 125

        elapsed = monotonic() - started
        verdict = read_verdict(task.key, status) if code == 0 else "failed"
        reason = ""
        if verdict == "failed":
            if failure.exists():
                reason = failure.read_text().strip()
            elif code == 124:
                reason = "init-timeout"
            elif code in (0, 125):
                reason = "infrastructure"
            else:
                reason = "script"

        detail = read_timings(timings, verdict, elapsed, reason)
        progress.attempts.append(detail)
        progress.seconds += elapsed

        progress.retry = code not in (0, NO_RETRY) and attempt < (
            test.attempts or self.attempts
        )

        if verdict != "failed":
            return detail

        label = f"{task.key}/{test.identifier}"
        startup_failed = reason in ("init", "init-timeout")

        if startup_failed or not progress.retry:
            self.print_failure(label, attempt, code, reason, log, init_log)

        if progress.retry:
            print(f"RETRY    {label}  (attempt {attempt + 1})")

        return detail

    @staticmethod
    def print_failure(label, attempt, code, reason, log, init_log):
        message = f"FAILED   {label}"
        if reason in ("init", "init-timeout"):
            stage = FAILURE_REASONS[reason]
            message += f"  ({stage}, attempt {attempt}, exit {code})"
            if init_log.is_file():
                message += "\n" + init_log.read_text(errors="replace")

        output = log.read_text(errors="replace")
        print(f"{message.rstrip()}\n{output}".rstrip(), file=sys.stderr)

    def record(self, result: Result):
        name = result.key.replace("/", "~")

        (self.results / "status" / name).write_text(f"{result.verdict}\n")
        (self.results / "time" / name).write_text(f"{result.seconds}\n")

        for test in result.tests:
            if test.flaky:
                label = (
                    result.key
                    if len(result.tests) == 1
                    else f"{result.key}/{test.identifier}"
                )
                print(f"FLAKY    {label}  (attempt {test.attempts})")

        if result.passed:
            print(f"{result.verdict.upper():<9}{result.key}")

    def run(
        self,
        tasks,
        workers,
        *,
        adaptive=False,
        history=None,
        timings=None,
        metadata=None,
        budget=None,
    ):
        if not tasks:
            return

        budget = budget or QueueBudget()
        ready = ScriptQueue(tasks, workers, timings or {}, budget.defer_retries)
        capacity = ready.capacity
        metadata = metadata if metadata is not None else {}
        limit = None

        if adaptive and capacity > 1:
            limit = WorkerLimit(capacity, history or {}, metadata)

        pending = {}
        peak = 0

        with ThreadPoolExecutor(max_workers=capacity) as pool:
            while ready or pending:
                slots = capacity
                if limit and ready and monotonic() < budget.full_speed_at:
                    slots = limit.adjust()

                while ready and len(pending) < slots:
                    progress = ready.take()
                    pending[pool.submit(self.advance, progress)] = progress

                peak = max(peak, len(pending))
                timeout = 1 if ready and slots < capacity else None
                done, _ = wait(pending, timeout, FIRST_COMPLETED)

                for future in done:
                    progress = pending.pop(future)
                    task = progress.task

                    try:
                        detail = future.result()
                    except OSError as error:
                        print(f"ERROR    {task.key}  ({error})", file=sys.stderr)
                        detail = Attempt("failed", reason="infrastructure")
                        progress.attempts.append(detail)
                        progress.retry = False

                    if limit:
                        limit.observe(detail.setup)

                    result = ready.finish(progress)
                    if result is None:
                        continue

                    if self.engine:
                        self.engine.discard(self.dojo, task.key)

                    self.record(result)
                    yield result

        metadata["workers"] = peak
        if limit:
            if capacity == workers:
                metadata["worker_hint"] = limit.limit
            if limit.startup is not None:
                metadata["startup_seconds"] = round(limit.startup, 4)
