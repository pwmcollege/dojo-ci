#!/usr/bin/env python3

import json
import os
import sys
from http.client import HTTPException
from pathlib import Path
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


def last_successful_push():
    api = os.environ["GITHUB_API_URL"]
    repository = os.environ["GITHUB_REPOSITORY"]
    workflow = os.environ["GITHUB_WORKFLOW_REF"].split("@refs/", 1)[0]
    filename = quote(workflow.rsplit("/", 1)[-1])
    url = f"{api}/repos/{repository}/actions/workflows/{filename}/runs"

    branch = os.environ["GITHUB_REF_NAME"]
    current = int(os.environ["GITHUB_RUN_NUMBER"])
    headers = {"Accept": "application/vnd.github+json"}

    if token := os.getenv("GH_TOKEN"):
        headers["Authorization"] = f"Bearer {token}"

    page = 1

    while True:
        query = urlencode(
            {
                "branch": branch,
                "event": "push",
                "status": "success",
                "exclude_pull_requests": "true",
                "per_page": 100,
                "page": page,
            }
        )

        request = Request(f"{url}?{query}", headers=headers)

        with urlopen(request, timeout=10) as response:
            runs = json.load(response)["workflow_runs"]
            links = response.headers.get("Link", "")

        for run in runs:
            if run["run_number"] >= current or run["head_branch"] != branch:
                continue

            if run["event"] == "push" and run["conclusion"] == "success":
                if run.get("id") and (output := os.getenv("GITHUB_OUTPUT")):
                    with Path(output).open("a") as stream:
                        print(f"previous={run['id']}", file=stream)

                return run["head_sha"]

        if 'rel="next"' not in links:
            return ""

        page += 1


if __name__ == "__main__":
    try:
        print(last_successful_push())
    except (HTTPException, OSError, ValueError, KeyError, TypeError) as error:
        print(f"::warning::Push history unavailable: {error}", file=sys.stderr)
