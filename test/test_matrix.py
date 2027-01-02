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

    def public_test(self, key):
        path = self.dojo / "tests/public" / key / "test_ready"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        return path

    def plan(self, count=1, *args, untested=(), shared=False, checks=()):
        modules = [
            {
                "id": f"module-{index}",
                "image": "fixture:shared" if shared else f"fixture:{index}",
                "challenges": [{"id": "one"}],
            }
            for index in range(1, count + 1)
        ]

        (self.dojo / "dojo.yml").write_text(yaml.safe_dump({"modules": modules}))

        for index in range(1, count + 1):
            if index in untested:
                continue

            key = f"module-{index}/one"
            if index in checks:
                self.public_test(key)
            else:
                path = self.dojo / "tests/private" / key / "solve"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()

        self.outputs.write_text("")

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

        self.data = json.loads((self.artifacts / "plan.json").read_text())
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
        self.assertNotIn("\N{MIDDLE DOT}", summary)

        return summary

    def record(self, job, verdict="solved", **changes):
        batch = str(job)
        row = {
            "key": self.data["batches"][batch][0],
            "verdict": verdict,
            "seconds": 9,
            "attempts": 1,
            **changes,
        }

        if verdict in ("solved", "checked", "failed") and "tests" not in row:
            row["tests"] = [
                {
                    "name": "test_ready" if verdict == "checked" else "solve",
                    "scope": "public" if verdict == "checked" else "private",
                    "verdict": verdict,
                    "seconds": 9,
                    "attempts": row["attempts"],
                }
            ]

        data = {
            "generation": self.data["generation"],
            "batch": batch,
            "complete": True,
            "metadata": {"image": self.data["details"][batch]["image"]},
            "results": [row],
            "issues": [],
            "started": 100 + job,
            "finished": 109 + job,
        }

        path = self.artifacts / f"results-{job}.json"
        path.write_text(json.dumps(data))
        return data

    def rewrite(self, job, **changes):
        path = self.artifacts / f"results-{job}.json"
        data = json.loads(path.read_text())
        data.update(changes)
        path.write_text(json.dumps(data))

    def test_five_modules_use_five_jobs_and_one_summary(self):
        matrix = self.plan(5)
        self.assertEqual([job["id"] for job in matrix], ["1", "2", "3", "4", "5"])
        self.assertEqual(matrix[0]["name"], "#001 fixture:1")

        for job in range(1, 6):
            self.record(job)

        summary = self.publish()

        self.assertIn("🟢 Solved **5**", summary)
        self.assertIn("Tested **5/5**", summary)
        self.assertIn("Elapsed **13s**", summary)
        self.assertEqual(summary.count("/one</code></td><td>🟢 Solved</td>"), 5)

    def test_one_module_can_use_multiple_images(self):
        self.public_test("module-1/two")
        self.public_test("module-1/three")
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
            [["module-1/two"], ["module-1/one", "module-1/three"]],
        )

    def test_partial_selection_keeps_the_dojo_total(self):
        self.plan(5, "--only", "module-1/one")
        self.record(1, attempts=2)

        summary = self.publish()

        self.assertIn("Tested **1/5**", summary)
        self.assertIn("`private/solve` (attempt 2)", summary)
        self.assertNotIn("module-2", summary)

    def test_failed_and_missing_jobs_preserve_other_results(self):
        self.plan(5, untested=(5,), checks=(2,))
        self.record(1)
        self.record(2, "checked")
        self.record(3, "failed")

        summary = self.publish("failure", expected=1)

        for label in (
            "🟢 Solved",
            "🟡 Checked",
            "🔴 Failed",
            "⚪ No test",
            "🟠 No result",
        ):
            self.assertIn(f"{label} **1**", summary)
            self.assertGreaterEqual(summary.count(label), 2)

        self.assertIn("Tested **3/5**", summary)
        self.assertIn("Passed **2**", summary)
        self.assertIn("[Job 4] No results", summary)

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

    def test_collection_errors_are_distinct_from_missing_execution(self):
        self.plan(4)
        self.record(1)
        reason = "Result collection failed (gh api timed out after 30s)"
        (self.artifacts / "collection-errors.json").write_text(
            json.dumps({"2": reason, "3": reason})
        )

        summary = self.publish("failure", expected=1)

        self.assertIn("🟢 Solved **1**", summary)
        self.assertIn("🟠 No result **3**", summary)
        self.assertIn(f"[Jobs 2, 3] {reason}", summary)
        self.assertEqual(summary.count(reason), 1)
        self.assertIn("[Job 4] No results", summary)

    def test_incomplete_collection_diagnostics_keep_valid_batches(self):
        self.plan(2)
        self.record(1)
        (self.artifacts / "collection-errors.json").write_text('{"2":')

        summary = self.publish("failure", expected=1)

        self.assertIn("🟢 Solved **1**", summary)
        self.assertIn("[Job 2] No results", summary)
        self.assertIn("Collection diagnostics unavailable", summary)

    def test_wrong_result_cannot_replace_an_expected_key(self):
        self.plan()
        self.record(1, key="other/test")

        summary = self.publish(expected=1)

        self.assertIn("Result keys differ from plan", summary)
        self.assertIn("| `module-1/one` | 🟠 No result", summary)

    def test_job_failure_after_checkpoint_fails_the_check(self):
        self.plan()
        self.record(1)

        summary = self.publish("failure", expected=1)

        self.assertIn("Unexpected matrix status 'failure'", summary)

    def test_invalid_verdict_preserves_other_jobs(self):
        self.plan(2)
        self.record(1)
        self.record(2, "unknown")

        summary = self.publish(expected=1)

        self.assertIn("<code>module-1/one</code></td><td>🟢 Solved", summary)
        self.assertIn("| `module-2/one` | 🟠 No result", summary)
        self.assertIn("Invalid verdict for module-2/one", summary)

    def test_disk_failure_preserves_test_details_from_other_jobs(self):
        self.plan(2, checks=(2,))
        self.record(1, "missing", seconds=-1, attempts=0)
        path = self.artifacts / "results-1.json"
        data = json.loads(path.read_text())
        data["issues"] = ["Insufficient space for fixture:1"]
        path.write_text(json.dumps(data))

        test = {
            "name": "test_ready",
            "scope": "public",
            "verdict": "checked",
            "attempts": 2,
            "seconds": 1.25,
        }
        self.record(2, "checked", attempts=2, tests=[test])
        summary = self.publish("failure", expected=1)

        self.assertIn("[Job 1] Insufficient space for fixture:1", summary)
        self.assertIn("🟠 No result **1**", summary)
        self.assertIn("🟡 Checked **1**", summary)
        self.assertIn("Flaky tests **1**", summary)
        self.assertIn(
            "<code>test_ready</code></td><td>🟡 Checked (flaky)</td><td>2</td>", summary
        )
        self.assertIn("<td>1.250s</td>", summary)

    def test_failed_test_cannot_be_reported_as_a_pass(self):
        self.plan(2)
        test = {"name": "solve", "verdict": "failed", "attempts": 5, "seconds": 9}
        self.record(1, "solved", tests=[test])
        self.record(2)

        summary = self.publish(expected=1)

        self.assertIn("Inconsistent test results for module-1/one", summary)
        self.assertIn("🟠 No result **1**", summary)
        self.assertIn("🟢 Solved **1**", summary)

    def test_untested_selection_skips_all_jobs(self):
        self.assertEqual(self.plan(3, untested=(1, 2, 3)), [])

        summary = self.publish("skipped")
        totals = json.loads((self.artifacts / "summary.json").read_text())["totals"]

        self.assertIn("⚪ No test **3**", summary)
        self.assertNotIn("No affected challenges", summary)
        self.assertEqual(totals["selected"], 3)
        self.assertEqual(totals["jobs"], 0)
        self.assertEqual(totals["images"], 0)

    def test_missing_required_tests_fail_without_jobs(self):
        self.assertEqual(self.plan(1, "--require-solve", untested=(1,)), [])

        summary = self.publish("skipped", expected=1)

        self.assertIn("Missing private solves", summary)
        self.assertIn("⚪ No test **1**", summary)

    def test_empty_selection_needs_no_unlock_key(self):
        self.assertEqual(self.plan(1, "--missing-key", untested=(1,)), [])
        self.assertNotIn("Missing GIT_CRYPT_KEY", self.publish("skipped"))

    def test_plain_scripts_need_no_unlock_key(self):
        jobs = self.plan(2, "--missing-key", checks=(1,))
        self.assertFalse(self.data["issues"])
        self.assertEqual([job["needs_unlock"] for job in jobs], [False, False])

    def test_missing_key_reports_only_selected_encrypted_work(self):
        path = self.dojo / "tests/private/module-1/one/solve"
        path.parent.mkdir(parents=True)
        path.write_bytes(b"\x00GITCRYPT\x00test")

        jobs = self.plan(2, "--missing-key", "--only", "module-2/one", checks=(1, 2))
        self.assertFalse(jobs[0]["needs_unlock"])
        self.assertFalse(self.data["issues"])

        jobs = self.plan(2, "--missing-key", checks=(1, 2))
        self.assertEqual(self.data["issues"], ["Missing GIT_CRYPT_KEY"])
        self.assertEqual(len(jobs), 2)
        self.assertFalse(any(job["needs_unlock"] for job in jobs))
        self.assertEqual(self.data["scripts"]["module-1/one"], ["public/test_ready"])

    def test_locked_private_test_depends_on_expected_unlock(self):
        private = self.dojo / "tests/private/module-1/one/solve"
        private.parent.mkdir(parents=True)
        private.write_bytes(b"\x00GITCRYPT\x00test")

        self.assertEqual(self.plan(1, untested=(1,)), [])
        self.assertIn("Locked private tests (1)", self.publish("skipped"))

        jobs = self.plan(1, "--expect-unlock", "--require-solve", untested=(1,))
        self.assertEqual(len(jobs), 1)
        self.assertTrue(jobs[0]["needs_unlock"])
        self.assertEqual(
            self.data["details"]["1"]["tests"], {"module-1/one": ["private/solve"]}
        )
        self.assertFalse(self.data["issues"])

    def test_locked_public_test_is_a_planning_issue(self):
        self.public_test("module-1/one").write_bytes(b"\x00GITCRYPT\x00test")

        self.assertEqual(self.plan(1, "--expect-unlock", checks=(1,)), [])
        self.assertIn("Locked public tests", self.publish("skipped", expected=1))

    def test_interrupted_job_keeps_completed_challenges(self):
        self.plan(3, shared=True, checks=(1,))
        self.record(1, "checked")
        self.rewrite(1, complete=False)

        summary = self.publish("failure", expected=1)

        self.assertIn("Incomplete job (2 missing)", summary)
        self.assertIn("🟡 Checked **1**", summary)
        self.assertIn("🟠 No result **2**", summary)

    def test_complete_report_requires_every_key(self):
        self.plan(2, shared=True)
        self.record(1)

        summary = self.publish(expected=1)
        self.assertIn("Result keys differ from plan", summary)
        self.assertIn("🟠 No result **2**", summary)

    def test_duplicate_checkpoint_rows_fail_validation(self):
        self.plan(2, shared=True)
        data = self.record(1)
        self.rewrite(1, complete=False, results=data["results"] * 2)

        summary = self.publish(expected=1)
        self.assertIn("Result keys differ from plan", summary)
        self.assertIn("🟠 No result **2**", summary)

    def test_new_generation_rejects_stale_report(self):
        self.plan()
        self.record(1)
        self.plan()

        summary = self.publish(expected=1)
        self.assertIn("Wrong plan generation", summary)
        self.assertIn("🟠 No result **1**", summary)

    def test_failed_job_rerun_replaces_only_its_report(self):
        self.plan(2, checks=(1,))
        self.record(1, "checked")
        self.record(2, "failed")
        self.record(2, "solved")

        summary = self.publish()
        self.assertIn("🟢 Solved **1**", summary)
        self.assertIn("🟡 Checked **1**", summary)
        self.assertIn("Passed **2**", summary)

    def test_missing_tests_cannot_be_marked_successful(self):
        self.plan(2)
        self.record(1, tests=[])
        self.record(2, "untested")

        summary = self.publish(expected=1)
        self.assertIn("Missing test details", summary)
        self.assertIn("Invalid verdict", summary)
        self.assertIn("🟠 No result **2**", summary)

    def test_malformed_json_and_setup_errors_preserve_other_jobs(self):
        self.plan(3)
        self.record(1)
        (self.artifacts / "results-2.json").write_text("{")
        (self.artifacts / "results-3.json").write_text(
            '{"setup_error":"Unlock failed"}'
        )

        summary = self.publish("failure", expected=1)
        self.assertIn("[Job 3] Unlock failed", summary)
        self.assertIn("🟢 Solved **1**", summary)
        self.assertIn("🟠 No result **2**", summary)

    def test_job_identity_and_script_membership(self):
        self.plan(3)
        self.record(1)
        self.rewrite(1, batch="2")

        wrong = self.record(2)
        wrong["results"][0]["tests"][0]["name"] = "unplanned"
        self.rewrite(2, results=wrong["results"])

        self.record(3)
        self.rewrite(3, metadata={"image": "other:tag"})

        summary = self.publish(expected=1)
        self.assertIn("Wrong plan generation or job ID", summary)
        self.assertIn("Test names differ from plan", summary)
        self.assertIn("Image differs from plan", summary)
        self.assertIn("🟠 No result **3**", summary)

    def test_shared_reference_with_different_image_ids(self):
        matrix = self.plan(2, "--target-jobs", "2", shared=True)
        self.assertEqual(matrix[1]["name"], "#002 fixture:shared (2/2)")

        for batch in (1, 2):
            self.record(batch)
            self.rewrite(
                batch, metadata={"image": "fixture:shared", "image_id": str(batch)}
            )

        summary = self.publish()
        self.assertIn("Image IDs differ for fixture:shared", summary)
        self.assertIn("Passed **2**", summary)
        data = json.loads((self.artifacts / "summary.json").read_text())
        self.assertEqual(len(data["warnings"]), 1)
        self.assertEqual(data["totals"]["images"], 1)

    def test_parallelism_preserves_selection(self):
        for concurrency in (1, 4, 8, 12, 16):
            jobs = self.plan(20, "--max-parallel", str(concurrency), shared=True)
            self.assertTrue(jobs)
            assigned = [key for batch in self.data["batches"].values() for key in batch]
            self.assertCountEqual(assigned, self.data["selected"])
            self.assertEqual(len(set(assigned)), 20)

    def test_timeout_override_and_hosted_limit(self):
        jobs = self.plan(32, "--workers", "16", "--target-jobs", "1", shared=True)
        self.assertEqual(jobs[0]["timeout"], 115)

        jobs = self.plan(32, "--workers", "1", "--timeout-minutes", "0", shared=True)
        self.assertTrue(all(job["timeout"] == 0 for job in jobs))
        self.assertGreater(len(jobs), 1)

        jobs = self.plan(32, "--workers", "1", "--timeout-minutes", "25", shared=True)
        self.assertTrue(all(job["timeout"] == 25 for job in jobs))

    def test_invalid_report_metrics(self):
        self.plan(3)

        self.record(1, seconds=-10)
        job = self.record(2)
        job["results"][0]["tests"][0]["attempts"] = 0
        self.rewrite(2, results=job["results"])
        self.record(3)
        self.rewrite(3, finished=1)

        summary = self.publish(expected=1)
        self.assertIn("🟠 No result **3**", summary)
        self.assertIn("Invalid job times", summary)

    def test_worker_measurements_are_validated_before_aggregation(self):
        self.plan(3)
        for batch, name in ((1, "startup_seconds"), (2, "worker_hint")):
            data = self.record(batch)
            data["metadata"][name] = -1
            self.rewrite(batch, metadata=data["metadata"])

        self.record(3)
        summary = self.publish(expected=1)
        self.assertIn("Invalid job measurement: startup_seconds", summary)
        self.assertIn("Invalid job measurement: worker_hint", summary)
        self.assertIn("🟠 No result **2**", summary)
        self.assertIn("🟢 Solved **1**", summary)

    def test_split_challenge_keeps_retry_timings_by_scope(self):
        self.public_test("module-1/one")
        jobs = self.plan(1, "--solve-timeout", "0")
        self.assertEqual(len(jobs), 2)

        for batch, info in self.data["details"].items():
            (identifier,) = info["tests"]["module-1/one"]
            scope, name = identifier.split("/")
            verdict = "solved" if scope == "private" else "checked"
            test = {
                "name": name,
                "scope": scope,
                "verdict": verdict,
                "attempts": 2,
                "seconds": 12,
                "details": [
                    {"verdict": "failed", "init": 2, "script": 5, "reason": "timeout"},
                    {"verdict": verdict, "init": 1, "script": 4},
                ],
            }
            self.record(int(batch), verdict, tests=[test], attempts=2, seconds=12)

        self.publish()
        data = json.loads((self.artifacts / "summary.json").read_text())
        self.assertEqual(data["totals"]["passed"], 1)
        self.assertEqual(data["totals"]["flaky"], 2)
        self.assertEqual(data["results"][0]["seconds"], 24)
        scripts = data["results"][0]["tests"]
        self.assertEqual([row["scope"] for row in scripts], ["public", "private"])
        self.assertEqual(scripts[1]["details"][0]["reason"], "timeout")
