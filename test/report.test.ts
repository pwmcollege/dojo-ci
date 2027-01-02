import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { aggregate } from "../src/report/aggregate.ts";
import { Checkpoint, summarize } from "../src/report/index.ts";
import { identifier, labels, reasons, testVerdict } from "../src/report/results.ts";
import { bullets, fitSummary, table } from "../src/report/sections.ts";
import { readResults } from "../src/report/validate.ts";
import { parseConfig } from "../src/selection/config.ts";
import type { Attempt, MatrixPlan, Result, Scope, TestResult } from "../src/types.ts";

function script(
  name = "solve",
  details: Attempt[] = [{ verdict: "solved", script: 1 }],
  seconds = 10,
  scope: Scope = "private",
  variant?: string,
): TestResult {
  return {
    name,
    details,
    seconds,
    scope,
    attempts: details.length,
    verdict: details.at(-1)!.verdict,
    variant,
  };
}

function checked(name = "test") {
  return script(name, [{ verdict: "checked", script: 0.2 }], 1.5, "public");
}

function outcome(key: string, ...scripts: TestResult[]): Result {
  const tests = scripts.length ? scripts : [script()];
  return {
    key,
    verdict: testVerdict(tests),
    seconds: tests.reduce((sum, row) => sum + row.seconds, 0),
    attempts: Math.max(...tests.map((row) => row.attempts)),
    tests,
  };
}

