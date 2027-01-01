"""Dojo test runner"""

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from time import monotonic, time

from affected import affected
from images import ImageTooLarge
from manifest import load_specs
from matrix import read_batch, write_plan, write_results
from plan import Plan, selected_tasks, write_lines
from report import Result, report
from runner import Runner, prepare_runtime


def parse_args():
    parser = argparse.ArgumentParser(prog="solve.sh", description=__doc__)

    parser.add_argument("dojo", type=Path, help="Dojo path")
    parser.add_argument("--since", metavar="REF", help="Base ref")
    parser.add_argument("--plan-only", action="store_true", help="Generate matrix")
    parser.add_argument("--batch", nargs=2, metavar=("PLAN", "ID"), help="Matrix job")

    parser.add_argument(
        "--only",
        action="append",
        metavar="MODULE/CHALLENGE",
        help="Challenge ID (repeatable)",
    )

    parser.add_argument(
        "--tests-dir",
        type=Path,
        default=Path("tests"),
        help="Test directory (default: tests)",
    )

    parser.add_argument(
        "--attempts",
        type=int,
        default=5,
        help="Max attempts (default: %(default)s)",
    )

    parser.add_argument(
        "--workers",
        type=int,
        default=0,
        help="Concurrent challenges (0 for auto)",
    )

    parser.add_argument(
        "--require-solve",
        action="store_true",
        help="Require private tests",
    )

    parser.add_argument(
        "--timeout",
        default="600",
        metavar="SECONDS",
        help="Test timeout (default: %(default)s seconds)",
    )

    parser.add_argument(
        "--results",
        type=Path,
        help="Results directory (default: <dojo>/../dojo-ci-results)",
    )

    args = parser.parse_args()

    if args.attempts < 1:
        parser.error("Invalid attempt count")

    if args.workers < 0:
        parser.error("Invalid worker count")

    return args


def select(args, specs, results):
    if args.batch:
        return read_batch(*args.batch)

    if args.only:
        return list(dict.fromkeys(args.only))

    if not args.since:
        return list(specs)

    changed = subprocess.check_output(
        ["git", "diff", "--name-only", "--relative", args.since, "--", "."],
        cwd=args.dojo,
        text=True,
    ).splitlines()

    write_lines(results / "changed.txt", changed)

    selected, reason = affected(args.dojo, specs.values(), changed, str(args.tests_dir))
    note = f" ({reason})" if reason else ""
    print(f"Affected: {len(selected)}/{len(specs)}{note}")

    return selected


def prepare_results(directory):
    directory.mkdir(parents=True, exist_ok=True)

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
        "tests.tsv",
        "run-one.sh",
    ):
        (directory / name).unlink(missing_ok=True)


def main():
    args = parse_args()
    args.dojo = args.dojo.resolve()
    results = args.results or args.dojo.parent / "dojo-ci-results"

    specs = load_specs(args.dojo)
    print(f"Challenges: {len(specs)}")

    if args.plan_only:
        results.mkdir(parents=True, exist_ok=True)
        selected = select(args, specs, results)
        write_plan(results, specs, selected)
        return 0

    prepare_results(results)

    if args.batch:
        batch = args.batch[1]
        batch_results = results / f"results-{batch}.json"
        batch_results.unlink(missing_ok=True)

    write_lines(results / "specs.jsonl", map(json.dumps, specs.values()))

    selected = select(args, specs, results)
    write_lines(results / "selected.txt", selected)

    plan = Plan()

    for task in selected_tasks(specs, selected, args.dojo / args.tests_dir):
        plan.add(task)

    plan.save(results)
    plan.check(args.require_solve)

    if not selected:
        print("No affected challenges")
        return 0

    cores = (
        os.process_cpu_count() if hasattr(os, "process_cpu_count") else os.cpu_count()
    )
    workers = args.workers or min(16, (cores or 4) * 4)

    print(
        f"Selected: {len(selected)}  Max workers: {workers}  Max attempts: {args.attempts}"
    )

    if not plan.runnable:
        print("No runnable tests")

    issues = []

    try:
        prepare_runtime(plan.runnable)
    except (ImageTooLarge, OSError, subprocess.CalledProcessError) as error:
        issues.append(str(error))

    runner = Runner(args.dojo, results, args.attempts, args.timeout)

    started_at = time()
    started = monotonic()

    if issues:
        outcomes = [Result(task.key, "missing") for task in plan.runnable]
    else:
        outcomes = list(runner.run(plan.runnable, workers))

    elapsed = int(monotonic() - started)

    outcomes.extend(Result(key, "untested") for key in plan.untested)

    if args.batch:
        write_results(batch_results, outcomes, plan.locked, started_at, issues)

    return report(
        outcomes,
        results,
        len(specs),
        elapsed,
        plan.locked,
        issues=issues,
        publish=not args.batch,
    )


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
