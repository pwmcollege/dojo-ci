import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from bin import report
from bin.report import Result, TestResult


class ReportTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.root = Path(temp.name)
        self.summary = self.root / "summary.md"
        self.output = self.root / "outputs"
        self.data = self.root / "summary.json"
        self.challenges = self.root / "summary.tsv"
        self.tests = self.root / "tests.tsv"

        env = {
            "GITHUB_OUTPUT": str(self.output),
            "GITHUB_STEP_SUMMARY": str(self.summary),
        }
        self.enterContext(patch.dict(os.environ, env))
        self.enterContext(redirect_stdout(io.StringIO()))

    def publish(self, results, expected=0, *, total=8, elapsed=7, locked=(), **options):
        status = report.report(results, self.root, total, elapsed, locked, **options)
        self.assertEqual(status, expected)

    def test_totals_and_full_artifacts(self):
        self.output.write_text("existing=one\n")
        tests = (
            TestResult("test", "checked", 1.5, 2),
            TestResult("solve", "solved", 2.5, 1),
        )
        results = [
            Result("demo/e", "untested"),
            Result("demo/c", "failed", 3, 5, (TestResult("test", "failed", 3, 5),)),
            Result("demo/a", "solved", 4, 2, tests),
            Result("demo/d", "missing"),
            Result("demo/b", "checked", 5, 1),
        ]
        batches = {"1": {"setup_seconds": 5, "pull_seconds": 2, "execution_seconds": 7}}
        metadata = {"images": 1, "jobs": 2, "batches": batches}

        self.publish(results, expected=1, metadata=metadata, locked=["demo/e/solve"])

        totals = {
            "selected": 5,
            "tested": 3,
            "passed": 2,
            "failed": 1,
            "untested": 1,
            "missing": 1,
            "flaky": 1,
            "images": 1,
            "jobs": 2,
        }

        previous, output = self.output.read_text().splitlines()
        self.assertEqual(previous, "existing=one")
        self.assertEqual(output, "totals=" + json.dumps(totals, separators=(",", ":")))

        data = json.loads(self.data.read_text())
        self.assertEqual(data["total"], 8)
        self.assertEqual(data["totals"], totals)
        self.assertEqual(data["elapsed_seconds"], 7)
        self.assertEqual(data["challenge_seconds"], 12)
        self.assertEqual(data["batches"], batches)
        self.assertEqual(data["locked"], ["demo/e/solve"])
        self.assertEqual(data["results"][0]["key"], "demo/a")
        self.assertEqual(data["results"][0]["tests"][0]["attempts"], 2)

        text = self.summary.read_text()
        self.assertEqual(text.count("## Solve summary"), 1)
        self.assertNotIn("\N{MIDDLE DOT}", text)
        self.assertIn("Tested **3/8**", text)
        self.assertIn("Elapsed **7s**", text)
        self.assertIn("Challenge time **12s**", text)
        self.assertIn("Flaky tests **1**", text)
        self.assertIn("Locked private tests (1)", text)
        self.assertIn("| `demo` | 2 / 5 | 12s |", text)
        self.assertIn(
            "<details><summary>Solve time by module</summary>\n\n| Module |", text
        )
        self.assertIn(
            "<details><summary>Solve time by challenge</summary>\n\n| Challenge |", text
        )

        for label in report.LABELS.values():
            self.assertIn(f"{label} **1**", text)

    def test_compact_summary_keeps_errors_and_full_downloads(self):
        test = TestResult("test_a", "failed", 4, 3)
        results = [Result("demo/one", "failed", 4, 3, (test,))]
        issues = ["[Job 2] No results"]

        self.publish(results, expected=1, issues=issues, summary_mode="compact")

        text = self.summary.read_text()
        self.assertIn(issues[0], text)
        self.assertIn("**Failed**\n\n- `demo/one`", text)
        self.assertIn("| `demo` | 0 / 1 | 4s |", text)
        self.assertEqual(text.count("<details>"), 1)
        self.assertIn("<details><summary>Solve time by module</summary>", text)
        self.assertNotIn("Solve time by challenge", text)
        self.assertNotIn("test_a", text)

        self.assertEqual(self.challenges.read_text(), "demo\tone\tfailed\t4\n")
        self.assertEqual(self.tests.read_text(), "demo/one\ttest_a\tfailed\t3\t4\n")
        data = json.loads(self.data.read_text())
        self.assertEqual(data["results"][0]["tests"][0]["name"], "test_a")
        self.assertEqual(data["issues"], issues)

    def test_no_selection(self):
        self.publish([])

        text = self.summary.read_text()
        self.assertIn("No affected challenges", text)
        self.assertNotIn("<details>", text)
        self.assertEqual(self.challenges.read_text(), "")
        self.assertEqual(self.tests.read_text(), "")
        self.assertFalse(any(json.loads(self.data.read_text())["totals"].values()))

    def test_untested_selection_preserves_coverage_error(self):
        results = [Result("demo/one", "untested")]
        self.publish(results, expected=1, issues=["Missing private tests"])

        text = self.summary.read_text()
        self.assertNotIn("No affected challenges", text)
        self.assertIn("Missing private tests", text)
        self.assertIn("| `demo/one` | ⚪ No test | n/a |", text)

    def test_worker_only_writes_local_tables(self):
        self.publish([Result("demo/one", "missing")], expected=1, publish=False)

        self.assertEqual(self.challenges.read_text(), "demo\tone\tmissing\t-1\n")
        self.assertTrue(self.tests.exists())
        self.assertFalse(self.data.exists())
        self.assertFalse(self.output.exists())
        self.assertFalse(self.summary.exists())

    def test_local_report_without_github(self):
        del os.environ["GITHUB_OUTPUT"]
        del os.environ["GITHUB_STEP_SUMMARY"]

        self.publish([Result("demo/one", "checked", 2, 1)])
        self.assertEqual(json.loads(self.data.read_text())["totals"]["passed"], 1)

    def test_oversized_report_counts_utf8_bytes_and_only_omits_whole_rows(self):
        tests = (TestResult("test", "checked", 1, 1),)
        results = [
            Result(f"demo/{index}-{'例' * 170}", "checked", 1, 1, tests)
            for index in range(1200)
        ]

        self.publish(results, expected=1, total=1200, issues=["[Job 1] Setup failed"])

        text = self.summary.read_text()
        self.assertLessEqual(self.summary.stat().st_size, 1024 * 1024)
        self.assertIn("[Job 1] Setup failed", text)
        self.assertIn("Tested **1200/1200**", text)
        self.assertEqual(text.count("<details>"), text.count("</details>"))
        self.assertEqual(text.count("| 🟡 Checked | 1s |"), 1200)

        displayed = text.count("| `test` | 🟡 Checked | 1 | 1.00s |")
        self.assertGreater(displayed, 0)
        self.assertLess(displayed, 1200)
        self.assertIn(f"**Omitted rows** {1200 - displayed} tests", text)
        self.assertEqual(len(self.challenges.read_text().splitlines()), 1200)
        self.assertEqual(len(self.tests.read_text().splitlines()), 1200)
        self.assertEqual(len(json.loads(self.data.read_text())["results"]), 1200)

    def test_omission_counts_include_each_affected_section(self):
        tests = (TestResult("test", "checked", 1, 1),)
        rows = [Result(f"demo/{i}", "checked", 1, 1, tests) for i in range(100)]
        issues = ["Too large" * 200, "[Job 1] Report failed"]

        with patch.object(report, "SUMMARY_BYTES", 1024):
            self.publish(rows, expected=1, total=100, issues=issues)

        text = self.summary.read_text()
        self.assertLessEqual(self.summary.stat().st_size, 1024)
        self.assertIn("[Job 1] Report failed", text)
        self.assertNotIn("Too large", text)
        self.assertEqual(json.loads(self.data.read_text())["issues"], issues)
        self.assertIn("1 error", text)
        displayed = text.count("| 🟡 Checked | 1s |")
        self.assertIn(f"{100 - displayed} challenges", text)
        self.assertIn("100 tests", text)
        self.assertEqual(text.count("<details>"), text.count("</details>"))


if __name__ == "__main__":
    unittest.main()
