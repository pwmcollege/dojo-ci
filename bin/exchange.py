#!/usr/bin/env python3

import argparse
import base64
import json
import lzma
import os
import re
import subprocess
import zlib
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import sleep

CHUNK = 4096
MARKER = "dojo-ci:v1"
XZ_MARKER = "dojo-ci:v2"
BATCH_STEP = "Record batch results"
HISTORY_STEP = "Record timing history"
API_ERRORS = (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError)


def read_payload(path):
    raw = path.read_bytes()
    if not raw.startswith(b'{"complete":false,"generation":'):
        return raw

    footer = raw.rfind(b"\n", 0, -1) + 1
    if raw.endswith(b"}\n") and raw.startswith(b'],"finished":', footer):
        return raw

    # A torn checkpoint still has an immutable first line and complete rows.
    head, _, rest = raw.partition(b"\n")
    if not head.endswith(b',"results":['):
        return raw

    data = json.loads(head + b"]}")
    data["finished"] = max(path.stat().st_mtime, data["started"])
    data["metadata"] = {"image": data.pop("image")}
    data["issues"] = []
    for line in rest.split(b"\n")[:-1]:
        data["results"].append(json.loads(line.removeprefix(b",")))

    return json.dumps(data, separators=(",", ":")).encode()


def record(path):
    raw = read_payload(path)
    if len(raw) >= 64 * 1024:
        marker = XZ_MARKER
        compressed = lzma.compress(raw, preset=1)
    else:
        marker = MARKER
        compressed = zlib.compress(raw)

    encoded = base64.b64encode(compressed).decode()
    count = (len(encoded) + CHUNK - 1) // CHUNK

    print("::group::Run measurements")
    for index in range(count):
        offset = index * CHUNK
        print(f"{marker} {index + 1}/{count} {encoded[offset : offset + CHUNK]}")
    print("::endgroup::")


def measurements(log):
    parts = re.findall(r"(?:^|\s)(dojo-ci:v[12]) (\d+)/(\d+) (\S+)", log)
    if not parts:
        raise ValueError("Missing measurements")

    marker = parts[0][0]
    for index, (version, number, count, _) in enumerate(parts, 1):
        if version != marker or int(number) != index or int(count) != len(parts):
            raise ValueError("Incomplete measurements")

    encoded = "".join(chunk for _, _, _, chunk in parts)
    compressed = base64.b64decode(encoded, validate=True)
    decompress = lzma.decompress if marker == XZ_MARKER else zlib.decompress
    raw = decompress(compressed)
    data = json.loads(raw)

    if not isinstance(data, dict):
        raise TypeError("Invalid measurements")

    return data, raw


def decode(log):
    return measurements(log)[0]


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
    jobs = {job["id"]: job for page in pages for job in page["jobs"]}
    newest = {}
    for job in jobs.values():
        name = job["name"]
        newest[name] = max(newest.get(name, 0), job["run_attempt"])

    return [job for job in jobs.values() if job["run_attempt"] == newest[job["name"]]]


def step_number(job, name):
    for step in job.get("steps") or ():
        if step["name"] == name and step["conclusion"] != "skipped":
            return step["number"]

    return None


def read_step(job, name):
    step = step_number(job, name)
    if step is None:
        return None

    path = f"jobs/{job['id']}"

    # Give the step time to appear before downloading the entire job log.
    step_log = f"steps/{step}/logs"
    for delay, suffix in [(0, step_log), (2, step_log), (8, "logs")]:
        if delay:
            sleep(delay)

        try:
            return measurements(api(f"{path}/{suffix}"))
        except (*API_ERRORS, zlib.error, lzma.LZMAError):
            continue

    print(f"::warning::Measurements unavailable for job {job['id']}")
    return None


def batch_jobs(run_id, plan):
    expected = plan["batches"].keys()
    details = plan.get("details", {})
    candidates = defaultdict(list)

    for delay in (0, 1, 3):
        if delay:
            sleep(delay)

        try:
            latest = latest_jobs(run_id)
        except API_ERRORS:
            continue

        candidates.clear()
        completed = set()

        for job in latest:
            name = job["name"].rsplit(" / ", 1)[-1]
            match = re.match(r"#(\d+)\s+(\S+)", name)
            if not match:
                continue

            batch = str(int(match[1]))
            if batch not in expected:
                continue

            image = details.get(batch, {}).get("image")
            if image and match[2] != image:
                continue

            candidates[batch].append(job)
            if job["status"] == "completed":
                completed.add(batch)

        if completed == expected:
            break

    return candidates


def collect(directory):
    plan = json.loads((directory / "plan.json").read_bytes())
    expected = set(plan["batches"])
    if not expected:
        return

    for batch in expected:
        (directory / f"results-{batch}.json").unlink(missing_ok=True)

    candidates = batch_jobs(os.environ["GITHUB_RUN_ID"], plan)

    def fetch(batch):
        for job in candidates[batch]:
            result = read_step(job, BATCH_STEP)
            if result is None:
                continue

            data, raw = result
            if (
                data.get("generation") != plan["generation"]
                or data.get("batch") != batch
            ):
                continue

            (directory / f"results-{batch}.json").write_bytes(raw)
            return batch

        return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        found = {batch for batch in pool.map(fetch, candidates) if batch}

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

        if len(summaries) == 1 and (record := read_step(summaries[0], HISTORY_STEP)):
            _, raw = record
            output.write_bytes(raw)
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