function workspace(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "dojo-report-"));
  const path = (file: string) => join(directory, file);
  const read = (file: string) => readFileSync(path(file), "utf8");
  const write = (file: string, value: unknown) => writeFileSync(path(file), JSON.stringify(value));

  const env = { GITHUB_OUTPUT: path("output"), GITHUB_STEP_SUMMARY: path("summary.md") };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  const plan: MatrixPlan = {
    version: 4,
    generation: "generation",
    total: 0,
    config: parseConfig(),
    selected: [],
    untested: [],
    blocked: {},
    locked: [],
    issues: [],
    batches: {},
    details: {},
    scripts: {},
    images: {},
  };

  function add(...rows: Result[]) {
    const batch = String(Object.keys(plan.batches).length + 1);
    const image = "fixture:1";
    const tests: Record<string, string[]> = {};

    for (const result of rows) {
      tests[result.key] = result.tests.map(identifier);
      if (!plan.scripts[result.key]) {
        plan.selected.push(result.key);
        plan.scripts[result.key] = [];
        plan.total++;
      }
      plan.scripts[result.key].push(...tests[result.key]);
    }

    plan.batches[batch] = rows.map((row) => row.key);
    plan.details[batch] = {
      image,
      tests,
      privileged: [],
      timeout: 30,
      needs_unlock: false,
      checkout: [],
    };
    const report = {
      generation: plan.generation,
      batch,
      started: 100 + Number(batch),
      finished: 109 + Number(batch),
      complete: true,
      metadata: { image },
      results: rows,
      issues: [],
    };

    const filename = `results-${batch}.json`;
    const file = path(filename);
    const update = (fields: Record<string, unknown>) => write(filename, { ...report, ...fields });
    update({});

    return { file, report, update };
  }

  async function publish(expected = 0, status = plan.total ? "success" : "skipped") {
    const exit = await summarize(directory, status, plan);
    const text = read("summary.md");
    const summary = JSON.parse(read("summary.json"));

    assert.equal(exit, expected, summary.issues.join("\n"));
    assert.equal(text.match(/## Test summary/g)?.length, 1);
    assert.doesNotMatch(text, /·|<details open/);

    return { text, summary };
  }

  return { directory, plan, add, publish, read, path, write };
}

function section(text: string, title: string) {
  const marker = `<details><summary>${title}</summary>`;
  assert.ok(text.includes(marker), `Missing section ${title}`);
  return text.split(marker)[1].split("</details>")[0];
}

test("a checkpoint preserves every prior row and finalizes atomically", (t) => {
  const { path, read } = workspace(t);
  const file = path("partial.json");
  const writer = new Checkpoint(file, "generation", "1", 10);
  const metadata = { image: "fixture:1" };
  const rows: Result[] = [];

  writer.write([], [], metadata);
  assert.deepEqual(JSON.parse(read("partial.json")).results, []);

  let previous = "";
  for (let i = 0; i < 32; i++) {
    rows.push(outcome("module/例" + i));
    writer.write(rows, [], { ...metadata, execution_seconds: 1.5 * i });

    const raw = read("partial.json");
    assert.ok(raw.startsWith(previous));
    previous = raw.slice(0, raw.indexOf('],"finished":'));
    const data = JSON.parse(raw);
    assert.equal(data.complete, false);
    assert.equal(data.results.length, i + 1);
    assert.equal(data.metadata.execution_seconds, 1.5 * i);
  }

  mkdirSync(file + ".tmp");
  assert.throws(() => writer.write(rows, [], metadata, true));
  assert.equal(JSON.parse(read("partial.json")).results.length, rows.length);

  rmSync(file + ".tmp", { recursive: true });
  writer.write(rows, [], metadata, true);
  const complete = read("partial.json");
  assert.equal(complete.match(/\n/g)?.length, 1);
  assert.equal(JSON.parse(complete).complete, true);
  assert.deepEqual(JSON.parse(complete).results, JSON.parse(JSON.stringify(rows)));
});

test("an interrupted write recovers only newline-terminated checkpoints", (t) => {
  const { plan, add } = workspace(t);
  const rows = [outcome("m/first"), outcome("m/second"), outcome("m/third")];
  const { file } = add(...rows);
  const writer = new Checkpoint(file, plan.generation, "1", 1);

  writer.write(rows, [], { image: "fixture:1" });
  const content = readFileSync(file, "utf8");

  for (const [marker, count] of [
    ['{"key":"m/first"', 0],
    [',{"key":"m/second"', 1],
    [',{"key":"m/third"', 2],
    ['],"finished":', 3],
  ] as const) {
    const offset = content.indexOf(marker);
    assert.ok(offset >= 0);
    writeFileSync(file, content.slice(0, offset + 7));

    const record = readResults(file, plan, "1");
    assert.equal(record.complete, false);
    assert.deepEqual(record.issues, [`Incomplete job (${3 - count} missing)`]);
    assert.equal(record.results.filter((r) => r.verdict === "solved").length, count);
    assert.equal(record.results.filter((r) => r.verdict === "missing").length, 3 - count);
  }
});

test("finalize an image setup failure before the first completed case", async (t) => {
  const { add, plan, publish } = workspace(t);
  const { file } = add(outcome("m/example"));
  const writer = new Checkpoint(file, plan.generation, "1", 1);
  const metadata = { image: "fixture:1" };
  writer.write([], [], metadata);
  writer.write(
    [{ key: "m/example", verdict: "missing", tests: [], seconds: -1, attempts: 0 }],
    ["Image pull failed"],
    metadata,
    true,
  );

  const { text } = await publish(1, "failure");
  assert.match(text, /\[Job 1\] Image pull failed/);
  assert.match(text, /🟠 No result \*\*1\*\*/);
});

test("diagnostic failures preserve other jobs and distinguish setup from missing measurements", async (t) => {
  const { add, publish, write } = workspace(t);

  add(outcome("m/pass"));
  for (let i = 2; i < 5; i++) rmSync(add(outcome("m/absent" + i)).file);
  add(outcome("m/setup")).update({ setup_error: "Unlock failed" });
  writeFileSync(add(outcome("m/broken")).file, "{");
  write("collection-errors.json", {
    "2": "Result collection timed out",
    "3": "Result collection timed out",
  });

  const { text, summary } = await publish(1, "failure");
  assert.equal(summary.totals.missing, 5);
  assert.equal(summary.totals.passed, 1);
  assert.match(text, /\[Jobs 2, 3\] Result collection timed out/);
  assert.match(text, /\[Job 4\] No results/);
  assert.match(text, /\[Job 5\] Unlock failed/);
});

test("a partial diagnostics file does not erase surviving measurements", async (t) => {
  const { add, publish, path } = workspace(t);
  add(outcome("m/one"));
  rmSync(add(outcome("m/two")).file);
  writeFileSync(path("collection-errors.json"), "{");
  const { text } = await publish(1, "failure");
  assert.match(text, /Collection diagnostics unavailable/);
  assert.match(text, /\[Job 2\] No results/);
  assert.match(text, /🟢 Solved \*\*1\*\*/);
});

test("failed matrix status after successful checkpoints still fails the check", async (t) => {
  const { add, publish } = workspace(t);
  add(outcome("m/one"));
  const { summary } = await publish(1, "failure");
  assert.deepEqual(summary.issues, ["Unexpected matrix status 'failure'"]);
});

test("an incomplete worker preserves finished challenges", async (t) => {
  const { add, publish } = workspace(t);
  const good = outcome("m/one");
  add(good, outcome("m/two"), outcome("m/three")).update({ complete: false, results: [good] });
  const { summary } = await publish(1, "failure");
  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.totals.missing, 2);
  assert.deepEqual(summary.issues, ["[Job 1] Incomplete job (2 missing)"]);
});

