#!/usr/bin/env python3

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
from pathlib import Path
from time import monotonic, time

from affected import affected
from batches import load_plan, verify_assignment, write_plan
from images import ImageError, exit_snapshot
from manifest import load_specs
from matrix import Checkpoint
from plan import Plan, selected_tasks, write_lines
from report import Result, report
from runner import Runner, check_runtime, prepare_images, worker_count


def challenge_keys(values):
    keys = (key for value in values for key in value.split())
    return list(dict.fromkeys(keys))


def parse_args():
    parser = argparse.ArgumentParser(
        prog="solve.sh", description="Plan or run dojo tests."
    )
    parser.add_argument("dojo", type=Path, help="Dojo path")
    parser.add_argument("--results", type=Path, help="Results directory")
    parser.add_argument("--tests-dir", type=Path, default=Path("tests"))
    parser.add_argument("--since", metavar="REF", help="Base ref")
    parser.add_argument(
        "--only", action="append", default=[], metavar="MODULE/CHALLENGE"
    )
    parser.add_argument(
        "--require-solve", action="store_true", help="Require private tests"
    )

    matrix = parser.add_argument_group("matrix")
    matrix.add_argument("--plan-only", action="store_true", help="Generate matrix")
    matrix.add_argument("--batch", nargs=2, metavar=("PLAN", "ID"), help="Matrix job")
    matrix.add_argument(
        "--isolate", action="append", default=[], metavar="MODULE/CHALLENGE"
    )
    matrix.add_argument(
        "--max-parallel", type=int, default=0, help="Concurrent jobs (0 for 8)"
    )
    matrix.add_argument("--target-jobs", type=int, default=0)
    matrix.add_argument("--challenges-per-job", type=int, default=0)
    matrix.add_argument(
        "--timeout-minutes", type=int, default=60, help="Job timeout (0 for auto)"
    )
    matrix.add_argument("--expect-unlock", action="store_true", help=argparse.SUPPRESS)
    matrix.add_argument("--missing-key", action="store_true", help=argparse.SUPPRESS)

    run = parser.add_argument_group("execution")
    run.add_argument("--attempts", type=int, default=5, help="Max attempts per test")
    run.add_argument(
        "--workers", type=int, default=0, help="Concurrent challenges (0 for auto)"
    )
    run.add_argument("--init-timeout", type=int, default=30, metavar="SECONDS")
    run.add_argument("--timeout", type=int, default=600, metavar="SECONDS")
    run.add_argument("--pull-policy", choices=("missing", "always"), default="missing")
    run.add_argument(
        "--disk-cleanup", choices=("auto", "always", "never"), default="never"
    )
    run.add_argument("--disk-reserve-gib", type=float, default=0)
    run.add_argument("--summary-mode", choices=("auto", "compact"), default="auto")

    args = parser.parse_args()
    args.only = challenge_keys(args.only)
    args.isolate = challenge_keys(args.isolate)

    if args.attempts < 1:
        parser.error("Invalid attempt count")

    if args.workers < 0:
        parser.error("Invalid worker count")

    if args.timeout < 1 or args.init_timeout < 1 or args.timeout_minutes < 0:
        parser.error("Invalid timeout")

    if args.max_parallel < 0:
        parser.error("Invalid max-parallel")

    if not math.isfinite(args.disk_reserve_gib) or args.disk_reserve_gib < 0:
        parser.error("Invalid disk-reserve-gib")

    return args


def select(args, specs, results):
    if args.only:
        print("Selection · Explicit challenge IDs")
        return args.only

    if not args.since:
        print("Selection · All challenges")
        return list(specs)

    changed = subprocess.check_output(
        ["git", "diff", "--name-only", "--relative", args.since, "--", "."],
        cwd=args.dojo,
        text=True,
    ).splitlines()

    write_lines(results / "changed.txt", changed)

    selected, reason = affected(args.dojo, specs.values(), changed, str(args.tests_dir))
    print(f"Selection · {reason or args.since} · Affected {len(selected)}/{len(specs)}")

    return selected


def prepare_results(directory):
    for name in ("logs", "status", "time"):
        path = directory / name

        if path.exists():
            shutil.rmtree(path)

        path.mkdir()

    for name in (
        "changed.txt",
        "selected.txt",
        "locked-solves.txt",
        "no-solve.txt",
        "unusable-public-tests.txt",
        "untested.txt",
        "plan.tsv",
        "summary.tsv",
        "summary.json",
        "tests.tsv",
        "run-one.sh",
    ):
        (directory / name).unlink(missing_ok=True)


