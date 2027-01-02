import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

import { planOutputs } from "../src/github/index.ts";
import { loadPlan } from "../src/plan-file.ts";
import { PLATFORM_REVISION } from "../src/platform/index.ts";

const repo = resolve(import.meta.dirname, "..");
const workflowText = readFileSync(join(repo, ".github/workflows/test.yml"), "utf8");
const workflow = parse(workflowText);
const jobs = workflow.jobs;

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, unknown>;
}

test("the reusable workflow exposes selection inputs and one summary", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
  assert.deepEqual(Object.keys(workflow.on.workflow_call.inputs), ["mode", "base-ref", "only"]);
  assert.deepEqual(Object.keys(jobs), ["plan", "test", "summary"]);
  assert.equal(jobs.summary.name, "Summary");
  assert.equal(
    workflow.on.workflow_call.outputs.totals.value,
    "${{ jobs.summary.outputs.totals }}",
  );
  assert.deepEqual(jobs.summary.needs, ["plan", "test"]);
  assert.equal(jobs.test.strategy["fail-fast"], false);
  assert.equal(jobs.test.strategy["max-parallel"], "${{ fromJSON(needs.plan.outputs.parallel) }}");

  const steps: Step[] = jobs.test.steps;
  const unlock = steps.find((step) => step.id === "unlock");
  const worker = steps.find((step) => step.id === "run");

  assert.equal(unlock?.if, "matrix.batch.needs_unlock");
  assert.equal(unlock?.uses, "./.dojo-ci/actions/unlock-tests");
  assert.equal(worker?.uses, "./.dojo-ci/actions/test");

  assert.equal(workflowText.match(/ALLOW_LOCKED:/g)?.length, 1);
  assert.doesNotMatch(workflowText, /allow-locked:/);

  const unlockAction = readFileSync(join(repo, "actions/unlock-tests/action.yml"), "utf8");
  assert.doesNotMatch(unlockAction, /allow-locked|ALLOW_LOCKED/);
  const testAction = readFileSync(join(repo, "actions/test/action.yml"), "utf8");
  assert.match(testAction, /--workflow/);
  assert.doesNotMatch(
    workflowText,
    /upload-artifact|download-artifact|actions\/cache|setup-python|python3|--url\b/,
  );
});

test("the pinned publisher is a sibling checkout on the planner alone", () => {
  const steps: Step[] = jobs.plan.steps;
  const upstream = steps.find((step) => step.with?.repository === "pwncollege/pwncollege");
  assert.equal(upstream?.with?.ref, PLATFORM_REVISION);
  assert.equal(upstream?.with?.path, "platform");

  const guide = readFileSync(join(repo, "docs/platform.md"), "utf8");
  assert.ok(guide.includes("git -C ../pwncollege checkout " + PLATFORM_REVISION));
  for (const [, revision] of guide.matchAll(/pwncollege\/pwncollege\/blob\/([^/]+)\//g)) {
    assert.equal(revision, PLATFORM_REVISION);
  }

  assert.ok(steps.some((step) => step.run?.includes("--platform platform")));
  for (const job of [jobs.plan, jobs.test]) {
    const checkout = job.steps.find((step: Step) => step.name === "Checkout dojo");
    assert.equal(checkout.with.path, "dojo");
    assert.equal(checkout.with.submodules, true);
  }

  assert.ok(jobs.test.steps.every((step: Step) => step.with?.path !== "platform"));
});

test("each job uses Node 26 before invoking TypeScript and does not persist npm caches", () => {
  for (const job of [jobs.plan, jobs.test, jobs.summary]) {
    assert.equal(job["runs-on"], "ubuntu-latest");
    const steps: Step[] = job.steps;
    const setup = steps.findIndex((step) => step.uses === "actions/setup-node@v7");
    const first = steps.findIndex((step) => step.run?.includes("node "));
    assert.ok(setup >= 0 && setup < first);
    assert.equal(steps[setup].with?.["node-version"], "26.x");
    assert.equal(steps[setup].with?.["check-latest"], true);
    assert.equal(steps[setup].with?.["package-manager-cache"], false);
  }
});

test("the runtime begins image preparation before installing local dependencies", () => {
  const source = readFileSync(join(repo, "actions/setup-runtime/action.yml"), "utf8");
  const steps: Step[] = parse(source).runs.steps;
  const warm = steps.findIndex((step) => step.run?.includes("images/warm.ts"));
  const install = steps.findIndex((step) => step.run?.includes("npm ci"));
  assert.ok(warm >= 0 && warm < install);
  assert.ok(
    steps.some(
      (step) => step.if === "inputs.planning == 'true'" && step.run?.includes("prepare:theme"),
    ),
  );
});

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workflow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dojo = join(root, "dojo");
  const directory = join(root, "results");
  const summary = join(root, "summary.md");
  const output = join(root, "output");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_OUTPUT: output,
  };
  delete env.DOJO_CI_PLATFORM;

  function write(name: string, data: string) {
    const file = join(dojo, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  write(
    "dojo.yml",
    "id: sample\nimage: example/shared\nmodules: [{id: one, challenges: [{id: a}]}]\n",
  );
  write("one/a/message", "hello");

  function invoke(script: string, args: string[], variables: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, [join(repo, "src", script + ".ts"), ...args], {
      env: { ...env, ...variables },
      encoding: "utf8",
      cwd: root,
    });
    assert.ifError(result.error);
    return result;
  }

  function cli(...args: string[]) {
    return invoke("cli", [dojo, "--results", directory, ...args]);
  }

  return { dojo, directory, summary, output, write, invoke, cli };
}

