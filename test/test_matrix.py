import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

BIN = Path(__file__).resolve().parents[1] / "bin"


class MatrixTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.root = Path(temp.name)
        self.dojo = self.root / "dojo"
        self.dojo.mkdir()

        self.artifacts = self.root / "artifacts"
        self.summary = self.root / "summary.md"
        self.outputs = self.root / "outputs"

    def plan(self, count=1, *args):
        modules = [
            {
                "id": f"module-{index}",
                "image": f"fixture:{index}",
                "challenges": [{"id": "one"}],
            }
            for index in range(1, count + 1)
        ]

        (self.dojo / "dojo.yml").write_text(yaml.safe_dump({"modules": modules}))

        subprocess.run(
            [
                BIN / "solve.sh",
                self.dojo,
                "--plan-only",
                "--results",
                self.artifacts,
                *args,
            ],
            env={**os.environ, "GITHUB_OUTPUT": str(self.outputs)},
            capture_output=True,
            check=True,
        )

        return json.loads(self.outputs.read_text().removeprefix("matrix="))

    def publish(self, status="success", expected=0):
        result = subprocess.run(
            [sys.executable, BIN / "matrix.py", self.artifacts, status],
            env={**os.environ, "GITHUB_STEP_SUMMARY": str(self.summary)},
            capture_output=True,
            text=True,
            check=False,
        )

        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

        summary = self.summary.read_text()
        self.assertEqual(summary.count("## Solve summary"), 1)

        return summary

    def record(self, job, verdict="solved", **changes):
        row = {
            "key": f"module-{job}/one",
            "verdict": verdict,
            "seconds": 9,
            "attempts": 1,
            **changes,
        }

        data = {
            "results": [row],
            "locked": [],
            "started": 100 + job,
            "finished": 109 + job,
        }

        path = self.artifacts / f"results-{job}.json"
        path.write_text(json.dumps(data))

    def test_five_modules_use_five_jobs_and_one_summary(self):
        matrix = self.plan(5)
        self.assertEqual([job["id"] for job in matrix], ["1", "2", "3", "4", "5"])

        for job in range(1, 6):
            self.record(job)

        summary = self.publish()

        self.assertIn("🟢 Solved **5**", summary)
        self.assertIn("Tested **5/5**", summary)
        self.assertIn("Elapsed **13s**", summary)
        self.assertEqual(summary.count("| 🟢 Solved |"), 5)

    def test_one_module_can_use_multiple_images(self):
        module = self.dojo / "module-1"
        module.mkdir()
        (module / "module.yml").write_text(
            "resources:\n"
            "  - {type: challenge, id: two, image: 'fixture:2'}\n"
            "  - {type: challenge, id: three}\n"
        )

        self.assertEqual(len(self.plan()), 2)

        plan = json.loads((self.artifacts / "plan.json").read_text())
        self.assertCountEqual(
            plan["batches"].values(),
            [["module-1/two"], ["module-1/three", "module-1/one"]],
        )

    def test_partial_selection_keeps_the_dojo_total(self):
        self.plan(5, "--only", "module-1/one")
        self.record(1, attempts=2)

        summary = self.publish()

        self.assertIn("Tested **1/5**", summary)
        self.assertIn("🟢 Solved (attempt 2)", summary)
        self.assertNotIn("module-2", summary)

    def test_failed_and_missing_jobs_preserve_other_results(self):
        self.plan(5)
        self.record(1)
        self.record(2, "checked")
        self.record(3, "failed")
        self.record(4, "untested", seconds=-1, attempts=0)

        summary = self.publish("failure", expected=1)

        for label in (
            "🟢 Solved",
            "🟡 Checked",
            "🔴 Failed",
            "⚪ No test",
            "🟠 No result",
        ):
            self.assertIn(f"{label} **1**", summary)
            self.assertIn(f"| {label} |", summary)

        self.assertIn("Tested **3/5**", summary)
        self.assertIn("Passed **2**", summary)
        self.assertIn("Job 5 · No results", summary)

    def test_empty_matrix_is_successful(self):
        subprocess.run(["git", "init", "-q"], cwd=self.dojo, check=True)
        base = subprocess.check_output(["git", "write-tree"], cwd=self.dojo, text=True)

        self.assertEqual(self.plan(1, "--since", base.strip()), [])

        summary = self.publish("skipped")

        self.assertIn("No affected challenges", summary)
        self.assertNotIn("Job errors", summary)

    def test_missing_report_fails_a_green_matrix(self):
        self.plan()
        summary = self.publish(expected=1)
        self.assertIn("🟠 No result **1**", summary)

    def test_wrong_result_cannot_replace_an_expected_key(self):
        self.plan()
        self.record(1, key="other/test")

        summary = self.publish(expected=1)

        self.assertIn("Result keys differ from plan", summary)
        self.assertIn("| `module-1/one` | 🟠 No result", summary)

    def test_job_failure_after_upload_fails_the_check(self):
        self.plan()
        self.record(1)

        summary = self.publish("failure", expected=1)

        self.assertIn("Matrix status · failure", summary)

    def test_invalid_verdict_preserves_other_jobs(self):
        self.plan(2)
        self.record(1)
        self.record(2, "unknown")

        summary = self.publish(expected=1)

        self.assertIn("| `module-1/one` | 🟢 Solved", summary)
        self.assertIn("| `module-2/one` | 🟠 No result", summary)
        self.assertIn("Invalid verdict for module-2/one", summary)

    def test_disk_failure_preserves_test_details_from_other_jobs(self):
        self.plan(2)
        self.record(1, "missing", seconds=-1, attempts=0)
        path = self.artifacts / "results-1.json"
        data = json.loads(path.read_text())
        data["issues"] = ["Insufficient space for fixture:1"]
        path.write_text(json.dumps(data))

        test = {
            "name": "test_ready",
            "verdict": "checked",
            "attempts": 2,
            "seconds": 1.25,
        }
        self.record(2, "checked", attempts=2, tests=[test])
        summary = self.publish("failure", expected=1)

        self.assertIn("Job 1 · Insufficient space for fixture:1", summary)
        self.assertIn("🟠 No result **1**", summary)
        self.assertIn("🟡 Checked **1**", summary)
        self.assertIn("Flaky tests **1**", summary)
        self.assertIn("| `test_ready` | 🟡 Checked (flaky) | 2 | 1.25s |", summary)

    def test_failed_test_cannot_be_reported_as_a_pass(self):
        self.plan(2)
        test = {"name": "test_ready", "verdict": "failed", "attempts": 5, "seconds": 9}
        self.record(1, "solved", tests=[test])
        self.record(2)

        summary = self.publish(expected=1)

        self.assertIn("Inconsistent test results for module-1/one", summary)
        self.assertIn("🟠 No result **1**", summary)
        self.assertIn("🟢 Solved **1**", summary)
