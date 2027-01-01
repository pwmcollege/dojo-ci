import json
import math
import os
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, replace
from html import escape
from pathlib import Path
from typing import Literal

SUMMARY_BYTES = 1024 * 1024

LABELS = {
    "solved": "🟢 Solved",
    "checked": "🟡 Checked",
    "failed": "🔴 Failed",
    "untested": "⚪ No test",
    "missing": "🟠 No result",
}

FAILURE_REASONS = {
    "infrastructure": "infrastructure",
    "init": "initialization",
    "init-timeout": "initialization timeout",
    "script": "script",
    "timeout": "script timeout",
}

ScriptVerdict = Literal["solved", "checked", "failed"]


@dataclass(frozen=True)
class Attempt:
    verdict: ScriptVerdict
    setup: float | None = None
    init: float | None = None
    script: float | None = None
    cleanup: float | None = None
    reason: str = ""

    def __post_init__(self):
        if self.verdict not in ("solved", "checked", "failed"):
            raise ValueError("Invalid attempt verdict")

        if self.reason != "" and (
            self.verdict != "failed"
            or not isinstance(self.reason, str)
            or self.reason not in FAILURE_REASONS
        ):
            raise ValueError("Invalid attempt failure reason")

        for seconds in (self.setup, self.init, self.script, self.cleanup):
            if seconds is None:
                continue

            if (
                type(seconds) not in (float, int)
                or not math.isfinite(seconds)
                or seconds < 0
            ):
                raise ValueError("Invalid attempt duration")

    @property
    def seconds(self):
        return sum_times((self.setup, self.init, self.script, self.cleanup))

    @property
    def label(self):
        label = LABELS[self.verdict]
        if self.reason:
            return f"{label} ({FAILURE_REASONS[self.reason]})"

        return label


@dataclass(frozen=True)
class TestResult:
    name: str
    verdict: ScriptVerdict | Literal["missing"]
    seconds: float
    attempts: int
    scope: Literal["public", "private"] = "private"
    details: tuple[Attempt, ...] = ()

    @classmethod
    def from_dict(cls, row):
        fields = dict(row)
        details = tuple(Attempt(**item) for item in fields.pop("details", ()))
        test = cls(**fields, details=details)

        if test.scope not in ("public", "private"):
            raise ValueError("Invalid test scope")

        if details and (
            len(details) != test.attempts
            or details[-1].verdict != test.verdict
            or any(item.verdict != "failed" for item in details[:-1])
        ):
            raise ValueError("Inconsistent attempt history")

        return test

    @property
    def identifier(self):
        return f"{self.scope}/{self.name}"

    @property
    def flaky(self):
        return self.verdict in ("solved", "checked") and self.attempts > 1

    @property
    def is_solve(self):
        return self.scope == "private" and (
            self.name == "solve" or self.name.startswith("solve_")
        )

    @property
    def script_seconds(self):
        return self.details[-1].script if self.details else None

    @property
    def init_seconds(self):
        return self.details[-1].init if self.details else None

    @property
    def first_attempt_seconds(self):
        if self.attempts <= 1:
            return self.seconds

        first = self.details[0].seconds if self.details else None
        if first is None:
            return self.seconds / self.attempts

        return min(first, self.seconds)

    @property
    def retry_seconds(self):
        return self.seconds - self.first_attempt_seconds

    @property
    def retry_waste_seconds(self):
        if self.attempts <= 1:
            return 0

        # Discarded attempts can be much longer than the successful retry.
        final = self.details[-1].seconds if self.details else None
        if final is None:
            return self.retry_seconds

        return max(0, self.seconds - final)

    @property
    def solve_seconds(self):
        if self.is_solve and self.verdict == "solved":
            return self.script_seconds

        return None


@dataclass(frozen=True)
class Result:
    key: str
    verdict: Literal["solved", "checked", "failed", "untested", "missing"]
    seconds: float = -1
    attempts: int = 0
    tests: tuple[TestResult, ...] = ()

    @property
    def passed(self):
        return self.verdict in ("solved", "checked")

    @property
    def solves(self):
        return [test for test in self.tests if test.is_solve]

    @property
    def solve_seconds(self):
        return sum_times(test.solve_seconds for test in self.tests)

    @staticmethod
    def test_verdict(tests):
        if any(test.verdict == "failed" for test in tests):
            return "failed"

        if any(test.verdict == "solved" for test in tests):
            return "solved"

        return "checked"


def sum_times(values):
    times = [value for value in values if value is not None]
    return round(math.fsum(times), 6) if times else None


def duration(seconds):
    if seconds < 0:
        return "n/a"

    minutes, seconds = divmod(int(seconds), 60)
    return f"{minutes}m {seconds:02d}s" if minutes else f"{seconds}s"


