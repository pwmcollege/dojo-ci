import json
import os
from collections import Counter
from pathlib import Path
from uuid import uuid4

from scheduler import MATRIX_LIMIT, estimate_minutes, schedule

PLAN_VERSION = 2
HOSTED_MINUTES = 360


def test_names(tasks):
    return {task.key: [test.path.name for test in task.tests] for task in tasks}


def job_timeout(tasks, args, workers, batch):
    estimate = estimate_minutes(
        tasks,
        workers=workers,
        attempts=args.attempts,
        init_timeout=args.init_timeout,
        test_timeout=args.timeout,
    )

    timeout = args.timeout_minutes or estimate

    if not args.timeout_minutes and os.getenv("RUNNER_ENVIRONMENT") != "self-hosted":
        timeout = min(estimate, HOSTED_MINUTES)

    if estimate > timeout:
        print(f"Job {batch}  Estimated budget {estimate}m  Timeout {timeout}m")

    return timeout


def write_plan(directory, total, selected, plan, args, workers):
    jobs = schedule(
        plan.runnable,
        isolate=args.isolate,
        target_jobs=args.target_jobs,
        challenges_per_job=args.challenges_per_job,
    )

    issues = plan.coverage_issues(args.require_solve)

    if selected and args.missing_key:
        issues.append("Missing GIT_CRYPT_KEY")

    for issue in issues:
        print(f"ERROR    {issue}")

    images = Counter(tasks[0].image for tasks in jobs)
    shards = Counter()
    batches = {}
    details = {}
    matrix = []

    for index, tasks in enumerate(jobs, start=1):
        batch = str(index)
        image = tasks[0].image
        shards[image] += 1

        timeout = job_timeout(tasks, args, workers, batch)
        name = f"#{index:03} {image}"

        if images[image] > 1:
            name += f" ({shards[image]}/{images[image]})"

        matrix.append({"id": batch, "name": name, "timeout": timeout})
        batches[batch] = [task.key for task in tasks]
        details[batch] = {
            "image": image,
            "tests": test_names(tasks),
            "privileged": [task.key for task in tasks if task.privileged],
            "timeout": timeout,
        }

        print(f"{name}  Challenges {len(tasks)}  Timeout {timeout}m")

    # Keep full assignments in the artifact, separate from size-limited job outputs.
    data = {
        "version": PLAN_VERSION,
        "generation": uuid4().hex,
        "total": total,
        "tests_dir": str(args.tests_dir),
        "require_solve": args.require_solve,
        "selected": sorted(selected),
        "untested": sorted(plan.untested),
        "locked": sorted(plan.locked),
        "issues": issues,
        "batches": batches,
        "details": details,
    }

    validate_plan(data)
    (directory / "plan.json").write_text(json.dumps(data, indent=2) + "\n")

    if output := os.getenv("GITHUB_OUTPUT"):
        with Path(output).open("a") as stream:
            print(f"matrix={json.dumps(matrix)}", file=stream)

    print(
        f"Selected {len(selected)}/{total}  Runnable {len(plan.runnable)}  "
        f"No test {len(plan.untested)}"
    )
    print(
        f"Images {len(images)}  Jobs {len(jobs)}  Max parallel {args.max_parallel or 8}"
    )

    if jobs:
        largest = max(map(len, jobs))
        tests = sum(len(task.tests) for task in plan.runnable)
        print(f"Largest batch {largest}  Tests {tests}  Workers {workers}")

    if args.target_jobs and args.target_jobs != len(jobs):
        if len(jobs) > args.target_jobs:
            reason = "Required jobs"
        elif len(jobs) == MATRIX_LIMIT:
            reason = "Matrix limit"
        else:
            reason = "Runnable challenges"

        print(f"{reason}  Requested {args.target_jobs}  Planned {len(jobs)}")
    elif len(jobs) == MATRIX_LIMIT:
        print(f"Matrix limit {MATRIX_LIMIT}  Largest batch {largest}")


def validate_plan(data):
    if data["version"] != PLAN_VERSION or not data["generation"]:
        raise ValueError("Unsupported matrix plan")

    assigned = list(data["untested"])

    if not isinstance(data["batches"], dict) or not isinstance(data["details"], dict):
        raise TypeError("Invalid batch list")

    if data["batches"].keys() != data["details"].keys():
        raise ValueError("Missing job details")

    for batch, keys in data["batches"].items():
        details = data["details"][batch]

        if not keys or set(keys) != set(details["tests"]) or not details["image"]:
            raise ValueError(f"Invalid job assignment: {batch}")

        assigned.extend(keys)

    if (
        sorted(assigned) != sorted(data["selected"])
        or len(set(assigned)) != len(assigned)
        or len(assigned) > data["total"]
    ):
        raise ValueError("Challenge assignments differ from selection")


def load_plan(path):
    data = json.loads(Path(path).read_text())
    validate_plan(data)
    return data


def verify_assignment(data, batch, tasks):
    expected = data["details"][batch]

    if test_names(tasks) != expected["tests"]:
        raise ValueError(f"[Job {batch}] Tests differ from plan")

    if {task.image for task in tasks} != {expected["image"]}:
        raise ValueError(f"[Job {batch}] Image differs from plan")

    if [task.key for task in tasks if task.privileged] != expected["privileged"]:
        raise ValueError(f"[Job {batch}] Runtime settings differ from plan")
