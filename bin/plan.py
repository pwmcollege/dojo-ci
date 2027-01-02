#!/usr/bin/env python3

from __future__ import annotations

import json
import sys
from dataclasses import dataclass, field, replace
from functools import cached_property
from pathlib import Path


@dataclass(frozen=True)
class Test:
    path: Path
    private: bool
    attempts: int | None = None
    timeout: int | None = None
    init_timeout: int | None = None
    needs_unlock: bool = False

    @property
    def scope(self):
        return "private" if self.private else "public"

    @property
    def identifier(self):
        return f"{self.scope}/{self.path.name}"

    @property
    def is_solve(self):
        name = self.path.name
        return self.private and (name == "solve" or name.startswith("solve_"))

    def with_policy(self, config, key):
        policy = config.for_script(key, self.path.name)

        return replace(
            self,
            attempts=policy.attempts,
            timeout=policy.timeout,
            init_timeout=policy.init_timeout,
        )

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

    def __post_init__(self):
        # Each split of a challenge starts with a different script.
        first = self.tests[0].path if self.tests else None
        object.__setattr__(self, "_hash", hash((self.key, first)))

    def __hash__(self):
        return self._hash

    @cached_property
    def needs_unlock(self):
        return any(test.needs_unlock for test in self.tests)

    def arguments(self, test):
        module, challenge = self.key.split("/", 1)

        return (
            module,
            challenge,
            self.image,
            str(self.privileged).lower(),
            str(test.path) if test.is_solve else "-",
            "-" if test.is_solve else str(test.path),
        )


def test_roots(roots):
    if isinstance(roots, (str, Path)):
        return (Path(roots),)

    return tuple(map(Path, roots))


def discover_tests(root, key):
    roots = test_roots(root)

    for scope in ("public", "private"):
        scripts = {}

        for directory in roots:
            folder = directory / scope / key

            for path in folder.glob("*"):
                kind = path.name.partition("_")[0]
                if kind != "test" and not (scope == "private" and kind == "solve"):
                    continue

                if not (path.is_file() or path.is_symlink()):
                    continue

                if path.name in scripts:
                    raise ValueError(
                        f"Duplicate script {key}/{scope}/{path.name}: "
                        f"{scripts[path.name].path} and {path}"
                    )

                scripts[path.name] = Test(path, private=scope == "private")

        yield from sorted(
            scripts.values(), key=lambda script: (script.is_solve, script.path.name)
        )


def selected_tasks(specs, selected, tests, config=None):
    roots = test_roots(tests)

    for key in selected:
        if key not in specs:
            sys.exit(f"Unknown challenge: {key}")

        spec = specs[key]
        scripts = discover_tests(roots, key)

        if config is not None:
            scripts = (test.with_policy(config, key) for test in scripts)

        yield Task(key, spec["image"], spec["privileged"], tuple(scripts))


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

    def add(self, task, *, expect_unlock=False, missing_key=False):
        ready = []

        for test in task.tests:
            locked = test.locked
            unavailable = locked and not (test.private and expect_unlock)
            if unavailable or (test.needs_unlock and missing_key):
                target = self.locked if test.private else self.bad_public
                target.append(f"{task.key}/{test.identifier}")
                continue

            if locked and not test.needs_unlock:
                test = replace(test, needs_unlock=True)

            ready.append(test)

        if not any(test.is_solve for test in ready):
            self.missing.append(task.key)

        if ready:
            tests = tuple(ready)
            if tests != task.tests:
                task = replace(task, tests=tests)
            self.runnable.append(task)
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
                f"Missing private solves: {len(self.missing)}\n  "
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
