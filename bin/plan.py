#!/usr/bin/env python3

from __future__ import annotations

import json
import sys
from dataclasses import dataclass, field, replace
from pathlib import Path


@dataclass(frozen=True)
class Test:
    path: Path
    private: bool

    @property
    def locked(self):
        with self.path.open("rb") as stream:
            return stream.read(9) == b"\x00GITCRYPT"


@dataclass(frozen=True)
class Task:
    key: str
    image: str
    privileged: bool
    tests: tuple[Test, ...]

    def arguments(self, test):
        module, challenge = self.key.split("/", 1)

        return (
            module,
            challenge,
            self.image,
            str(self.privileged).lower(),
            str(test.path) if test.private else "-",
            "-" if test.private else str(test.path),
        )


def discover_tests(root, key):
    for kind, name in (("public", "test"), ("private", "solve")):
        directory = root / kind / key
        paths = [directory / name, *sorted(directory.glob(f"{name}_*"))]

        for path in paths:
            if path.is_file() or path.is_symlink():
                yield Test(path, private=kind == "private")


def selected_tasks(specs, selected, tests):
    for key in selected:
        if key not in specs:
            sys.exit(f"Unknown challenge: {key}")

        spec = specs[key]

        yield Task(
            key,
            spec["image"],
            spec["privileged"],
            tuple(discover_tests(tests, key)),
        )


def write_lines(path, lines):
    with path.open("w") as stream:
        for line in lines:
            print(line, file=stream)


def plan_rows(tasks):
    for task in tasks:
        for test in task.tests:
            yield "\t".join(task.arguments(test))


@dataclass
class Plan:
    runnable: list[Task] = field(default_factory=list)
    locked: list[str] = field(default_factory=list)
    untested: list[str] = field(default_factory=list)
    missing: list[str] = field(default_factory=list)
    bad_public: list[str] = field(default_factory=list)

    def add(self, task, *, expect_unlock=False):
        ready = []

        for test in task.tests:
            if test.locked and not (test.private and expect_unlock):
                target = self.locked if test.private else self.bad_public
                target.append(f"{task.key}/{test.path.name}")
            else:
                ready.append(test)

        if not any(test.private for test in ready):
            self.missing.append(task.key)

        if ready:
            self.runnable.append(replace(task, tests=tuple(ready)))
        else:
            self.untested.append(task.key)

    def save(self, results):
        write_lines(results / "locked-solves.txt", self.locked)
        write_lines(results / "untested.txt", self.untested)
        write_lines(results / "no-solve.txt", self.missing)
        write_lines(results / "unusable-public-tests.txt", self.bad_public)
        write_lines(results / "plan.tsv", plan_rows(self.runnable))

    def coverage_issues(self, require_solve):
        issues = []

        if self.bad_public:
            issues.append("Locked public tests: " + ", ".join(self.bad_public))

        if require_solve and self.missing:
            issues.append(
                f"Missing private tests: {len(self.missing)}\n  "
                + "\n  ".join(self.missing)
            )

        return issues

    def check(self, require_solve):
        if self.locked:
            print(f"Locked private tests: {len(self.locked)}")
            print("  " + "\n  ".join(self.locked))

        if self.untested:
            print(f"Untested: {len(self.untested)}")
            print("  " + "\n  ".join(self.untested))

        if issues := self.coverage_issues(require_solve):
            sys.exit("\n".join(issues))


def main():
    specs_file, selected_file, dojo, tests = map(Path, sys.argv[1:])
    specs = {}

    for line in specs_file.read_text().splitlines():
        if line.strip():
            spec = json.loads(line)
            specs[f"{spec['module']}/{spec['challenge']}"] = spec

    selected = selected_file.read_text().split()

    for row in plan_rows(selected_tasks(specs, selected, dojo / tests)):
        print(row)


if __name__ == "__main__":
    main()
