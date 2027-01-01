import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree

from bin import report
from bin.report import Attempt, Result, TestResult


def case(name, *attempts, scope="private", total=10):
    return TestResult(name, attempts[-1].verdict, total, len(attempts), scope, attempts)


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

    def section(self, title):
        text = self.summary.read_text()
        marker = f"<details><summary>{title}</summary>"
        self.assertIn(marker, text)
        return text.split(marker, 1)[1].split("</details>", 1)[0].strip()

    def test_totals_and_local_files(self):
        self.output.write_text("existing=one\n")
        tests = (
            case(
                "test",
                Attempt("failed"),
                Attempt("checked", script=0.2),
                scope="public",
                total=1.5,
            ),
            case("solve", Attempt("solved", init=1.2, script=0.753), total=2.5),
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
        self.assertEqual(data["solve_seconds"], 0.753)
        self.assertEqual(data["batches"], batches)
        self.assertEqual(data["locked"], ["demo/e/solve"])
        self.assertEqual(data["results"][0]["key"], "demo/a")
        self.assertEqual(data["results"][0]["tests"][0]["attempts"], 2)
        self.assertEqual(data["results"][0]["tests"][1]["details"][0]["script"], 0.753)
        self.assertIn(
            "demo/a\tsolve\tsolved\t1\t2.5\tprivate\t1.2\t0.753", self.tests.read_text()
        )

        text = self.summary.read_text()
        self.assertEqual(text.count("## Solve summary"), 1)
        self.assertNotIn("\N{MIDDLE DOT}", text)
        self.assertNotIn("<details open", text)
        self.assertIn("Tested **3/8**", text)
        self.assertIn("Elapsed **7s**", text)
        self.assertIn("Challenge time **12s**", text)
        self.assertIn("Flaky tests **1**", text)
        self.assertIn("Locked private tests (1)", text)
        self.assertIn(
            "| `demo` | 1 / 1 | 0.753s |", self.section("Solve time by module")
        )
        self.assertNotIn("demo/d", self.section("Solve time by challenge"))

        for label in report.LABELS.values():
            self.assertIn(f"{label} **1**", text)

    def test_solve_timing_excludes_tests_setup_retries_and_failures(self):
        checks = (
            case("test", Attempt("checked", script=0.101), scope="public"),
            case("test", Attempt("checked", script=0.202)),
        )
        slow = (
            Attempt("failed", setup=0.3, init=1.4, script=30.5, cleanup=0.1),
            Attempt("solved", setup=0.4, init=1.5, script=0.006, cleanup=0.2),
        )
        solutions = (
            case("solve_a", *slow, total=35),
            case("solve_b", Attempt("solved", script=2.125)),
        )
        single = case("solve_named", Attempt("solved", script=0.125))
        failed = case("solve", Attempt("failed", script=13))

        self.publish(
            [
                Result("demo/one", "solved", 65, 2, (*checks, *solutions)),
                Result("demo/two", "solved", 10, 1, (single,)),
                Result("demo/three", "failed", 14, 1, (failed,)),
                Result("demo/four", "checked", 20, 1, checks),
                Result("checks/only", "checked", 20, 1, checks),
            ],
            expected=1,
        )

        modules = self.section("Solve time by module")
        self.assertNotIn("checks", modules)
        self.assertIn("| `demo` | 2 / 3 | 2.256s |", modules)

        challenges = self.section("Solve time by challenge")
        self.assertIn('<td rowspan="2"><code>demo/one</code></td>', challenges)
        self.assertIn('<td colspan="2"><code>demo/two</code></td>', challenges)
        self.assertNotIn("solve_named", challenges)
        self.assertIn("solve_a", challenges)
        self.assertIn("solve_b", challenges)
        self.assertIn("0.006s", challenges)
        self.assertIn("2.125s", challenges)
        self.assertIn("0.125s", challenges)
        self.assertIn("<td>🔴 Failed</td><td>—</td>", challenges)

        for value in (
            "demo/four",
            "test",
            "0.101s",
            "0.202s",
            "1.500s",
            "30.500s",
            "13.000s",
        ):
            self.assertNotIn(value, challenges)

        attempts = self.section("Attempt details")
        self.assertIn("30.500s", attempts)
        self.assertIn("1.500s", attempts)
        self.assertIn("0.006s", attempts)
        self.assertIn("13.000s", attempts)
        self.assertNotIn("solve_b", attempts)
        self.assertNotIn("solve_named", attempts)
        self.assertIn('rowspan="2"><code>private/solve_a</code>', attempts)

    def test_public_and_private_cases_grouped_once_in_execution_order(self):
        tests = (
            case("solve", Attempt("solved", script=1)),
            case("test", Attempt("checked", script=0)),
            case("test_alt", Attempt("checked", script=4), scope="public"),
            case("test", Attempt("checked", script=3), scope="public"),
        )

        self.publish([Result("m/one", "solved", 8, 1, tests)])
        table = self.section("Tests (4)")

        self.assertIn('<td rowspan="4"><code>m/one</code></td>', table)
        self.assertEqual(table.count("m/one"), 1)
        self.assertEqual(table.count("<code>test</code>"), 2)
        self.assertIn('<td rowspan="2">Public</td>', table)
        self.assertIn('<td rowspan="2">Private</td>', table)
        self.assertLess(table.index("Public"), table.index("Private"))
        self.assertLess(table.index("Private"), table.index("<code>solve</code>"))
        self.assertIn("<td>—</td><td>0.000s</td>", table)
        self.assertNotIn("Attempt details", self.summary.read_text())
        self.assertNotIn("Solution", self.section("Solve time by challenge"))

    def test_private_and_public_checks_never_contribute_to_solve_time(self):
        checks = (
            case("test", Attempt("checked", script=1), scope="public"),
            case("test_private", Attempt("checked", script=2)),
        )

        self.publish([Result("demo/one", "checked", 4, 1, checks)])

        self.assertNotIn("Solve time by", self.summary.read_text())
        self.assertIn("test_private", self.section("Tests (2)"))
        self.assertIsNone(json.loads(self.data.read_text())["solve_seconds"])

    def test_failed_check_preserves_successful_solve_measurement(self):
        tests = (
            case("test", Attempt("failed", init=0.65)),
            case("solve", Attempt("solved", script=0.5)),
        )
        self.publish([Result("demo/one", "failed", 8, 1, tests)], expected=1)

        self.assertIn("🔴 Failed **1**", self.summary.read_text())
        self.assertIn("1 / 1 | 0.500s", self.section("Solve time by module"))
        self.assertIn("0.500s", self.section("Solve time by challenge"))
        self.assertIn("<td>0.650s</td><td>—</td>", self.section("Tests (2)"))

    def test_full_summary_includes_first_attempts_and_runner_statistics(self):
        tests = (case("solve", Attempt("solved", script=0.002)),)
        batches = {
            "1": {
                "challenges": 1,
                "workers": 16,
                "pull_seconds": 18.125,
                "setup_seconds": 1,
                "execution_seconds": 60.002,
                "disk_bytes": 8 * 1024**3,
                "peak_bytes": 9 * 1024**3,
            },
            "2": {"disk_bytes": 4 * 1024**3},
            "3": {},
        }
        self.publish(
            [Result("demo/one", "solved", 60.002, 1, tests)],
            summary_mode="full",
            metadata={"batches": batches},
        )

        self.assertIn("private/solve", self.section("Attempt details"))
        runners = self.section("Runner statistics")
        self.assertIn("<td>#001</td><td>1</td><td>16</td>", runners)
        self.assertIn("18.125s", runners)
        self.assertIn("1m 00.002s", runners)
        self.assertIn("9.00 GiB", runners)
        self.assertIn("4.00 GiB", runners)
        self.assertNotIn("8.00 GiB", runners)

    def test_compact_summary_keeps_errors_and_module_solve_time(self):
        test = TestResult("test_a", "failed", 4, 3)
        solve = case("solve", Attempt("solved", script=0.5))
        results = [
            Result("demo/one", "failed", 4, 3, (test,)),
            Result("demo/two", "solved", 10, 1, (solve,)),
        ]
        issues = ["[Job 2] No results"]

        self.publish(results, expected=1, issues=issues, summary_mode="compact")

        text = self.summary.read_text()
        self.assertIn(issues[0], text)
        self.assertIn("**Failed**\n\n- `demo/one`", text)
        self.assertIn("| `demo` | 1 / 1 | 0.500s |", text)
        self.assertEqual(text.count("<details>"), 1)
        self.assertIn("<details><summary>Solve time by module</summary>", text)
        self.assertNotIn("Solve time by challenge", text)
        self.assertNotIn("test_a", text)

        self.assertIn("demo\tone\tfailed\t4\n", self.challenges.read_text())
        self.assertIn(
            "demo/one\ttest_a\tfailed\t3\t4\tprivate\t\t\n", self.tests.read_text()
        )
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
        self.assertNotIn("Solve time by", text)
        self.assertIn("| `demo/one` | ⚪ No test |", self.section("Coverage (1)"))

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

    def test_absent_sibling_job_keeps_other_solve_and_missing_row(self):
        solve = case("solve_a", Attempt("solved", script=2.504))
        result = Result("demo/one", "missing", 8, 1, (solve,))
        planned = {"demo/one": ["private/solve_a", "private/solve_b"]}
        self.publish([result], expected=1, metadata={"planned_scripts": planned})

        self.assertIn("0 / 1 | 2.504s", self.section("Solve time by module"))
        challenges = self.section("Solve time by challenge")
        self.assertIn("<code>solve_a</code>", challenges)
        self.assertIn("<code>solve_b</code>", challenges)
        self.assertIn("2.504s", challenges)
        self.assertIn("<td>🟠 No result</td><td>—</td>", challenges)
        self.assertIn("solve_b", self.section("Tests (2)"))
        data = json.loads(self.data.read_text())
        self.assertEqual(len(data["results"][0]["tests"]), 1)
        self.assertEqual(data["totals"]["missing"], 1)
        self.assertEqual(data["solve_seconds"], 2.504)

    def test_module_sums_before_rounding_to_display_precision(self):
        solve = case("solve", Attempt("solved", script=0.00045))
        self.publish([Result(f"m/{i}", "solved", 1, 1, (solve,)) for i in range(4)])
        self.assertIn("4 / 4 | 0.002s", self.section("Solve time by module"))
        self.assertEqual(json.loads(self.data.read_text())["solve_seconds"], 0.0018)

    def test_unknown_duration_cannot_fall_back_to_complete_elapsed_time(self):
        test = TestResult("solve", "solved", 54.2, 1)
        self.publish([Result("demo/one", "solved", 54.2, 1, (test,))])

        self.assertIn("1 / 1 | —", self.section("Solve time by module"))
        self.assertIn("<td>—</td>", self.section("Solve time by challenge"))
        self.assertIn("<td>54.200s</td>", self.section("Tests (1)"))

    def test_attempt_serialization_distinguishes_missing_stages_and_zero(self):
        test = case(
            "solve", Attempt("failed", init=1), Attempt("solved", setup=0, script=0)
        )
        self.assertEqual(TestResult.from_dict(asdict(test)), test)
        self.assertEqual(test.solve_seconds, 0)

        for bad in (-0.1, float("inf"), float("nan"), "3s", False):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                Attempt("failed", script=bad)

        for changes in (
            {"scope": "other"},
            {"details": [{"verdict": "missing"}]},
            {"attempts": 1},
            {"verdict": "failed"},
            {"details": [{"verdict": "solved"}, {"verdict": "solved"}]},
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                TestResult.from_dict({**asdict(test), **changes})

    def test_attempt_failures_keep_their_cause_through_a_successful_retry(self):
        reasons = {
            "infrastructure": "infrastructure",
            "init": "initialization",
            "init-timeout": "initialization timeout",
            "script": "script",
            "timeout": "script timeout",
        }
        failures = [Attempt("failed", setup=1, reason=reason) for reason in reasons]
        test = case("solve", *failures, Attempt("solved", script=1))
        self.publish([Result("demo/one", "solved", 10, test.attempts, (test,))])

        raw = json.loads(self.data.read_text())["results"][0]["tests"][0]
        self.assertEqual(TestResult.from_dict(raw), test)
        self.assertEqual(raw["details"][-1]["reason"], "")
        self.assertEqual([row["reason"] for row in raw["details"][:-1]], list(reasons))

        details = self.section("Attempt details")
        for label in reasons.values():
            self.assertIn(f"🔴 Failed ({label})", details)

        self.assertNotIn("Performance", self.summary.read_text())
        self.assertIn("1.000s", self.section("Solve time by challenge"))
        self.assertNotIn("Failed", self.section("Solve time by challenge"))

    def test_attempt_reason_is_optional_for_legacy_results(self):
        test = TestResult.from_dict(
            {
                "name": "test",
                "scope": "public",
                "verdict": "failed",
                "attempts": 1,
                "seconds": 2,
                "details": [{"verdict": "failed", "script": 1}],
            }
        )
        self.assertEqual(test.details[0].reason, "")
        self.assertEqual(test.details[0].label, "🔴 Failed")

        for reason in ("unknown", None, False, []):
            with self.subTest(reason=reason), self.assertRaises(ValueError):
                Attempt("failed", reason=reason)

        with self.assertRaisesRegex(ValueError, "failure reason"):
            Attempt("checked", reason="init")

    def test_extra_retry_time_differs_from_discarded_attempts(self):
        test = case(
            "solve",
            Attempt("failed", 2, 3, 60, 0.5, "timeout"),
            Attempt("solved", 1, 1, 0.25, 0.25),
            total=69,
        )
        self.assertEqual(test.first_attempt_seconds, 65.5)
        self.assertEqual(test.retry_seconds, 3.5)
        self.assertEqual(test.retry_waste_seconds, 66.5)
        self.assertEqual(test.solve_seconds, 0.25)

        no_measurements = TestResult("solve", "solved", 90, 3)
        self.assertEqual(no_measurements.first_attempt_seconds, 30)
        self.assertEqual(no_measurements.retry_seconds, 60)
        self.assertEqual(no_measurements.retry_waste_seconds, 60)

        single = case("solve", Attempt("solved", script=0.25), total=1.25)
        self.assertEqual(single.first_attempt_seconds, 1.25)
        self.assertEqual(single.retry_seconds, 0)
        self.assertEqual(single.retry_waste_seconds, 0)

        zero = case(
            "solve",
            Attempt("failed", setup=0, reason="infrastructure"),
            Attempt("solved", script=3),
            total=3,
        )
        self.assertEqual(zero.first_attempt_seconds, 0)
        self.assertEqual(zero.retry_seconds, 3)
        self.assertEqual(zero.retry_waste_seconds, 0)

    def test_merged_cells_remain_valid_for_unusual_names(self):
        tests = (case("test_A&B<1>", Attempt("checked", script=0.001)),)
        self.publish([Result("demo/a<b>", "checked", 10, 1, tests)])

        table = ElementTree.fromstring(self.section("Tests (1)"))
        self.assertEqual(
            [tag.text for tag in table.iter("code")],
            ["demo/a<b>", "test_A&B<1>"],
        )

    def test_oversized_summary_preserves_whole_merged_rows_with_utf8(self):
        tests = (
            case("test", Attempt("checked", script=1.23), scope="public"),
            case("test", Attempt("checked", script=2.34)),
        )
        results = [
            Result(f"demo/{index}-{'例' * 250}", "checked", 20, 1, tests)
            for index in range(1200)
        ]

        self.publish(results, expected=1, total=1200, issues=["[Job 1] Setup failed"])

        text = self.summary.read_text()
        self.assertLessEqual(self.summary.stat().st_size, 1024 * 1024)
        self.assertIn("[Job 1] Setup failed", text)
        self.assertIn("Tested **1200/1200**", text)
        self.assertEqual(text.count("<details>"), text.count("</details>"))

        table = ElementTree.fromstring(self.section("Tests (2400)"))
        rows = table.findall("tbody/tr")
        self.assertGreater(len(rows), 0)
        self.assertLess(len(rows), 2400)
        self.assertEqual(len(rows) % 2, 0)
        self.assertTrue(all(row[0].get("rowspan") == "2" for row in rows[::2]))
        self.assertTrue(all(len(row) == 7 for row in rows[1::2]))
        self.assertIn(f"**Omitted rows** {2400 - len(rows)} tests", text)
        self.assertEqual(len(self.challenges.read_text().splitlines()), 1200)
        self.assertEqual(len(self.tests.read_text().splitlines()), 2400)
        self.assertEqual(len(json.loads(self.data.read_text())["results"]), 1200)

    def test_omission_counts_include_each_affected_section(self):
        tests = (case("solve", Attempt("solved", script=0.2)),)
        rows = [Result(f"demo/{i}", "solved", 10, 1, tests) for i in range(100)]
        issues = ["Too large" * 200, "[Job 1] Report failed"]

        with patch.object(report, "SUMMARY_BYTES", 1024):
            self.publish(rows, expected=1, total=100, issues=issues)

        text = self.summary.read_text()
        self.assertLessEqual(self.summary.stat().st_size, 1024)
        self.assertIn("[Job 1] Report failed", text)
        self.assertNotIn("Too large", text)
        self.assertEqual(json.loads(self.data.read_text())["issues"], issues)
        self.assertIn("1 error", text)
        displayed = text.count("<td>🟢 Solved</td>")
        self.assertIn(f"{100 - displayed} solutions", text)
        self.assertIn("100 tests", text)
        self.assertEqual(text.count("<details>"), text.count("</details>"))


if __name__ == "__main__":
    unittest.main()
