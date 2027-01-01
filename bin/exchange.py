#!/usr/bin/env python3

import argparse
import base64
import json
import os
import re
import subprocess
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import sleep

CHUNK = 2048
MARKER = "dojo-ci:v1"
BATCH_STEP = "Record batch results"
HISTORY_STEP = "Record timing history"
API_ERRORS = (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError)


def record(path):
    data = json.loads(path.read_bytes())
    raw = json.dumps(data, separators=(",", ":")).encode()
    encoded = base64.b64encode(zlib.compress(raw)).decode()
    count = (len(encoded) + CHUNK - 1) // CHUNK

    print("::group::Run measurements")
    for index in range(count):
        offset = index * CHUNK
        print(f"{MARKER} {index + 1}/{count} {encoded[offset : offset + CHUNK]}")
    print("::endgroup::")


def decode(log):
    parts = re.findall(rf"(?:^|\s){MARKER} (\d+)/(\d+) (\S+)", log)
    if not parts:
        raise ValueError("Missing measurements")

    for index, (number, count, _) in enumerate(parts, 1):
        if int(number) != index or int(count) != len(parts):
            raise ValueError("Incomplete measurements")

    encoded = "".join(chunk for _, _, chunk in parts)
    compressed = base64.b64decode(encoded, validate=True)
    data = json.loads(zlib.decompress(compressed))

    if not isinstance(data, dict):
        raise TypeError("Invalid measurements")

    return data


def api(path, *, paginate=False):
    repository = os.environ["GITHUB_REPOSITORY"]
    command = ["gh", "api", f"repos/{repository}/actions/{path}"]

    if paginate:
        command.extend(["--paginate", "--slurp"])

    result = subprocess.run(command, capture_output=True, timeout=30, check=True)
    return result.stdout.decode("utf-8-sig", errors="replace")


def latest_jobs(run_id):
    path = f"runs/{run_id}/jobs?filter=all&per_page=100"
    pages = json.loads(api(path, paginate=True))

    # A partial rerun replaces only the jobs it actually executed.
    jobs = [job for page in pages for job in page["jobs"]]
    newest = {}
    for job in jobs:
        name = job["name"]
        newest[name] = max(newest.get(name, 0), job["run_attempt"])

    return [job for job in jobs if job["run_attempt"] == newest[job["name"]]]


def step_number(job, name):
    for step in job["steps"]:
        if step["name"] == name and step["conclusion"] != "skipped":
            return step["number"]

    return None


def read_step(job, name):
    step = step_number(job, name)
    if step is None:
        return None

    path = f"jobs/{job['id']}"
    for delay, suffix in [(0, f"steps/{step}/logs"), (2, "logs"), (8, "logs")]:
        if delay:
            sleep(delay)

        try:
            return decode(api(f"{path}/{suffix}"))
        except (*API_ERRORS, zlib.error):
            continue

    print(f"::warning::Measurements unavailable for job {job['id']}")
    return None


def batch_jobs(run_id, expected):
    jobs = []

    for delay in (0, 1, 3):
        if delay:
            sleep(delay)

        try:
            latest = latest_jobs(run_id)
        except API_ERRORS:
            continue

        jobs = []
        for job in latest:
            name = job["name"].rsplit(" / ", 1)[-1]
            match = re.match(r"#(\d+)\s", name)
            if match and (batch := str(int(match[1]))) in expected:
                jobs.append((batch, job))

        completed = {batch for batch, job in jobs if job["status"] == "completed"}
        if completed == expected:
            break

    return jobs


def collect(directory):
    plan = json.loads((directory / "plan.json").read_bytes())
    expected = set(plan["batches"])
    if not expected:
        return

    for batch in expected:
        (directory / f"results-{batch}.json").unlink(missing_ok=True)

    jobs = batch_jobs(os.environ["GITHUB_RUN_ID"], expected)

    def fetch(item):
        batch, job = item
        data = read_step(job, BATCH_STEP)

        if (
            data
            and data.get("generation") == plan["generation"]
            and data.get("batch") == batch
        ):
            return batch, data

        return batch, None

    found = set()
    with ThreadPoolExecutor(max_workers=8) as pool:
        for batch, data in pool.map(fetch, jobs):
            if data is None:
                continue

            (directory / f"results-{batch}.json").write_text(json.dumps(data))
            found.add(batch)

    print(f"Batch results {len(found)}/{len(expected)}")

    if missing := expected - found:
        labels = ", ".join(sorted(missing, key=int))
        print(f"::warning::Missing batch results {labels}")


def history(run_id, output):
    try:
        output.unlink(missing_ok=True)
        summaries = [
            job
            for job in latest_jobs(run_id)
            if job["name"].rsplit(" / ", 1)[-1] == "challenges"
            and job["conclusion"] == "success"
            and step_number(job, HISTORY_STEP) is not None
        ]

        if len(summaries) == 1 and (data := read_step(summaries[0], HISTORY_STEP)):
            output.write_text(json.dumps(data))
            return

    except API_ERRORS:
        pass

    print("Timing history unavailable")


def main():
    parser = argparse.ArgumentParser(
        description="Exchange measurements through job logs."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("record").add_argument("path", type=Path)
    commands.add_parser("collect").add_argument("directory", type=Path)

    timings = commands.add_parser("history")
    timings.add_argument("run_id", type=int)
    timings.add_argument("output", type=Path)

    args = parser.parse_args()

    if args.command == "record":
        record(args.path)
    elif args.command == "collect":
        collect(args.directory)
    else:
        history(args.run_id, args.output)


if __name__ == "__main__":
    main()
