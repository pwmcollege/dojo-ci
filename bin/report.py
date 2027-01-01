import json
import os
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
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

    seconds = int(seconds)

    if seconds < 60:
        return f"{seconds}s"

    minutes, seconds = divmod(seconds, 60)
    return f"{minutes}m {seconds:02d}s"


@dataclass(frozen=True)
class Section:
    name: str
    header: str
    rows: list[str]
    footer: str = ""

    def render(self):
        return self.header + "\n".join(self.rows) + self.footer


def module_table(results):
    modules = defaultdict(list)

    for result in results:
        module, _ = result.key.split("/", 1)
        modules[module].append(result)

    rows = []

    for module, challenges in modules.items():
        passed = sum(result.passed for result in challenges)
        times = [result.seconds for result in challenges if result.seconds >= 0]
        total = duration(sum(times)) if times else "n/a"

        rows.append(f"| `{module}` | {passed} / {len(challenges)} | {total} |")

    return Section(
        "modules",
        "### Solve time by module\n\n"
        "| Module | Passed | Total time |\n"
        "| --- | ---: | ---: |\n",
        rows,
    )


def details(name, title, rows, columns=""):
    return Section(
        name,
        f"<details><summary>{title}</summary>\n\n{columns}",
        rows,
        "\n\n</details>",
    )


def challenge_table(results):
    rows = []

    for result in sorted(results, key=lambda result: result.seconds, reverse=True):
        label = LABELS[result.verdict]

        if result.passed and result.attempts > 1 and len(result.tests) <= 1:
            label += f" (attempt {result.attempts})"

        rows.append(f"| `{result.key}` | {label} | {duration(result.seconds)} |")

    return details(
        "challenges",
        "All challenges",
        rows,
        "| Challenge | Result | Time |\n| --- | --- | ---: |\n",
    )


def test_table(results):
    rows = []

    for result in results:
        for test in result.tests:
            label = LABELS[test.verdict]

            if test.flaky:
                label += " (flaky)"

            rows.append(
                f"| `{result.key}` | `{test.name}` | {label} "
                f"| {test.attempts} | {test.seconds:.2f}s |"
            )

    return details(
        "tests",
        f"Tests ({len(rows)})",
        rows,
        "| Challenge | Test | Result | Attempts | Time |\n"
        "| --- | --- | --- | ---: | ---: |\n",
    )


def sections(results, locked, issues, warnings, summary_mode):
    if issues:
        yield Section(
            "errors", "**Job errors**\n\n", [f"- {issue}" for issue in issues]
        )

    if warnings:
        yield Section(
            "warnings", "**Warnings**\n\n", [f"- {warning}" for warning in warnings]
        )

    if not results:
        return

    failed = [f"- `{result.key}`" for result in results if result.verdict == "failed"]

    if failed:
        yield Section("failures", "**Failed**\n\n", failed)

    yield module_table(results)

    if summary_mode == "compact":
        return

    yield challenge_table(results)

    if any(result.tests for result in results):
        yield test_table(results)

    if locked:
        yield details(
            "locked tests",
            f"Locked private tests ({len(locked)})",
            [f"- `{key}`" for key in locked],
        )


def omission_note(omitted):
    labels = []

    for name, count in omitted.items():
        if count:
            label = name.removesuffix("s") if count == 1 else name
            labels.append(f"{count} {label}")

    return "**Omitted rows** · " + " · ".join(labels)


def fit_summary(header, blocks):
    # The trailing newline also counts toward GitHub's per-step byte limit.
    text = "\n\n".join([header, *(block.render() for block in blocks)])

    if len(text.encode()) < SUMMARY_BYTES:
        return text

    # Reserve space for every omission count and keep complete rows in priority order.
    omitted = {block.name: len(block.rows) for block in blocks}
    remaining = SUMMARY_BYTES - len(f"{header}\n\n{omission_note(omitted)}\n".encode())
    parts = [header]

    for block in blocks:
        available = remaining - len(f"\n\n{block.header}{block.footer}".encode())
        rows = []

        for row in block.rows:
            size = len(row.encode()) + bool(rows)

            if size <= available:
                rows.append(row)
                available -= size

        if rows:
            parts.append(block.header + "\n".join(rows) + block.footer)
            remaining = available
            omitted[block.name] -= len(rows)

    parts.append(omission_note(omitted))
    return "\n\n".join(parts)


def challenge_seconds(results):
    return sum(result.seconds for result in results if result.seconds >= 0)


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


def markdown(
    results, counts, total, elapsed, locked, issues, *, warnings=(), summary_mode="auto"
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

    header = ["## Solve summary", " &nbsp; ".join(labels), " · ".join(metrics)]

    if not results:
        header.append("No affected challenges")

    blocks = list(sections(results, locked, issues, warnings, summary_mode))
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
        )

        with Path(summary).open("a") as stream:
            print(text, file=stream)

    return int(failed)
