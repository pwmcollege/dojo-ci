import json
import os
import sys
from collections import defaultdict
from dataclasses import asdict
from pathlib import Path
from time import time

from report import Result, TestResult, report


def write_plan(directory, specs, selected):
    groups = defaultdict(list)

    for key in selected:
        spec = specs[key]
        groups[spec["module"], spec["image"]].append(key)

    matrix = []
    batches = {}

    for index, ((module, image), keys) in enumerate(groups.items(), start=1):
        batch = str(index)
        matrix.append({"id": batch, "name": f"{module} ({batch})"})
        batches[batch] = keys

        print(f"Job {batch}  {module}  {image}  [{len(keys)}]")

    # Keep challenge lists out of size-limited job outputs.
    plan = {"total": len(specs), "batches": batches}
    (directory / "plan.json").write_text(json.dumps(plan, indent=2) + "\n")

    if output := os.getenv("GITHUB_OUTPUT"):
        with Path(output).open("a") as stream:
            print(f"matrix={json.dumps(matrix)}", file=stream)

    print(f"Jobs: {len(matrix)}  Selected: {len(selected)}/{len(specs)}")


def read_batch(path, batch):
    plan = json.loads(Path(path).read_text())

    if batch not in plan["batches"]:
        sys.exit(f"Unknown job: {batch}")

    return plan["batches"][batch]


def write_results(path, results, locked, started, issues):
    data = {
        "started": started,
        "finished": time(),
        "locked": locked,
        "issues": issues,
        "results": [asdict(result) for result in results],
    }

    path.write_text(json.dumps(data) + "\n")


def read_results(path, expected):
    data = json.loads(path.read_text())
    results = []

    for row in data["results"]:
        if not isinstance(row, dict):
            raise TypeError("Invalid challenge result")

        tests = tuple(TestResult(**test) for test in row.pop("tests", []))

        if any(test.verdict not in ("solved", "checked", "failed") for test in tests):
            raise ValueError(f"Invalid test verdict for {row['key']}")

        if tests:
            verdict = Result.test_verdict(tests)

            if row["verdict"] != verdict:
                raise ValueError(f"Inconsistent test results for {row['key']}")

        results.append(Result(**row, tests=tests))

    if sorted(result.key for result in results) != sorted(expected):
        raise ValueError("Result keys differ from plan")

    for result in results:
        if result.verdict not in ("solved", "checked", "failed", "untested", "missing"):
            raise ValueError(f"Invalid verdict for {result.key}")

    return results, data


def summarize(directory, status):
    plan = json.loads((directory / "plan.json").read_text())

    results = []
    locked = []
    starts = []
    finishes = []
    issues = []

    for batch, keys in plan["batches"].items():
        path = directory / f"results-{batch}.json"

        try:
            rows, data = read_results(path, keys)
            start = data["started"]
            finish = data["finished"]
            encrypted = data["locked"]
        except (OSError, ValueError, TypeError, KeyError) as error:
            reason = (
                "No results" if isinstance(error, FileNotFoundError) else str(error)
            )
            issues.append(f"Job {batch} · {reason}")
            results.extend(Result(key, "missing") for key in keys)
            continue

        results.extend(rows)
        issues.extend(f"Job {batch} · {issue}" for issue in data.get("issues", []))
        locked.extend(encrypted)
        starts.append(start)
        finishes.append(finish)

    elapsed = int(max(finishes) - min(starts)) if starts else 0

    expected_status = "success" if plan["batches"] else "skipped"
    failed = any(result.verdict == "failed" for result in results)

    if status != expected_status and not failed and not issues:
        issues.append(f"Matrix status · {status}")

    return report(results, directory, plan["total"], elapsed, locked, issues=issues)


if __name__ == "__main__":
    directory, status = sys.argv[1:]

    try:
        sys.exit(summarize(Path(directory), status))
    except (OSError, ValueError, KeyError, TypeError) as error:
        if summary := os.getenv("GITHUB_STEP_SUMMARY"):
            with Path(summary).open("a") as stream:
                print("## Solve summary\n\n🔴 Aggregation failed", file=stream)

        sys.exit(f"Aggregation failed: {error}")