const sample = outcome("demo/a");
const validTest = sample.tests[0];

function changeTest(fields: Record<string, unknown>) {
  return { results: [{ ...sample, tests: [{ ...validTest, ...fields }] }] };
}

function changeAttempt(fields: Record<string, unknown>) {
  return changeTest({ details: [{ ...validTest.details[0], ...fields }] });
}

const invalid: [string, Record<string, unknown>, RegExp][] = [
  ["stale generation", { generation: "old" }, /Wrong plan generation/],
  ["another batch", { batch: "2" }, /Wrong plan generation/],
  ["invalid clock", { finished: 50 }, /Invalid job times/],
  ["invalid completion", { complete: 1 }, /Invalid checkpoint/],
  ["invalid errors", { issues: [42] }, /Invalid job issues/],
  ["wrong image", { metadata: { image: "other" } }, /Image differs/],
  ["wrong image ID", { metadata: { image: "fixture:1", image_id: 7 } }, /Invalid image ID/],
  ["empty complete report", { results: [] }, /Result keys differ/],
  ["duplicate partial row", { complete: false, results: [sample, sample] }, /Result keys differ/],
  ["different challenge", { results: [outcome("other/b")] }, /Result keys differ/],
  ["untested assignment", { results: [{ ...sample, verdict: "untested" }] }, /Invalid verdict/],
  ["no test details", { results: [{ ...sample, tests: [] }] }, /Missing test details/],
  ["negative duration", { results: [{ ...sample, seconds: -1 }] }, /Inconsistent test results/],
  [
    "failed script in passing result",
    changeTest({ verdict: "failed", details: [] }),
    /Inconsistent test results/,
  ],
  ["wrong case", changeTest({ name: "solve_missing" }), /Test names differ/],
  ["wrong variant", changeTest({ variant: "_extra" }), /Test names differ/],
  ["wrong scope", changeTest({ scope: "global" }), /Invalid test scope/],
  ["invalid attempts", changeTest({ attempts: 0 }), /Invalid test metrics/],
  ["invalid timing", changeTest({ seconds: false }), /Invalid test metrics/],
  ["inconsistent retries", changeTest({ attempts: 2 }), /Inconsistent attempt history/],
  [
    "retry after success",
    changeTest({ attempts: 2, details: [{ verdict: "solved" }, { verdict: "solved" }] }),
    /Inconsistent attempt history/,
  ],
  ["wrong final attempt", changeAttempt({ verdict: "failed" }), /Inconsistent attempt history/],
  ["unknown outcome", changeAttempt({ verdict: "other" }), /Invalid attempt verdict/],
  [
    "failure cause with success",
    changeAttempt({ reason: "script" }),
    /Invalid attempt failure reason/,
  ],
  [
    "invalid cause",
    changeAttempt({ verdict: "failed", reason: null }),
    /Invalid attempt failure reason/,
  ],
  [
    "unknown cause",
    changeAttempt({ verdict: "failed", reason: "unexpected" }),
    /Invalid attempt failure reason/,
  ],
  ["invalid startup", changeAttempt({ init: -0.1 }), /Invalid attempt duration/],
  ["invalid readiness", changeAttempt({ ready: "0" }), /Invalid attempt duration/],
  ["invalid cleanup", changeAttempt({ cleanup: false }), /Invalid attempt duration/],
];

