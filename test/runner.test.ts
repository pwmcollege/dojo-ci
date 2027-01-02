import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { caseId } from "../src/cases.ts";
import { identifier, solveSeconds } from "../src/report/results.ts";
import { runTasks, type RunnerOptions } from "../src/runner/index.ts";
import { clearResults } from "../src/runner/outputs.ts";

import type { Result, Script, Task } from "../src/types.ts";

function script(name = "test", variant?: string, privateTest = false): Script {
  const solve = name === "solve" || name.startsWith("solve_");
  const scope = solve || privateTest ? "private" : "public";

  return {
    path: name,
    name,
    id: caseId(scope, name, variant),
    scope,
    variant,
    solve,
    attempts: 5,
    initTimeout: 30,
    timeout: 600,
    needsUnlock: false,
  };
}

function task(name: string, ...tests: Script[]): Task {
  return { key: `demo/${name}`, image: "shared", privileged: false, tests };
}

function fixture(t: TestContext, overrides: Partial<RunnerOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "dojo-runner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const output: string[] = [];
  const results: Result[] = [];
  const released: string[] = [];

  t.mock.method(console, "log", (message: string) => output.push(message));
  t.mock.method(console, "error", (message: string) => output.push(message));

  const options: RunnerOptions = {
    directory,
    dojo: directory,
    workers: 8,
    adaptive: false,
    minutes: 0,
    started: Date.now() / 1000,
    history: {},
    metadata: {},
    onResult: (row) => results.push(row),
    engine: {
      async run(_dojo, _task, script) {
        return { verdict: script.solve ? "solved" : "checked" };
      },
      discard(_dojo, key) {
        released.push(key);
      },
    },
    ...overrides,
  };

  function read(...path: string[]) {
    return readFileSync(join(directory, ...path), "utf8");
  }

  return { options, results, released, output, read };
}

test("siblings overlap and report exactly once in discovery order", async (t) => {
  const { options, results, released, read } = fixture(t);
  const job = task("one", script(), script("test_slow"), script("solve"));
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];

  options.engine.run = async (_dojo, _job, script) => {
    started.push(script.id);
    if (!script.solve) await gate.promise;
    return { verdict: script.solve ? "solved" : "checked", init: 2, script: 3 };
  };

  const running = runTasks([job], options);
  await setImmediate();

  assert.deepEqual(
    started,
    job.tests.map((item) => item.id),
  );
  assert.equal(results.length, 0);
  assert.equal(released.length, 0);
  gate.resolve();

  await running;

  assert.deepEqual(released, [job.key]);
  assert.equal(results.length, 1);
  assert.equal(results[0].verdict, "solved");
  assert.equal(solveSeconds(results[0].tests[2]), 3);
  assert.deepEqual(results[0].tests.map(identifier), started);
  assert.equal(read("status", "demo~one"), "solved\n");
  assert.equal(Number(read("time", "demo~one")), results[0].seconds);
  assert.equal(options.metadata.workers, 3);
});

test("different variants track independent outcomes and use distinct logs", async (t) => {
  const { options, results } = fixture(t);
  const job = task(
    "one",
    script("test", "_a"),
    script("test", "_a", true),
    script("solve", "_a"),
    script("solve", "_b"),
    script("test_a@_b", "_c"),
    script("test_a", "_b@_c"),
  );

  options.engine.run = async (_dojo, _job, script, log) => {
    writeFileSync(log, script.id);
    if (script.variant === "_b") return { verdict: "failed", reason: "timeout", retryable: false };
    return { verdict: script.solve ? "solved" : "checked", script: 0.5 };
  };

  await runTasks([job], options);

  const expected = job.tests.map((script) => script.id);
  const folder = join(options.directory, "logs");
  const actual = readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"));

  assert.equal(results.length, 1);
  assert.equal(results[0].verdict, "failed");
  assert.deepEqual(results[0].tests.map(identifier), expected);
  assert.deepEqual(actual.sort(), expected.sort());
});

test("script names cannot overwrite another script's logs or attempt history", async (t) => {
  const { options, read } = fixture(t);
  const scripts = [
    "test_a",
    "test_a.init",
    "test_a%2Einit",
    "test_a.failure",
    "test_a.attempt-1",
    "test_a@_v",
  ].map((name) => script(name));
  scripts.push(script("test_a", "_v"));

  const started = new Set<Script>();
  options.engine.run = async (_dojo, _job, script, log) => {
    const first = !started.has(script);
    started.add(script);

    writeFileSync(log, script.id);
    writeFileSync(log.replace(/\.log$/, ".init.log"), "init");

    return first ? { verdict: "failed", reason: "script" } : { verdict: "checked" };
  };

  await runTasks([task("one", ...scripts)], options);

  const names = readdirSync(join(options.directory, "logs"));
  const contents = names.map((name) => read("logs", name));
  const expected = scripts.flatMap((script) => [script.id, "init", script.id, "init"]);

  assert.deepEqual(contents.sort(), expected.sort());
});

