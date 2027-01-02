import json
import math
import statistics
from collections import defaultdict
from pathlib import Path

VERSION = 1
PROFILE_METRICS = ("mean_seconds", "deviation_seconds", "retry_rate", "retry_seconds")
RUNTIME_METRICS = (
    "disk_bytes",
    "write_bytes_per_worker",
    "worker_hint",
    "startup_seconds",
)
IMAGE_METRICS = (
    "pull_seconds",
    "setup_seconds",
    "plain_setup_seconds",
    "unlock_setup_seconds",
    "estimate_bytes",
    *RUNTIME_METRICS,
)


def valid_number(value):
    return type(value) in (float, int) and math.isfinite(value) and value >= 0


def read_profiles(profiles):
    if not isinstance(profiles, dict):
        return {}

    valid = {}
    for key, row in profiles.items():
        if not isinstance(row, dict):
            continue

        if (
            all(valid_number(row.get(field)) for field in PROFILE_METRICS)
            and row["retry_rate"] <= 1
        ):
            valid[key] = {field: row[field] for field in PROFILE_METRICS}

    return valid


def read_history(path):
    if not path or not path.is_file():
        return {}

    try:
        data = json.loads(path.read_text())
        if data["version"] != VERSION:
            raise ValueError("Unknown history version")

        scripts = data["scripts"]
        images = data["images"]

        if not isinstance(scripts, dict) or not isinstance(images, dict):
            raise TypeError("Invalid history")

        if not all(valid_number(value) for value in scripts.values()):
            raise ValueError("Invalid script timings")

        if "profiles" in data:
            data["profiles"] = read_profiles(data["profiles"])

        for image in images.values():
            if not isinstance(image, dict) or not all(
                valid_number(image[key]) for key in IMAGE_METRICS if key in image
            ):
                raise ValueError("Invalid image measurements")

        return data
    except (OSError, KeyError, TypeError, ValueError, OverflowError) as error:
        print(f"WARNING  Ignoring timing history: {error}")
        return {}


def apply_measurements(history, images):
    previous = history.get("images", {})

    for ref, metadata in images.items():
        observed = previous.get(ref, {})
        if metadata.get("digest") and metadata["digest"] != observed.get("digest"):
            previous.pop(ref, None)
            continue

        for key in RUNTIME_METRICS:
            if key in observed:
                metadata[key] = observed[key]


def update_profile(test, previous):
    mean = test.first_attempt_seconds
    deviation = 0
    rate = int(test.attempts > 1)
    extra = test.retry_seconds

    if previous:
        # Give this observation and the existing distribution equal weight.
        delta = (mean - previous["mean_seconds"]) / 2
        mean = previous["mean_seconds"] + delta
        deviation = math.hypot(previous["deviation_seconds"] / math.sqrt(2), delta)

        # Cost is conditional on retrying. First-pass successes lower only its frequency.
        prior_rate = previous["retry_rate"]
        prior_cost = previous["retry_seconds"]
        if rate:
            extra = (prior_cost * prior_rate + extra) / (prior_rate + 1)
        else:
            extra = prior_cost

        rate = (prior_rate + rate) / 2

    # A 0.0001 rate must decay to zero after enough first-pass successes.
    rate = round(rate * 10_000) / 10_000
    return {
        "mean_seconds": round(mean, 3),
        "deviation_seconds": round(deviation, 3),
        "retry_rate": rate,
        "retry_seconds": round(extra, 3) if rate else 0,
    }


def timings(results, batches, images, previous):
    scripts = dict(previous.get("scripts", {}))
    profiles = read_profiles(previous.get("profiles", {}))
    measurements = {ref: row.copy() for ref, row in previous.get("images", {}).items()}

    for result in results:
        for test in result.tests:
            if test.verdict == "missing" or not test.attempts:
                continue

            key = f"{result.key}/{test.identifier}"
            profiles[key] = update_profile(test, profiles.get(key))

            duration = test.seconds
            if test.attempts > 1:
                # Give an isolated retry less influence over the next allocation.
                duration = (duration + duration / test.attempts) / 2

            baseline = scripts.get(key, duration)
            scripts[key] = round((duration + baseline) / 2, 4)

    grouped = defaultdict(list)
    for batch in batches.values():
        grouped[batch["image"]].append(batch)

    for ref, rows in grouped.items():
        current = measurements.setdefault(ref, {})
        current["digest"] = images.get(ref, {}).get("digest")

        for key in IMAGE_METRICS:
            values = [
                row[key]
                for row in rows
                if valid_number(row.get(key))
                and (key not in ("pull_seconds", "estimate_bytes") or row.get("pulled"))
            ]
            if values:
                current[key] = statistics.median_high(values)

        # setup_seconds already excludes the image pull. Keep the two paths
        # separate so work overlapping a pull is never charged twice.
        for unlock, field in (
            (False, "plain_setup_seconds"),
            (True, "unlock_setup_seconds"),
        ):
            values = [
                row["setup_seconds"]
                for row in rows
                if row.get("needs_unlock") is unlock
                and valid_number(row.get("setup_seconds"))
            ]
            if values:
                current[field] = statistics.median_high(values)

    return {
        "version": VERSION,
        "scripts": scripts,
        "profiles": profiles,
        "images": measurements,
    }


def write_timings(directory, results, batches, plan):
    data = timings(results, batches, plan["images"], plan.get("history", {}))
    path = Path(directory) / "timings.json"
    path.write_text(json.dumps(data, separators=(",", ":")) + "\n")