def precise_time(seconds):
    if seconds is None or seconds < 0:
        return "—"

    minutes, milliseconds = divmod(round(seconds * 1000), 60000)
    seconds = milliseconds / 1000
    return f"{minutes}m {seconds:06.3f}s" if minutes else f"{seconds:.3f}s"


@dataclass(frozen=True)
class Section:
    name: str
    header: str
    groups: list[list[str]]
    footer: str = ""

    def render(self):
        rows = (row for group in self.groups for row in group)
        return self.header + "\n".join(rows) + self.footer


def details(name, title, rows, columns=""):
    return Section(
        name,
        f"<details><summary>{title}</summary>\n\n{columns}",
        [[row] for row in rows],
        "\n\n</details>",
    )


def table(name, title, columns, groups):
    headings = "".join(f"<th>{column}</th>" for column in columns)
    return Section(
        name,
        f"<details><summary>{title}</summary>\n\n"
        f"<table>\n<thead><tr>{headings}</tr></thead>\n<tbody>\n",
        groups,
        "\n</tbody>\n</table>\n\n</details>",
    )


def cell(value, *, rows=1, columns=1, code=False):
    if not rows:
        return ""

    span = f' rowspan="{rows}"' if rows > 1 else ""
    if columns > 1:
        span += f' colspan="{columns}"'

    text = escape(str(value))
    if code:
        text = f"<code>{text}</code>"

    return f"<td{span}>{text}</td>"


def row(*cells):
    return "<tr>" + "".join(cells) + "</tr>"


def module_table(results):
    modules = defaultdict(list)

    for result in results:
        module, _ = result.key.split("/", 1)
        modules[module].append(result)

    rows = []

    for module, challenges in modules.items():
        passed = sum(
            all(test.verdict == "solved" for test in result.solves)
            for result in challenges
        )
        seconds = sum_times(result.solve_seconds for result in challenges)
        rows.append(
            f"| `{module}` | {passed} / {len(challenges)} | {precise_time(seconds)} |"
        )

    return details(
        "modules",
        "Solve time by module",
        rows,
        "| Module | Solved | Solve time |\n| --- | ---: | ---: |\n",
    )


def challenge_table(results):
    columns = ["Challenge", "Result", "Time"]
    named = any(len(result.solves) > 1 for result in results)
    if named:
        columns.insert(1, "Solution")

    groups = []
    for result in sorted(
        results, key=lambda item: item.solve_seconds or 0, reverse=True
    ):
        solves = result.solves
        width = 2 if named and len(solves) == 1 else 1
        rows = []

        for index, test in enumerate(solves):
            rows.append(
                row(
                    cell(
                        result.key,
                        rows=0 if index else len(solves),
                        columns=width,
                        code=True,
                    ),
                    cell(test.name, code=True) if len(solves) > 1 else "",
                    cell(LABELS[test.verdict]),
                    cell(precise_time(test.solve_seconds)),
                )
            )

        groups.append(rows)

    return table("solutions", "Solve time by challenge", columns, groups)


def ordered_tests(result):
    return sorted(
        result.tests,
        key=lambda test: (test.scope == "private", test.is_solve, test.name),
    )


def test_table(results):
    groups = []
    count = 0

    for result in results:
        scopes = Counter(test.scope for test in result.tests)
        rows = []

        for test in ordered_tests(result):
            label = LABELS[test.verdict]
            if test.flaky:
                label += " (flaky)"

            rows.append(
                row(
                    cell(result.key, rows=0 if rows else len(result.tests), code=True),
                    cell(test.scope.title(), rows=scopes.pop(test.scope, 0)),
                    cell(test.name, code=True),
                    cell(label),
                    cell(test.attempts or "—"),
                    cell(precise_time(test.init_seconds)),
                    cell(precise_time(test.script_seconds)),
                    cell(precise_time(test.seconds)),
                )
            )

        if rows:
            groups.append(rows)
            count += len(rows)

    columns = [
        "Challenge",
        "Scope",
        "Case",
        "Result",
        "Attempts",
        "Init",
        "Script",
        "Total",
    ]
    return table("tests", f"Tests ({count})", columns, groups)