for (const key of [
  "startup_seconds",
  "worker_hint",
  "disk_bytes",
  "peak_bytes",
  "setup_seconds",
  "workers",
]) {
  invalid.push([key, { metadata: { image: "fixture:1", [key]: -1 } }, /Invalid job measurement/]);
}

for (const [name, fields, pattern] of invalid) {
  test(`isolate a malformed batch with ${name}`, (t) => {
    const { add, plan, directory } = workspace(t);
    add(sample).update(fields);
    add(outcome("demo/b", checked()));
    const data = aggregate(directory, "success", plan);
    assert.equal(data.totals.passed, 1);
    assert.equal(data.totals.missing, 1);
    assert.match(data.issues[0], pattern);
  });
}

test("one summary combines batch statuses and preserves the dojo denominator", async (t) => {
  const { add, path, plan, publish, read } = workspace(t);
  writeFileSync(path("output"), "existing=true\n");

  add(outcome("m/d", checked()));
  add(
    outcome(
      "m/b",
      script(
        "solve",
        [{ verdict: "failed" }, { verdict: "solved", init: 1.2, script: 0.753 }],
        2.5,
      ),
    ),
  );
  rmSync(add(outcome("m/a")).file);
  add(outcome("m/c", script("test", [{ verdict: "failed", reason: "script" }], 3)));

  plan.selected.push("m/e");
  plan.untested.push("m/e");
  plan.locked.push("m/e/private/solve");
  plan.total = 8;

  const { text, summary } = await publish(1, "failure");

  assert.deepEqual(summary.totals, {
    selected: 5,
    tested: 3,
    passed: 2,
    failed: 1,
    untested: 1,
    missing: 1,
    flaky: 1,
    images: 1,
    jobs: 4,
  });
  assert.equal(summary.elapsed_seconds, 12);
  assert.equal(summary.challenge_seconds, 7);
  assert.equal(summary.solve_seconds, 0.753);
  assert.equal(summary.results[0].key, "m/a");
  assert.equal(read("output"), "existing=true\ntotals=" + JSON.stringify(summary.totals) + "\n");
  assert.match(read("tests.tsv"), /m\/b\tsolve\tsolved\t2\t2.5\tprivate\t1.2\t0.753/);
  assert.match(read("summary.tsv"), /m\ta\tmissing\t-1/);

  for (const label of Object.values(labels)) assert.ok(text.includes(label + " **1**"));
  assert.match(text, /Tested \*\*3\/8\*\*/);
  assert.match(text, /Locked private tests \(1\)/);
  assert.match(text, /Flaky tests \*\*1\*\*/);
  assert.match(text, /Challenge time \*\*7s\*\*/);
  assert.match(text, /Elapsed \*\*12s\*\*/);
});

