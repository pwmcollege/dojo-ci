#!/usr/bin/env python3

import argparse
import json
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

from checkout import dependencies
from config import CONFIG_PATH, Config, load_config, parse_config
from plan import discover_tests, test_roots


def dependents_map(root, specs):
    dependents = defaultdict(set)

    for spec in specs:
        key = f"{spec['module']}/{spec['challenge']}"

        for path in dependencies(root, spec["path"]):
            dependents[path].add(key)

    return dependents


def test_dependents(root, keys, directories):
    dependents = defaultdict(set)

    for key in keys:
        for directory in directories:
            for scope in ("public", "private"):
                folder = (root / directory / scope / key).relative_to(root)

                # Keep the directory even when its last script was deleted.
                for path in dependencies(root, folder):
                    dependents[path].add(key)

    return dependents


def previous_config(root, since):
    def git(*args):
        return subprocess.check_output(
            ["git", *args], cwd=root, text=True, stderr=subprocess.PIPE
        )

    if not git("ls-tree", "--name-only", since, "--", str(CONFIG_PATH)):
        return Config()

    return parse_config(git("show", f"{since}:./{CONFIG_PATH}"))


def config_changes(root, keys, directories, since, config):
    if not since:
        return keys

    try:
        old = previous_config(root, since)
    except (OSError, ValueError, subprocess.CalledProcessError):
        return keys

    if (
        old.tests_dir != config.tests_dir
        or old.runtime.engine != config.runtime.engine
        or old.runtime.require_solve != config.runtime.require_solve
        or old.runtime.timeout_minutes != config.runtime.timeout_minutes
        or old.checkout.include != config.checkout.include
        or old.manifest != config.manifest
    ):
        return keys

    if old.runtime == config.runtime and old.modules == config.modules:
        return set()

    roots = [root / directory for directory in directories]
    hits = set()

    for key in keys:
        if old.isolated(key) != config.isolated(key):
            hits.add(key)
            continue

        names = {test.path.name for test in discover_tests(roots, key)}
        for name in names or ("test", "solve"):
            if old.for_script(key, name) != config.for_script(key, name):
                hits.add(key)
                break

    return hits


def owners(path, dependents):
    hits = set()

    for part in (path, *path.parents):
        hits.update(dependents.get(part, ()))

    return hits


def affected(root, specs, changed, tests_dir, *, since=None, config=None):
    root = root.resolve()
    specs = list(specs)
    keys = {f"{spec['module']}/{spec['challenge']}" for spec in specs}
    paths = {Path(path) for path in changed if path}
    directories = test_roots(tests_dir)
    config = config or load_config(root)

    if paths.intersection(dependencies(root, "dojo.yml")):
        return sorted(keys), "dojo.yml changed"

    hits = set()

    if paths.intersection(dependencies(root, CONFIG_PATH)):
        paths.discard(CONFIG_PATH)
        hits.update(config_changes(root, keys, directories, since, config))

    if not paths or hits == keys:
        return sorted(hits), None

    dependents = dependents_map(root, specs)
    tests = test_dependents(root, keys, directories)

    for include in config.checkout.include:
        for path in dependencies(root, include):
            dependents[path].update(keys)

    modules = defaultdict(set)
    for spec in specs:
        modules[spec["module"]].add(spec["path"])

    for module, members in modules.items():
        if paths.intersection(dependencies(root, Path(module) / "module.yml")):
            hits.update(members)

    for path in paths:
        hits.update(owners(path, dependents))
        hits.update(owners(path, tests))

    return sorted(hits), None


def read_text(source):
    return sys.stdin.read() if source == "-" else Path(source).read_text()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("dojo_dir", type=Path)
    parser.add_argument("--specs", required=True, help="Challenge JSONL (- for stdin)")
    parser.add_argument("--changed", help="Changed paths (- for stdin)")
    parser.add_argument("--since", help="Configuration comparison ref")
    parser.add_argument("--report", action="store_true", help="Shared file usage")
    parser.add_argument("--tests-dir", action="append", help="Test directory")

    args = parser.parse_args()

    root = args.dojo_dir.resolve()
    lines = read_text(args.specs).splitlines()
    specs = [json.loads(line) for line in lines if line.strip()]

    if args.report:
        dependents = dependents_map(root, specs)
        shared = []

        for path in dependents:
            keys = owners(path, dependents)
            if len(keys) > 1:
                shared.append((len(keys), path))

        for count, path in sorted(shared, key=lambda item: (-item[0], item[1])):
            print(f"{count:4d}  {path}")

        print(
            f"\n{len(shared)} shared paths across {len(specs)} challenges",
            file=sys.stderr,
        )
        return

    if not args.changed:
        parser.error("--changed is required unless --report is given")

    config = load_config(root)
    hits, reason = affected(
        root,
        specs,
        read_text(args.changed).splitlines(),
        args.tests_dir or config.tests_dir,
        since=args.since,
        config=config,
    )

    for key in hits:
        print(key)

    note = f" ({reason})" if reason else ""
    print(f"Affected: {len(hits)}/{len(specs)}{note}", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
