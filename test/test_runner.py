import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[1]


class RunnerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.root = Path(temp.name)
        self.bin = self.root / "bin"
        self.results = self.root / "results"
        self.summary = self.root / "summary.md"

        shutil.copytree(REPO / "bin", self.bin)
        self.script("docker", "exit 0")

        self.dojo = self.root / "example dojo"
        self.dojo.mkdir()

        (self.dojo / "dojo.yml").write_text(
            "modules:\n- id: demo\n  challenges: [{id: one}, {id: two}]\n"
        )

        self.public = self.dojo / "tests/public/demo/one/test"
        self.public.parent.mkdir(parents=True)
        self.public.touch()

    def script(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\nset -eu\n" + body + "\n")
        path.chmod(0o755)

    def run_command(self, command, expected=0, **env):
        result = subprocess.run(
            command,
            env={
                **os.environ,
                "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
                "GITHUB_STEP_SUMMARY": str(self.summary),
                **env,
            },
            text=True,
            capture_output=True,
            check=False,
        )

        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, expected, output)

        return output

    def run_suite(self, *args, expected=0):
        command = [
            self.bin / "solve.sh",
            self.dojo,
            "--results",
            self.results,
            "--engine",
            "cli",
            *args,
        ]

        return self.run_command(command, expected)

    def configure(self, settings):
        path = self.dojo / ".github/dojo-ci/config.yml"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(yaml.safe_dump(settings))

    def test_configuration_instead_of_workflow_runtime_inputs(self):
        path = REPO / ".github/workflows/solve.yml"
        workflow = yaml.load(path.read_text(), Loader=yaml.BaseLoader)
        inputs = workflow["on"]["workflow_call"].get("inputs", {})

        for option in ("attempts", "init-timeout", "test-timeout", "workers"):
            self.assertNotIn(option, inputs)

    def test_default_options(self):
        self.script(
            "boot-and-run.sh",
            """
            test "$TEST_TIMEOUT" = 600
            test "$INIT_TIMEOUT" = 30
            echo checked > "$VERDICT_FILE"
            """,
        )

        output = self.run_suite()

        self.assertIn("Max attempts: 5", output)
        self.assertIn("0 solved, 1 checked", output)

    def test_cli_retry_and_timeout_defaults(self):
        self.script("boot-and-run.sh", 'echo "$TEST_TIMEOUT" >> "$1/timeouts"\nexit 1')

        self.run_suite(expected=1)

        self.assertEqual((self.dojo / "timeouts").read_text().splitlines(), ["600"] * 5)

    def test_config_init_and_image_overrides(self):
        self.script(
            "docker",
            """
            if [ "$1" = pull ]; then
                echo pulled > "$(dirname "$0")/pull"
            fi
            """,
        )
        self.script(
            "boot-and-run.sh",
            """
            test "$INIT_TIMEOUT" = 45
            test "$TEST_TIMEOUT" = 75
            echo checked > "$VERDICT_FILE"
            """,
        )

        self.configure(
            {
                "images": {"pull-policy": "always"},
                "runtime": {"init-timeout": 45, "test-timeout": 75},
                "summary": {"mode": "compact"},
            }
        )

        self.run_suite()
        self.assertTrue((self.bin / "pull").exists())
        self.assertNotIn("Tests (", self.summary.read_text())

    def test_config_retry_and_timeout_overrides(self):
        self.script("boot-and-run.sh", 'echo "$TEST_TIMEOUT" >> "$1/timeouts"\nexit 1')
        self.configure({"runtime": {"attempts": 3, "test-timeout": 120}})
        self.run_suite(expected=1)

        self.assertEqual((self.dojo / "timeouts").read_text().splitlines(), ["120"] * 3)

    def test_worker_override(self):
        self.script("boot-and-run.sh", 'echo checked > "$VERDICT_FILE"')
        self.configure({"scheduler": {"workers": 2}})

        self.assertIn("Max workers: 2", self.run_suite())
        self.assertIn("Max workers: 1", self.run_suite("--workers", "1"))
        self.assertIn(
            "Invalid worker count", self.run_suite("--workers", "-1", expected=2)
        )

    def test_ghcr_login(self):
        action = yaml.safe_load((REPO / "actions/setup-runtime/action.yml").read_text())
        step = next(
            s for s in action["runs"]["steps"] if s.get("name") == "Sign in to GHCR"
        )
        self.assertEqual(step["if"], "inputs.ghcr-token != ''")

        self.script(
            "docker",
            """
            test "$*" = "login ghcr.io -u example --password-stdin"
            test "$(cat)" = "fixture-token"
            """,
        )

        self.run_command(
            ["bash", "-c", step["run"]],
            GHCR_USERNAME="example",
            GHCR_TOKEN="fixture-token",
        )

    def test_named_tests_retry_independently(self):
        (self.public.parent / "test_startup").touch()
        private = self.dojo / "tests/private/demo/one"
        private.mkdir(parents=True)
        (private / "solve").touch()
        (private / "solve_alternate").touch()

        self.script(
            "boot-and-run.sh",
            """
            if [ "$6" = - ]; then
                echo "${7##*/}" >> "$1/calls"

                if [ "${7##*/}" = test_startup ] && [ ! -e "$1/retried" ]; then
                    touch "$1/retried"
                    echo "first failure"
                    exit 1
                fi

                echo checked > "$VERDICT_FILE"
            else
                test "$7" = -
                echo "${6##*/}" >> "$1/calls"
                echo solved > "$VERDICT_FILE"
            fi
            """,
        )

        self.run_suite("--only", "demo/one", "--require-solve")

        self.assertCountEqual(
            (self.dojo / "calls").read_text().splitlines(),
            ["test", "test_startup", "test_startup", "solve", "solve_alternate"],
        )

        summary = self.summary.read_text()
        self.assertIn("🟢 Solved **1**", summary)
        self.assertIn("Flaky tests **1**", summary)
        self.assertIn("Tests (4)", summary)
        self.assertIn(
            "<td><code>test_startup</code></td><td>🟡 Checked (flaky)</td><td>2</td>",
            summary,
        )
        self.assertEqual(len((self.results / "tests.tsv").read_text().splitlines()), 4)

        log = self.results / "logs/demo~one.public.test_startup.attempt-1.log"
        self.assertEqual(log.read_text(), "first failure\n")

    def test_private_checks_and_solves_inherit_separate_timeouts(self):
        private = self.dojo / ".github/tests/private/demo/one"
        private.mkdir(parents=True)
        (private / "test").touch()
        (private / "solve").touch()
        (private / "solve_slow").touch()

        self.configure(
            {
                "runtime": {"test-timeout": 15, "init-timeout": 0},
                "modules": {
                    "demo": {
                        "solve-timeout": 3600,
                        "challenges": {
                            "one": {
                                "solves": {"solve_slow": {"timeout": 0, "attempts": 2}}
                            }
                        },
                    }
                },
            }
        )

        self.script(
            "boot-and-run.sh",
            """
            test "$INIT_TIMEOUT" = 0
            echo "$TEST_SCOPE $TEST_TIMEOUT" >> "$1/calls"

            if [ "$6" = - ]; then
                echo "$TEST_SCOPE"
                echo "script 0.80" > "$TIMING_FILE"
                echo checked > "$VERDICT_FILE"
                exit 0
            fi

            if [ "${6##*/}" = solve_slow ] && [ ! -e "$1/retried" ]; then
                touch "$1/retried"
                echo "script 0.70" > "$TIMING_FILE"
                exit 1
            fi

            echo "init 0.56" > "$TIMING_FILE"
            echo "script 0.02" >> "$TIMING_FILE"
            echo "cleanup 0.13" >> "$TIMING_FILE"
            echo solved > "$VERDICT_FILE"
            """,
        )

        self.run_suite("--only", "demo/one", "--require-solve")

        self.assertCountEqual(
            (self.dojo / "calls").read_text().splitlines(),
            ["public 15", "private 15", "private 3600", "private 0", "private 0"],
        )

        for scope in ("public", "private"):
            log = self.results / f"logs/demo~one.{scope}.test.log"
            self.assertEqual(log.read_text().strip(), scope)

        data = json.loads((self.results / "summary.json").read_text())
        self.assertAlmostEqual(data["solve_seconds"], 0.04)
        self.assertEqual(data["totals"]["flaky"], 1)

        scripts = data["results"][0]["tests"]
        self.assertEqual(
            [case["verdict"] for case in scripts],
            ["checked", "checked", "solved", "solved"],
        )

        first, second = scripts[-1]["details"]
        self.assertEqual(first["verdict"], "failed")
        self.assertEqual(first["script"], 0.7)
        self.assertIsNone(first["init"])
        self.assertEqual(second["init"], 0.56)
        self.assertEqual(second["script"], 0.02)
        self.assertEqual(second["cleanup"], 0.13)

    def test_zero_cli_timeout_does_not_restore_defaults(self):
        self.script(
            "boot-and-run.sh",
            """
            test "$TEST_TIMEOUT" = 0
            test "$INIT_TIMEOUT" = 0
            echo checked > "$VERDICT_FILE"
            """,
        )

        self.run_suite("--only", "demo/one", "--timeout", "0", "--init-timeout", "0")

    def test_background_service_does_not_hold_init_output_open(self):
        init = self.bin / "fixture-init"
        self.script(
            "fixture-init",
            """
            echo started
            echo ready >&2
            (sleep 0.5; echo background) &
            """,
        )

        result = subprocess.run(
            [
                "bash",
                "-c",
                'source "$1"; measure "$3" init 0 "$2"',
                "bash",
                self.bin / "guest.bash",
                init,
                (self.bin / "measure.py").read_text(),
            ],
            capture_output=True,
            text=True,
            check=True,
        )

        self.assertEqual(result.stdout, "started\nready\n")
        self.assertTrue(result.stderr.startswith("init "))

    def test_stage_timer_excludes_docker_startup_and_transport(self):
        (self.dojo / "demo/one").mkdir(parents=True)
        self.public.write_text("#!/bin/sh\necho 'script 1800' >&2\nsleep 0.03\n")
        self.public.chmod(0o755)

        minimal = self.root / "minimal"
        minimal.mkdir()
        (minimal / "sleep").symlink_to(shutil.which("sleep"))

        self.script(
            "docker",
            """
            case "$1 $2" in
                "run -d")
                    for arg do last=$arg; done
                    echo "$last" > "$RUN/lifetime"
                    ;;
                "cp -")
                    cat > /dev/null
                    ;;
                "exec -i")
                    cat > /dev/null
                    ;;
                "exec -u")
                    sleep 0.2
                    shift 6
                    shell=$(command -v bash)
                    if [ "$MINIMAL" = yes ]; then
                        PATH="$RUN/minimal"
                    fi
                    exec "$shell" "$2" "$3" "$4" "$5" "$6" "$SCRIPT"
                    ;;
                exec*)
                    if [ "$3" = sh ]; then echo 0; fi
                    ;;
            esac
            """,
        )

        for init, timeout, lifetime in (
            (30, 0, "infinity"),
            (0, 0, "infinity"),
            (0, 60, "infinity"),
            (30, 3600, "3930"),
        ):
            with self.subTest(init=init, timeout=timeout):
                timings = self.root / "timings"
                timings.unlink(missing_ok=True)
                command = [
                    self.bin / "boot-and-run.sh",
                    self.dojo,
                    "demo",
                    "one",
                    "example",
                    "false",
                    "-",
                    self.public,
                ]

                self.run_command(
                    command,
                    RUN=str(self.root),
                    SCRIPT=str(self.public),
                    MINIMAL="yes" if not init and not timeout else "no",
                    TIMING_FILE=str(timings),
                    INIT_TIMEOUT=str(init),
                    TEST_TIMEOUT=str(timeout),
                )

                self.assertEqual((self.root / "lifetime").read_text().strip(), lifetime)
                durations = {
                    name: float(value)
                    for name, value in (
                        line.split() for line in timings.read_text().splitlines()
                    )
                }

                self.assertNotIn("init", durations)
                self.assertIn("cleanup", durations)
                self.assertGreaterEqual(durations["script"], 0.025)
                self.assertLess(durations["script"], 0.2)

    def test_one_failed_test_fails_the_challenge(self):
        (self.public.parent / "test_broken").touch()
        self.script(
            "boot-and-run.sh",
            """
            if [ "${7##*/}" = test_broken ]; then
                exit 1
            fi

            echo checked > "$VERDICT_FILE"
            """,
        )

        self.run_suite("--only", "demo/one", "--attempts", "2", expected=1)

        summary = self.summary.read_text()
        self.assertIn("🔴 Failed **1**", summary)
        self.assertIn(
            "<td><code>test_broken</code></td><td>🔴 Failed</td><td>2</td>", summary
        )
        self.assertIn(
            "<td><code>test</code></td><td>🟡 Checked</td><td>1</td>", summary
        )
        self.assertNotIn("Flaky tests", summary)

    def test_named_test_symlink_selects_all_dependents(self):
        shared = self.dojo / "common"
        shared.touch()
        second = self.dojo / "tests/public/demo/two"
        second.mkdir(parents=True)

        for directory in (self.public.parent, second):
            (directory / "test_shared").symlink_to(shared)

        self.script("git", "echo common")
        self.script("boot-and-run.sh", 'echo checked > "$VERDICT_FILE"')
        self.run_suite("--since", "HEAD")

        self.assertEqual(
            (self.results / "selected.txt").read_text(), "demo/one\ndemo/two\n"
        )

    def test_verdict_is_independent_of_log_text(self):
        self.script(
            "boot-and-run.sh",
            """
            echo "SOLVED   misleading output"
            echo "CHECKED demo/one"
            echo checked > "$VERDICT_FILE"
            """,
        )

        output = self.run_suite()
        summary = self.summary.read_text()

        self.assertIn("0 solved, 1 checked, 0 failed, 1 untested", output)
        self.assertIn("<td><code>demo/one</code></td><td>Public</td>", summary)
        self.assertNotIn("Solve time by", summary)
        self.assertIn("| `demo/two` | ⚪ No test |", summary)

    def test_history_drives_local_and_matrix_dispatch(self):
        (self.public.parent / "test_long").touch()
        history = self.root / "timings.json"
        calls = self.dojo / "calls"
        history.write_text(
            json.dumps(
                {
                    "version": 1,
                    "images": {},
                    "scripts": {"demo/one/public/test_long": 150},
                }
            )
        )
        self.script(
            "boot-and-run.sh",
            """
            echo "${7##*/}" >> "$1/calls"
            echo checked > "$VERDICT_FILE"
            """,
        )

        self.run_suite("--workers", "1", "--history", history)
        self.assertEqual(calls.read_text().splitlines(), ["test_long", "test"])
        calls.unlink()

        self.run_suite("--plan-only", "--workers", "1", "--history", history)
        self.run_suite("--batch", self.results / "plan.json", "1")
        self.assertEqual(calls.read_text().splitlines(), ["test_long", "test"])
        calls.unlink()

        self.configure({"cache": {"history": "off"}})
        self.run_suite("--workers", "1", "--history", history)
        self.assertEqual(calls.read_text().splitlines(), ["test", "test_long"])

    def test_matrix_worker_only_writes_its_own_results(self):
        self.run_suite("--plan-only", "--only", "demo/one")
        plan = self.results / "plan.json"

        self.script("boot-and-run.sh", 'echo checked > "$VERDICT_FILE"')

        self.run_suite("--batch", str(plan), "1")

        self.assertFalse(self.summary.exists())
        self.assertTrue((self.results / "results-1.json").is_file())
        self.assertEqual((self.results / "selected.txt").read_text(), "demo/one\n")

    def test_worker_verifies_its_own_runtime_and_tests(self):
        self.run_suite("--plan-only")
        path = self.results / "plan.json"
        data = json.loads(path.read_text())
        expected = data["details"]["1"]

        for field, value, message in (
            ("image", "other:tag", "Image differs"),
            ("tests", {"demo/one": ["public/test_missing"]}, "Tests differ"),
            ("privileged", ["demo/one"], "Runtime settings differ"),
        ):
            with self.subTest(field=field):
                data["details"]["1"] = {**expected, field: value}
                data["scripts"] = data["details"]["1"]["tests"]
                path.write_text(json.dumps(data))
                output = self.run_suite("--batch", path, "1", expected=1)
                self.assertIn(message, output)

    def test_worker_checks_only_assigned_scripts_in_sparse_and_full_checkouts(self):
        sibling = self.dojo / "tests/private/demo/one/solve"
        sibling.parent.mkdir(parents=True)
        sibling.write_bytes(b"\x00GITCRYPT\x00fixture")
        self.run_suite("--plan-only", "--expect-unlock", "--timeout", "3600")
        path = self.results / "plan.json"
        details = json.loads(path.read_bytes())["details"]
        public = next(key for key, info in details.items() if not info["needs_unlock"])
        locked = next(key for key, info in details.items() if info["needs_unlock"])
        self.script("boot-and-run.sh", 'echo checked > "$VERDICT_FILE"')

        self.run_suite("--batch", path, public)
        failure = self.run_suite("--batch", path, locked, expected=1)
        self.assertIn("Assigned scripts are still encrypted", failure)

        sibling.unlink()
        self.run_suite("--batch", path, public)
        failure = self.run_suite("--batch", path, locked, expected=1)
        self.assertIn("Tests differ from plan", failure)

    def test_worker_persists_each_completed_challenge(self):
        public = self.dojo / "tests/public/demo/two/test"
        public.parent.mkdir(parents=True)
        public.touch()
        self.run_suite("--plan-only")

        self.script(
            "boot-and-run.sh",
            """
            if [ "$3" = two ]; then
                cp "$1/../results/results-1.json" "$1/partial.json"
            fi

            echo checked > "$VERDICT_FILE"
            """,
        )

        self.run_suite("--batch", self.results / "plan.json", "1", "--workers", "1")
        partial = json.loads((self.dojo / "partial.json").read_text())
        complete = json.loads((self.results / "results-1.json").read_text())

        self.assertFalse(partial["complete"])
        self.assertEqual([row["key"] for row in partial["results"]], ["demo/one"])
        self.assertTrue(complete["complete"])
        self.assertEqual(len(complete["results"]), 2)
        self.assertEqual(partial["generation"], complete["generation"])
        self.assertIn("setup_seconds", complete["metadata"])
        self.assertIn("execution_seconds", complete["metadata"])
        self.assertIn("pull_seconds", complete["metadata"])

    def test_worker_reports_pull_failure(self):
        self.run_suite("--plan-only")
        self.script(
            "docker",
            """
            if [ "$1" = pull ]; then
                echo 'fixture pull failed' >&2
                exit 1
            fi
            """,
        )

        self.run_suite(
            "--batch",
            self.results / "plan.json",
            "1",
            "--pull-policy",
            "always",
            expected=1,
        )

        failure = json.loads((self.results / "results-1.json").read_text())
        self.assertIn("fixture pull failed", failure["issues"][0])
        self.assertEqual(failure["results"][0]["verdict"], "missing")
        self.assertTrue(failure["complete"])

    def test_missing_verdict_fails_even_with_a_passing_log(self):
        self.script("boot-and-run.sh", 'echo "CHECKED  demo/one"')

        output = self.run_suite(expected=1)

        self.assertIn("no verdict", output)
        self.assertIn("🔴 Failed **1**", self.summary.read_text())

    def test_retry_keeps_both_logs(self):
        self.script(
            "boot-and-run.sh",
            """
            if [ ! -f "$1/first" ]; then
                touch "$1/first"
                echo "startup one" > "$INIT_LOG"
                echo "failed one"
                exit 1
            fi

            echo "startup two" > "$INIT_LOG"
            echo "CHECKED  demo/one"
            echo checked > "$VERDICT_FILE"
            """,
        )

        output = self.run_suite("--only", "demo/one")
        logs = self.results / "logs"

        self.assertIn("FLAKY    demo/one  (attempt 2)", output)
        self.assertIn("attempt 2", self.summary.read_text())

        self.assertEqual((logs / "demo~one.log").read_text(), "CHECKED  demo/one\n")
        self.assertEqual((logs / "demo~one.init.log").read_text(), "startup two\n")

        self.assertEqual((logs / "demo~one.attempt-1.log").read_text(), "failed one\n")
        self.assertEqual(
            (logs / "demo~one.attempt-1.init.log").read_text(), "startup one\n"
        )
        self.assertNotIn("startup one", output)
        self.assertNotIn("startup two", output)

    def test_init_errors_are_visible_before_a_retry(self):
        self.script(
            "boot-and-run.sh",
            """
            if [ ! -f "$1/first" ]; then
                touch "$1/first"
                echo "startup error" > "$INIT_LOG"
                echo "init 0.15" > "$TIMING_FILE"
                echo "init" > "$FAILURE_FILE"
                exit 1
            fi

            echo "startup complete" > "$INIT_LOG"
            echo "checked" > "$VERDICT_FILE"
            """,
        )
        output = self.run_suite("--only", "demo/one")

        self.assertIn("demo/one/public/test", output)
        self.assertIn("initialization", output)
        self.assertEqual(output.count("startup error"), 1)
        self.assertNotIn("startup complete", output)
        self.assertIn("FLAKY", output)

    def test_init_timeout_keeps_startup_and_runtime_diagnostics(self):
        self.script(
            "boot-and-run.sh",
            """
            echo "still starting" > "$INIT_LOG"
            echo "init-timeout" > "$FAILURE_FILE"
            echo "runtime diagnostic"
            exit 124
            """,
        )
        output = self.run_suite("--only", "demo/one", "--attempts", "1", expected=1)

        self.assertIn("initialization timeout", output)
        self.assertIn("still starting", output)
        self.assertIn("runtime diagnostic", output)
        self.assertIn("🔴 Failed **1**", self.summary.read_text())

    def test_init_failure_without_output_identifies_stage_and_exit(self):
        self.script("boot-and-run.sh", 'echo init > "$FAILURE_FILE"\nexit 3')
        output = self.run_suite("--only", "demo/one", expected=1)

        self.assertIn("initialization", output)
        self.assertIn("exit 3", output)
        self.assertNotIn("Traceback", output)

    def test_retries_cannot_reuse_a_previous_verdict(self):
        self.script(
            "boot-and-run.sh",
            """
            if [ ! -f "$1/first" ]; then
                touch "$1/first"
                echo checked > "$VERDICT_FILE"
                exit 1
            fi
            """,
        )

        output = self.run_suite(expected=1)

        self.assertIn("no verdict", output)
        self.assertIn("0 solved, 0 checked, 1 failed", output)

    def test_non_retryable_failure_runs_once(self):
        self.script("boot-and-run.sh", 'echo called >> "$1/calls"\nexit 3')

        self.run_suite("--attempts", "3", expected=1)

        self.assertEqual((self.dojo / "calls").read_text(), "called\n")

    def test_mixed_results_count_every_challenge(self):
        second = self.dojo / "tests/public/demo/two/test"
        second.parent.mkdir(parents=True)
        second.touch()

        self.script(
            "boot-and-run.sh",
            """
            if [ "$3" = one ]; then
                echo "first test failed"
                exit 1
            fi

            echo checked > "$VERDICT_FILE"
            """,
        )

        output = self.run_suite("--attempts", "1", expected=1)
        summary = self.summary.read_text()

        self.assertIn("0 solved, 1 checked, 1 failed, 0 untested", output)
        self.assertNotIn("Solve time by", summary)
        self.assertIn("**Failed**\n\n- `demo/one`", summary)
        self.assertIn("<td><code>demo/two</code></td><td>Public</td>", summary)

    def test_changed_test_under_a_custom_root(self):
        tests = self.dojo / ".github/tests"
        tests.parent.mkdir()
        (self.dojo / "tests").rename(tests)

        self.script("git", "echo .github/tests/public/demo/one/test")
        self.script(
            "boot-and-run.sh",
            """
            test "$7" = "$1/.github/tests/public/demo/one/test"
            test "$TEST_TIMEOUT" = 75
            echo checked > "$VERDICT_FILE"
            """,
        )

        self.run_suite(
            "--since", "HEAD", "--tests-dir", ".github/tests", "--timeout", "75"
        )

        self.assertEqual((self.results / "selected.txt").read_text(), "demo/one\n")

    def test_nothing_runnable_still_reports_coverage(self):
        self.public.unlink()

        self.run_suite()

        self.assertIn("⚪ No test **2**", self.summary.read_text())
        self.assertIn("Tested **0/2**", self.summary.read_text())

    def test_no_changes_skips_the_worker(self):
        self.script("git", "echo README.md")
        self.script("boot-and-run.sh", "exit 1")

        self.assertIn("No affected challenges", self.run_suite("--since", "HEAD"))
        self.assertEqual((self.results / "selected.txt").read_text(), "")

    def test_unknown_target_is_an_error(self):
        output = self.run_suite("--only", "demo/unknown", expected=1)

        self.assertIn("Unknown challenge: demo/unknown", output)

    def test_mixed_coverage_fails_summary_without_losing_completed_tests(self):
        private = self.dojo / "tests/private/demo/two/solve"
        private.parent.mkdir(parents=True)
        private.touch()

        self.script(
            "boot-and-run.sh",
            """
            if [ "$6" = - ]; then
                echo checked > "$VERDICT_FILE"
            else
                echo solved > "$VERDICT_FILE"
            fi
            """,
        )

        self.run_suite("--plan-only", "--require-solve")
        self.run_suite("--batch", self.results / "plan.json", "1", "--require-solve")
        self.run_command(
            [self.bin / "matrix.py", self.results, "success"],
            expected=1,
        )

        summary = self.summary.read_text()
        self.assertIn("Missing private solves", summary)
        self.assertIn("🟡 Checked **1**", summary)
        self.assertIn("🟢 Solved **1**", summary)
        self.assertIn("🟠 No result **0**", summary)

    def test_worker_detects_changed_test_root(self):
        shutil.copytree(self.dojo / "tests", self.dojo / "custom")
        self.run_suite("--plan-only", "--tests-dir", "custom")
        output = self.run_suite("--batch", self.results / "plan.json", "1", expected=1)

        self.assertIn("Test directory differs from plan", output)

    def run_preflight(self, expected=0, **env):
        self.script("modprobe", "exit 0")
        self.script("sudo", 'echo "$*" >> "$CALLS"\nexit "${MODULE_STATUS:-0}"')
        self.script(
            "docker",
            """
            echo "$*" >> "$CALLS"
            case "$*" in
              *"command -v "*" sh ip6tables-legacy")
                test "${IPV6_BINARY:-present}" = present ;;
              *"unshare --net ip6tables-legacy -t filter -S")
                if [ "${IPV6_FILTER:-ok}" != ok ]; then
                  echo "IPv6 filter table unavailable" >&2
                  exit 1
                fi ;;
            esac
            """,
        )
        self.calls = self.root / "calls"
        return self.run_command(
            [self.bin / "preflight.sh", "fixture"],
            expected=expected,
            CALLS=str(self.calls),
            **env,
        )

    def test_preflight_checks_both_legacy_tables_in_new_namespaces(self):
        output = self.run_preflight()
        calls = self.calls.read_text()

        for tool in ("iptables-legacy", "ip6tables-legacy"):
            self.assertIn(f"unshare --net {tool} -t filter -S", calls)

        if not Path("/sys/module/ip6table_filter").exists():
            self.assertIn("modprobe -a ip6_tables ip6table_filter", calls)

        self.assertEqual(
            output.count("ok (filter table in fresh network namespace)"), 2
        )
        self.assertIn("rm -f dojoci-preflight-", calls)

    def test_preflight_accepts_working_builtin_filter(self):
        self.run_preflight(MODULE_STATUS="1")
        self.assertIn("unshare --net ip6tables-legacy", self.calls.read_text())

    def test_preflight_identifies_missing_legacy_binary(self):
        output = self.run_preflight(expected=1, IPV6_BINARY="absent")
        self.assertIn("install ip6tables-legacy in fixture", output)
        self.assertNotIn("unshare --net ip6tables ", self.calls.read_text())

    def test_preflight_identifies_missing_kernel_support(self):
        output = self.run_preflight(expected=1, IPV6_FILTER="absent")
        self.assertIn("IPv6 filter table unavailable", output)
        self.assertIn("ip6_tables and ip6table_filter", output)
        self.assertIn("rm -f dojoci-preflight-", self.calls.read_text())

    def test_each_required_image_gets_one_preflight(self):
        (self.dojo / "dojo.yml").write_text(
            "privileged: true\n"
            "modules:\n"
            "  - id: demo\n"
            "    challenges:\n"
            "      - {id: one, image: alpha}\n"
            "      - {id: two, image: alpha}\n"
            "      - {id: three, image: beta}\n"
        )

        for challenge in ("two", "three"):
            path = self.dojo / "tests/public/demo" / challenge / "test"
            path.parent.mkdir()
            path.touch()

        self.script("preflight.sh", 'echo "$1" >> "$(dirname "$0")/checks"')
        self.script("boot-and-run.sh", 'echo checked > "$VERDICT_FILE"')

        self.run_suite()

        self.assertEqual(
            (self.bin / "checks").read_text().splitlines(), ["alpha", "beta"]
        )