test("successful private solutions alone contribute to solve timing", async (t) => {
  const { add, publish } = workspace(t);
  const slow = script(
    "solve_a",
    [
      { verdict: "failed", setup: 0.3, init: 1.4, script: 30.5, cleanup: 0.1, reason: "timeout" },
      { verdict: "solved", setup: 0.4, init: 1.5, ready: 1.9, script: 0.006, cleanup: 0.2 },
    ],
    36,
  );

  const check = script("test", [{ verdict: "checked", script: 0.202 }]);
  const failed = script("solve", [{ verdict: "failed", script: 13 }]);
  const single = script("solve_named", [{ verdict: "solved", script: 0.125 }]);
  const second = script("solve_b", [{ verdict: "solved", script: 2.125 }]);

  add(outcome("m/one", checked(), check, slow, second));
  add(outcome("m/two", single));
  add(outcome("m/three", failed));
  add(outcome("checks/only", checked(), check));
  const { text, summary } = await publish(1, "failure");

  const modules = section(text, "Solve time by module");
  assert.doesNotMatch(modules, /checks/);
  assert.match(modules, /2 \/ 3 \| 2\.256s/);
  assert.equal(summary.solve_seconds, 2.256);

  const solutions = section(text, "Solve time by challenge");
  assert.ok(solutions.includes('<td rowspan="2"><code>m/one</code></td>'));
  assert.ok(solutions.includes('<td colspan="2"><code>m/two</code></td>'));
  assert.doesNotMatch(solutions, /solve_named|test|0\.202s|30\.500s|13\.000s|1\.500s|1\.900s/);
  assert.ok(solutions.includes("<td>🔴 Failed</td><td>—</td>"));

  const attempts = section(text, "Attempt details");
  assert.match(attempts, /30\.500s/);
  assert.match(attempts, /1\.900s/);
  assert.match(attempts, /13\.000s/);
  assert.doesNotMatch(attempts, /solve_b|solve_named/);

  const tests = section(text, "Tests (8)");
  assert.ok(tests.includes('<td rowspan="4"><code>m/one</code></td>'));
  assert.match(tests, /<th>Init<\/th><th>Ready<\/th><th>Script<\/th>/);
  assert.ok(tests.indexOf("Public") < tests.indexOf("Private"));
});

test("failed checks preserve successful solve measurements", async (t) => {
  const { add, publish } = workspace(t);
  add(
    outcome("m/one", script("test", [{ verdict: "failed", init: 0.65, reason: "init" }]), script()),
  );

  const { text, summary } = await publish(1, "failure");
  assert.equal(summary.solve_seconds, 1);
  assert.equal(summary.totals.failed, 1);
  assert.match(section(text, "Solve time by module"), /1 \/ 1/);
  assert.ok(section(text, "Tests (2)").includes("<td>0.650s</td><td>—</td>"));
});

test("variant names containing @ and % survive missing sibling jobs", async (t) => {
  const { add, plan, publish } = workspace(t);
  const key = "m/one";
  const name = "solve_@example%";
  const first = script(name, [{ verdict: "solved", script: 1.2 }], 3, "private", "_v@1");
  const second = script(name, [{ verdict: "solved", script: 0.3 }], 1, "private", "_v%40");

  plan.variants = { [key]: ["_v@1", "_v%40"] };
  add(outcome(key, first));
  rmSync(add(outcome(key, second)).file);

  const { text, summary } = await publish(1, "failure");
  assert.equal(summary.totals.missing, 1);
  assert.equal(summary.results[0].tests.length, 1);
  assert.equal(summary.solve_seconds, 1.2);
  assert.match(section(text, "Solve time by module"), /0 \/ 1/);

  const solves = section(text, "Solve time by challenge");
  assert.ok(solves.includes('<td rowspan="2"><code>m/one</code></td>'));
  assert.match(solves, /<th>Variant<\/th>/);
  assert.doesNotMatch(solves, /Solution/);
  assert.match(solves, /_v@1/);
  assert.match(solves, /_v%40/);
  assert.match(solves, /🟠 No result/);
  assert.ok(
    section(text, "Tests (2)").includes('<td rowspan="2"><code>solve_@example%</code></td>'),
  );
});

test("merge variants across split batches in plan order", async (t) => {
  const { add, plan, publish } = workspace(t);
  const key = "m/one";
  const first = script("solve_alt", [{ verdict: "solved", script: 2 }], 5, "private", "_red");
  const second = script("solve_alt", [{ verdict: "solved", script: 3 }], 9, "private", "_blue");
  const third = script("solve_named", [{ verdict: "solved", script: 0 }], 2, "private", "_red");

  add(outcome(key, first, third));
  add(outcome(key, second));
  plan.scripts[key] = [first, second, third].map(identifier);
  plan.variants = { [key]: ["_red", "_blue"] };

  const { text, summary } = await publish();
  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.results[0].seconds, 16);
  assert.equal(summary.solve_seconds, 5);
  assert.deepEqual(summary.results[0].tests.map(identifier), plan.scripts[key]);
  const solves = section(text, "Solve time by challenge");
  assert.ok(solves.includes('<td rowspan="2"><code>solve_alt</code></td>'));
  assert.ok(solves.includes("<td>0.000s</td>"));
});

