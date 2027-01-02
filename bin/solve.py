#!/usr/bin/env python3

import argparse
import json
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from time import monotonic, time

from affected import affected
from batches import assigned_tasks, load_plan, write_plan
from checkout import Checkout
from config import Config, load_config
from history import apply_measurements, read_history
from images import ImageError, exit_snapshot, inspect_images, worker_count
from manifest import load_specs
from matrix import Checkpoint
from plan import Plan, discover_tests, selected_tasks, write_lines
from report import Result, report
from runner import Runner, check_runtime, prepare_images
from storage import track_storage
from workers import QueueBudget


def challenge_keys(values):
    keys = (key for value in values for key in value.split())
    return list(dict.fromkeys(keys))


def parse_args():
    parser = argparse.ArgumentParser(
        prog="solve.sh", description="Plan or run dojo tests."
    )
    parser.add_argument("dojo", type=Path, help="Dojo path")
    parser.add_argument("--results", type=Path, help="Results directory")
    parser.add_argument(
        "--tests-dir", action="append", type=Path, help="Test directory"
    )
    parser.add_argument("--since", metavar="REF", help="Base ref")
    parser.add_argument(
        "--only", action="append", default=[], metavar="MODULE/CHALLENGE"
    )
    parser.add_argument("--require-solve", action="store_true", default=None)
    parser.add_argument("--explain", action="store_true", help="Print scheduling costs")
    parser.add_argument("--history", type=Path, help="Local timing history")

    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--validate", action="store_true", help="Check manifests and settings"
    )
    mode.add_argument("--plan-only", action="store_true", help="Generate matrix")
    mode.add_argument("--batch", nargs=2, metavar=("PLAN", "ID"), help="Matrix job")

    matrix = parser.add_argument_group("matrix")
    matrix.add_argument(
        "--isolate", action="append", default=[], metavar="MODULE/CHALLENGE"
    )
    matrix.add_argument("--objective", choices=("balanced", "speed", "economy"))
    matrix.add_argument("--max-parallel", type=int, help="Concurrent jobs")
    matrix.add_argument("--target-jobs", type=int)
    matrix.add_argument("--challenges-per-job", type=int)
    matrix.add_argument(
        "--timeout-minutes", type=int, help="Job timeout (0 for GitHub default)"
    )
    matrix.add_argument("--expect-unlock", action="store_true", help=argparse.SUPPRESS)
    matrix.add_argument("--missing-key", action="store_true", help=argparse.SUPPRESS)
    matrix.add_argument("--workflow", action="store_true", help=argparse.SUPPRESS)

    run = parser.add_argument_group("execution")
    run.add_argument("--engine", choices=("auto", "docker", "cli"))
    run.add_argument("--attempts", type=int, help="Max attempts per script")
    run.add_argument("--workers", type=int, help="Concurrent scripts")
    run.add_argument("--init-timeout", type=int, metavar="SECONDS")
    run.add_argument(
        "--timeout", "--test-timeout", dest="test_timeout", type=int, metavar="SECONDS"
    )
    run.add_argument("--solve-timeout", type=int, metavar="SECONDS")
    run.add_argument("--pull-policy", choices=("missing", "always"))
    run.add_argument("--disk-cleanup", choices=("auto", "always", "never"))
    run.add_argument("--disk-reserve-gib", type=float)
    run.add_argument("--summary-mode", choices=("auto", "compact", "full"))

    args = parser.parse_args()
    args.dojo = args.dojo.resolve()
    args.only = challenge_keys(args.only)
    args.isolate = challenge_keys(args.isolate)

    if args.workers is not None and args.workers < 0:
        parser.error("Invalid worker count")

    return args


def overrides(config, args):
    options = {
        "runtime": (
            "engine",
            "init_timeout",
            "test_timeout",
            "solve_timeout",
            "timeout_minutes",
            "attempts",
            "require_solve",
        ),
        "scheduler": (
            "objective",
            "max_parallel",
            "target_jobs",
            "challenges_per_job",
            "workers",
        ),
        "storage": ("disk_cleanup", "disk_reserve_gib"),
        "images": ("pull_policy",),
    }
    data = config.model_dump(by_alias=True)

    for section, keys in options.items():
        for key in keys:
            value = getattr(args, key)
            if value is not None:
                data[section][key.replace("_", "-")] = value

    if args.tests_dir:
        data["tests-dir"] = args.tests_dir
    if args.summary_mode:
        data["summary"]["mode"] = args.summary_mode

    return Config.model_validate(data)


