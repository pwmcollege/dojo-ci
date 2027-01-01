import base64
import contextlib
import io
import json
import os
import random
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

from bin import exchange, transfer

REPO = Path(__file__).resolve().parents[1]

GENERATION = "218c1dc2664542fbb56a5de8193b3f9a"


def job(number, batch=1, *, attempt=1, caller="Test dojo", conclusion="success"):
    if batch is None:
        name = "challenges"
        step = exchange.HISTORY_STEP
    else:
        name = f"#{batch:03} registry/sample:latest"
        step = exchange.BATCH_STEP

    return {
        "id": number,
        "name": f"{caller} / {name}" if caller else name,
        "status": "completed",
        "conclusion": conclusion,
        "run_attempt": attempt,
        "steps": [{"number": 9, "name": step, "conclusion": "success"}],
    }


class ExchangeTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.logs = self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.sleep = self.enterContext(patch.object(exchange, "sleep"))
        self.enterContext(
            patch.dict(os.environ, GITHUB_REPOSITORY="owner/dojo", GITHUB_RUN_ID="42")
        )

    def record(self, data):
        path = self.root / "input.json"
        path.write_text(json.dumps(data))

        with contextlib.redirect_stdout(io.StringIO()) as log:
            exchange.record(path)

        return "".join(
            f"2027-01-01T08:03:15.4574900Z {line}\r\n"
            for line in log.getvalue().splitlines()
        )

    def plan(self, count):
        data = {
            "batches": {str(i + 1): [f"m/{i}"] for i in range(count)},
            "generation": GENERATION,
        }
        (self.root / "plan.json").write_text(json.dumps(data))

    def result(self, batch=1, **extra):
        return self.record({"batch": str(batch), "generation": GENERATION, **extra})

    def read(self, batch):
        path = self.root / f"results-{batch}.json"
        return json.loads(path.read_text()) if path.exists() else None

    def test_record_command_with_timestamps_and_unicode(self):
        path = self.root / "data.json"
        data = {"value": "🟠 No result", "timings": list(range(5000))}
        path.write_text(json.dumps(data))

        result = subprocess.check_output([exchange.__file__, "record", path], text=True)
        self.assertTrue(result.startswith("::group::"))
        self.assertTrue(result.endswith("::endgroup::\n"))
        self.assertGreater(result.count(exchange.MARKER), 2)
        self.assertEqual(exchange.decode(result), data)
        self.assertEqual(exchange.decode(self.record(data)), data)

    def test_large_timing_history_and_legacy_records(self):
        history = {
            "version": 1,
            "scripts": {f"module/c{i}/public/test": i / 100 for i in range(6000)},
            "images": {},
        }
        log = self.record(history)
        self.assertIn(exchange.XZ_MARKER, log)
        self.assertEqual(exchange.decode(log), history)
        self.assertLess(len(log), len(json.dumps(history)) // 4)

        legacy = self.record({"scripts": {"m/c/private/solve": 1.25}})
        self.assertIn(exchange.MARKER, legacy)
        self.assertEqual(exchange.decode(legacy)["scripts"]["m/c/private/solve"], 1.25)

    def test_repeated_job_ids_and_matching_batch_need_one_read(self):
        self.plan(1)
        candidate = job(11)
        pages = [{"jobs": [candidate]}, {"jobs": [candidate, job(99, caller="Other")]}]
        record = self.result(1)
        with patch.object(
            exchange, "api", side_effect=[json.dumps(pages), record]
        ) as api:
            exchange.collect(self.root)

        self.assertEqual(api.call_count, 2)
        self.assertEqual(self.read(1)["generation"], GENERATION)

    def test_wrong_generation_does_not_hide_valid_batch(self):
        self.plan(1)
        jobs = [job(10, caller="Other"), job(11)]
        responses = [self.result(1, generation="different"), self.result(1)]
        with (
            patch.object(exchange, "latest_jobs", return_value=jobs),
            patch.object(exchange, "api", side_effect=responses) as api,
        ):
            exchange.collect(self.root)

        self.assertEqual(api.call_count, 2)
        self.assertEqual(self.read(1)["generation"], GENERATION)

    def test_another_image_in_the_same_run_needs_no_log_download(self):
        self.plan(1)
        path = self.root / "plan.json"
        plan = json.loads(path.read_text())
        plan["details"] = {"1": {"image": "registry/sample:latest"}}
        path.write_text(json.dumps(plan))
        other = job(97, caller="Other")
        other["name"] = "Other / #001 foreign"
        with (
            patch.object(exchange, "latest_jobs", return_value=[other, job(3)]),
            patch.object(exchange, "api", return_value=self.result(1)) as api,
        ):
            exchange.collect(self.root)
            api.assert_called_once_with("jobs/3/steps/9/logs")

    def test_corrupted_step_can_fall_back_to_the_job_log(self):
        self.plan(1)
        data = self.result(1, values=list(range(20000)))
        damaged = data.replace(exchange.XZ_MARKER, exchange.MARKER)
        with (
            patch.object(exchange, "latest_jobs", return_value=[job(7)]),
            patch.object(exchange, "api", side_effect=[damaged, damaged, data]),
        ):
            exchange.collect(self.root)

        self.assertEqual(self.read(1)["values"][-1], 19999)

    def test_invalid_or_missing_chunks(self):
        log = self.record({"timings": list(range(5000))})
        lines = log.splitlines()

        for value in (
            "",
            log + log,
            log.replace(" 1/", " 3/"),
            "\n".join(lines[:1] + lines[2:]),
            log.replace(" 1/", " x/"),
            log.replace(lines[1][-10:], "***"),
        ):
            with self.assertRaises(ValueError):
                exchange.decode(value)

    def test_api_uses_gh_pagination_and_specific_step(self):
        self.plan(1)
        pages = [{"jobs": [job(1)]}, {"jobs": [job(2, attempt=2)]}]
        data = self.result()

        with patch.object(subprocess, "run") as run:
            run.side_effect = [
                subprocess.CompletedProcess([], 0, json.dumps(pages).encode()),
                subprocess.CompletedProcess([], 0, data.encode("utf-8-sig")),
            ]
            exchange.collect(self.root)

        self.assertEqual(self.read(1)["batch"], "1")
        listing, step = [call.args[0] for call in run.call_args_list]
        self.assertIn("--paginate", listing)
        self.assertIn("--slurp", listing)
        self.assertTrue(
            listing[2].endswith(
                "repos/owner/dojo/actions/runs/42/jobs?filter=all&per_page=100"
            )
        )
        self.assertNotIn("--allow-escape-sequences", listing)
        self.assertEqual(step[:2], ["gh", "api"])
        self.assertTrue(
            step[2].endswith("repos/owner/dojo/actions/jobs/2/steps/9/logs")
        )
        self.assertEqual(step[3:], ["--allow-escape-sequences"])

    def test_older_cli_without_the_log_flag(self):
        data = self.result().encode()
        unsupported = b"unknown flag: --allow-escape-sequences\n"
        with patch.object(subprocess, "run") as run:
            run.side_effect = [
                subprocess.CompletedProcess([], 1, b"", unsupported),
                subprocess.CompletedProcess([], 0, data),
            ]
            report, _ = exchange.read_step(job(3), exchange.BATCH_STEP)

        self.assertEqual(report["batch"], "1")
        first, second = (call.args[0] for call in run.call_args_list)
        self.assertEqual(first, [*second, "--allow-escape-sequences"])
        self.sleep.assert_not_called()

    def test_collection_error_keeps_cli_diagnostic_and_valid_reports(self):
        self.plan(2)
        reason = "the response contains terminal escape sequences"
        failed = subprocess.CalledProcessError(1, "gh", stderr=reason.encode())
        records = {"jobs/1/steps/9/logs": self.result(1)}

        def response(path):
            if path in records:
                return records[path]
            raise failed

        errors = self.root / exchange.COLLECTION_ERRORS
        with (
            patch.object(exchange, "latest_jobs", return_value=[job(1), job(2, 2)]),
            patch.object(exchange, "api", side_effect=response),
        ):
            exchange.collect(self.root)
            self.assertEqual(self.read(1)["batch"], "1")
            self.assertIsNone(self.read(2))
            info = json.loads(errors.read_bytes())
            self.assertEqual(list(info), ["2"])
            self.assertIn(reason, info["2"])
            self.assertIn(reason, self.logs.getvalue())

            records["jobs/2/steps/9/logs"] = self.result(2)
            exchange.collect(self.root)

        self.assertFalse(errors.exists())
        self.assertEqual(self.read(2)["batch"], "2")

    def test_listing_failure_preserves_already_discovered_jobs(self):
        self.plan(2)
        timeout = subprocess.TimeoutExpired("gh api", 30)
        with (
            patch.object(
                exchange, "latest_jobs", side_effect=[[job(1)], timeout, timeout]
            ),
            patch.object(exchange, "api", return_value=self.result(1)),
        ):
            exchange.collect(self.root)

        self.assertEqual(self.read(1)["batch"], "1")
        errors = json.loads((self.root / exchange.COLLECTION_ERRORS).read_bytes())
        self.assertIn("Job listing failed", errors["2"])
        self.assertIn("gh api timed out after 30s", errors["2"])

    def test_history_error_contains_step_and_fallback_reasons(self):
        output = self.root / "previous.json"
        error = subprocess.CalledProcessError(1, "gh", stderr=b"gh: HTTP 403")
        with (
            patch.object(exchange, "latest_jobs", return_value=[job(1, None)]),
            patch.object(exchange, "api", side_effect=["", "", error]),
        ):
            exchange.history(41, output)

        self.assertFalse(output.exists())
        self.assertIn("Missing measurements", self.logs.getvalue())
        self.assertIn("HTTP 403", self.logs.getvalue())

    def test_partial_rerun_retains_only_unrepeated_jobs(self):
        self.plan(2)
        jobs = [job(2, attempt=2), job(3, 2), job(1, conclusion="failure")]
        records = {
            "jobs/2/steps/9/logs": self.result(1, attempt=2),
            "jobs/3/steps/9/logs": self.result(2, attempt=1),
        }

        def response(path, **_):
            if path.startswith("runs/"):
                return json.dumps([{"jobs": jobs}])
            return records[path]

        with patch.object(exchange, "api", side_effect=response):
            exchange.collect(self.root)

        self.assertEqual(self.read(1)["attempt"], 2)
        self.assertEqual(self.read(2)["attempt"], 1)

    def test_failed_rerun_must_not_reuse_previous_results(self):
        self.plan(1)
        (self.root / "results-1.json").write_text("{}")
        pages = [{"jobs": [job(2, attempt=2, conclusion="failure"), job(1)]}]

        def response(path, **_):
            if path.startswith("runs/"):
                return json.dumps(pages)
            if "jobs/2/" in path:
                return "Incomplete job"
            self.fail(f"Previous job fetched: {path}")

        with patch.object(exchange, "api", side_effect=response):
            exchange.collect(self.root)

        self.assertIsNone(self.read(1))
        self.assertIn("Missing batch results 1", self.logs.getvalue())

    def test_generation_and_batch_match_under_concurrent_invocations(self):
        self.plan(3)
        jobs = [job(1), job(2, 2), job(3, 3), job(4, caller="Other caller")]
        logs = {
            "jobs/1/steps/9/logs": self.result(1, value="correct"),
            "jobs/2/steps/9/logs": self.result(2, generation="unrelated"),
            "jobs/3/steps/9/logs": self.result(2),
            "jobs/4/steps/9/logs": self.result(1, generation="different"),
        }
        with (
            patch.object(exchange, "latest_jobs", return_value=jobs),
            patch.object(exchange, "api", side_effect=logs.__getitem__),
        ):
            exchange.collect(self.root)

        self.assertEqual(self.read(1)["value"], "correct")
        self.assertIsNone(self.read(2))
        self.assertIsNone(self.read(3))

    def test_listing_and_log_retries_with_full_log_fallback(self):
        self.plan(1)
        with (
            patch.object(
                exchange,
                "latest_jobs",
                side_effect=[OSError(), [], [job(5, caller="")]],
            ),
            patch.object(
                exchange, "api", side_effect=[OSError(), "", self.result()]
            ) as api,
        ):
            exchange.collect(self.root)

        self.assertEqual(self.read(1)["batch"], "1")
        self.assertEqual(
            [call.args[0] for call in api.call_args_list],
            ["jobs/5/steps/9/logs", "jobs/5/steps/9/logs", "jobs/5/logs"],
        )
        self.assertEqual(self.sleep.call_count, 4)

    def test_skipped_steps_and_unavailable_jobs(self):
        self.plan(2)
        skipped = job(2)
        skipped["steps"][0]["conclusion"] = "skipped"
        with (
            patch.object(exchange, "latest_jobs", return_value=[skipped, job(3, None)]),
            patch.object(exchange, "api") as api,
        ):
            exchange.collect(self.root)
            api.assert_not_called()

        self.assertIsNone(self.read(1))
        self.assertIsNone(self.read(2))

    def test_empty_plan_needs_no_api(self):
        self.plan(0)
        with patch.object(exchange, "api") as api:
            exchange.collect(self.root)
            api.assert_not_called()

    def test_collect_256_jobs(self):
        self.plan(256)
        jobs = [job(i, i) for i in range(1, 257)]
        pages = [{"jobs": jobs[start : start + 100]} for start in range(0, 256, 100)]
        records = [self.result(i + 1) for i in range(256)]

        def response(path, **_):
            if path.startswith("runs/"):
                return json.dumps(pages)
            return records[int(path.split("/")[1]) - 1]

        with patch.object(exchange, "api", side_effect=response) as api:
            exchange.collect(self.root)
            self.assertEqual(api.call_count, 257)

        for i in range(1, 257):
            self.assertEqual(self.read(i)["batch"], str(i))

    def test_history_matches_successful_summary(self):
        output = self.root / "history.json"
        data = {"scripts": {"m/c/public/test": 1.5}}
        with patch.object(exchange, "api") as api:
            api.side_effect = [
                json.dumps([{"jobs": [job(1), job(2, None)]}]),
                self.record(data),
            ]
            exchange.history(41, output)

        self.assertEqual(json.loads(output.read_bytes()), data)
        self.assertIn("runs/41/jobs", api.call_args_list[0].args[0])
        self.assertEqual(api.call_args_list[1].args[0], "jobs/2/steps/9/logs")

    def test_missing_failed_or_ambiguous_history_is_optional(self):
        output = self.root / "history.json"
        for jobs in (
            [],
            [job(1, None, conclusion="failure")],
            [job(1, None), job(2, None, caller="Other")],
        ):
            output.write_text("{}")
            with patch.object(exchange, "latest_jobs", return_value=jobs):
                exchange.history(41, output)
            self.assertFalse(output.exists())

        for response in (OSError(), "[]", "not JSON", "[{}]", "[null]"):
            with patch.object(exchange, "api", side_effect=[response]):
                exchange.history(41, output)
                self.assertFalse(output.exists())


class WorkflowExchangeTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.dojo = self.root / "dojo"
        self.temp = self.root / "temp"
        self.temp.mkdir()
        self.summary = self.temp / "dojo-ci-summary"
        self.outputs = self.root / "outputs"
        self.markdown = self.root / "summary.md"
        self.env = {
            **os.environ,
            "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
            "RUNNER_TEMP": str(self.temp),
            "RUNNER_ENVIRONMENT": "github-hosted",
            "GITHUB_ACTIONS": "true",
            "GITHUB_REPOSITORY": "owner/dojo",
            "GITHUB_OUTPUT": str(self.outputs),
            "GITHUB_STEP_SUMMARY": str(self.markdown),
            "GITHUB_RUN_ID": "42",
            "PREVIOUS_RUN": "",
            "ONLY": "",
            "SINCE": "",
            "HAS_KEY": "true",
            "ALLOW_LOCKED": "false",
        }

        workflow = (REPO / ".github/workflows/solve.yml").read_text()
        self.jobs = yaml.load(workflow, Loader=yaml.BaseLoader)["jobs"]

        gh = self.root / "gh"
        gh.write_text(
            """#!/bin/sh
set -eu
case "$2" in
  */runs/42/jobs*) cat "$RUNNER_TEMP/batches.json" ;;
  */runs/43/jobs*) cat "$RUNNER_TEMP/history.json" ;;
  */jobs/101/steps/9/logs) cat "$RUNNER_TEMP/batch-1.log" ;;
  */jobs/202/steps/9/logs) cat "$RUNNER_TEMP/batch-2.log" ;;
  */jobs/303/steps/9/logs) cat "$RUNNER_TEMP/summary.log" ;;
  *) exit 1 ;;
esac
"""
        )
        gh.chmod(0o755)

    def command(self, *args, cwd=REPO, expected=0, **env):
        result = subprocess.run(
            args,
            check=False,
            cwd=cwd,
            text=True,
            capture_output=True,
            env={**self.env, **env},
        )
        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
        return result.stdout

    def step(self, job, name, **settings):
        steps = self.jobs[job]["steps"]
        script = next(step["run"] for step in steps if step["name"] == name)

        if job == "challenges":
            # The final job runs without installing third-party packages.
            script = script.replace("python3 ", "python3 -S ")

        cwd = REPO if job == "challenges" else self.dojo
        return self.command(
            "bash", "-eo", "pipefail", "-c", script, cwd=cwd, **settings
        )

    def generate_plan(self):
        (self.dojo / "m/c").mkdir(parents=True)
        (self.dojo / ".dojo-ci").symlink_to(REPO)
        (self.dojo / "dojo.yml").write_text("modules: [{id: m, challenges: [{id: c}]}]")
        config = self.dojo / ".github/dojo-ci/config.yml"
        config.parent.mkdir(parents=True)
        config.write_text("runtime: {solve-timeout: 0}\nimages: {preflight: off}\n")

        for name in ("tests/public/m/c/test", ".github/tests/private/m/c/solve"):
            script = self.dojo / name
            script.parent.mkdir(parents=True)
            script.touch()

        self.step("plan", "Generate matrix")
        planner = self.temp / "dojo-ci-plan"

        outputs = dict(
            line.split("=", 1) for line in self.outputs.read_text().splitlines()
        )
        self.env.update(
            {
                key.upper(): value
                for key, value in outputs.items()
                if key.startswith("plan_")
            }
        )
        self.env["GENERATION"] = outputs["generation"]
        self.plan = json.loads((planner / "plan.json").read_text())
        (planner / "plan.json").unlink()

        jobs = json.loads(outputs["matrix"])
        self.assertEqual(len(jobs), 2)
        self.assertIn(0, [item["timeout"] for item in jobs])
        self.names = {item["id"]: item["name"] for item in jobs}

    def worker(self, batch):
        self.step("test", "Read assignment", BATCH=batch)
        restored = self.temp / "dojo-ci-plan/plan.json"
        self.assertEqual(json.loads(restored.read_text()), self.plan)

        details = self.plan["details"][batch]
        scope, name = details["tests"]["m/c"][0].split("/")
        verdict = "solved" if scope == "private" else "checked"
        attempt = {
            "verdict": verdict,
            "setup": 1,
            "init": 10,
            "script": 0.72,
            "cleanup": 0.5,
        }
        script = {
            "name": name,
            "scope": scope,
            "verdict": verdict,
            "seconds": 12.22,
            "attempts": 1,
            "details": [attempt],
        }
        data = {
            "generation": self.plan["generation"],
            "batch": batch,
            "started": 10,
            "finished": 24,
            "issues": [],
            "complete": True,
            "metadata": {"image": details["image"]},
            "results": [
                {
                    "key": "m/c",
                    "verdict": verdict,
                    "attempts": 1,
                    "seconds": 12.22,
                    "tests": [script],
                }
            ],
        }

        results = self.temp / "dojo-ci-results"
        results.mkdir(exist_ok=True)
        (results / f"results-{batch}.json").write_text(json.dumps(data))
        log = self.step("test", "Record batch results", BATCH=batch, STAGE="Execution")
        (self.temp / f"batch-{batch}.log").write_text(log)

    def test_split_job_summary_history_and_unavailable_rerun(self):
        self.generate_plan()
        self.worker("1")
        self.worker("2")

        jobs = [job(101), job(201, 2, conclusion="failure"), job(202, 2, attempt=2)]
        for item, batch in zip(jobs, ("1", "2", "2"), strict=True):
            item["name"] = "Test dojo / " + self.names[batch]

        batches = self.temp / "batches.json"
        batches.write_text(json.dumps([{"jobs": jobs}]))
        self.step("challenges", "Read plan")
        self.step("challenges", "Collect results")
        self.step("challenges", "Publish summary", STATUS="success")

        summary = json.loads((self.summary / "summary.json").read_text())
        self.assertEqual(summary["totals"]["jobs"], 2)
        self.assertEqual(summary["totals"]["passed"], 1)
        self.assertEqual(len(summary["results"][0]["tests"]), 2)
        self.assertEqual(self.markdown.read_text().count("## Solve summary"), 1)
        self.assertIn("0.72", self.markdown.read_text())

        log = self.step("challenges", "Record timing history")
        (self.temp / "summary.log").write_text(log)
        (self.temp / "history.json").write_text(
            json.dumps([{"jobs": [job(303, None)]}])
        )
        self.step("plan", "Generate matrix", PREVIOUS_RUN="43")
        history = self.temp / "dojo-ci-plan/previous.json"
        self.assertEqual(
            json.loads(history.read_text())["scripts"],
            {
                "m/c/private/solve": 12.22,
                "m/c/public/test": 12.22,
            },
        )

        missing = job(203, 2, attempt=3, conclusion="failure")
        missing["steps"] = []
        missing["name"] = jobs[-1]["name"]
        batches.write_text(json.dumps([{"jobs": [*jobs, missing]}]))
        self.markdown.write_text("")
        self.step("challenges", "Collect results")
        self.step("challenges", "Publish summary", STATUS="failure", expected=1)
        summary = json.loads((self.summary / "summary.json").read_text())
        self.assertEqual(summary["totals"]["missing"], 1)
        self.assertIn("🟠 No result", self.markdown.read_text())

    def test_setup_error_is_still_recorded(self):
        self.generate_plan()
        log = self.step(
            "test", "Record batch results", BATCH="2", STAGE="Runtime setup"
        )
        self.assertEqual(
            exchange.decode(log),
            {
                "generation": self.plan["generation"],
                "batch": "2",
                "setup_error": "Runtime setup failed",
            },
        )

    def test_oversized_history_does_not_drop_assignments(self):
        self.generate_plan()
        generator = random.Random(14)
        scripts = {f"module/{index}/solve": generator.random() for index in range(1000)}
        self.plan["history"] = {"version": 1, "scripts": scripts, "images": {}}

        with patch.object(transfer, "CHUNK_SIZE", 1000):
            outputs = transfer.plan_outputs(self.plan, [])

        for index in range(transfer.CHUNKS):
            self.env[f"PLAN_{index}"] = outputs[f"plan_{index}"]

        self.step("challenges", "Read plan")
        restored = json.loads((self.summary / "plan.json").read_text())
        self.assertEqual(restored, {**self.plan, "history": {}})
        self.assertEqual(self.plan["history"]["scripts"], scripts)

    def test_multichunk_plan_and_output_budget(self):
        self.generate_plan()
        generator = random.Random(14)
        self.plan["samples"] = base64.b64encode(generator.randbytes(250_000)).decode()
        matrix = [{"id": str(index + 1)} for index in range(256)]
        outputs = transfer.plan_outputs(self.plan, matrix)

        for index in range(transfer.CHUNKS):
            chunk = outputs[f"plan_{index}"]
            self.assertTrue(chunk)
            self.assertLessEqual(len(chunk), transfer.CHUNK_SIZE)
            self.env[f"PLAN_{index}"] = chunk

        self.step("challenges", "Read plan")
        restored = json.loads((self.summary / "plan.json").read_text())
        self.assertEqual(restored, self.plan)

        self.plan["samples"] = base64.b64encode(generator.randbytes(350_000)).decode()
        with self.assertRaisesRegex(ValueError, "job output limit"):
            transfer.plan_outputs(self.plan, matrix)