def execute(args, directory, plan, total, workers, checkpoint=None):
    print(f"Max workers: {workers}  Max attempts: {args.attempts}")

    if not plan.runnable:
        print("No runnable tests")

    issues = []
    outcomes = []
    metadata = {}
    images = []
    setup_start = time()

    if checkpoint:
        metadata["image"] = plan.runnable[0].image
        setup_start = checkpoint.started
        checkpoint.write(outcomes, issues, metadata)

    try:
        images = prepare_images(
            plan.runnable,
            pull_policy=args.pull_policy,
            disk_cleanup=args.disk_cleanup,
            disk_reserve_gib=args.disk_reserve_gib,
        )
        check_runtime(plan.runnable)
    except ImageError as error:
        metadata.update(error.metadata)
        issues.append(str(error))
    except (OSError, subprocess.CalledProcessError) as error:
        issues.append(str(error))

    if checkpoint and images:
        metadata.update(images[0])

    pull_seconds = sum(image["pull_seconds"] for image in images)
    if not images:
        pull_seconds = metadata.get("pull_seconds", 0)

    metadata["setup_seconds"] = max(0, round(time() - setup_start - pull_seconds, 3))
    started = monotonic()

    if issues:
        outcomes.extend(Result(task.key, "missing") for task in plan.runnable)
    else:
        runner = Runner(
            args.dojo, directory, args.attempts, args.timeout, args.init_timeout
        )

        for result in runner.run(plan.runnable, workers):
            outcomes.append(result)

            if checkpoint:
                metadata["execution_seconds"] = round(monotonic() - started, 3)
                checkpoint.write(outcomes, issues, metadata)

    metadata["execution_seconds"] = round(monotonic() - started, 3)
    outcomes.extend(Result(key, "untested") for key in plan.untested)

    if plan.runnable:
        metadata["exit_storage"] = exit_snapshot()

    if checkpoint:
        checkpoint.write(outcomes, issues, metadata, complete=True)
    else:
        metadata["images"] = images

    return report(
        outcomes,
        directory,
        total,
        int(metadata["execution_seconds"]),
        plan.locked,
        issues=issues,
        publish=checkpoint is None,
        summary_mode=args.summary_mode,
        metadata={
            "images": len({task.image for task in plan.runnable}),
            "jobs": int(bool(plan.runnable)),
            "batches": {"local": metadata} if plan.runnable else {},
        },
    )


def main():
    args = parse_args()
    args.dojo = args.dojo.resolve()
    directory = args.results or args.dojo.parent / "dojo-ci-results"
    directory.mkdir(parents=True, exist_ok=True)

    specs = load_specs(args.dojo)
    workers = worker_count(args.workers)
    checkpoint = None

    if not args.plan_only:
        prepare_results(directory)

    if args.batch:
        path, batch = args.batch
        data = load_plan(path)

        if batch not in data["batches"]:
            sys.exit(f"Unknown job: {batch}")

        if str(args.tests_dir) != data["tests_dir"]:
            sys.exit(f"Job {batch} · Test directory differs from plan")

        selected = data["batches"][batch]
        output = directory / f"results-{batch}.json"
        output.unlink(missing_ok=True)
        started = float(os.getenv("DOJO_CI_JOB_START", time()))
        checkpoint = Checkpoint(output, data["generation"], batch, started)
    else:
        selected = select(args, specs, directory)

    for key in args.isolate:
        if key not in specs:
            sys.exit(f"Unknown challenge: {key}")

    plan = Plan()

    for task in selected_tasks(specs, selected, args.dojo / args.tests_dir):
        plan.add(task, expect_unlock=args.plan_only and args.expect_unlock)

    if args.plan_only:
        write_plan(directory, len(specs), selected, plan, args, workers)
        return 0

    write_lines(directory / "specs.jsonl", map(json.dumps, specs.values()))
    write_lines(directory / "selected.txt", selected)
    plan.save(directory)

    if checkpoint:
        verify_assignment(data, batch, plan.runnable)
        # Coverage errors already belong to the final check. Keep the other
        # challenges in this batch runnable.
        if args.require_solve and not data["require_solve"]:
            plan.check(require_solve=True)
    else:
        plan.check(args.require_solve)

    if not selected:
        print("No affected challenges")
        return 0

    return execute(args, directory, plan, len(specs), workers, checkpoint)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        if output := os.getenv("GITHUB_OUTPUT"):
            with Path(output).open("a") as stream:
                print(f"error={' '.join(str(error).splitlines())}", file=stream)

        sys.exit(str(error))
