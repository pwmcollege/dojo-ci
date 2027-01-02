#!/usr/bin/env python3

import json
import math
import os
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from time import time

from batches import load_plan
from exchange import COLLECTION_ERRORS, read_payload
from history import write_timings
from report import Result, TestResult, report


def compact(data):
    return json.dumps(data, default=vars, separators=(",", ":")).encode()


@dataclass
class Checkpoint:
    path: Path
    generation: str
    batch: str
    started: float
    count: int = field(default=0, init=False)
    offset: int = field(default=0, init=False)

    def write(self, results, issues, metadata, *, complete=False):
        identity = {
            "generation": self.generation,
            "batch": self.batch,
            "started": self.started,
        }
        progress = {"finished": time(), "issues": issues, "metadata": metadata}

        if complete:
            data = {**identity, **progress, "complete": True, "results": results}
            temporary = self.path.with_suffix(".tmp")
            temporary.write_bytes(compact(data) + b"\n")
            temporary.replace(self.path)
            return

        # Replace only the footer. Each completed row ends at a newline, so
        # interrupted writes can be recovered without reading the original plan.
        with self.path.open("r+b" if self.offset else "wb") as stream:
            if self.offset:
                stream.seek(self.offset)
                stream.truncate()
            else:
                header = {"complete": False, **identity, "image": metadata.get("image")}
                stream.write(compact(header)[:-1] + b',"results":[\n')

            for row in results[self.count :]:
                prefix = b"," if self.count else b""
                stream.write(prefix + compact(row) + b"\n")
                self.count += 1

            self.offset = stream.tell()
            stream.write(b"]," + compact(progress)[1:] + b"\n")


def read_result(row, expected_tests):
    tests = tuple(TestResult.from_dict(test) for test in row.pop("tests", []))
    result = Result(**row, tests=tests)

    if result.verdict not in ("solved", "checked", "failed", "missing"):
        raise ValueError(f"Invalid verdict for {result.key}")

    if (
        type(result.seconds) not in (int, float)
        or not math.isfinite(result.seconds)
        or type(result.attempts) is not int
        or result.attempts < 0
    ):
        raise ValueError(f"Invalid result metrics for {result.key}")

    if tests:
        if [test.identifier for test in tests] != expected_tests:
            raise ValueError(f"Test names differ from plan for {result.key}")

        for test in tests:
            success = "solved" if test.is_solve else "checked"
            if test.verdict not in (success, "failed"):
                raise ValueError(f"Invalid test verdict for {result.key}")

            if (
                type(test.seconds) not in (int, float)
                or not math.isfinite(test.seconds)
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
    data = json.loads(read_payload(path))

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

    for key in (
        "setup_seconds",
        "pull_seconds",
        "execution_seconds",
        "peak_bytes",
        "disk_bytes",
        "challenges",
        "workers",
        "worker_hint",
        "startup_seconds",
    ):
        value = metadata.get(key)
        if value is not None and (
            type(value) not in (int, float) or not math.isfinite(value) or value < 0
        ):
            raise ValueError(f"Invalid job measurement: {key}")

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


def merge_results(plan, rows):
    parts = defaultdict(list)
    for result in rows:
        parts[result.key].append(result)

    for key in plan["selected"]:
        group = parts[key]
        if len(group) == 1:
            yield group[0]
            continue

        by_name = {test.identifier: test for result in group for test in result.tests}
        tests = tuple(by_name[name] for name in plan["scripts"][key] if name in by_name)

        verdict = Result.test_verdict(tests)
        if any(result.verdict == "missing" for result in group):
            verdict = "missing"
        elif any(result.verdict == "failed" for result in group):
            verdict = "failed"

        seconds = sum(max(result.seconds, 0) for result in group)
        attempts = max(result.attempts for result in group)
        yield Result(key, verdict, seconds, attempts, tests)


def read_collection_errors(directory):
    path = directory / COLLECTION_ERRORS
    if not path.exists():
        return {}

    errors = json.loads(path.read_bytes())
    if not isinstance(errors, dict) or not all(
        isinstance(reason, str) for reason in errors.values()
    ):
        raise ValueError("Invalid collection diagnostics")

    return errors


def summarize(directory, status, summary_mode=None):
    plan = load_plan(directory / "plan.json")
    results = [Result(key, "untested") for key in plan["untested"]]
    results.extend(Result(key, "missing") for key in plan["blocked"])
    issues = list(plan["issues"])
    warnings = []
    images = {}
    batches = {}
    starts = []
    finishes = []
    unavailable = defaultdict(list)

    try:
        collection = read_collection_errors(directory)
    except (OSError, ValueError) as error:
        collection = {}
        warnings.append(f"Collection diagnostics unavailable ({error})")

    for batch, keys in plan["batches"].items():
        image = plan["details"][batch]["image"]
        images.setdefault(image, set())
        path = directory / f"results-{batch}.json"

        try:
            rows, data = read_results(path, plan, batch)
        except FileNotFoundError:
            unavailable[collection.get(batch, "No results")].append(batch)
            results.extend(Result(key, "missing") for key in keys)
            continue
        except (OSError, ValueError, TypeError, KeyError, OverflowError) as error:
            issues.append(f"[Job {batch}] {error}")
            results.extend(Result(key, "missing") for key in keys)
            continue

        results.extend(rows)
        issues.extend(f"[Job {batch}] {issue}" for issue in data["issues"])
        starts.append(data["started"])
        finishes.append(data["finished"])
        batches[batch] = data["metadata"]
        if "needs_unlock" in plan["details"][batch]:
            batches[batch]["needs_unlock"] = plan["details"][batch]["needs_unlock"]

        if image_id := batches[batch].get("image_id"):
            images[image].add(image_id)

    for reason, missing in unavailable.items():
        label = "Job" if len(missing) == 1 else "Jobs"
        issues.append(f"[{label} {', '.join(missing)}] {reason}")

    for image, identifiers in images.items():
        if len(identifiers) > 1:
            warnings.append(
                f"Image IDs differ for {image} ({', '.join(sorted(identifiers))})"
            )

    results = list(merge_results(plan, results))
    elapsed = int(max(finishes) - min(starts)) if starts else 0
    expected_status = "success" if plan["batches"] else "skipped"
    failed = any(result.verdict == "failed" for result in results)

    if status != expected_status and not failed and not issues:
        issues.append(f"Unexpected matrix status '{status}'")

    if plan["config"]["cache"]["history"] != "off":
        write_timings(directory, results, batches, plan)

    metadata = {
        "images": len(set(images) | set(plan["blocked"].values())),
        "jobs": len(plan["batches"]),
        "batches": batches,
        "planned_scripts": plan["scripts"],
    }

    return report(
        results,
        directory,
        plan["total"],
        elapsed,
        plan["locked"],
        issues=issues,
        warnings=warnings,
        summary_mode=summary_mode or plan["config"]["summary"]["mode"],
        metadata=metadata,
    )


if __name__ == "__main__":
    directory, status = sys.argv[1:]

    try:
        sys.exit(summarize(Path(directory), status))
    except (OSError, ValueError, KeyError, TypeError) as error:
        if summary := os.getenv("GITHUB_STEP_SUMMARY"):
            with Path(summary).open("a") as stream:
                print("## Solve summary\n\n🔴 Aggregation failed", file=stream)

        sys.exit(f"Aggregation failed: {error}")