test("a successful retry retains the cause and timing of each failure", async (t) => {
  const { add, publish } = workspace(t);
  const attempts: Attempt[] = Object.keys(reasons).map((key) => ({
    verdict: "failed",
    reason: key as keyof typeof reasons,
    setup: 1,
  }));
  attempts.push({ verdict: "solved", script: 0.5 });

  add(outcome("m/one", script("solve", attempts)));

  const { text, summary } = await publish();
  assert.equal(summary.solve_seconds, 0.5);
  assert.equal(summary.totals.flaky, 1);

  const details = section(text, "Attempt details");
  for (const label of Object.values(reasons))
    assert.ok(details.includes("🔴 Failed (" + label + ")"));
  assert.doesNotMatch(section(text, "Solve time by challenge"), /Failed/);
});

test("private tests, public checks and missing stage times remain distinct", async (t) => {
  const { add, publish } = workspace(t);
  const privateCheck = script("test", [{ verdict: "checked", script: 0 }]);
  const hidden = checked("test_A&B<1>");
  add(outcome("m/task", privateCheck, hidden, checked()));

  const { text, summary } = await publish();
  assert.doesNotMatch(text, /Solve time by|Attempt details/);
  assert.equal(summary.solve_seconds, null);
  const tests = section(text, "Tests (3)");
  assert.ok(tests.includes('<td rowspan="2">Public</td>'));
  assert.equal(tests.match(/<code>test<\/code>/g)?.length, 2);
  assert.ok(tests.includes("test_A&amp;B&lt;1&gt;"));
  assert.ok(tests.includes("<td>—</td><td>0.000s</td>"));
});

test("legacy measurements without stage timings do not report wall time as solve time", async (t) => {
  const { add, publish } = workspace(t);
  const legacy = { name: "solve", verdict: "solved", seconds: 54.2, attempts: 1 };
  add(sample).update({ results: [{ ...sample, tests: [legacy] }] });
  const { text, summary } = await publish();
  assert.equal(summary.solve_seconds, null);
  assert.match(section(text, "Solve time by module"), /1 \/ 1 \| —/);
  assert.match(section(text, "Tests (1)"), /54\.200s/);
});

test("sum before rounding and apply millisecond half-even rounding", async (t) => {
  const { add, publish } = workspace(t);

  const quick = script("solve", [{ verdict: "solved", init: 0.2085, script: 0.00045 }]);
  for (let i = 0; i < 4; i++) add(outcome("m/" + i, quick));
  const { text, summary } = await publish();
  assert.match(section(text, "Solve time by module"), /0\.002s/);
  assert.match(section(text, "Tests (4)"), /0\.208s/);
  assert.equal(summary.solve_seconds, 0.0018);
});

test("full summary includes attempts, image ID mismatch and peak disk measurements", async (t) => {
  const { add, plan, publish } = workspace(t);
  plan.config.summary.mode = "full";

  add(outcome("m/one")).update({
    metadata: {
      image: "fixture:1",
      image_id: "first",
      workers: 16,
      challenges: 1,
      disk_bytes: 8 * 1024 ** 3,
      peak_bytes: 9 * 1024 ** 3,
      pull_seconds: 18.125,
      setup_seconds: 1,
      execution_seconds: 60.002,
    },
  });
  add(outcome("m/two")).update({
    metadata: { image: "fixture:1", image_id: "second", disk_bytes: 4 * 1024 ** 3 },
  });
  const { text, summary } = await publish();
  assert.equal(summary.warnings.length, 1);
  assert.match(text, /Image IDs differ for fixture:1/);
  assert.match(section(text, "Attempt details"), /private\/solve/);

  const jobs = section(text, "Runner statistics");
  assert.ok(jobs.includes("<td>#001</td><td>1</td><td>16</td>"));
  assert.ok(jobs.includes("1m 00.002s"));
  assert.ok(jobs.includes("9.00 GiB"));
  assert.ok(jobs.includes("4.00 GiB"));
  assert.ok(!jobs.includes("8.00 GiB"));
});

