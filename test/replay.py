#!/usr/bin/env python3

import argparse
import json
import os
import re
import sys
import tempfile
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))

import exchange
import matrix
import transfer
from batches import load_plan


def read_plan(jobs, directory):
    summaries = [
        job
        for job in jobs
        if job["name"].rsplit(" / ", 1)[-1] == "challenges"
        and exchange.step_number(job, "Read plan") is not None
    ]
    if len(summaries) != 1:
        sys.exit("Expected one challenges job with a recorded plan")

    job = summaries[0]
    step = exchange.step_number(job, "Read plan")
    log = exchange.api(f"jobs/{job['id']}/steps/{step}/logs")
    chunks = dict(re.findall(r"\b(PLAN_\d+): ([A-Za-z0-9+/=]+)", log))

    for index in range(transfer.CHUNKS):
        key = f"PLAN_{index}"
        os.environ[key] = chunks.get(key, "")

    transfer.restore_plan(directory)
    return load_plan(directory / "plan.json")


def replay(directory):
    jobs = exchange.latest_jobs(os.environ["GITHUB_RUN_ID"])
    plan = read_plan(jobs, directory)
    exchange.collect(directory)

    workers = [job for job in jobs if exchange.step_number(job, exchange.BATCH_STEP)]
    status = "success" if plan["batches"] else "skipped"
    if any(job["conclusion"] != "success" for job in workers):
        status = "failure"

    os.environ.pop("GITHUB_OUTPUT", None)
    os.environ["GITHUB_STEP_SUMMARY"] = str(directory / "summary.md")
    exit_code = matrix.summarize(directory, status)
    summary = json.loads((directory / "summary.json").read_bytes())

    expected = Counter(
        (key, name) for key, names in plan["scripts"].items() for name in names
    )
    recorded = Counter(
        (result["key"], f"{test['scope']}/{test['name']}")
        for result in summary["results"]
        for test in result["tests"]
    )
    if expected != recorded or summary["issues"] or summary["totals"]["missing"]:
        sys.exit("Replay incomplete")

    if exit_code != int(bool(summary["totals"]["failed"])):
        sys.exit("Summary exit status differs from the recorded verdicts")

    print(
        f"Verified {len(summary['results'])} challenges and {recorded.total()} scripts"
    )


def main():
    parser = argparse.ArgumentParser(
        description="Replay a completed Actions run locally."
    )
    parser.add_argument("repository", metavar="OWNER/REPO")
    parser.add_argument("run_id", type=int)
    args = parser.parse_args()

    os.environ["GITHUB_REPOSITORY"] = args.repository
    os.environ["GITHUB_RUN_ID"] = str(args.run_id)

    try:
        with tempfile.TemporaryDirectory() as directory:
            replay(Path(directory))
    except exchange.API_ERRORS as error:
        sys.exit(f"Replay failed ({exchange.error_message(error)})")


if __name__ == "__main__":
    main()