test("a rejected configuration preserves the previous run", (t) => {
  const { directory, write, cli } = sandbox(t);
  mkdirSync(directory);

  const path = join(directory, "results-1.json");
  const previous = JSON.stringify({ batch: "1", generation: "previous", results: [] });
  writeFileSync(path, previous);
  write(".github/dojo-ci/config.yml", "runtime:\n  attempts: -1\n");

  const run = cli();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /attempts/);
  assert.equal(readFileSync(path, "utf8"), previous);
});

test("the CLI wrapper forwards options and prints the test command", () => {
  const result = spawnSync(join(repo, "bin/test.sh"), ["--help"], { encoding: "utf8" });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: test\.sh DOJO/);
});

test("planning and aggregation failures keep the test summary heading", (t) => {
  const planCheck = jobs.summary.steps.find((step: Step) => step.name === "Check plan");
  assert.match(planCheck.run, /## Test summary/);

  const { directory, summary, invoke } = sandbox(t);
  const report = invoke("summary", [directory, "failure"]);

  assert.equal(report.status, 1);
  assert.match(readFileSync(summary, "utf8"), /^## Test summary\n\n🔴 Aggregation failed/);
});

test("an empty matrix produces a summary without Docker", (t) => {
  const { directory, summary, output, invoke, cli } = sandbox(t);
  const run = cli("--plan-only");
  assert.equal(run.status, 0, run.stderr);

  const report = invoke("summary", [directory, "skipped"]);
  assert.equal(report.status, 0, report.stderr);

  assert.match(readFileSync(summary, "utf8"), /⚪ No test/);
  const totals = readFileSync(output, "utf8").match(/^totals=(.+)$/m);
  assert.ok(totals);
  assert.equal(JSON.parse(totals[1]).untested, 1);
  for (const file of ["summary.json", "summary.tsv", "tests.tsv"]) {
    assert.equal(existsSync(join(directory, file)), false);
  }
});

test("plan transfer preserves the checked tree and records mismatch as an infrastructure error", (t) => {
  const { directory, dojo, invoke, write, cli } = sandbox(t);
  write("tests/public/one/a/test", "#!/bin/bash\nexit 0\n");

  const run = cli("--plan-only");
  assert.equal(run.status, 0, run.stderr);
  const plan = loadPlan(join(directory, "plan.json"));
  const outputs = planOutputs(plan, [
    { id: "1", name: "#001 example/shared", timeout: 30, needs_unlock: false },
  ]);
  const env = Object.fromEntries(Object.entries(outputs).map(([k, v]) => [k.toUpperCase(), v]));
  const restored = join(directory, "restored");
  const transfer = invoke("github/cli", ["transfer", restored, "1"], env);
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.deepEqual(loadPlan(join(restored, "plan.json")), plan);

  write("one/a/message", "new data");
  const execution = invoke("cli", [
    dojo,
    "--workflow",
    "--results",
    directory,
    "--batch",
    join(restored, "plan.json"),
    "1",
  ]);
  assert.equal(execution.status, 1);
  assert.match(execution.stderr, /Staged content differs/);

  const path = join(directory, "results-1.json");
  assert.equal(JSON.parse(readFileSync(path, "utf8")).results[0].verdict, "missing");
  const report = invoke("summary", [directory, "failure"]);
  assert.equal(report.status, 1);
  assert.match(report.stderr, /Staged content differs/);
});

test("the production workflow cannot silently skip the publisher", (t) => {
  const { cli, output } = sandbox(t);
  const run = cli("--plan-only", "--workflow");
  assert.equal(run.status, 1);
  assert.match(readFileSync(output, "utf8"), /error=.*--platform/);
});

test("invalid legacy tabs produce an actionable source location", (t) => {
  const { cli, write } = sandbox(t);
  write("dojo.yml", "id: sample\ninterfaces:\n  - name: SSH\nmodules: []\n");
  const run = cli("--validate");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /dojo.yml:3.*SSH/);
});

test("coverage rules fail the combined check, including an empty matrix", (t) => {
  const { cli, summary } = sandbox(t);
  const run = cli("--require-solve");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Missing private solves/);
  assert.ok(existsSync(summary));
});

test("invalid options return a single-line workflow error", (t) => {
  const { cli, output } = sandbox(t);
  const run = cli("--target-jobs", "10", "--challenges-per-job", "3", "--plan-only");
  assert.equal(run.status, 1);
  assert.match(readFileSync(output, "utf8"), /^error=.*Conflicting inputs.*\n$/);
});