test("compact summary preserves job errors, failures and module times", async (t) => {
  const { add, plan, publish } = workspace(t);
  plan.config.summary.mode = "compact";
  plan.issues.push("[Job 3] Setup failed");
  add(outcome("m/error", script("test_failed", [{ verdict: "failed" }])));
  add(outcome("m/one"));

  const { text } = await publish(1, "failure");
  assert.ok(text.includes("[Job 3] Setup failed"));
  assert.ok(text.includes("**Failed**\n\n- `m/error`"));
  assert.equal(text.match(/<details>/g)?.length, 1);
  assert.ok(text.includes("Solve time by module"));
  assert.doesNotMatch(text, /Solve time by challenge|test_failed/);
});

test("empty selection still reports package metadata and unresolved imports", async (t) => {
  const { plan, publish, read, path } = workspace(t);
  plan.build = {
    revision: "abc",
    metadata: "hash",
    bytes: 1007616,
    compressed: 271508,
    paths: 97,
    images: 1,
    imports: ["examples/manual"],
  };
  plan.config.cache.history = "off";

  const { text, summary } = await publish();
  assert.ok(text.includes("No affected challenges"));
  assert.match(text, /Package passed.+97 paths.+1 image.+265 KiB compressed/);
  assert.match(section(text, "Unresolved imports (1)"), /examples\/manual/);
  assert.deepEqual(summary.build, plan.build);
  assert.equal(read("summary.tsv"), "");
  assert.equal(read("tests.tsv"), "");
  assert.ok(!existsSync(path("timings.json")));
});

test("an untested selection can carry a coverage error with zero jobs", async (t) => {
  const { plan, publish } = workspace(t);
  plan.selected = plan.untested = ["m/empty"];
  plan.total = 1;
  plan.issues.push("Missing private solves");

  const { text, summary } = await publish(1, "skipped");
  assert.equal(summary.totals.jobs, 0);
  assert.doesNotMatch(text, /No affected challenges|Solve time by/);
  assert.ok(section(text, "Coverage (1)").includes("⚪ No test"));
});

test("a blocked selection fails when no jobs can run", async (t) => {
  const { plan, publish } = workspace(t);
  plan.selected = ["m/empty"];
  plan.blocked = { "m/empty": "fixture:1" };
  plan.total = 1;
  const { summary } = await publish(1, "skipped");
  assert.equal(summary.totals.missing, 1);
});

test("non-GitHub use writes local files", async (t) => {
  const { add, plan, directory, read, path } = workspace(t);
  delete process.env.GITHUB_OUTPUT;
  delete process.env.GITHUB_STEP_SUMMARY;
  add(outcome("m/one"));

  assert.equal(await summarize(directory, "success", plan), 0);
  assert.equal(JSON.parse(read("summary.json")).totals.passed, 1);
  assert.ok(!existsSync(path("summary.md")));
  assert.ok(!existsSync(path("output")));
});

