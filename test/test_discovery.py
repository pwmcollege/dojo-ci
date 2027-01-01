import tempfile
import unittest
from pathlib import Path

from bin.config import Config
from bin.plan import Plan, discover_tests, selected_tasks


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.root = Path(temp.name)
        self.tests = self.root / "tests"
        self.github = self.root / ".github/tests"
        self.key = "demo/one"
        self.specs = {self.key: {"image": "sample", "privileged": False}}

    def script(self, root, scope, name, *, locked=False):
        path = root / scope / self.key / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"\x00GITCRYPT\x00" if locked else b"#!/bin/sh\n")
        return path

    def task(self, config=None):
        roots = (self.tests, self.github)
        return next(selected_tasks(self.specs, [self.key], roots, config))

    def test_merges_directories_by_scope_then_name(self):
        self.script(self.github, "public", "test_b")
        self.script(self.tests, "private", "solve")
        self.script(self.github, "private", "solve_example")
        self.script(self.tests, "public", "test_a")
        self.script(self.tests, "private", "test")
        self.script(self.github, "public", "test")
        self.script(self.tests, "private", "test_a")

        expected = [
            "public/test",
            "public/test_a",
            "public/test_b",
            "private/test",
            "private/test_a",
            "private/solve",
            "private/solve_example",
        ]

        for roots in ((self.tests, self.github), (self.github, self.tests)):
            found = [test.identifier for test in discover_tests(roots, self.key)]
            self.assertEqual(found, expected)

    def test_custom_root_and_symlink(self):
        root = self.root / "custom tests"
        link = self.script(root, "private", "solve_alternative")
        target = self.root / "shared"
        link.rename(target)
        link.symlink_to(target)

        [test] = discover_tests(root, self.key)
        self.assertEqual(test.path, link)
        self.assertTrue(test.is_solve)
        self.assertFalse(test.locked)

    def test_ignores_unrelated_files_and_directories(self):
        for scope in ("public", "private"):
            for name in ("tests", "test.md", "solver", "solve.log"):
                self.script(self.tests, scope, name)

        public_solve = self.script(self.github, "public", "solve_ignored")
        (public_solve.parent / "test_directory").mkdir()

        self.assertFalse(self.task().tests)

    def test_duplicate_in_same_scope_reports_both_paths(self):
        left = self.script(self.tests, "private", "test_health")
        right = self.script(self.github, "private", "test_health")

        with self.assertRaisesRegex(ValueError, "Duplicate script") as error:
            self.task()

        self.assertIn(str(left), str(error.exception))
        self.assertIn(str(right), str(error.exception))

    def test_private_checks_cannot_satisfy_solve_coverage(self):
        private = self.script(self.tests, "private", "test")
        task = self.task()
        [check] = task.tests

        self.assertFalse(check.is_solve)
        self.assertEqual(task.arguments(check)[-2:], ("-", str(private)))

        plan = Plan()
        plan.add(task)
        self.assertEqual(plan.runnable, [task])
        self.assertEqual(plan.missing, [self.key])
        self.assertTrue(plan.coverage_issues(require_solve=True))
        self.assertFalse(plan.coverage_issues(require_solve=False))

    def test_locked_private_checks_and_solves_are_distinct(self):
        self.script(self.tests, "public", "test")
        self.script(self.tests, "private", "test", locked=True)
        self.script(self.github, "private", "solve_a", locked=True)
        task = self.task()

        locked = Plan()
        locked.add(task)

        self.assertEqual(
            locked.locked, ["demo/one/private/test", "demo/one/private/solve_a"]
        )
        self.assertEqual(locked.missing, [self.key])
        self.assertEqual(len(locked.runnable[0].tests), 1)

        unlocked = Plan()
        unlocked.add(task, expect_unlock=True)
        self.assertFalse(unlocked.missing)
        self.assertFalse(unlocked.locked)
        self.assertEqual(len(unlocked.runnable[0].tests), 3)

    def test_distinct_policy_for_each_script_including_zero(self):
        self.script(self.tests, "public", "test")
        self.script(self.github, "private", "test")
        solve = self.script(self.github, "private", "solve")
        self.script(self.tests, "private", "solve_slow")

        config = Config.model_validate(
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

        task = self.task(config)
        self.assertEqual(task.arguments(task.tests[2])[-2:], (str(solve), "-"))
        self.assertEqual([test.timeout for test in task.tests], [15, 15, 3600, 0])
        self.assertEqual([test.attempts for test in task.tests], [5, 5, 5, 2])
        self.assertEqual([test.init_timeout for test in task.tests], [0, 0, 0, 0])