test("failed initialization reports diagnostics once and preserves previous logs", async (t) => {
  const { options, results, read, output } = fixture(t);
  let attempts = 0;

  options.engine.run = async (_dojo, _job, _script, log) => {
    const first = ++attempts === 1;
    const message = first ? "startup error" : "ready";

    writeFileSync(log.replace(/\.log$/, ".init.log"), message);
    writeFileSync(log, first ? message : "passed");

    return first
      ? { verdict: "failed", reason: "init-timeout", exitCode: 124, init: 30, script: null }
      : { verdict: "checked", script: 2 };
  };

  await runTasks([task("one", script())], options);

  const [row] = results[0].tests;
  assert.equal(row.attempts, 2);
  assert.equal(row.verdict, "checked");
  assert.equal(row.details[0].script, null);
  assert.equal(row.details[1].script, 2);
  assert.equal(read("logs", "demo~one.attempt-1.log"), "startup error");
  assert.equal(read("logs", "demo~one.attempt-1.init.log"), "startup error");
  assert.equal(read("logs", "demo~one.log"), "passed");
  assert.equal(read("logs", "demo~one.init.log"), "ready");

  assert.equal(output.filter((line) => line.includes("startup error")).length, 1);
  assert.match(output.join("\n"), /initialization timeout, attempt 1, exit 124/);
  assert.match(output.join("\n"), /FLAKY +demo\/one +\(attempt 2\)/);
  assert.doesNotMatch(output.join("\n"), /ready/);
});

test("a readiness timeout has no script time and only the final solve counts", async (t) => {
  const { options, results, output } = fixture(t);
  const target = { ...script("solve"), readyPort: 80, timeout: 0, initTimeout: 0 };
  const seen: Script[] = [];

  options.engine.run = async (_dojo, _job, script) => {
    seen.push(script);
    if (seen.length === 1) {
      return { verdict: "failed", reason: "ready-timeout", init: 1, ready: 30, script: null };
    }

    return { verdict: "solved", setup: 0.2, init: 1, ready: 2, script: 7, cleanup: 0.1 };
  };

  await runTasks([task("one", target)], options);

  const [result] = results[0].tests;
  assert.deepEqual(seen, [target, target]);
  assert.equal(result.details[0].ready, 30);
  assert.equal(result.details[0].script, null);
  assert.equal(solveSeconds(result), 7);
  assert.match(output.join("\n"), /readiness timeout/);
});

test("a failing script retries independently and cannot pass from log text", async (t) => {
  const { options, results, output } = fixture(t);
  const calls: string[] = [];

  options.engine.run = async (_dojo, _job, script, log) => {
    calls.push(script.id);
    writeFileSync(log, "SOLVED demo/one");
    return script.name === "test"
      ? { verdict: "failed", reason: "script" }
      : { verdict: "checked" };
  };

  await runTasks([task("one", script(), script("test_b"))], options);

  assert.deepEqual(calls, ["public/test", "public/test_b", ...Array(4).fill("public/test")]);
  assert.equal(results[0].attempts, 5);
  assert.equal(results[0].verdict, "failed");
  assert.equal(results[0].tests[1].attempts, 1);
  assert.equal(output.filter((line) => line.includes("SOLVED demo/one")).length, 1);
  assert.doesNotMatch(output.join("\n"), /FLAKY/);
});

test("non-retryable failures run once", async (t) => {
  const { options, results, output } = fixture(t);

  options.engine.run = async () => ({
    verdict: "failed",
    reason: "init",
    exitCode: 3,
    retryable: false,
  });

  await runTasks([task("one", script())], options);

  assert.equal(results[0].attempts, 1);
  assert.match(output.join("\n"), /initialization, attempt 1, exit 3/);
  assert.doesNotMatch(output.join("\n"), /RETRY/);
});

test("engine exceptions preserve successful siblings and unrelated jobs", async (t) => {
  const { options, results, released } = fixture(t);

  options.engine.run = async (_dojo, job, script) => {
    if (job.key === "demo/one" && !script.solve) throw new Error("Unexpected transport error");
    return { verdict: script.solve ? "solved" : "checked" };
  };

  await runTasks([task("one", script(), script("solve")), task("two", script())], options);

  const [one, two] = results.sort((a, b) => a.key.localeCompare(b.key));
  assert.equal(one.verdict, "failed");
  assert.equal(one.tests[0].details[0].reason, "infrastructure");
  assert.equal(one.tests[1].verdict, "solved");
  assert.equal(two.verdict, "checked");
  assert.deepEqual(released.sort(), [one.key, two.key]);
});