test("GitHub writes one summary, workflow totals and successful-run timing history", async (t) => {
  const { add, directory, plan, read, path } = workspace(t);
  add(sample);

  assert.equal(await summarize(directory, "success", plan, "github"), 0);
  assert.equal(read("summary.md").match(/## Test summary/g)?.length, 1);
  assert.equal(JSON.parse(read("output").slice("totals=".length)).passed, 1);
  assert.ok(existsSync(path("timings.json")));

  for (const name of ["summary.json", "summary.tsv", "tests.tsv"]) {
    assert.ok(!existsSync(path(name)));
  }
});

test("failed GitHub runs still publish diagnostics without recording history", async (t) => {
  const { add, directory, plan, read, path } = workspace(t);
  rmSync(add(sample).file);

  assert.equal(await summarize(directory, "failure", plan, "github"), 1);
  assert.match(read("summary.md"), /No results/);
  assert.equal(JSON.parse(read("output").slice("totals=".length)).missing, 1);
  assert.ok(!existsSync(path("timings.json")));
  assert.ok(!existsSync(path("summary.json")));
});

test("GitHub respects disabled timing history", async (t) => {
  const { add, directory, plan, path } = workspace(t);
  add(sample);
  plan.config.cache.history = "off";

  assert.equal(await summarize(directory, "success", plan, "github"), 0);
  assert.ok(!existsSync(path("timings.json")));
});

test("summaries over 1 MiB retain complete merged rows and all underlying data", async (t) => {
  const { add, plan, publish, path, read } = workspace(t);
  const cases = [checked(), script("test", [{ verdict: "checked", script: 2.34 }])];
  const rows = Array.from({ length: 1200 }, (_, i) =>
    outcome("m/" + i + "-" + "例".repeat(250), ...cases),
  );
  add(...rows);
  plan.issues.push("[Job 2] Setup failed");

  const { text, summary } = await publish(1, "failure");
  assert.ok(statSync(path("summary.md")).size <= 1024 ** 2);
  assert.ok(text.includes("[Job 2] Setup failed"));
  assert.ok(text.includes("Tested **1200/1200**"));
  assert.equal(text.match(/<details>/g)?.length, text.match(/<\/details>/g)?.length);

  const body = section(text, "Tests (2400)").split("<tbody>")[1];
  const displayed = body.match(/<tr>/g)?.length ?? 0;

  assert.ok(displayed > 0 && displayed < 2400);
  assert.equal(displayed, 2 * (body.match(/rowspan="2"/g)?.length ?? 0));
  assert.ok(text.includes(`**Omitted rows** ${2400 - displayed} tests`));
  assert.equal(summary.results.length, 1200);
  assert.equal(read("tests.tsv").trim().split("\n").length, 2400);
});

test("summary truncation skips oversized rows while retaining later diagnostics", () => {
  const errors = bullets("errors", "Job errors", ["large".repeat(500), "[Job 1] Report failed"]);
  const groups = Array.from({ length: 100 }, () => ["<tr><td>🟢 Solved</td></tr>"]);
  const results = table("solutions", "Solve time by challenge", ["Result"], groups);
  const text = fitSummary("## Test summary", [errors, results], 1024);

  assert.ok(Buffer.byteLength(text + "\n") <= 1024);
  assert.ok(text.includes("[Job 1] Report failed"));
  assert.doesNotMatch(text, /large/);
  assert.ok(text.includes("1 error"));
  const displayed = text.match(/🟢 Solved/g)?.length ?? 0;
  assert.ok(text.includes(`${100 - displayed} solutions`));
});

test("a worker's runnable digest must agree with the planned child", async (t) => {
  const { add, plan, publish } = workspace(t);
  plan.images["fixture:1"] = { digest: "amd64-a", index_digest: "index" };
  add(outcome("m/good")).update({ metadata: { image: "fixture:1", digest: "amd64-a" } });
  add(outcome("m/other")).update({ metadata: { image: "fixture:1", digest: "amd64-b" } });
  const { text, summary } = await publish(1);

  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.totals.missing, 1);
  assert.match(text, /Image digest differs from plan/);
});

test("a variant suffix in a plain script name cannot replace the planned variant", async (t) => {
  const { add, plan, publish } = workspace(t);
  const key = "demo/task";
  plan.variants = { [key]: ["_red"] };
  const testCase = { ...checked(), variant: "_red" };

  add(outcome(key, testCase)).update({ results: [outcome(key, checked("test@_red"))] });
  const { summary } = await publish(1);
  assert.equal(summary.totals.missing, 1);
  assert.match(summary.issues[0], /Variant differs from plan/);
});

test("blocked image references count once and unresolved imports are separate", async (t) => {
  const { plan, publish } = workspace(t);

  plan.blocked = { "m/one": "other/module/task", "m/two": "fixture:1", "m/three": "fixture:1" };
  plan.selected = Object.keys(plan.blocked);
  plan.total = plan.selected.length;
  plan.images["fixture:1"] = { error: "Unsupported platform" };

  const { summary } = await publish(1, "skipped");
  assert.equal(summary.totals.images, 1);
  assert.equal(summary.totals.missing, 3);
});
