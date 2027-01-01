import os
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

LABELS = {
    "solved": "🟢 Solved",
    "checked": "🟡 Checked",
    "failed": "🔴 Failed",
    "untested": "⚪ No test",
    "missing": "🟠 No result",
}


@dataclass(frozen=True)
class TestResult:
    name: str
    verdict: Literal["solved", "checked", "failed"]
    seconds: float
    attempts: int

    @property
    def flaky(self):
        return self.verdict in ("solved", "checked") and self.attempts > 1


@dataclass(frozen=True)
class Result:
    key: str
    verdict: Literal["solved", "checked", "failed", "untested", "missing"]
    seconds: int = -1
    attempts: int = 0
    tests: tuple[TestResult, ...] = ()

    @property
    def passed(self):
        return self.verdict in ("solved", "checked")

    @staticmethod
    def test_verdict(tests):
        if any(test.verdict == "failed" for test in tests):
            return "failed"

        if any(test.verdict == "solved" for test in tests):
            return "solved"

        return "checked"


def duration(seconds):
    if seconds < 0:
        return "n/a"

    if seconds < 60:
        return f"{seconds}s"

    minutes, seconds = divmod(seconds, 60)
    return f"{minutes}m {seconds:02d}s"


def module_table(results):
    modules = defaultdict(list)

    for result in results:
        module, _ = result.key.split("/", 1)
        modules[module].append(result)

    rows = [
        "| Module | Passed | Total time |",
        "| --- | ---: | ---: |",
    ]

    for module, challenges in modules.items():
        passed = sum(result.passed for result in challenges)
        times = [result.seconds for result in challenges if result.seconds >= 0]
        total = duration(sum(times)) if times else "n/a"

        rows.append(f"| `{module}` | {passed} / {len(challenges)} | {total} |")

    return "\n".join(rows)


def challenge_table(results):
    rows = [
        "| Challenge | Result | Time |",
        "| --- | --- | ---: |",
    ]

    for result in sorted(results, key=lambda result: result.seconds, reverse=True):
        label = LABELS[result.verdict]

        if result.passed and result.attempts > 1 and len(result.tests) <= 1:
            label += f" (attempt {result.attempts})"

        rows.append(f"| `{result.key}` | {label} | {duration(result.seconds)} |")

    return "\n".join(rows)


def test_table(results):
    rows = [
        "| Challenge | Test | Result | Attempts | Time |",
        "| --- | --- | --- | ---: | ---: |",
    ]

    for result in results:
        for test in result.tests:
            label = LABELS[test.verdict]

            if test.flaky:
                label += " (flaky)"

            rows.append(
                f"| `{result.key}` | `{test.name}` | {label} "
                f"| {test.attempts} | {test.seconds:.2f}s |"
            )

    return "\n".join(rows)


def details(title, content):
    return f"<details><summary>{title}</summary>\n\n{content}\n\n</details>"


def markdown(results, counts, total, elapsed, locked, issues):
    passed = counts["solved"] + counts["checked"]
    tested = passed + counts["failed"]

    totals = [f"{label} **{counts[verdict]}**" for verdict, label in LABELS.items()]

    details_line = [
        f"Tested **{tested}/{total}**",
        f"Passed **{passed}**",
        f"Elapsed **{duration(elapsed)}**",
    ]

    tests = [test for result in results for test in result.tests]
    flaky = sum(test.flaky for test in tests)

    if flaky:
        details_line.append(f"Flaky tests **{flaky}**")

    sections = [
        "## Solve summary",
        " &nbsp; ".join(totals),
        " · ".join(details_line),
    ]

    if issues:
        sections.extend(["**Job errors**", "\n".join(f"- {issue}" for issue in issues)])

    if not results:
        sections.append("No affected challenges")
        return "\n\n".join(sections)

    if counts["failed"]:
        failed = [
            f"- `{result.key}`" for result in results if result.verdict == "failed"
        ]
        sections.extend(["**Failed**", "\n".join(failed)])

    sections.append("### Solve time by module")
    sections.append(module_table(results))
    sections.append(details("All challenges", challenge_table(results)))

    if tests:
        sections.append(details(f"Tests ({len(tests)})", test_table(results)))

    if locked:
        title = f"Locked private tests ({len(locked)})"
        sections.append(details(title, "\n".join(f"- `{key}`" for key in locked)))

    return "\n\n".join(sections)


def report(results, directory, total, elapsed, locked, *, issues=(), publish=True):
    results = sorted(results, key=lambda result: result.key)
    counts = Counter(result.verdict for result in results)

    print(
        f"\n{counts['solved']} solved, {counts['checked']} checked, "
        f"{counts['failed']} failed, {counts['untested']} untested, "
        f"{counts['missing']} missing, {duration(elapsed)}"
    )

    for issue in issues:
        print(f"ERROR    {issue}")

    for result in results:
        if result.verdict == "failed":
            print(f"  FAILED  {result.key}")
        elif result.verdict == "missing":
            print(f"  MISSING {result.key}")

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
                    sep="\t",
                    file=stream,
                )

    summary = os.getenv("GITHUB_STEP_SUMMARY")

    if publish and summary:
        with Path(summary).open("a") as stream:
            print(
                markdown(results, counts, total, elapsed, locked, issues), file=stream
            )

    return 1 if counts["failed"] or counts["missing"] or issues else 0