test("active seconds exclude deferred queue time and include all attempts", async (t) => {
  const { options, results } = fixture(t, { workers: 1 });
  let clock = 0;
  t.mock.method(performance, "now", () => clock);

  const calls: string[] = [];
  options.engine.run = async (_dojo, job) => {
    calls.push(job.key);
    clock += job.key === "demo/a" ? 5000 : 40000;

    return calls.length === 1 ? { verdict: "failed" } : { verdict: "checked" };
  };

  await runTasks([task("a", script()), task("b", script())], options);

  assert.deepEqual(calls, ["demo/a", "demo/b", "demo/a"]);
  assert.deepEqual(
    results.map((row) => row.seconds),
    [40, 10],
  );
});

test("the checkpoint callback sees each completed result before a serial worker continues", async (t) => {
  const { options, results } = fixture(t, { workers: 1 });
  const snapshots: string[][] = [];

  options.engine.run = async () => {
    snapshots.push(results.map((row) => row.key));
    return { verdict: "checked" };
  };

  await runTasks([task("one", script()), task("two", script())], options);

  assert.deepEqual(snapshots, [[], ["demo/one"]]);
});

test("checkpoint errors stop new launches and drain active work before returning", async (t) => {
  const { options } = fixture(t, {
    workers: 2,
    onResult() {
      throw new Error("checkpoint failure");
    },
  });
  const completed: string[] = [];

  options.engine.run = async (_dojo, job) => {
    if (job.key === "demo/two") await setImmediate();
    completed.push(job.key);
    return { verdict: "checked" };
  };

  const jobs = [task("one", script()), task("two", script()), task("three", script())];
  await assert.rejects(runTasks(jobs, options), /checkpoint failure/);
  assert.deepEqual(completed, ["demo/one", "demo/two"]);
});

test("a history profile launches the longest script first", async (t) => {
  const { options } = fixture(t, {
    workers: 1,
    history: { scripts: { "demo/one/public/test_slow": 300 } },
  });
  const calls: string[] = [];

  options.engine.run = async (_dojo, _job, script) => {
    calls.push(script.id);
    return { verdict: "checked" };
  };

  await runTasks([task("one", script(), script("test_slow"))], options);

  assert.deepEqual(calls, ["public/test_slow", "public/test"]);
});

for (const [name, adaptive, minutes, expected] of [
  ["manual workers", false, 0, 3],
  ["automatic workers with a valid hint", true, 0, 1],
  ["automatic workers with no time left to throttle", true, 1, 3],
] as const) {
  test(name, async (t) => {
    const { options } = fixture(t, {
      workers: 3,
      minutes,
      adaptive,
      history: { images: { shared: { worker_hint: 1 } } },
    });

    await runTasks([task("a", script()), task("b", script()), task("c", script())], options);

    assert.equal(options.metadata.workers, expected);
    assert.equal(options.metadata.worker_hint, adaptive ? 1 : undefined);
  });
}

test("a small job does not publish a misleading worker hint", async (t) => {
  const { options } = fixture(t, { workers: 16, adaptive: true });

  await runTasks([task("a", script(), script("test_b"))], options);

  assert.equal(options.metadata.worker_hint, undefined);
  assert.equal(options.metadata.workers, 2);
});

test("no runnable tasks need no engine or result directory", async (t) => {
  const { options, results } = fixture(t);

  await runTasks([], options);

  assert.deepEqual(results, []);
  assert.deepEqual(readdirSync(options.directory), []);
});

test("invalid worker counts fail before dispatch", async (t) => {
  const { options } = fixture(t);

  for (const count of [0, -1, 1.2, Infinity, NaN]) {
    await assert.rejects(
      runTasks([task("a", script())], { ...options, workers: count }),
      /positive worker count/,
    );
  }
});

test("a throttled batch wakes up when the job budget reserves the remaining time", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const { options, results } = fixture(t, {
    workers: 2,
    minutes: 71,
    adaptive: true,
    history: { images: { shared: { worker_hint: 1 } } },
  });

  const single = { ...script(), attempts: 1, timeout: 3600 };
  const jobs = [task("one", single), task("two", single)];
  const gate = Promise.withResolvers<void>();
  const launched: string[] = [];

  options.engine.run = async (_dojo, task) => {
    launched.push(task.key);
    await gate.promise;
    return { verdict: "checked" };
  };

  const pending = runTasks(jobs, options);
  assert.deepEqual(launched, ["demo/one"]);

  clock = 30_000;
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.deepEqual(launched, ["demo/one", "demo/two"]);

  gate.resolve();
  await pending;
  assert.equal(results.length, 2);
});

test("each variant has a distinct script identity when names contain separators", async (t) => {
  const { options, results } = fixture(t);
  const scripts = [
    script("test_a@_b", "_c"),
    script("test_a", "_b@_c"),
    script("test_a%40_b", "_c"),
  ];

  await runTasks([task("one", ...scripts)], options);

  const ids = results[0].tests.map(identifier);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(
    ids,
    scripts.map((item) => item.id),
  );
});