def attempt_table(results, full):
    groups = []

    for result in results:
        cases = [
            test
            for test in ordered_tests(result)
            if test.details and (full or test.flaky or test.verdict == "failed")
        ]
        count = sum(len(test.details) for test in cases)
        rows = []

        for test in cases:
            for number, attempt in enumerate(test.details, 1):
                rows.append(
                    row(
                        cell(result.key, rows=0 if rows else count, code=True),
                        cell(
                            test.identifier,
                            rows=test.attempts if number == 1 else 0,
                            code=True,
                        ),
                        cell(number),
                        cell(precise_time(attempt.setup)),
                        cell(precise_time(attempt.init)),
                        cell(precise_time(attempt.script)),
                        cell(precise_time(attempt.cleanup)),
                        cell(attempt.label),
                    )
                )

        if rows:
            groups.append(rows)

    columns = [
        "Challenge",
        "Case",
        "Attempt",
        "Setup",
        "Init",
        "Script",
        "Cleanup",
        "Result",
    ]
    return table("attempts", "Attempt details", columns, groups)


def runner_table(batches):
    groups = []

    for batch, data in batches.items():
        job = f"#{int(batch):03}" if batch.isdigit() else batch
        disk = data.get("peak_bytes")
        if disk is None:
            disk = data.get("disk_bytes")

        groups.append(
            [
                row(
                    cell(job),
                    cell(data.get("challenges", "—")),
                    cell(data.get("workers", "—")),
                    cell(precise_time(data.get("pull_seconds"))),
                    cell(precise_time(data.get("setup_seconds"))),
                    cell(precise_time(data.get("execution_seconds"))),
                    cell(f"{disk / 1024**3:.2f} GiB" if disk is not None else "—"),
                )
            ]
        )

    columns = ["Job", "Challenges", "Workers", "Pull", "Setup", "Execution", "Disk"]
    return table("runners", "Runner statistics", columns, groups)


def sections(results, locked, issues, warnings, summary_mode, batches):
    if issues:
        yield Section(
            "errors", "**Job errors**\n\n", [[f"- {issue}"] for issue in issues]
        )

    if warnings:
        yield Section(
            "warnings", "**Warnings**\n\n", [[f"- {warning}"] for warning in warnings]
        )

    failed = [[f"- `{result.key}`"] for result in results if result.verdict == "failed"]
    if failed:
        yield Section("failures", "**Failed**\n\n", failed)

    flaky = [
        [f"- `{result.key}` `{test.identifier}` (attempt {test.attempts})"]
        for result in results
        for test in result.tests
        if test.flaky
    ]
    if flaky:
        yield Section("flaky tests", "**Flaky tests**\n\n", flaky)

    solves = [result for result in results if result.solves]
    if solves:
        yield module_table(solves)

    if summary_mode == "compact":
        return

    if solves:
        yield challenge_table(solves)

    if any(result.tests for result in results):
        yield test_table(results)
        attempts = attempt_table(results, summary_mode == "full")

        if attempts.groups:
            yield attempts

    unavailable = [
        f"| `{result.key}` | {LABELS[result.verdict]} |"
        for result in results
        if result.verdict in ("untested", "missing")
    ]
    if unavailable:
        yield details(
            "challenges",
            f"Coverage ({len(unavailable)})",
            unavailable,
            "| Challenge | Result |\n| --- | --- |\n",
        )

    if locked:
        yield details(
            "locked tests",
            f"Locked private tests ({len(locked)})",
            [f"- `{key}`" for key in locked],
        )

    if batches:
        yield runner_table(batches)


def omission_note(omitted):
    labels = []

    for name, count in omitted.items():
        if count:
            label = name.removesuffix("s") if count == 1 else name
            labels.append(f"{count} {label}")

    return "**Omitted rows** " + ", ".join(labels)


def fit_summary(header, blocks):
    # The trailing newline also counts toward GitHub's per-step byte limit.
    text = "\n\n".join([header, *(block.render() for block in blocks)])

    if len(text.encode()) < SUMMARY_BYTES:
        return text

    # Keep merged cells together when a section exceeds the remaining space.
    omitted = {block.name: sum(map(len, block.groups)) for block in blocks}
    remaining = SUMMARY_BYTES - len(f"{header}\n\n{omission_note(omitted)}\n".encode())
    parts = [header]

    for block in blocks:
        available = remaining - len(f"\n\n{block.header}{block.footer}".encode())
        rows = []

        for group in block.groups:
            size = len("\n".join(group).encode()) + bool(rows)

            if size <= available:
                rows.extend(group)
                available -= size

        if rows:
            parts.append(block.header + "\n".join(rows) + block.footer)
            remaining = available
            omitted[block.name] -= len(rows)

    parts.append(omission_note(omitted))
    return "\n\n".join(parts)


def challenge_seconds(results):
    return round(
        math.fsum(result.seconds for result in results if result.seconds >= 0), 6
    )


