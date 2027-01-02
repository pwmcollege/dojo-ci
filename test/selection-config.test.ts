import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { z } from "zod";

import { options, overrides } from "../src/options.ts";
import {
  configPath,
  configSchema,
  isolated,
  loadConfig,
  parseConfig,
  parseYamlConfig,
  scriptPolicy,
  selectedVariants,
  validateReferences,
} from "../src/selection/config.ts";

test("missing and empty configuration both use defaults", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dojo-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const path = join(root, configPath);
  const defaults = parseConfig();
  assert.deepEqual(loadConfig(root), defaults);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "# No settings\n");
  assert.deepEqual(loadConfig(root), defaults);
  writeFileSync(path, "runtime: {solve-timeout: 1800}");
  assert.equal(loadConfig(root).runtime["solve-timeout"], 1800);
});

test("public CI defaults and inherited script settings", () => {
  const config = parseConfig();
  assert.deepEqual(config["tests-dir"], ["tests", ".github/tests"]);
  assert.deepEqual(config.runtime, {
    engine: "auto",
    attempts: 5,
    "init-timeout": 30,
    "test-timeout": 600,
    "solve-timeout": null,
    "timeout-minutes": "auto",
    "require-solve": false,
  });
  assert.equal(config.scheduler.objective, "balanced");
  assert.equal(config.scheduler["max-parallel"], 8);
  assert.equal(config.scheduler.workers, 0);
  assert.equal(config.storage["disk-reserve-gib"], "auto");
  assert.equal(config.checkout.mode, "auto");
  assert.equal(config.images["pull-policy"], "missing");
  assert.equal(config.cache.archives, "auto");
  assert.equal(config.summary.mode, "auto");
  assert.equal(isolated(config, "demo/task"), false);

  for (const name of ["test", "test_two", "solve", "solve_two"]) {
    const policy = scriptPolicy(config, "demo/task", name);
    assert.deepEqual([policy.attempts, policy.timeout, policy.initTimeout], [5, 600, 30]);
    assert.equal(policy.readyPort, undefined);
  }
});

test("custom roots are normalized, deduplicated and ordered", () => {
  assert.deepEqual(parseYamlConfig("tests-dir: shared/tests")["tests-dir"], ["shared/tests"]);
  const config = parseYamlConfig("tests-dir: [shared/tests, tests, ./shared/tests, tests/]");
  assert.deepEqual(config["tests-dir"], ["shared/tests", "tests"]);
});

test("module, challenge and script overrides preserve explicit false and zero", () => {
  const config = parseYamlConfig(`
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
            timeout: 0
            ready-port: 3000
        solves:
          solve_long:
            timeout: 5400
            attempts: 2
            init-timeout: 120
            ready-port: 8888
`);

  const cases = [
    ["other/first", "solve", 4, 20, 45],
    ["demo/second", "test", 3, 20, 45],
    ["demo/second", "solve", 3, 1800, 45],
    ["demo/example", "test", 3, 60, 45],
    ["demo/example", "test_one", 3, 0, 45, 3000],
    ["demo/example", "solve", 3, 3600, 45],
    ["demo/example", "solve_long", 2, 5400, 120, 8888],
  ] as const;

  for (const [key, name, attempts, timeout, initTimeout, readyPort] of cases) {
    assert.deepEqual(scriptPolicy(config, key, name), {
      attempts,
      timeout,
      initTimeout,
      readyPort,
    });
  }

  assert.equal(isolated(config, "other/first"), false);
  assert.equal(isolated(config, "demo/second"), true);
  assert.equal(isolated(config, "demo/example"), false);
});

test("zero disables local timeouts without affecting other scopes", () => {
  const config = parseYamlConfig(`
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
`);

  assert.equal(config.runtime["timeout-minutes"], 0);
  for (const name of ["test", "solve"]) {
    const policy = scriptPolicy(config, "demo/any", name);
    assert.equal(policy.timeout, 0);
    assert.equal(policy.initTimeout, 0);
  }

  assert.equal(scriptPolicy(config, "demo/example", "solve").timeout, 900);
  assert.equal(scriptPolicy(config, "demo/example", "solve_long").timeout, 0);
  assert.equal(scriptPolicy(config, "other/task", "solve").timeout, 240);
});

