import math
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from time import monotonic

from images import ensure_image
from plan import Task, Test
from report import Attempt, Result, TestResult

BIN = Path(__file__).resolve().parent
NO_RETRY = 3


def worker_count(requested):
    if requested:
        return requested

    cores = (
        os.process_cpu_count() if hasattr(os, "process_cpu_count") else os.cpu_count()
    )

    return min(16, (cores or 4) * 4)


def prepare_images(
    tasks, *, pull_policy, disk_cleanup, disk_reserve_gib, metadata=None, workers=1
):
    images = []

    for image in sorted({task.image for task in tasks}):
        images.append(
            ensure_image(
                image,
                pull_policy=pull_policy,
                disk_cleanup=disk_cleanup,
                disk_reserve_gib=disk_reserve_gib,
                metadata=(metadata or {}).get(image),
                workers=min(workers, len(tasks)),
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


def read_timings(path, verdict, elapsed):
    stages = {}

    if path.exists():
        for line in path.read_text(errors="replace").splitlines():
            phase, _, value = line.partition(" ")

            if phase not in ("init", "script", "cleanup"):
                print(line, file=sys.stderr)
                continue

            seconds = float(value.replace(",", "."))

            if math.isfinite(seconds) and seconds >= 0:
                stages[phase] = round(seconds, 6)

        path.unlink()

    setup = max(0.0, elapsed - sum(stages.values()))
    return Attempt(verdict, setup=round(setup, 6), **stages)


@dataclass(frozen=True)
class Runner:
    dojo: Path
    results: Path
    attempts: int
    timeout: int
    init_timeout: int = 30

    def run_test(self, task: Task, test: Test) -> TestResult:
        name = task.key.replace("/", "~")

        if len(task.tests) > 1:
            name += f".{test.scope}.{test.path.name}"

        logs = self.results / "logs"
        log = logs / f"{name}.log"
        init_log = logs / f"{name}.init.log"
        timings = self.results / "time" / f"{name}.stages"
        status = self.results / "status" / name

        init_timeout = (
            self.init_timeout if test.init_timeout is None else test.init_timeout
        )
        timeout = self.timeout if test.timeout is None else test.timeout
        attempts = self.attempts if test.attempts is None else test.attempts

        env = {
            **os.environ,
            "INIT_TIMEOUT": str(init_timeout),
            "TEST_TIMEOUT": str(timeout),
            "TEST_SCOPE": test.scope,
            "INIT_LOG": str(init_log),
            "TIMING_FILE": str(timings),
            "VERDICT_FILE": str(status),
        }

        started = monotonic()
        details = []

        for attempt in range(1, attempts + 1):
            if attempt > 1:
                archive_attempt(logs, name, attempt - 1)

            status.unlink(missing_ok=True)
            timings.unlink(missing_ok=True)
            attempt_start = monotonic()

            with log.open("w") as output:
                process = subprocess.run(
                    [BIN / "boot-and-run.sh", self.dojo, *task.arguments(test)],
                    env=env,
                    stdout=output,
                    stderr=subprocess.STDOUT,
                    check=False,
                )

            elapsed = monotonic() - attempt_start
            verdict = (
                read_verdict(task.key, status) if process.returncode == 0 else "failed"
            )
            details.append(read_timings(timings, verdict, elapsed))

            if process.returncode in (0, NO_RETRY):
                break

            if attempt < attempts:
                print(f"RETRY    {task.key}/{test.identifier}  (attempt {attempt + 1})")

        elapsed = round(monotonic() - started, 6)
        result = TestResult(
            test.path.name,
            verdict,
            elapsed,
            len(details),
            test.scope,
            tuple(details),
        )

        if verdict == "failed":
            print(f"FAILED   {task.key}/{test.identifier}", file=sys.stderr)
            print(log.read_text(errors="replace"), end="", file=sys.stderr)

        return result

    def run_one(self, task: Task) -> Result:
        started = monotonic()
        tests = tuple(self.run_test(task, test) for test in task.tests)
        elapsed = round(monotonic() - started, 6)

        verdict = Result.test_verdict(tests)
        attempts = max(test.attempts for test in tests)

        return Result(task.key, verdict, elapsed, attempts, tests)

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

    def run(self, tasks, workers):
        with ThreadPoolExecutor(max_workers=workers) as pool:
            pending = {pool.submit(self.run_one, task): task for task in tasks}

            for future in as_completed(pending):
                task = pending[future]

                try:
                    result = future.result()
                except OSError as error:
                    print(f"ERROR    {task.key}  ({error})", file=sys.stderr)
                    result = Result(task.key, "failed")

                self.record(result)
                yield result