test("a common archive stays cached until every placement using it has finished", async (t) => {
  const { options, results, released } = fixture(t, { workers: 1 });
  const first = task("source", script());
  const second = { ...task("alias", script("test_a")), contentPath: first.key };
  const snapshots: string[][] = [];

  options.engine.run = async () => {
    snapshots.push([...released]);
    return { verdict: "checked" };
  };

  await runTasks([first, second], options);

  assert.deepEqual(
    results.map((row) => row.key),
    [first.key, second.key],
  );
  assert.deepEqual(snapshots, [[], []]);
  assert.deepEqual(released, [first.key]);
});

test("a CI worker emits diagnostics and checkpoints without local status or time files", async (t) => {
  const { options, results, output } = fixture(t, { workflow: true });

  options.engine.run = async (_dojo, _task, _script, log) => {
    writeFileSync(log, "startup failed");
    return { verdict: "failed", reason: "init", retryable: false };
  };

  await runTasks([task("one", script())], options);

  assert.equal(results[0].verdict, "failed");
  assert.match(output.join("\n"), /startup failed/);
  assert.deepEqual(readdirSync(options.directory), ["logs"]);
});

test("a failure before initialization cannot report an earlier run's output", async (t) => {
  const { options, output } = fixture(t);
  const logs = join(options.directory, "logs");
  mkdirSync(logs);
  writeFileSync(join(logs, "demo~one.log"), "old script");
  writeFileSync(join(logs, "demo~one.init.log"), "old init");

  options.engine.run = async () => {
    throw new Error("cannot start");
  };

  await runTasks([task("one", script())], options);

  assert.match(output.join("\n"), /cannot start/);
  assert.doesNotMatch(output.join("\n"), /old script|old init/);
  assert.deepEqual(readdirSync(logs), []);
});

test("a reused local directory retains user files and history alongside runner output", (t) => {
  const { options, read } = fixture(t);
  const directory = options.directory;
  const plan = {
    generation: "old",
    batches: { "1": ["demo/one"] },
    scripts: { "demo/one": ["public/test"] },
    selected: ["demo/one"],
  };
  const report = { generation: "old", batch: "1", results: [{ key: "demo/one" }] };
  const history = join(directory, "results-2.json");

  writeFileSync(join(directory, "plan.json"), JSON.stringify(plan));
  writeFileSync(join(directory, "results-1.json"), JSON.stringify(report));
  writeFileSync(join(directory, "results-1.json.tmp"), JSON.stringify(report));
  writeFileSync(history, JSON.stringify({ ...report, batch: "2" }));
  writeFileSync(join(directory, "results-3.json"), "user data");
  writeFileSync(join(directory, "timings.json"), "previous timings");

  for (const folder of ["logs", "time", "status"]) {
    mkdirSync(join(directory, folder));
    writeFileSync(join(directory, folder, "notes"), "keep");
  }

  writeFileSync(join(directory, "time", "demo~one"), "1");
  writeFileSync(join(directory, "status", "demo~one"), "checked");
  for (const file of ["demo~one.log", "demo~one.public.test_a@_b.attempt-2.init.log"]) {
    writeFileSync(join(directory, "logs", file), "old");
  }
  writeFileSync(join(directory, "logs", "demo~one.notes.log"), "keep");
  writeFileSync(join(directory, "logs", "other~task.log"), "keep");

  clearResults(directory, history);

  assert.deepEqual(readdirSync(join(directory, "status")), ["notes"]);
  assert.deepEqual(readdirSync(join(directory, "time")), ["notes"]);
  assert.deepEqual(readdirSync(join(directory, "logs")).sort(), [
    "demo~one.notes.log",
    "notes",
    "other~task.log",
  ]);
  assert.equal(
    readdirSync(directory).some((name) => name.startsWith("results-1.")),
    false,
  );
  assert.equal(read("results-2.json"), JSON.stringify({ ...report, batch: "2" }));
  assert.equal(read("results-3.json"), "user data");
  assert.equal(read("timings.json"), "previous timings");
  assert.equal(read("plan.json"), JSON.stringify(plan));
});

test("a batch rerun preserves current siblings and removes obsolete checkpoints", (t) => {
  const { options } = fixture(t);
  const directory = options.directory;

  for (const batch of ["1", "2", "3"]) {
    const generation = batch === "3" ? "old" : "current";
    const report = { generation, batch, results: [{ key: "demo/" + batch }] };

    writeFileSync(join(directory, "results-" + batch + ".json"), JSON.stringify(report));
  }

  clearResults(directory, undefined, { id: "1", generation: "current", keys: ["demo/1"] });

  assert.deepEqual(readdirSync(directory), ["results-2.json"]);
});
