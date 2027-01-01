#!/usr/bin/env python3

import base64
import json
import lzma
import os
import sys
from pathlib import Path
from uuid import uuid4

# Job outputs are measured in UTF-16. Each environment value must also fit execve.
CHUNK_SIZE = 100_000
CHUNKS = 4


def encode_plan(data):
    payload = json.dumps(data, separators=(",", ":")).encode()
    return base64.b64encode(lzma.compress(payload, preset=1)).decode()


def plan_outputs(data, matrix):
    jobs = json.dumps(matrix, separators=(",", ":"))
    available = min(CHUNKS * CHUNK_SIZE, 500_000 - len(jobs))
    encoded = encode_plan(data)

    # The schedule already accounts for previous runs. Only the next run
    # needs the old measurements carried forward by the summary.
    if len(encoded) > available and data.get("history"):
        print("WARNING  Dropping timing history to fit the GitHub job output limit")
        encoded = encode_plan({**data, "history": {}})

    if len(encoded) > available:
        raise ValueError("Matrix plan exceeds the GitHub job output limit")

    outputs = {
        "matrix": jobs,
        "generation": data["generation"],
        "parallel": data["config"]["scheduler"]["max-parallel"],
        "history": data["config"]["cache"]["history"],
        "dependencies": data["config"]["cache"]["dependencies"],
    }

    for i in range(CHUNKS):
        start = i * CHUNK_SIZE
        outputs[f"plan_{i}"] = encoded[start : start + CHUNK_SIZE]

    return outputs


def restore_plan(directory, batch=None):
    encoded = "".join(os.environ.get(f"PLAN_{i}", "") for i in range(CHUNKS))
    if not encoded:
        raise ValueError("Missing workflow plan")

    payload = lzma.decompress(base64.b64decode(encoded, validate=True))
    data = json.loads(payload)
    directory.mkdir(exist_ok=True, parents=True)
    (directory / "plan.json").write_bytes(payload)

    if batch:
        patterns = data["details"][batch]["checkout"]
        delimiter = uuid4().hex
        with Path(os.environ["GITHUB_OUTPUT"]).open("a") as stream:
            print(f"paths<<{delimiter}", file=stream)
            for pattern in patterns:
                print(pattern, file=stream)
            print(delimiter, file=stream)


if __name__ == "__main__":
    restore_plan(Path(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else None)
