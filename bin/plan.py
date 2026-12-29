#!/usr/bin/env python3
"""Turn a selection into one tab-separated work item per challenge.

  plan.py <specs.jsonl> <selected.txt> <dojo-dir> <tests-dir>

Each line is: module, challenge, image, privileged, solve path, public test path.
"""

import json
import pathlib
import sys

specs = {}

for line in pathlib.Path(sys.argv[1]).read_text().splitlines():
    if not line.strip():
        continue

    spec = json.loads(line)
    specs[f"{spec['module']}/{spec['challenge']}"] = spec

selected = pathlib.Path(sys.argv[2]).read_text().split()
dojo_dir = pathlib.Path(sys.argv[3])
tests_dir = pathlib.Path(sys.argv[4])

if not tests_dir.is_absolute():
    tests_dir = dojo_dir / tests_dir

for key in selected:
    spec = specs.get(key)

    if spec is None:
        sys.exit(f"selected a challenge the dojo does not define: {key}")

    leaf = pathlib.Path(spec["module"], spec["challenge"])
    solve = tests_dir / "private" / leaf / "solve"
    public = tests_dir / "public" / leaf / "test"

    print(
        "\t".join(
            [
                spec["module"],
                spec["challenge"],
                spec["image"],
                "true" if spec["privileged"] else "false",
                str(solve),
                str(public),
            ]
        )
    )