def configuration(args):
    errors = []
    try:
        config = overrides(load_config(args.dojo), args)
    except ValueError as error:
        errors.append(str(error))
        config = Config()

    try:
        specs = load_specs(args.dojo, config.manifest.mode, validate_dirs=args.validate)
    except SystemExit as error:
        errors.append(str(error))

    if errors:
        raise ValueError("\n".join(errors))

    names = None
    if args.validate:
        roots = [args.dojo / path for path in config.tests_dir]
        names = {}
        for key in specs:
            try:
                names[key] = [test.path.name for test in discover_tests(roots, key)]
            except ValueError as error:
                errors.append(str(error))

    try:
        config.validate_references(specs, names)
    except ValueError as error:
        errors.append(str(error))

    for key in args.isolate:
        if key not in specs:
            errors.append(f"Unknown challenge: {key}")

    if errors:
        raise ValueError("\n".join(errors))

    return config, specs


def select(args, specs, results, config):
    if args.only:
        print("Explicit challenge selection")
        return args.only

    if not args.since:
        print("Full suite")
        return list(specs)

    paths = subprocess.check_output(
        [
            "git",
            "diff",
            "--name-only",
            "--no-renames",
            "-z",
            "--relative",
            args.since,
            "--",
            ".",
        ],
        cwd=args.dojo,
        text=True,
    )
    changed = paths.rstrip("\0").split("\0") if "\0" in paths else paths.splitlines()
    write_lines(results / "changed.txt", changed)

    selected, reason = affected(
        args.dojo,
        specs.values(),
        changed,
        config.tests_dir,
        since=args.since,
        config=config,
    )
    print(f"Affected {len(selected)}/{len(specs)} ({reason or args.since})")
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


def job_images(tasks, checkpoint, config, probes, workers):
    if checkpoint and os.getenv("DOJO_CI_IMAGE"):
        from warm_image import prepared_image

        prepared = prepared_image(checkpoint, tasks[0].image)
        if prepared:
            return [prepared]

    return prepare_images(
        tasks,
        pull_policy="always"
        if config.cache.images == "off"
        else config.images.pull_policy,
        disk_cleanup=config.storage.disk_cleanup,
        disk_reserve_gib=config.storage.disk_reserve_gib,
        metadata=probes,
        workers=workers,
    )


def execute(
    args,
    directory,
    plan,
    total,
    workers,
    config,
    checkpoint,
    probes,
    minutes=0,
    timings=None,
):
    runtime = config.runtime
    print(f"Max workers: {workers}  Max attempts: {runtime.attempts}")

    tasks = plan.runnable
    if not tasks:
        print("No runnable tests")

    issues = []
    outcomes = []
    scripts = sum(len(task.tests) for task in tasks)
    metadata = {"challenges": len(tasks), "workers": min(workers, scripts)}
    images = []
    setup_start = time()

    if checkpoint:
        metadata["image"] = tasks[0].image
        setup_start = checkpoint.started
        checkpoint.write(outcomes, issues, metadata)

    engine = None
    hints = probes.get(tasks[0].image, {}) if tasks else {}
    try:
        images = job_images(tasks, checkpoint, config, probes, workers)
        references = {image["image"]: image["reference"] for image in images}
        tasks = [replace(task, image=references[task.image]) for task in tasks]
        check_runtime(tasks)

        if tasks and runtime.engine != "cli":
            from engine import Engine

            engine = Engine.open(runtime.engine, config.cache.archives != "off")
    except ImageError as error:
        metadata.update(error.metadata)
        issues.append(str(error))
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        issues.append(str(error))

    if len(images) == 1:
        metadata.update(images[0])

    pull_seconds = sum(image["pull_seconds"] for image in images)
    if not images:
        pull_seconds = metadata.get("pull_seconds", 0)

    metadata["setup_seconds"] = max(0, round(time() - setup_start - pull_seconds, 3))
    started = monotonic()

    if issues:
        outcomes.extend(Result(task.key, "missing") for task in tasks)
    else:
        runner = Runner(
            args.dojo,
            directory,
            runtime.attempts,
            runtime.test_timeout,
            runtime.init_timeout,
            engine=engine,
        )

        metadata["engine"] = "docker" if engine else "cli"
        if tasks:
            print(f"Engine  {metadata['engine']}")

        budget = QueueBudget.for_job(
            tasks, config, workers, minutes, time() - setup_start
        )
        try:
            with track_storage(metadata):
                for result in runner.run(
                    tasks,
                    workers,
                    adaptive=not config.scheduler.workers,
                    history=hints,
                    timings=timings,
                    metadata=metadata,
                    budget=budget,
                ):
                    outcomes.append(result)

                    if checkpoint:
                        metadata["execution_seconds"] = round(monotonic() - started, 3)
                        checkpoint.write(outcomes, issues, metadata)
        finally:
            if engine:
                engine.close()

    metadata["execution_seconds"] = round(monotonic() - started, 3)
    outcomes.extend(Result(key, "untested") for key in plan.untested)

    if tasks:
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
        summary_mode=config.summary.mode,
        metadata={
            "images": len({task.image for task in tasks}),
            "jobs": int(bool(tasks)),
            "batches": {"local": metadata} if tasks else {},
        },
    )