test("manual options survive JSON transport", () => {
  const config = parseYamlConfig(`
runtime:
  engine: firecracker
scheduler:
  objective: economy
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
  mode: full
  include: [shared, scripts]
cache:
  history: off
summary:
  mode: full
`);

  assert.equal(config.runtime.engine, "firecracker");
  assert.deepEqual(config.scheduler, {
    objective: "economy",
    "max-parallel": 10,
    "target-jobs": 24,
    "challenges-per-job": 0,
    workers: 4,
    "tolerance-percent": 2.5,
  });
  assert.equal(config.storage["disk-cleanup"], "never");
  assert.equal(config.storage["disk-reserve-gib"], 1.25);
  assert.equal(config.images["pull-policy"], "always");
  assert.equal(config.images.preflight, "off");
  assert.equal(config.checkout.mode, "full");
  assert.deepEqual(config.checkout.include, ["shared", "scripts"]);
  assert.equal(config.cache.history, "off");
  assert.equal(config.summary.mode, "full");
  assert.deepEqual(parseConfig(JSON.parse(JSON.stringify(config))), config);
});

test("automatic counts and scalar cache switches", () => {
  for (const value of ["auto", 0]) {
    const config = parseConfig({
      scheduler: {
        "max-parallel": value,
        workers: value,
        "challenges-per-job": value,
        "target-jobs": value,
      },
    });
    assert.deepEqual(config.scheduler, parseConfig().scheduler);
  }

  for (const value of ["auto", "off"]) {
    const { cache, images } = parseYamlConfig("cache: " + value);
    assert.deepEqual(cache, {
      archives: value,
      dependencies: value,
      history: value,
    });
    assert.equal(images["pull-policy"], value === "off" ? "always" : "missing");
  }
});

test("explicit image policy takes precedence over the cache switch", () => {
  const config = parseYamlConfig("cache: off\nimages: {pull-policy: missing}");
  assert.equal(config.images["pull-policy"], "missing");
  assert.equal(config.cache.archives, "off");

  const uncached = parseYamlConfig("cache: off\nimages: {preflight: off}");
  assert.equal(uncached.images["pull-policy"], "always");
  assert.deepEqual(parseConfig(JSON.parse(JSON.stringify(uncached))), uncached);

  const args = options([".", "--pull-policy", "missing"], {});
  const updated = overrides(uncached, args);
  assert.equal(updated.images["pull-policy"], "missing");
  assert.equal(updated.images.preflight, "off");
  assert.deepEqual(updated.cache, uncached.cache);
});

test("CLI timeout controls use explicit test and solve options", () => {
  const args = options([".", "--test-timeout", "0", "--solve-timeout", "3600"], {});
  const config = overrides(parseConfig(), args);
  assert.equal(config.runtime["test-timeout"], 0);
  assert.equal(config.runtime["solve-timeout"], 3600);
  assert.throws(() => options([".", "--timeout", "10"], {}), /--timeout/);
});

test("all validation issues include the config path and field", () => {
  const source = `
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
`;
  assert.throws(
    () => parseYamlConfig(source),
    (error: Error) => {
      for (const field of [
        "runtime.attempts",
        "runtime.solve-timeout",
        "runtime.require-solve",
        "scheduler.workers",
        "scheduler.unknown",
        "storage.disk-reserve-gib",
        "modules.basics.challenges.one.solves.solve_a.attempts",
      ]) {
        assert.ok(error.message.includes(configPath + ": " + field + ":"), error.message);
      }

      return true;
    },
  );
});

test("invalid configuration fails at the offending field", () => {
  const invalid = [
    ["[", "config.yml"],
    ["false", "config.yml"],
    ["runtime: {}\nruntime: {}", "Duplicate setting"],
    ["tests-dir: []", "tests-dir"],
    ["tests-dir: ''", "tests-dir"],
    ["tests-dir: [test, ' ']", "tests-dir"],
    ["runtime: {engine: unknown}", "runtime.engine"],
    ["manifest: {mode: compat}", "manifest"],
    ["scheduler: {mode: classic}", "scheduler.mode"],
    ["checkout: {mode: sparse}", "checkout.mode"],
    ["cache: {images: off}", "cache.images"],
    ["scheduler: {objective: auto}", "scheduler.objective"],
    ["cache: {archives: true}", "cache.archives"],
    ["runtime: {test-timeout: false}", "test-timeout"],
    ["runtime: {timeout-minutes: -1}", "timeout-minutes"],
    ["runtime: {attempts: '5'}", "attempts"],
    ["scheduler: {target-jobs: 4, challenges-per-job: 2}", "Conflicting"],
    ["storage: {disk-reserve-gib: .nan}", "disk-reserve-gib"],
    ["checkout: {include: ['']}", "include"],
    ["summary: {retention-days: 7}", "retention-days"],
    ["modules: {a: {challenges: {b: {solves: {test: {}}}}}}", "solves"],
    ["modules: {a: {challenges: {b: {tests: {solve: {}}}}}}", "tests"],
    ["modules: {a: {challenges: {b: {tests: {test: {ready-port: 0}}}}}}", "ready-port"],
    ["modules: {a: {challenges: {b: {solves: {solve: {ready-port: 65536}}}}}}", "ready-port"],
    ["modules: {a: {challenges: {b: {variants: []}}}}", "variants"],
    ["modules: {a: {challenges: {b: {variants: [not-an-overlay]}}}}", "variants"],
  ];

  for (const [source, expected] of invalid) {
    assert.throws(
      () => parseYamlConfig(source),
      (error: Error) => error.message.includes(expected),
      source,
    );
  }
});

