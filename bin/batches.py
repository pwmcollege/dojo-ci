import json
import os
from collections import Counter, defaultdict
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

from scheduler import MATRIX_LIMIT, allocate, budget_minutes
from transfer import plan_outputs

PLAN_VERSION = 3


def test_names(tasks):
    return {task.key: [test.identifier for test in task.tests] for task in tasks}


def write_plan(
    directory, total, selected, plan, args, workers, config, history, images, checkout
):
    issues = plan.coverage_issues(config.runtime.require_solve)
    if args.missing_key and (plan.locked or plan.bad_public):
        issues.append("Missing GIT_CRYPT_KEY")

    blocked = {}
    runnable = []

    for task in plan.runnable:
        metadata = images.get(task.image, {})
        if metadata.get("error"):
            blocked[task.key] = task.image
        else:
            runnable.append(task)

    for image in sorted(set(blocked.values())):
        issues.append(images[image]["error"])

    for issue in issues:
        print(f"ERROR    {issue}")

    hosted = os.getenv("RUNNER_ENVIRONMENT") != "self-hosted"
    jobs = allocate(
        runnable,
        config=config,
        workers=workers,
        isolate=args.isolate,
        history=history,
        images=images,
        hosted=hosted,
        explain=args.explain,
    )

    counts = Counter(tasks[0].image for tasks in jobs)
    shards = Counter()
    batches = {}
    details = {}
    matrix = []

    for index, tasks in enumerate(jobs, start=1):
        batch = str(index)
        image = tasks[0].image
        shards[image] += 1
        timeout = budget_minutes(tasks, config, workers, hosted=hosted)
        name = f"#{index:03} {image}"

        if counts[image] > 1:
            name += f" ({shards[image]}/{counts[image]})"

        keys = [task.key for task in tasks]
        scripts = [test.path for task in tasks for test in task.tests]
        unlock = any(task.needs_unlock for task in tasks)
        matrix.append(
            {"id": batch, "name": name, "timeout": timeout, "needs_unlock": unlock}
        )
        batches[batch] = keys
        details[batch] = {
            "image": image,
            "tests": test_names(tasks),
            "privileged": [task.key for task in tasks if task.privileged],
            "timeout": timeout,
            "needs_unlock": unlock,
            "checkout": checkout.patterns(keys, scripts=scripts, unlock=unlock),
        }

        limit = f"{timeout}m" if timeout else "GitHub default"
        print(f"{name}  Challenges {len(tasks)}  Timeout {limit}")

    data = {
        "version": PLAN_VERSION,
        "generation": uuid4().hex,
        "total": total,
        "config": config.model_dump(mode="json", by_alias=True),
        "selected": sorted(selected),
        "untested": sorted(plan.untested),
        "blocked": blocked,
        "locked": sorted(plan.locked),
        "issues": issues,
        "batches": batches,
        "details": details,
        "scripts": test_names(runnable),
        "images": images,
        "history": history,
    }

    validate_plan(data)
    if output := os.getenv("GITHUB_OUTPUT"):
        outputs = (
            plan_outputs(data, matrix)
            if args.workflow
            else {"matrix": json.dumps(matrix)}
        )
        with Path(output).open("a") as stream:
            for key, value in outputs.items():
                print(f"{key}={value}", file=stream)

    (directory / "plan.json").write_text(json.dumps(data, indent=2) + "\n")

    print(
        f"Selected {len(selected)}/{total}  Runnable {len(runnable)}  "
        f"No test {len(plan.untested)}  Blocked {len(blocked)}"
    )
    scheduler = config.scheduler
    print(
        f"Images {len(counts)}  Jobs {len(jobs)}  Max parallel {scheduler.max_parallel}"
    )

    if jobs:
        largest = max(map(len, jobs))
        tests = sum(len(task.tests) for task in runnable)
        print(f"Largest batch {largest}  Tests {tests}  Workers {workers}")

        if args.explain:
            unlocks = sum(job["needs_unlock"] for job in matrix)
            print(f"Unlock required {unlocks}  Skipped {len(jobs) - unlocks}")

    if scheduler.target_jobs and scheduler.target_jobs != len(jobs):
        print(f"Requested {scheduler.target_jobs}  Planned {len(jobs)}")
    if len(jobs) == MATRIX_LIMIT:
        print(f"Matrix limit {MATRIX_LIMIT}  Largest batch {largest}")


def validate_plan(data):
    if data["version"] != PLAN_VERSION or not data["generation"]:
        raise ValueError("Unsupported matrix plan")

    batches = data["batches"]
    if not isinstance(batches, dict) or not isinstance(data["details"], dict):
        raise TypeError("Invalid batch list")

    if batches.keys() != data["details"].keys() or len(batches) > MATRIX_LIMIT:
        raise ValueError("Invalid job details")

    assigned = defaultdict(list)

    for batch, keys in batches.items():
        details = data["details"][batch]
        if not keys or set(keys) != set(details["tests"]) or not details["image"]:
            raise ValueError(f"Invalid job assignment: {batch}")

        for key in keys:
            tests = details["tests"][key]
            if not tests:
                raise ValueError(f"Empty script assignment: {batch} {key}")
            assigned[key].extend(tests)

    if assigned.keys() != data["scripts"].keys():
        raise ValueError("Script assignments differ from plan")

    for key, tests in assigned.items():
        if len(set(tests)) != len(tests) or sorted(tests) != sorted(
            data["scripts"][key]
        ):
            raise ValueError(f"Tests differ from plan: {key}")

    planned = [*data["untested"], *data["blocked"], *assigned]
    if (
        sorted(planned) != sorted(data["selected"])
        or len(set(planned)) != len(planned)
        or len(planned) > data["total"]
    ):
        raise ValueError("Challenge assignments differ from selection")


def load_plan(path):
    data = json.loads(Path(path).read_text())
    validate_plan(data)
    return data


def assigned_tasks(data, batch, tasks):
    expected = data["details"][batch]

    if {task.image for task in tasks} != {expected["image"]}:
        raise ValueError(f"[Job {batch}] Image differs from plan")

    if [task.key for task in tasks if task.privileged] != expected["privileged"]:
        raise ValueError(f"[Job {batch}] Runtime settings differ from plan")

    scheduled = []
    for task in tasks:
        # Sparse checkouts can omit scripts assigned to a sibling job.
        names = set(expected["tests"][task.key])
        assigned = tuple(test for test in task.tests if test.identifier in names)
        scheduled.append(replace(task, tests=assigned))

    if test_names(scheduled) != expected["tests"]:
        raise ValueError(f"[Job {batch}] Tests differ from plan")

    return scheduled
