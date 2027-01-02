import json
import os
import subprocess
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import yaml

REPO = Path(__file__).resolve().parents[1]
BIN = REPO / "bin"
BRANCH = "feature/tests+docs@review"


def push(number, sha, **fields):
    return {
        "event": "push",
        "conclusion": "success",
        "head_branch": BRANCH,
        "head_sha": sha,
        "run_number": number,
        **fields,
    }


class RunHistory(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        self.server.requests.append(
            (url.path, query, self.headers.get("Authorization"))
        )

        if self.server.status != 200:
            self.send_error(self.server.status)
            return

        page = int(query.get("page", ["1"])[0])
        self.send_response(200)

        if page < len(self.server.pages):
            self.send_header("Link", f'<{url.path}?page={page + 1}>; rel="next"')

        self.end_headers()
        self.wfile.write(
            json.dumps({"workflow_runs": self.server.pages[page - 1]}).encode()
        )

    def log_message(self, *args):
        pass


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
            SINCE="", HAS_KEY="false", ALLOW_LOCKED="true", GITHUB_ACTIONS="false"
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

    def git(self, *args):
        return subprocess.check_output(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "-c",
                "commit.gpgsign=false",
                *args,
            ],
            cwd=self.root,
            text=True,
        ).strip()

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-q", "--allow-empty", "-m", "Fixture")
        return self.git("rev-parse", "HEAD")

    def history(self, *pages, status=200):
        server = HTTPServer(("127.0.0.1", 0), RunHistory)
        server.pages = pages
        server.requests = []
        server.status = status

        thread = Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        self.push_env = {
            "GITHUB_API_URL": f"http://127.0.0.1:{server.server_port}/api/v3",
            "GITHUB_REPOSITORY": "example/dojo",
            "GITHUB_WORKFLOW_REF": f"example/dojo/.github/workflows/check.yml@refs/heads/{BRANCH}",
            "GITHUB_REF_TYPE": "branch",
            "GITHUB_REF_NAME": BRANCH,
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_RUN_NUMBER": "10",
            "GH_TOKEN": "fixture",
        }
        return server.requests

    def resolve_push(self, **settings):
        env = {**self.push_env, **settings}
        return self.run_script("since-ref.sh", **env)["since"]

    def test_scope_precedence(self):
        self.git("init", "-q")
        sha = self.commit()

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

    def test_push_includes_changes_since_last_success(self):
        self.git("init", "-q")
        self.fixture(count=4)
        base = self.commit()

        commits = []
        for index in range(3):
            path = self.root / f"tests/public/module-{index}/one/test"
            path.write_text("updated")
            commits.append(self.commit())

        cancelled, failed, head = commits
        requests = self.history(
            [
                push(9, failed, conclusion="failure"),
                push(8, cancelled, conclusion="cancelled"),
                push(7, head, event="workflow_dispatch"),
                push(6, head, head_branch="another-branch"),
                push(5, base),
                push(4, "1" * 40),
            ]
        )

        since = self.resolve_push(BASE_SHA=failed)
        self.assertEqual(since, base)
        self.generate(SINCE=since)
        self.assertEqual(
            json.loads(self.plan.read_text())["selected"],
            ["module-0/one", "module-1/one", "module-2/one"],
        )

        self.assertEqual(len(requests), 1)
        path, query, auth = requests[0]

        self.assertEqual(
            path, "/api/v3/repos/example/dojo/actions/workflows/check.yml/runs"
        )
        self.assertEqual(query["branch"], [BRANCH])
        self.assertEqual(query["event"], ["push"])
        self.assertEqual(query["status"], ["success"])
        self.assertEqual(auth, "Bearer fixture")

    def test_rerun_skips_current_and_newer_runs_across_pages(self):
        self.git("init", "-q")
        base = self.commit()
        head = self.commit()
        requests = self.history([push(11, head), push(10, head)], [push(9, base)])

        self.assertEqual(self.resolve_push(), base)
        self.assertEqual([query["page"] for _, query, _ in requests], [["1"], ["2"]])

    def test_push_without_usable_history_runs_everything(self):
        self.git("init", "-q")
        self.fixture()
        before = self.commit()
        other = self.commit()
        self.git("checkout", "-q", "--detach", before)

        for runs, status in [
            ([], 200),
            (None, 200),
            ([push(9, "1" * 40)], 200),
            ([push(9, other)], 200),
            ([], 403),
            ([], 503),
        ]:
            with self.subTest(runs=runs, status=status):
                self.history(runs, status=status)
                since = self.resolve_push(BASE_SHA=before)
                self.assertEqual(since, "")

                self.generate(SINCE=since)
                self.assertEqual(len(json.loads(self.plan.read_text())["selected"]), 3)

    def test_other_scopes_do_not_query_push_history(self):
        self.git("init", "-q")
        base = self.commit()
        requests = self.history([])

        self.assertEqual(self.resolve_push(ONLY="m/c"), "")
        self.assertEqual(self.resolve_push(MODE="all"), "")
        self.assertEqual(self.resolve_push(BASE_REF="HEAD"), base)
        self.assertEqual(self.resolve_push(GITHUB_REF_TYPE="tag"), "")
        self.assertEqual(self.resolve_push(GITHUB_EVENT_NAME="workflow_dispatch"), "")
        self.assertEqual(
            self.resolve_push(GITHUB_EVENT_NAME="pull_request", BASE_SHA=base), base
        )
        self.assertEqual(requests, [])

    def configure(self, settings):
        path = self.root / ".github/dojo-ci/config.yml"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(yaml.safe_dump(settings))

    def test_explicit_scope_and_isolation(self):
        self.fixture()
        self.configure({"modules": {"module-1": {"isolate": True}}})
        outputs = self.generate(
            ONLY="module-0/one\nmodule-1/one  module-0/one",
            SINCE="ignored",
        )

        jobs = json.loads(outputs["matrix"])
        plan = json.loads(self.plan.read_text())

        self.assertEqual(outputs["generation"], plan["generation"])
        self.assertEqual(plan["total"], 3)
        self.assertEqual(plan["selected"], ["module-0/one", "module-1/one"])
        self.assertEqual(len(jobs), 2)
        self.assertEqual(jobs[0]["timeout"], 63)

    def test_one_image_exceeds_concurrency(self):
        self.fixture(count=257)
        self.configure({"scheduler": {"max-parallel": 8, "target-jobs": 20}})
        output = self.generate()
        jobs = json.loads(output["matrix"])
        self.assertEqual(len(jobs), 20)
        self.assertEqual(output["parallel"], "8")

        plan = json.loads(self.plan.read_text())
        self.assertEqual(sum(map(len, plan["batches"].values())), 257)
        self.assertFalse(plan["issues"])

    def test_unlock_only_for_assigned_ciphertext(self):
        self.fixture(2)
        for i in range(2):
            (self.root / f"module-{i}/one").mkdir(parents=True)

        private = self.root / ".github/tests/private/module-0/one/solve"
        private.parent.mkdir(parents=True)
        private.write_bytes(b"\x00GITCRYPT\x00fixture")
        self.configure({"runtime": {"test-timeout": 3600}})

        matrix = json.loads(self.generate(HAS_KEY="true")["matrix"])
        plan = json.loads(self.plan.read_bytes())
        self.assertEqual(len(matrix), 2)
        self.assertEqual(sum(row["needs_unlock"] for row in matrix), 1)

        for row in matrix:
            details = plan["details"][row["id"]]
            self.assertIs(row["needs_unlock"], details["needs_unlock"])
            paths = details["checkout"]
            self.assertTrue(paths)
            self.assertEqual("/.git-crypt/" in paths, row["needs_unlock"])
            self.assertEqual(
                "/.github/tests/private/module-0/one/solve" in paths,
                row["needs_unlock"],
            )

        steps = self.workflow["jobs"]["test"]["steps"]
        unlock = next(step for step in steps if step.get("id") == "unlock")
        self.assertEqual(unlock["if"], "matrix.batch.needs_unlock")

    def test_fork_runs_public_scripts_and_skips_encrypted_private_scripts(self):
        self.fixture(1)
        private = self.root / "tests/private/module-0/one/test"
        private.parent.mkdir(parents=True)
        private.write_bytes(b"\x00GITCRYPT\x00fixture")

        output = self.generate(HAS_KEY="false", ALLOW_LOCKED="true")
        plan = json.loads(self.plan.read_bytes())
        self.assertFalse(json.loads(output["matrix"])[0]["needs_unlock"])
        self.assertFalse(plan["issues"])
        self.assertEqual(plan["locked"], ["module-0/one/private/test"])
        self.assertEqual(plan["scripts"], {"module-0/one": ["public/test"]})

    def test_invalid_scheduling_options(self):
        self.fixture()
        cases = [
            {"scheduler": {"max-parallel": -1}},
            {"scheduler": {"target-jobs": 1.5}},
            {"scheduler": {"target-jobs": 2, "challenges-per-job": 1}},
            {"modules": {"missing": {"isolate": True}}},
            {"storage": {"disk-reserve-gib": -1}},
        ]

        for settings in cases:
            with self.subTest(settings=settings):
                self.configure(settings)
                outputs = self.generate(expected=1)
                self.assertIn("config.yml", outputs["error"])
                self.assertFalse(self.plan.exists())

        self.configure({})
        self.assertIn(
            "Unknown challenge", self.generate(expected=1, ONLY="missing/key")["error"]
        )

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

    def test_image_preparation_overlaps_runtime_and_checkout(self):
        jobs = self.workflow["jobs"]
        steps = {step["name"]: step for step in jobs["test"]["steps"]}
        order = list(steps)

        self.assertLess(order.index("Read assignment"), order.index("Set up runtime"))
        self.assertLess(order.index("Set up runtime"), order.index("Checkout dojo"))
        self.assertLess(order.index("Unlock private tests"), order.index("Run tests"))

        batch = steps["Set up runtime"]["with"]["batch"]
        self.assertEqual(batch, "${{ matrix.batch.id }}")

        action = yaml.safe_load((REPO / "actions/setup-runtime/action.yml").read_text())
        runtime = action["runs"]["steps"]
        names = [step.get("name") for step in runtime]
        prepare = names.index("Prepare image")
        self.assertLess(names.index("Sign in to GHCR"), prepare)
        self.assertLess(names.index("Sign in to Docker Hub"), prepare)
        self.assertLess(prepare, names.index("Install dependencies"))
        self.assertIn("inputs.planning != 'true'", runtime[prepare]["if"])
        self.assertIn("inputs.batch != ''", runtime[prepare]["if"])

    def test_shared_requirements_and_dependency_cache(self):
        action = yaml.safe_load((REPO / "actions/setup-runtime/action.yml").read_text())
        install = next(
            step
            for step in action["runs"]["steps"]
            if step.get("name") == "Install dependencies"
        )

        self.assertNotIn("if", install)
        self.assertNotIn("PLANNING", install["env"])

        requirements = REPO / "requirements.txt"
        self.assertTrue(requirements.is_file())

        python = self.root / "python"
        python.write_text('#!/bin/sh\nprintf "%s\\n" "${PIP_NO_CACHE_DIR:-}" "$@"\n')
        python.chmod(0o755)

        for cache, disabled in (("auto", ""), ("off", "1")):
            with self.subTest(cache=cache):
                output = subprocess.check_output(
                    ["bash", "-eu", "-c", install["run"]],
                    env={
                        "PATH": f"{self.root}:{os.environ['PATH']}",
                        "DEPENDENCIES": cache,
                        "DOJO_CI": str(REPO),
                    },
                    text=True,
                )

                cache_setting, *args = output.splitlines()
                self.assertEqual(cache_setting, disabled)
                self.assertEqual(args[:3], ["-m", "pip", "install"])
                self.assertEqual(args[args.index("-r") + 1], str(requirements))

    def test_reusable_workflow_contract(self):
        self.assertEqual(list(self.workflow["on"]), ["workflow_call"])
        jobs = self.workflow["jobs"]
        self.assertEqual(set(jobs), {"plan", "test", "challenges"})

        steps = {step["name"]: step for step in jobs["plan"]["steps"]}
        self.assertEqual(steps["Checkout dojo"]["with"]["fetch-depth"], "0")
        scope = steps["Resolve base commit"]["env"]
        self.assertEqual(scope["BASE_SHA"], "${{ github.event.pull_request.base.sha }}")
        self.assertEqual(scope["GH_TOKEN"], "${{ github.token }}")

        test = jobs["test"]
        self.assertEqual(test["strategy"]["fail-fast"], "false")
        self.assertEqual(
            test["strategy"]["max-parallel"],
            "${{ fromJSON(needs.plan.outputs.parallel) }}",
        )
        self.assertEqual(test["timeout-minutes"], "${{ matrix.batch.timeout || 360 }}")
        self.assertEqual(set(self.inputs), {"mode", "base-ref", "only"})
        self.assertEqual(self.workflow["permissions"]["actions"], "read")

        for job in jobs.values():
            self.assertEqual(job["runs-on"], "ubuntu-latest")

        sources = [
            REPO / ".github/workflows/solve.yml",
            *(REPO / "actions").glob("*/action.yml"),
        ]
        for path in sources:
            text = path.read_text()
            for forbidden in (
                "upload-artifact",
                "download-artifact",
                "actions/cache",
                "retention-days",
            ):
                self.assertNotIn(forbidden, text)

        documentation = (REPO / "README.md").read_text()

        for name in self.inputs:
            self.assertIn(f"| `{name}` |", documentation)