def previous_timings(args, directory, config):
    if config.cache.history == "off":
        return {}

    path = args.history
    previous = os.getenv("PREVIOUS_RUN")

    if args.workflow and previous and not path:
        from exchange import history as fetch_history

        path = directory / "previous.json"
        fetch_history(int(previous), path)

    return read_history(path)


def measurements(args, directory, config, tasks):
    refs = {task.image for task in tasks}
    mode = config.images.preflight
    hosted_plan = args.workflow and os.getenv("GITHUB_ACTIONS") == "true"
    preflight = mode == "always" or (mode == "auto" and hosted_plan)

    # Registry and GitHub requests are independent.
    images = {}
    if refs and preflight:
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(previous_timings, args, directory, config)
            images = inspect_images(refs)
            history = pending.result()

        apply_measurements(history, images)
        for info in images.values():
            if info.get("warning"):
                print(f"WARNING  {info['warning']}")
    else:
        history = previous_timings(args, directory, config)

    if args.explain:
        print(
            f"History  Scripts {len(history.get('scripts', {}))}  "
            f"Images {len(images)}/{len(refs)}"
        )

    return history, images


def main():
    args = parse_args()
    config, specs = configuration(args)
    if args.validate:
        print(f"Valid configuration  Challenges {len(specs)}")
        return 0

    directory = args.results or args.dojo.parent / "dojo-ci-results"
    directory.mkdir(parents=True, exist_ok=True)
    checkpoint = None
    minutes = 0
    probes = {}

    if not args.plan_only:
        prepare_results(directory)

    if args.batch:
        path, batch = args.batch
        data = load_plan(path)
        if batch not in data["batches"]:
            raise ValueError(f"Unknown job: {batch}")

        planned = Config.model_validate(data["config"])
        if config.tests_dir != planned.tests_dir:
            raise ValueError(f"[Job {batch}] Test directory differs from plan")

        config = overrides(planned, args)
        selected = data["batches"][batch]
        minutes = data["details"][batch]["timeout"]
        probes = data["images"]
        output = directory / f"results-{batch}.json"
        output.unlink(missing_ok=True)
        started = float(os.getenv("DOJO_CI_JOB_START", time()))
        checkpoint = Checkpoint(output, data["generation"], batch, started)
    else:
        selected = select(args, specs, directory, config)

    workers = worker_count(config.scheduler.workers)
    roots = [args.dojo / path for path in config.tests_dir]
    checkout = Checkout(args.dojo, config) if args.plan_only else None
    tasks = selected_tasks(specs, selected, roots, config)

    if checkpoint:
        tasks = assigned_tasks(data, batch, list(tasks))

    plan = Plan()
    for task in tasks:
        if checkout:
            task = checkout.annotate(task)

        plan.add(
            task,
            expect_unlock=args.plan_only and args.expect_unlock,
            missing_key=args.missing_key or (args.workflow and not args.expect_unlock),
        )

    if args.plan_only:
        history, images = measurements(args, directory, config, plan.runnable)
        write_plan(
            directory,
            len(specs),
            selected,
            plan,
            args,
            workers,
            config,
            history,
            images,
            checkout,
        )
        return 0

    if checkpoint:
        if plan.locked or plan.bad_public:
            raise ValueError(f"[Job {batch}] Assigned scripts are still encrypted")

        timings = data.get("history", {})
    else:
        timings = read_history(args.history) if config.cache.history != "off" else {}

    write_lines(directory / "specs.jsonl", map(json.dumps, specs.values()))
    write_lines(directory / "selected.txt", selected)
    plan.save(directory)

    if not checkpoint:
        plan.check(config.runtime.require_solve)

    if not selected:
        print("No affected challenges")
        return 0

    return execute(
        args,
        directory,
        plan,
        len(specs),
        workers,
        config,
        checkpoint,
        probes,
        minutes,
        timings,
    )


if __name__ == "__main__":
    try:
        code = main()
    except (OSError, ValueError, SystemExit, subprocess.CalledProcessError) as error:
        if isinstance(error, SystemExit) and isinstance(error.code, int):
            raise
        if output := os.getenv("GITHUB_OUTPUT"):
            with Path(output).open("a") as stream:
                print(f"error={' '.join(str(error).splitlines())}", file=stream)

        sys.exit(str(error))

    sys.exit(code)