test("reference validation reports unknown modules, challenges and scripts together", () => {
  const config = parseYamlConfig(`
modules:
  intro:
    challenges:
      first:
        solves:
          solve_a: {timeout: 300}
      second: {}
  other: {}
`);
  const keys = ["intro/first", "intro/second", "other/one"];
  validateReferences(config, keys);
  validateReferences(config, keys, { "intro/first": ["test", "private/solve_a"] });

  assert.throws(
    () => validateReferences(config, ["intro/first"], { "intro/first": ["test"] }),
    (error: Error) => {
      assert.match(error.message, /Unknown module: other/);
      assert.match(error.message, /Unknown challenge: intro\/second/);
      assert.match(error.message, /Unknown script: intro\/first\/solve_a/);
      return true;
    },
  );
});

test("all variants are selected by default and manual selection is validated", () => {
  const config = parseYamlConfig("modules: {a: {challenges: {first: {variants: [_two, _two]}}}}");
  const variants = ["_one", "_two", "_three"];
  assert.deepEqual(selectedVariants(config, "a/first", variants), ["_two"]);
  assert.deepEqual(selectedVariants(config, "a/other", variants), variants);
  assert.deepEqual(selectedVariants(config, "a/other", []), []);
  assert.throws(
    () => selectedVariants(config, "a/first", ["_one"]),
    /Unknown variant: a\/first\/_two/,
  );
});

test("workspace mode selects the upstream guest variant for the canonical challenge", () => {
  const config = parseYamlConfig("modules: {a: {challenges: {alias: {variants: workspace}}}}");
  const select = (variants: string[]) =>
    selectedVariants(config, "a/alias", variants, "sample/module/original");

  assert.deepEqual(select([]), []);
  assert.deepEqual(select(["_0", "_1"]), ["_1"]);
  assert.deepEqual(select(["_two", "_three", "_one"]), ["_three"]);
  assert.deepEqual(select(["_日本", "_a", "_\uE000", "_😀", "_é"]), ["_é"]);
  assert.deepEqual(select(Array.from({ length: 21 }, (_, index) => "_" + index)), ["_5"]);
});

test("published JSON schema exposes every config setting", () => {
  const url = new URL("../schema/config.schema.json", import.meta.url);
  const schema = JSON.parse(readFileSync(url, "utf8"));
  const input = z.toJSONSchema(configSchema, { io: "input" });
  const root = input.properties as Record<string, z.core.JSONSchema.JSONSchema>;
  assert.deepEqual(Object.keys(schema.properties).sort(), Object.keys(root).sort());

  function recordEntry(property: z.core.JSONSchema._JSONSchema) {
    assert.ok(typeof property === "object");
    const entry = property.additionalProperties;
    assert.ok(typeof entry === "object");
    return entry;
  }

  const modules = recordEntry(root.modules);
  const challenges = recordEntry(modules.properties!.challenges);
  const script = recordEntry(challenges.properties!.tests);
  const models = {
    Runtime: root.runtime,
    Scheduler: root.scheduler,
    Storage: root.storage,
    Images: root.images,
    Checkout: root.checkout,
    Summary: root.summary,
    Cache: root.cache.anyOf![0],
    Module: modules,
    Challenge: challenges,
    Script: script,
  };

  assert.deepEqual(Object.keys(schema.$defs).sort(), Object.keys(models).sort());
  for (const [name, model] of Object.entries(models)) {
    assert.deepEqual(
      Object.keys(schema.$defs[name].properties).sort(),
      Object.keys(model.properties!).sort(),
    );
    assert.equal(schema.$defs[name].additionalProperties, false);
  }
});
