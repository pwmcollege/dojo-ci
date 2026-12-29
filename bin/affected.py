#!/usr/bin/env python3
"""Map changed repo paths to the challenges that resolve through them.

A dojo shares files by symlink, so an edit can reach challenges whose own
directory listing never mentions it.

  affected.py <dojo-dir> --specs <file> --changed <file>   list affected challenges
  affected.py <dojo-dir> --specs <file> --report           show shared-file fan-out
"""

import argparse
import collections
import json
import pathlib
import sys

DOJO_MANIFEST = "dojo.yml"
MODULE_MANIFEST = "module.yml"


def dependents_map(root, specs):
    """resolved repo path -> set of 'module/challenge' that read it."""
    dependents = collections.defaultdict(set)

    for spec in specs:
        key = f"{spec['module']}/{spec['challenge']}"
        challenge_dir = root / spec["path"]

        # The directory itself, so an added or deleted file counts.
        dependents[spec["path"]].add(key)

        if not challenge_dir.is_dir():
            continue

        for path in challenge_dir.rglob("*"):
            resolved = path.resolve()
            if not resolved.is_relative_to(root):
                sys.exit(f"escapes the dojo root: {path} -> {resolved}")
            dependents[str(resolved.relative_to(root))].add(key)

    return dependents


def test_dependents(root, specs, tests_dir):
    """resolved repo path of a test -> set of 'module/challenge' that run it."""
    dependents = collections.defaultdict(set)

    for spec in specs:
        key = f"{spec['module']}/{spec['challenge']}"
        leaf = pathlib.Path(spec["module"], spec["challenge"])

        for kind, name in (("private", "solve"), ("public", "test")):
            path = root / tests_dir / kind / leaf / name

            if not path.exists():
                continue

            resolved = path.resolve()

            if not resolved.is_relative_to(root):
                sys.exit(f"escapes the dojo root: {path} -> {resolved}")

            dependents[str(resolved.relative_to(root))].add(key)

    return dependents


def affected(root, specs, changed, tests_dir):
    keys = {f"{spec['module']}/{spec['challenge']}" for spec in specs}
    dependents = dependents_map(root, specs)
    tests = test_dependents(root, specs, tests_dir)
    hits = set()

    for raw in changed:
        path = raw.strip()
        if not path:
            continue

        # The dojo manifest governs every challenge.
        if path == DOJO_MANIFEST:
            return sorted(keys), "dojo.yml changed"

        parts = path.split("/")

        # A module manifest governs its whole module.
        if len(parts) == 2 and parts[1] == MODULE_MANIFEST:
            hits |= {key for key in keys if key.startswith(f"{parts[0]}/")}
            continue

        # A test under <tests-dir>/{private,public}/<module>/<challenge>/...
        # exercises that one challenge and nothing else.
        if path.startswith(f"{tests_dir}/"):
            # Challenges share a test by symlink, so the edited file may be read
            # by challenges whose own path never appears in the diff.
            hits |= tests.get(path, set())

            tail = path[len(tests_dir) + 1 :].split("/")

            if (
                tail[0] in ("private", "public")
                and len(tail) >= 3
                and f"{tail[1]}/{tail[2]}" in keys
            ):
                hits.add(f"{tail[1]}/{tail[2]}")

            continue

        # Anything else: exact path, then each ancestor directory.
        hits |= dependents.get(path, set())
        for cut in range(len(parts) - 1, 0, -1):
            hits |= dependents.get("/".join(parts[:cut]), set())

    return sorted(hits), None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("dojo_dir")
    parser.add_argument(
        "--specs", required=True, help="JSONL from dojo-spec.py, or - for stdin"
    )
    parser.add_argument(
        "--changed", help="file of changed paths, one per line, or - for stdin"
    )
    parser.add_argument(
        "--report", action="store_true", help="print shared-file fan-out instead"
    )
    parser.add_argument(
        "--tests-dir", default="tests", help="where private/ and public/ tests live"
    )
    args = parser.parse_args()

    root = pathlib.Path(args.dojo_dir).resolve()
    spec_text = (
        sys.stdin.read() if args.specs == "-" else pathlib.Path(args.specs).read_text()
    )
    specs = [json.loads(line) for line in spec_text.splitlines() if line.strip()]

    if args.report:
        dependents = dependents_map(root, specs)
        shared = {path: keys for path, keys in dependents.items() if len(keys) > 1}
        for path, keys in sorted(
            shared.items(), key=lambda item: (-len(item[1]), item[0])
        ):
            print(f"{len(keys):4d}  {path}")
        print(
            f"\n{len(shared)} shared paths across {len(specs)} challenges",
            file=sys.stderr,
        )
        return

    if not args.changed:
        parser.error("--changed is required unless --report is given")

    changed_text = (
        sys.stdin.read()
        if args.changed == "-"
        else pathlib.Path(args.changed).read_text()
    )
    hits, reason = affected(
        root, specs, changed_text.splitlines(), args.tests_dir.strip("/")
    )

    for key in hits:
        print(key)

    # Say what was selected and why; an empty set with no reason looks like a pass.
    note = f" ({reason})" if reason else ""
    print(f"{len(hits)} of {len(specs)} challenges affected{note}", file=sys.stderr)


if __name__ == "__main__":
    main()