def summary_totals(results, counts, metadata):
    passed = counts["solved"] + counts["checked"]

    return {
        "selected": len(results),
        "tested": passed + counts["failed"],
        "passed": passed,
        "failed": counts["failed"],
        "untested": counts["untested"],
        "missing": counts["missing"],
        "flaky": sum(test.flaky for result in results for test in result.tests),
        "images": metadata.get("images", 0),
        "jobs": metadata.get("jobs", 0),
    }


def display_results(results, planned_scripts):
    # A missing job may account for just one solution of a split challenge.
    for result in results:
        if (
            result.verdict not in ("missing", "failed")
            or result.key not in planned_scripts
        ):
            yield result
            continue

        recorded = {test.identifier: test for test in result.tests}
        tests = []

        for identifier in planned_scripts[result.key]:
            if identifier in recorded:
                tests.append(recorded[identifier])
            else:
                scope, name = identifier.split("/", 1)
                tests.append(TestResult(name, "missing", -1, 0, scope))

        yield replace(result, tests=tuple(tests))


def markdown(
    results,
    counts,
    total,
    elapsed,
    locked,
    issues,
    *,
    warnings=(),
    summary_mode="auto",
    batches=None,
    planned_scripts=None,
):
    totals = summary_totals(results, counts, {})
    labels = [f"{label} **{counts[verdict]}**" for verdict, label in LABELS.items()]

    metrics = [
        f"Tested **{totals['tested']}/{total}**",
        f"Passed **{totals['passed']}**",
        f"Elapsed **{duration(elapsed)}**",
        f"Challenge time **{duration(challenge_seconds(results))}**",
    ]

    if totals["flaky"]:
        metrics.append(f"Flaky tests **{totals['flaky']}**")

    header = ["## Solve summary", " &nbsp; ".join(labels), " &nbsp; ".join(metrics)]

    if not results:
        header.append("No affected challenges")

    rows = list(display_results(results, planned_scripts or {}))
    blocks = list(sections(rows, locked, issues, warnings, summary_mode, batches))
    return fit_summary("\n\n".join(header), blocks)


def write_tables(directory, results):
    with (directory / "summary.tsv").open("w") as stream:
        for result in results:
            module, challenge = result.key.split("/", 1)
            print(
                module, challenge, result.verdict, result.seconds, sep="\t", file=stream
            )

    with (directory / "tests.tsv").open("w") as stream:
        for result in results:
            for test in result.tests:
                print(
                    result.key,
                    test.name,
                    test.verdict,
                    test.attempts,
                    test.seconds,
                    test.scope,
                    test.init_seconds if test.init_seconds is not None else "",
                    test.script_seconds if test.script_seconds is not None else "",
                    sep="\t",
                    file=stream,
                )


def report(
    results,
    directory,
    total,
    elapsed,
    locked,
    *,
    issues=(),
    warnings=(),
    publish=True,
    summary_mode="auto",
    metadata=None,
):
    results = sorted(results, key=lambda result: result.key)
    counts = Counter(result.verdict for result in results)
    failed = bool(counts["failed"] or counts["missing"] or issues)

    print(
        f"\n{counts['solved']} solved, {counts['checked']} checked, "
        f"{counts['failed']} failed, {counts['untested']} untested, "
        f"{counts['missing']} missing, {duration(elapsed)}"
    )

    for issue in issues:
        print(f"ERROR    {issue}")

    for warning in warnings:
        print(f"WARNING  {warning}")

    for result in results:
        if result.verdict == "failed":
            print(f"  FAILED  {result.key}")
        elif result.verdict == "missing":
            print(f"  MISSING {result.key}")

    write_tables(directory, results)

    if not publish:
        return int(failed)

    metadata = metadata or {}
    totals = summary_totals(results, counts, metadata)

    data = {
        "total": total,
        "totals": totals,
        "elapsed_seconds": elapsed,
        "challenge_seconds": challenge_seconds(results),
        "solve_seconds": sum_times(result.solve_seconds for result in results),
        "issues": issues,
        "warnings": warnings,
        "locked": locked,
        "batches": metadata.get("batches", {}),
        "results": results,
    }

    with (directory / "summary.json").open("w") as stream:
        json.dump(data, stream, default=asdict, ensure_ascii=False)
        stream.write("\n")

    if output := os.getenv("GITHUB_OUTPUT"):
        with Path(output).open("a") as stream:
            print("totals=" + json.dumps(totals, separators=(",", ":")), file=stream)

    if summary := os.getenv("GITHUB_STEP_SUMMARY"):
        text = markdown(
            results,
            counts,
            total,
            elapsed,
            locked,
            issues,
            warnings=warnings,
            summary_mode=summary_mode,
            batches=data["batches"],
            planned_scripts=metadata.get("planned_scripts"),
        )

        with Path(summary).open("a") as stream:
            print(text, file=stream)

    return int(failed)
