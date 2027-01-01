#!/usr/bin/env python3

import json
import math
import os
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from time import time

from batches import load_plan
from report import Result, TestResult, report


@dataclass
class Checkpoint:
    path: Path
    generation: str
    batch: str
    started: float

    def write(self, results, issues, metadata, *, complete=False):
        data = {
            "generation": self.generation,
            "batch": self.batch,
            "started": self.started,
            "finished": time(),
            "complete": complete,
            "issues": issues,
            "metadata": metadata,
            "results": [asdict(result) for result in results],
        }

        # The uploader must see either the last complete write or the new one.
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(data) + "\n")
        temporary.replace(self.path)


def read_result(row, expected_tests):
    tests = tuple(TestResult(**test) for test in row.pop("tests", []))
    result = Result(**row, tests=tests)

    if result.verdict not in ("solved", "checked", "failed", "missing"):
        raise ValueError(f"Invalid verdict for {result.key}")

    if not math.isfinite(result.seconds) or type(result.attempts) is not int:
        raise ValueError(f"Invalid result metrics for {result.key}")

    if tests:
        if [test.name for test in tests] != expected_tests:
            raise ValueError(f"Test names differ from plan for {result.key}")

        for test in tests:
            if test.verdict not in ("solved", "checked", "failed"):
                raise ValueError(f"Invalid test verdict for {result.key}")

            if (
                not math.isfinite(test.seconds)
                or test.seconds < 0
                or type(test.attempts) is not int
                or test.attempts < 1
            ):
                raise ValueError(f"Invalid test metrics for {result.key}")

        if (
            result.verdict != Result.test_verdict(tests)
            or result.attempts != max(test.attempts for test in tests)
            or result.seconds < 0
        ):
            raise ValueError(f"Inconsistent test results for {result.key}")

    elif result.passed:
        raise ValueError(f"Missing test details for {result.key}")

    return result


def read_results(path, plan, batch):
    data = json.loads(path.read_text())

    if not isinstance(data, dict):
        raise TypeError("Invalid report")

    if "setup_error" in data:
        raise ValueError(data["setup_error"])

    if data["generation"] != plan["generation"] or data["batch"] != batch:
        raise ValueError("Wrong plan generation or job ID")

    expected = plan["details"][batch]
    metadata = data["metadata"]

    if not isinstance(metadata, dict) or metadata.get("image") != expected["image"]:
        raise ValueError("Image differs from plan")

    if metadata.get("image_id") is not None and not isinstance(
        metadata["image_id"], str
    ):
        raise ValueError("Invalid image ID")

    if (
        not all(math.isfinite(data[key]) for key in ("started", "finished"))
        or data["finished"] < data["started"]
    ):
        raise ValueError("Invalid job times")

    if not isinstance(data["issues"], list) or not all(
        isinstance(issue, str) for issue in data["issues"]
    ):
        raise ValueError("Invalid job issues")

    if type(data["complete"]) is not bool or not isinstance(data["results"], list):
        raise ValueError("Invalid checkpoint")

    results = []
    remaining = set(plan["batches"][batch])

    for row in data["results"]:
        if not isinstance(row, dict) or row.get("key") not in remaining:
            raise ValueError("Result keys differ from plan")

        remaining.remove(row["key"])
        results.append(read_result(row, expected["tests"][row["key"]]))

    if remaining and data["complete"]:
        raise ValueError("Result keys differ from plan")

    if not data["complete"]:
        data["issues"].append(f"Incomplete job ({len(remaining)} missing)")
        results.extend(Result(key, "missing") for key in sorted(remaining))

    return results, data


def summarize(directory, status, summary_mode="auto"):
    plan = load_plan(directory / "plan.json")
    results = [Result(key, "untested") for key in plan["untested"]]
    issues = list(plan["issues"])
    warnings = []
    images = {}
    batches = {}
    starts = []
    finishes = []

    for batch, keys in plan["batches"].items():
        image = plan["details"][batch]["image"]
        images.setdefault(image, set())
        path = directory / f"results-{batch}.json"

        try:
            rows, data = read_results(path, plan, batch)
        except (OSError, ValueError, TypeError, KeyError, OverflowError) as error:
            reason = (
                "No results" if isinstance(error, FileNotFoundError) else str(error)
            )
            issues.append(f"[Job {batch}] {reason}")
            results.extend(Result(key, "missing") for key in keys)
            continue

        results.extend(rows)
        issues.extend(f"[Job {batch}] {issue}" for issue in data["issues"])
        starts.append(data["started"])
        finishes.append(data["finished"])
        batches[batch] = data["metadata"]

        if image_id := batches[batch].get("image_id"):
            images[image].add(image_id)

    for image, identifiers in images.items():
        if len(identifiers) > 1:
            warnings.append(
                f"Image IDs differ for {image} ({', '.join(sorted(identifiers))})"
            )

    elapsed = int(max(finishes) - min(starts)) if starts else 0
    expected_status = "success" if plan["batches"] else "skipped"
    failed = any(result.verdict == "failed" for result in results)

    if status != expected_status and not failed and not issues:
        issues.append(f"Unexpected matrix status '{status}'")

    metadata = {"images": len(images), "jobs": len(plan["batches"]), "batches": batches}

    return report(
        results,
        directory,
        plan["total"],
        elapsed,
        plan["locked"],
        issues=issues,
        warnings=warnings,
        summary_mode=summary_mode,
        metadata=metadata,
    )


if __name__ == "__main__":
    directory, status = sys.argv[1:]

    try:
        sys.exit(summarize(Path(directory), status, os.getenv("SUMMARY_MODE", "auto")))
    except (OSError, ValueError, KeyError, TypeError) as error:
        if summary := os.getenv("GITHUB_STEP_SUMMARY"):
            with Path(summary).open("a") as stream:
                print("## Solve summary\n\n🔴 Aggregation failed", file=stream)

        sys.exit(f"Aggregation failed: {error}")
