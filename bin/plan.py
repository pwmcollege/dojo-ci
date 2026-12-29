#!/usr/bin/env python3
"""Turn a selection into one tab-separated work item per challenge.

  plan.py <specs.jsonl> <selected.txt> <dojo-dir> <solves-dir>

Each line is: module, challenge, image, privileged, solve path.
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
solves_dir = pathlib.Path(sys.argv[4])

if not solves_dir.is_absolute():
    solves_dir = dojo_dir / solves_dir

for key in selected:
    spec = specs.get(key)

    if spec is None:
        sys.exit(f"selected a challenge the dojo does not define: {key}")

    solve = solves_dir / spec["module"] / spec["challenge"] / "solve"

    print(
        "\t".join(
            [
                spec["module"],
                spec["challenge"],
                spec["image"],
                "true" if spec["privileged"] else "false",
                str(solve),
            ]
        )
    )
