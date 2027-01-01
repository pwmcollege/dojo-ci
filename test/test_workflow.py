import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[1]
BIN = REPO / "bin"


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.root = Path(temp.name)
        self.outputs = self.root / "outputs"
        self.plan = self.root / "dojo-ci-plan" / "plan.json"
        self.workflow = yaml.load(
            (REPO / ".github/workflows/solve.yml").read_text(),
            Loader=yaml.BaseLoader,
        )
        self.inputs = self.workflow["on"]["workflow_call"]["inputs"]

    def run_script(self, script, *, expected=0, **settings):
        self.outputs.write_text("")

        result = subprocess.run(
            [BIN / script],
            check=False,
            cwd=self.root,
            text=True,
            capture_output=True,
            env={
                **os.environ,
                "GITHUB_OUTPUT": str(self.outputs),
                "RUNNER_TEMP": str(self.root),
                "GITHUB_RUN_ATTEMPT": "2",
                **settings,
            },
        )

        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
        return dict(row.split("=", 1) for row in self.outputs.read_text().splitlines())

    def generate(self, expected=0, **settings):
        defaults = {
            name.upper().replace("-", "_"): spec.get("default", "")
            for name, spec in self.inputs.items()
        }
        defaults.update(
            SINCE="", HAS_KEY="false", ALLOW_LOCKED="true", DISK_CLEANUP="never"
        )
        defaults.update(settings)

        return self.run_script("plan-jobs.sh", expected=expected, **defaults)

    def fixture(self, count=3):
        modules = [
            {"id": f"module-{i}", "challenges": [{"id": "one"}]} for i in range(count)
        ]
        (self.root / "dojo.yml").write_text(yaml.safe_dump({"modules": modules}))

        for module in modules:
            path = self.root / "tests/public" / module["id"] / "one/test"
            path.parent.mkdir(parents=True)
            path.touch()

    def test_scope_precedence(self):
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "Fixture",
            ],
            cwd=self.root,
            check=True,
        )
        sha = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=self.root, text=True
        ).strip()

        cases = [
            ("auto", "", "", sha, sha),
            ("auto", "", "HEAD", "missing", sha),
            ("auto", "", "", "missing", ""),
            ("auto", "", "", "", ""),
            ("all", "", "missing", sha, ""),
            ("auto", "m/c", "missing", sha, ""),
        ]

        for mode, only, ref, base, expected in cases:
            with self.subTest(mode=mode, only=only, ref=ref, base=base):
                output = self.run_script(
                    "since-ref.sh", MODE=mode, ONLY=only, BASE_REF=ref, BASE_SHA=base
                )
                self.assertEqual(output["since"], expected)

        self.run_script("since-ref.sh", BASE_REF="unknown", MODE="auto", expected=1)

    def test_explicit_scope_and_isolation(self):
        self.fixture()
        outputs = self.generate(
            ONLY="module-0/one\nmodule-1/one  module-0/one",
            ISOLATE="module-1/one module-2/one",
            TIMEOUT_MINUTES="0",
            SINCE="ignored",
        )

        jobs = json.loads(outputs["matrix"])
        plan = json.loads(self.plan.read_text())

        self.assertEqual(outputs["prefix"], "dojo-ci-data-2")
        self.assertEqual(plan["total"], 3)
        self.assertEqual(plan["selected"], ["module-0/one", "module-1/one"])
        self.assertEqual(len(jobs), 2)
        self.assertEqual(jobs[0]["timeout"], 63)

    def test_one_image_exceeds_concurrency(self):
        self.fixture(count=257)
        jobs = json.loads(self.generate(MAX_PARALLEL="8")["matrix"])
        self.assertEqual(len(jobs), 9)

        plan = json.loads(self.plan.read_text())
        self.assertEqual(sum(map(len, plan["batches"].values())), 257)
        self.assertFalse(plan["issues"])

    def test_invalid_scheduling_options(self):
        self.fixture()
        cases = [
            ({"MAX_PARALLEL": "-1"}, 2),
            ({"TARGET_JOBS": "1.5"}, 2),
            ({"TARGET_JOBS": "2", "CHALLENGES_PER_JOB": "1"}, 1),
            ({"ISOLATE": "missing/key"}, 1),
            ({"ONLY": "missing/key"}, 1),
            ({"DISK_RESERVE_GIB": "-1"}, 2),
        ]

        for settings, status in cases:
            with self.subTest(settings=settings):
                self.generate(expected=status, **settings)
                self.assertFalse(self.plan.exists())

    def test_more_than_256_images_fails_before_dispatch(self):
        challenges = [{"id": f"c{i}", "image": f"example:{i}"} for i in range(257)]
        module = {"id": "one", "challenges": challenges}

        (self.root / "dojo.yml").write_text(yaml.safe_dump({"modules": [module]}))

        for challenge in challenges:
            path = self.root / "tests/public/one" / challenge["id"] / "test"
            path.parent.mkdir(parents=True)
            path.touch()

        outputs = self.generate(expected=1)
        self.assertIn("257 runnable images", outputs["error"])
        self.assertNotIn("matrix", outputs)
        self.assertFalse(self.plan.exists())

    def test_reusable_workflow_contract(self):
        self.assertEqual(list(self.workflow["on"]), ["workflow_call"])
        jobs = self.workflow["jobs"]
        self.assertEqual(set(jobs), {"plan", "test", "challenges"})

        test = jobs["test"]
        self.assertEqual(test["strategy"]["fail-fast"], "false")
        self.assertEqual(
            test["strategy"]["max-parallel"], "${{ inputs.max-parallel || 8 }}"
        )
        self.assertEqual(test["timeout-minutes"], "${{ matrix.batch.timeout }}")

        for job in jobs.values():
            self.assertEqual(job["runs-on"], "${{ inputs.runner }}")
            for step in job["steps"]:
                if step.get("uses", "").startswith("actions/upload-artifact@"):
                    self.assertEqual(
                        step["with"]["retention-days"], "${{ inputs.retention-days }}"
                    )

        documentation = (REPO / "README.md").read_text()

        for name in self.inputs:
            self.assertIn(f"| `{name}` |", documentation)
