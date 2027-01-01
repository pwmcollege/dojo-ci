import json
import tempfile
import unittest
from pathlib import Path

import yaml

from bin.config import CONFIG_PATH, Config, ScriptPolicy, load_config, parse_config


class ConfigTests(unittest.TestCase):
    def test_no_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = load_config(root)

            self.assertEqual(config, Config())
            self.assertFalse((root / CONFIG_PATH).exists())

            path = root / CONFIG_PATH
            path.parent.mkdir(parents=True)
            path.write_text("# No overrides\n")
            self.assertEqual(load_config(root), config)

            path.write_text("runtime: {solve-timeout: 1800}")
            self.assertEqual(load_config(root).runtime.solve_timeout, 1800)

    def test_defaults(self):
        config = Config()
        self.assertEqual(config.tests_dir, (Path("tests"), Path(".github/tests")))
        self.assertEqual(config.runtime.engine, "auto")
        self.assertEqual(config.runtime.timeout_minutes, "auto")
        self.assertFalse(config.runtime.require_solve)
        self.assertEqual(config.scheduler.mode, "auto")
        self.assertEqual(config.scheduler.objective, "balanced")
        self.assertEqual(config.scheduler.max_parallel, 8)
        self.assertEqual(config.scheduler.workers, 0)
        self.assertEqual(config.storage.disk_reserve_gib, "auto")
        self.assertEqual(config.cache.archives, "auto")
        self.assertEqual(config.summary.mode, "auto")
        self.assertEqual(config.manifest.mode, "strict")
        self.assertFalse(config.isolated("demo/task"))

        for name in ("test", "test_two", "solve", "solve_two"):
            policy = config.for_script("demo/task", name)
            self.assertEqual(policy, ScriptPolicy(5, 600, 30))

    def test_custom_test_directories(self):
        config = parse_config("tests-dir: shared/tests")
        self.assertEqual(config.tests_dir, (Path("shared/tests"),))

        config = parse_config("tests-dir: [shared/tests, tests, ./shared/tests]")
        self.assertEqual(config.tests_dir, (Path("shared/tests"), Path("tests")))

    def test_inheritance(self):
        config = parse_config(
            """
runtime:
  attempts: 4
  test-timeout: 20
  init-timeout: 45

modules:
  demo:
    attempts: 3
    solve-timeout: 1800
    isolate: true

    challenges:
      example:
        test-timeout: 60
        solve-timeout: 3600
        isolate: false

        tests:
          test_one:
            timeout: 10

        solves:
          solve_long:
            timeout: 5400
            attempts: 2
            init-timeout: 120
"""
        )

        cases = [
            ("other/first", "solve", ScriptPolicy(4, 20, 45)),
            ("demo/second", "test", ScriptPolicy(3, 20, 45)),
            ("demo/second", "solve", ScriptPolicy(3, 1800, 45)),
            ("demo/example", "test", ScriptPolicy(3, 60, 45)),
            ("demo/example", "test_one", ScriptPolicy(3, 10, 45)),
            ("demo/example", "solve", ScriptPolicy(3, 3600, 45)),
            ("demo/example", "solve_long", ScriptPolicy(2, 5400, 120)),
        ]

        for key, name, expected in cases:
            with self.subTest(key=key, name=name):
                self.assertEqual(config.for_script(key, name), expected)

        self.assertFalse(config.isolated("other/first"))
        self.assertTrue(config.isolated("demo/second"))
        self.assertFalse(config.isolated("demo/example"))

    def test_zero_timeouts_are_explicit(self):
        config = parse_config(
            """
runtime:
  test-timeout: 0
  solve-timeout: 240
  timeout-minutes: 0

modules:
  demo:
    init-timeout: 0
    solve-timeout: 0

    challenges:
      example:
        solve-timeout: 900
        solves:
          solve_long: {timeout: 0}
"""
        )

        self.assertEqual(config.runtime.timeout_minutes, 0)
        self.assertEqual(config.for_script("demo/any", "test"), ScriptPolicy(5, 0, 0))
        self.assertEqual(config.for_script("demo/any", "solve"), ScriptPolicy(5, 0, 0))
        self.assertEqual(config.for_script("demo/example", "solve").timeout, 900)
        self.assertEqual(config.for_script("demo/example", "solve_long").timeout, 0)
        self.assertEqual(config.for_script("other/task", "solve").timeout, 240)

    def test_manual_settings(self):
        config = parse_config(
            """
scheduler:
  mode: classic
  max-parallel: 10
  target-jobs: 24
  workers: 4
  tolerance-percent: 2.5
storage:
  disk-cleanup: never
  disk-reserve-gib: 1.25
images:
  pull-policy: always
  preflight: off
checkout:
  mode: sparse
  include: [shared, scripts]
cache:
  history: off
summary:
  mode: full
manifest:
  mode: compat
"""
        )

        self.assertEqual(config.scheduler.max_parallel, 10)
        self.assertEqual(config.scheduler.target_jobs, 24)
        self.assertEqual(config.scheduler.workers, 4)
        self.assertEqual(config.scheduler.tolerance_percent, 2.5)
        self.assertEqual(config.storage.disk_cleanup, "never")
        self.assertEqual(config.storage.disk_reserve_gib, 1.25)
        self.assertEqual(config.images.pull_policy, "always")
        self.assertEqual(config.images.preflight, "off")
        self.assertEqual(config.checkout.include, ("shared", "scripts"))
        self.assertEqual(config.cache.history, "off")
        self.assertEqual(config.cache.images, "auto")
        self.assertEqual(config.summary.mode, "full")
        self.assertEqual(config.manifest.mode, "compat")

    def test_cache_switch(self):
        for value in ("auto", "off"):
            cache = parse_config(f"cache: {value}").cache
            self.assertEqual(cache.archives, value)
            self.assertEqual(cache.history, value)
            self.assertEqual(cache.images, value)
            self.assertEqual(cache.dependencies, value)

        self.assertIs(yaml.safe_load("off"), False)

    def test_engine_and_scheduling_options(self):
        for engine, objective in (("docker", "speed"), ("cli", "economy")):
            with self.subTest(engine=engine, objective=objective):
                config = parse_config(
                    f"""
runtime:
  engine: {engine}
  timeout-minutes: 0

scheduler:
  objective: {objective}
  max-parallel: 5
  target-jobs: 20

cache:
  archives: off
"""
                )

                self.assertEqual(config.runtime.engine, engine)
                self.assertEqual(config.runtime.timeout_minutes, 0)
                self.assertEqual(config.scheduler.objective, objective)
                self.assertEqual(config.scheduler.max_parallel, 5)
                self.assertEqual(config.scheduler.target_jobs, 20)
                self.assertEqual(config.cache.archives, "off")
                self.assertEqual(config.cache.images, "auto")

                data = config.model_dump(mode="json", by_alias=True)
                self.assertEqual(Config.model_validate(data), config)

    def test_automatic_counts(self):
        for value in ("auto", "0"):
            config = parse_config(
                f"""
scheduler:
  max-parallel: {value}
  workers: {value}
  challenges-per-job: {value}
  target-jobs: {value}
"""
            )

            self.assertEqual(config.scheduler, Config().scheduler)

    def test_override_round_trip(self):
        config = parse_config(
            """
tests-dir: [one, two]
runtime: {attempts: 4, test-timeout: 0}
modules: {intro: {solve-timeout: 30}}
"""
        )

        values = config.model_dump(by_alias=True, exclude_unset=True)
        values["runtime"]["attempts"] = 1

        updated = Config.model_validate(values)
        self.assertEqual(updated.tests_dir, config.tests_dir)
        self.assertEqual(
            updated.for_script("intro/one", "test"), ScriptPolicy(1, 0, 30)
        )
        self.assertEqual(updated.for_script("intro/one", "solve").timeout, 30)

        data = updated.model_dump(mode="json", by_alias=True)
        self.assertEqual(Config.model_validate(data), updated)

    def test_validation_includes_all_fields(self):
        with self.assertRaises(ValueError) as caught:
            parse_config(
                """
runtime:
  attempts: 0
  solve-timeout: -1
  require-solve: "true"
scheduler:
  workers: 1.5
  unknown: true
storage:
  disk-reserve-gib: .inf
modules:
  basics:
    challenges:
      one:
        solves:
          solve_a:
            attempts: false
"""
            )

        for field in (
            "runtime.attempts",
            "runtime.solve-timeout",
            "runtime.require-solve",
            "scheduler.workers",
            "scheduler.unknown",
            "storage.disk-reserve-gib",
            "modules.basics.challenges.one.solves.solve_a.attempts",
        ):
            self.assertIn(f"{CONFIG_PATH}: {field}:", str(caught.exception))

    def test_invalid_configuration(self):
        cases = [
            ("[", "config.yml"),
            ("false", "config.yml"),
            ("runtime: {}\nruntime: {}", "Duplicate setting"),
            ("tests-dir: []", "tests-dir"),
            ("tests-dir: ''", "tests-dir"),
            ("tests-dir: [test, ' ']", "tests-dir"),
            ("runtime: {engine: unknown}", "runtime.engine"),
            ("scheduler: {objective: auto}", "scheduler.objective"),
            ("cache: {archives: true}", "cache.archives"),
            ("runtime: {test-timeout: false}", "test-timeout"),
            ("runtime: {timeout-minutes: -1}", "timeout-minutes"),
            ("runtime: {attempts: '5'}", "attempts"),
            ("scheduler: {target-jobs: 4, challenges-per-job: 2}", "Conflicting"),
            ("storage: {disk-reserve-gib: .nan}", "disk-reserve-gib"),
            ("checkout: {include: ['']}", "include"),
            ("summary: {retention-days: 7}", "retention-days"),
            ("modules: {a: {challenges: {b: {solves: {test: {}}}}}}", "solves"),
            ("modules: {a: {challenges: {b: {tests: {solve: {}}}}}}", "tests"),
        ]

        for source, expected in cases:
            with (
                self.subTest(source=source),
                self.assertRaisesRegex(ValueError, expected),
            ):
                parse_config(source)

    def test_validate_references(self):
        config = parse_config(
            """
modules:
  intro:
    challenges:
      first:
        solves:
          solve_a: {timeout: 300}
      second: {}
  other: {}
"""
        )

        keys = ["intro/first", "intro/second", "other/one"]
        config.validate_references(keys)
        config.validate_references(keys, {"intro/first": ["test", "solve_a"]})

        with self.assertRaises(ValueError) as caught:
            config.validate_references(["intro/first"], {"intro/first": ["test"]})

        self.assertIn("Unknown module: other", str(caught.exception))
        self.assertIn("Unknown challenge: intro/second", str(caught.exception))
        self.assertIn("Unknown script: intro/first/solve_a", str(caught.exception))

    def test_editor_schema(self):
        path = Path(__file__).resolve().parents[1] / "schema/config.schema.json"
        schema = json.loads(path.read_text())
        current = Config.model_json_schema()

        self.assertEqual(set(schema["properties"]), set(current["properties"]))
        self.assertEqual(set(schema["$defs"]), set(current["$defs"]))

        for name, model in current["$defs"].items():
            with self.subTest(model=name):
                published = schema["$defs"][name]
                self.assertEqual(set(published["properties"]), set(model["properties"]))
                self.assertFalse(published["additionalProperties"])
