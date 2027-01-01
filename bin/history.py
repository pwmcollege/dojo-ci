import json
import math
import statistics
from collections import defaultdict
from pathlib import Path

VERSION = 1
IMAGE_METRICS = (
    "pull_seconds",
    "setup_seconds",
    "estimate_bytes",
    "disk_bytes",
    "write_bytes_per_worker",
)


def valid_number(value):
    return type(value) in (float, int) and math.isfinite(value) and value >= 0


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

        for key in ("disk_bytes", "write_bytes_per_worker"):
            if key in observed:
                metadata[key] = observed[key]


def timings(results, batches, images, previous):
    scripts = dict(previous.get("scripts", {}))
    measurements = {ref: row.copy() for ref, row in previous.get("images", {}).items()}

    for result in results:
        for test in result.tests:
            key = f"{result.key}/{test.identifier}"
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

    return {"version": VERSION, "scripts": scripts, "images": measurements}


def write_timings(directory, results, batches, plan):
    data = timings(results, batches, plan["images"], plan.get("history", {}))
    path = Path(directory) / "timings.json"
    path.write_text(json.dumps(data, separators=(",", ":")) + "\n")
