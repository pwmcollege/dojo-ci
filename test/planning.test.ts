import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { assignedTasks } from "../src/assignments.ts";
import { caseId, parseCaseId } from "../src/cases.ts";
import { options, overrides } from "../src/options.ts";
import { validatePlan } from "../src/plan-file.ts";
import { planJobs } from "../src/planner.ts";
import { inventory } from "../src/scope.ts";
import { loadConfig } from "../src/selection/index.ts";
import type { History, ImageInfo } from "../src/types.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "v2-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dojo = join(root, "dojo");
  const results = join(root, "results");
  mkdirSync(results);

  function write(path: string, text: string | Buffer) {
    const file = join(dojo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  write(
    "dojo.yml",
    [
      "id: sample",
      "type: public",
      "image: example/shared",
      "modules:",
      "  - id: first",
      "    challenges: [{id: alpha}, {id: beta}]",
      "  - id: second",
      "    resources: [{type: challenge, id: gamma}]",
    ].join("\n"),
  );

  write("first/alpha/common", "data");
  write("first/alpha/_a/file", "A");
  write("first/alpha/_b/file", "B");
  write("tests/public/first/alpha/test", "first");
  write(".github/tests/private/first/alpha/solve_1", "second");
  write("tests/private/first/alpha/solve_2", "third");
  write("tests/public/first/beta/test", "image only");
  write("second/gamma/content", "gamma");

  const git = (...args: string[]) => execFileSync("git", args, { cwd: dojo, encoding: "utf8" });

  function commit(message: string) {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      message,
    );

    return git("rev-parse", "HEAD").trim();
  }

  git("init", "-q");
  const base = commit("Fixture");

  async function generate(
    flags: string[] = [],
    previous: Pick<History, "profile" | "fingerprints"> = {},
    info: ImageInfo = {},
  ) {
    const args = options([dojo, "--results", results, "--plan-only", ...flags], {});
    const config = overrides(loadConfig(dojo), args);
    const { entries } = await inventory(args, config);
    return planJobs(
      args,
      config,
      entries,
      { profile: previous.profile, fingerprints: previous.fingerprints },
      { "example/shared": info },
    );
  }

  return { dojo, generate, write, base, commit };
}

test("one image supports several modules and an image-only challenge", async (t) => {
  const { generate, dojo } = fixture(t);
  const { plan, matrix } = await generate(["--target-jobs", "1"]);
  assert.equal(matrix.length, 1);
  assert.equal(plan.total, 3);
  assert.equal(plan.scripts["first/alpha"].length, 6);
  assert.deepEqual(plan.untested, ["second/gamma"]);
  assert.equal(plan.details["1"].content?.["first/beta"], null);
  assert.equal(assignedTasks(dojo, plan, "1").length, 2);
});

test("the worker verifies a variant against the assigned package tree", async (t) => {
  const { generate, dojo, write } = fixture(t);
  const { plan } = await generate(["--only", "first/alpha", "--target-jobs", "1"]);
  assert.equal(assignedTasks(dojo, plan, "1")[0].tests.length, 6);
  write("first/alpha/_b/file", "a different tree");
  assert.throws(() => assignedTasks(dojo, plan, "1"), /Staged content/);
});

test("shared files and test scripts are checked again on each assignment", async (t) => {
  const { generate, dojo, write } = fixture(t);
  const { plan } = await generate(["--only", "first/alpha", "--target-jobs", "1"]);

  assert.equal(assignedTasks(dojo, plan, "1")[0].tests.length, 6);
  write("first/alpha/common", "edited after planning");
  assert.throws(() => assignedTasks(dojo, plan, "1"), /Staged content/);

  write("first/alpha/common", "data");
  write("tests/public/first/alpha/test", "edited under the same name");
  assert.throws(() => assignedTasks(dojo, plan, "1"), /Staged content/);
});

test("a removed or still encrypted script cannot report a passing batch", async (t) => {
  const { generate, write, dojo } = fixture(t);
  const file = "tests/private/first/alpha/solve_2";
  const { plan } = await generate(["--only", "first/alpha", "--target-jobs", "1"]);
  write(file, Buffer.from("\0GITCRYPTdummy"));
  assert.throws(() => assignedTasks(dojo, plan, "1"), /encrypted/);
  rmSync(join(dojo, file));
  assert.throws(() => assignedTasks(dojo, plan, "1"), /Missing script/);
});

test("variant changes rerun only affected cases, shared changes rerun both", async (t) => {
  const { generate, write } = fixture(t);
  const { plan } = await generate();
  const baseline = { profile: plan.profile, fingerprints: plan.fingerprints };
  write("README.md", "description");
  assert.deepEqual((await generate(["--since", "HEAD"], baseline)).plan.selected, []);

  write("first/alpha/_a/file", "changed");
  const changed = await generate(["--since", "HEAD"], baseline);
  assert.deepEqual(changed.plan.selected, ["first/alpha"]);
  assert.deepEqual(changed.plan.variants?.["first/alpha"], ["_a"]);
  assert.equal(changed.plan.scripts["first/alpha"].length, 3);
  write("first/alpha/common", "changed");
  const shared = await generate(["--since", "HEAD"], baseline);
  assert.equal(shared.plan.scripts["first/alpha"].length, 6);
});

test("a temporary test between successful pushes leaves no work behind", async (t) => {
  const { base, commit, dojo, generate, write } = fixture(t);
  const { plan } = await generate();
  const path = ".github/tests/public/first/alpha/test_temporary";

  write(path, "temporary");
  commit("Add a test");
  const intermediate = await generate(["--since", base], plan);
  assert.deepEqual(intermediate.plan.selected, ["first/alpha"]);

  rmSync(join(dojo, path));
  commit("Remove the temporary test");

  for (const previous of [plan, {}]) {
    const current = await generate(["--since", base], previous);
    assert.deepEqual(current.plan.selected, []);
    assert.deepEqual(current.matrix, []);
  }

  write("tests/public/first/beta/test", "still changed");
  commit("Change another challenge");
  const current = await generate(["--since", base], plan);
  assert.deepEqual(current.plan.selected, ["first/beta"]);
});

test("deleting a script skips unchanged siblings and records the new inventory", async (t) => {
  const { base, commit, dojo, generate, write } = fixture(t);
  const { plan } = await generate();
  const path = ".github/tests/private/first/alpha/solve_1";

  rmSync(join(dojo, path));
  const deleted = commit("Remove one of two scripts");
  const current = await generate(["--since", base], plan);
  assert.deepEqual(current.plan.selected, []);
  assert.deepEqual(current.matrix, []);

  write(path, "second");
  commit("Restore the script");
  const restored = await generate(["--since", deleted], current.plan);
  assert.deepEqual(restored.plan.selected, ["first/alpha"]);
  assert.ok(restored.plan.scripts["first/alpha"].includes("private/solve_1@_a"));
});

test("a deletion cannot hide a changed script or widen a variant change", async (t) => {
  const { dojo, generate, write } = fixture(t);
  const { plan } = await generate();

  rmSync(join(dojo, "tests/public/first/alpha/test"));
  write("first/alpha/_a/file", "updated");

  const variant = await generate(["--since", "HEAD"], plan);
  assert.deepEqual(variant.plan.variants?.["first/alpha"], ["_a"]);
  assert.deepEqual(variant.plan.scripts["first/alpha"], [
    "private/solve_1@_a",
    "private/solve_2@_a",
  ]);

  write("tests/private/first/alpha/solve_2", "updated");
  const changed = await generate(["--since", "HEAD"], plan);
  assert.deepEqual(changed.plan.variants?.["first/alpha"], ["_a", "_b"]);
  assert.equal(changed.plan.scripts["first/alpha"].length, 4);
});

test("removing the last required solve still reports the missing coverage", async (t) => {
  const { dojo, generate } = fixture(t);
  const { plan } = await generate(["--require-solve"]);

  rmSync(join(dojo, ".github/tests/private/first/alpha/solve_1"));
  rmSync(join(dojo, "tests/private/first/alpha/solve_2"));

  const changed = await generate(["--since", "HEAD", "--require-solve"], plan);
  assert.deepEqual(changed.plan.issues, ["Missing private solves: first/alpha"]);
});

test("deleting the last test marks the challenge untested", async (t) => {
  const { generate, dojo } = fixture(t);
  const { plan } = await generate();
  rmSync(join(dojo, "tests/public/first/beta/test"));
  const changed = await generate(["--since", "HEAD"], plan);
  assert.deepEqual(changed.plan.selected, ["first/beta"]);
  assert.deepEqual(changed.plan.untested, ["first/beta"]);
  assert.equal(changed.matrix.length, 0);
});

test("registry drift selects consumers only if the runtime image changes", async (t) => {
  const { generate } = fixture(t);
  const { plan } = await generate([], {}, { index_digest: "old", digest: "amd64" });
  const unchanged = await generate(["--since", "HEAD"], plan, {
    index_digest: "new",
    digest: "amd64",
  });
  assert.deepEqual(unchanged.plan.selected, []);
  const changed = await generate(["--since", "HEAD"], plan, {
    index_digest: "new",
    digest: "changed",
  });
  assert.deepEqual(changed.plan.selected, plan.selected);
});

test("an incompatible profile invalidates the automatic push baseline", async (t) => {
  const { generate } = fixture(t);
  const { plan } = await generate();
  const previous = { ...plan, profile: "previous" };
  const auto = await generate(["--since", "HEAD"], previous);
  assert.deepEqual(auto.plan.selected, plan.selected);
});

test("disabling history omits the snapshot and keeps explicit Git selection", async (t) => {
  const { generate, write } = fixture(t);
  write(".github/dojo-ci/config.yml", "cache: {history: off}");
  write("tests/public/first/beta/test", "updated");

  const { plan } = await generate(["--since", "HEAD"]);
  assert.equal(plan.profile, undefined);
  assert.equal(plan.fingerprints, undefined);
  assert.deepEqual(plan.selected, ["first/beta"]);
});

test("only and inherited settings preserve zero, named variants and a passive port", async (t) => {
  const { generate, write, dojo } = fixture(t);
  write(
    ".github/dojo-ci/config.yml",
    [
      "runtime: {test-timeout: 3600}",
      "modules:",
      "  first:",
      "    challenges:",
      "      alpha:",
      "        variants: [_b]",
      "        tests: {test: {ready-port: 3000}}",
    ].join("\n"),
  );

  const { plan } = await generate([
    "--only",
    "first/alpha",
    "--solve-timeout",
    "0",
    "--target-jobs",
    "1",
  ]);
  const batches = Object.keys(plan.batches);
  const tests = batches.flatMap((id) =>
    assignedTasks(dojo, plan, id).flatMap((task) => task.tests),
  );
  assert.equal(plan.profile, undefined);
  assert.deepEqual(plan.selected, ["first/alpha"]);
  assert.equal(tests.length, 3);
  assert.ok(tests.every((script) => script.variant === "_b"));
  const check = tests.find((test) => !test.solve)!;
  assert.equal(check.readyPort, 3000);
  assert.equal(check.timeout, 3600);
  assert.ok(tests.filter((test) => test.solve).every((test) => test.timeout === 0));
  assert.ok(batches.some((id) => plan.details[id].timeout === 0));
});

test("image-only aliases preserve workspace identity in the worker plan", async (t) => {
  const { generate, dojo, write } = fixture(t);
  write(
    "dojo.yml",
    `id: sample
image: example/shared
modules:
  - id: first
    challenges:
      - id: beta
      - id: alias
        import: {challenge: beta}
`,
  );
  write("tests/public/first/alias/test", "alias");

  const { plan } = await generate(["--target-jobs", "1"]);
  const tasks = assignedTasks(dojo, JSON.parse(JSON.stringify(plan)), "1");
  const alias = tasks.find(({ key }) => key === "first/alias")!;
  assert.equal(alias.contentPath, null);
  assert.deepEqual(alias.workspace, {
    reference: "sample/first/alias",
    owner: "sample/first/beta",
  });

  plan.details["1"].workspaces!["first/alias"].owner = "sample/first/alias";
  assert.throws(() => assignedTasks(dojo, plan, "1"), /differs from the package/);
});

test("encryption decisions respect public, private and missing-key behavior", async (t) => {
  const { generate, write } = fixture(t);
  write("tests/private/first/alpha/solve_2", Buffer.from("\0GITCRYPTdummy"));
  const missing = await generate(["--missing-key"]);
  assert.ok(missing.plan.issues.includes("Missing GIT_CRYPT_KEY"));
  assert.equal(missing.plan.locked.length, 1);

  const authorized = await generate(["--expect-unlock"]);
  assert.equal(authorized.plan.locked.length, 0);
  assert.ok(authorized.matrix.some((job) => job.needs_unlock));

  const allowed = await generate();
  assert.equal(allowed.plan.locked.length, 1);
  assert.equal(allowed.plan.issues.length, 0);
  assert.ok(allowed.matrix.every((job) => !job.needs_unlock));

  write("tests/public/first/beta/test", Buffer.from("\0GITCRYPTdummy"));
  const invalid = await generate(["--expect-unlock"]);
  assert.ok(invalid.plan.issues.some((issue) => issue.includes("Locked public")));
});

test("keyless forks omit encrypted dependencies and keep independent scripts", async (t) => {
  const { dojo, write, commit } = fixture(t);
  write(".gitattributes", "first/alpha/common filter=git-crypt\n");
  write("tests/private/first/beta/solve", "plaintext");
  commit("Mark a shared dependency as encrypted");

  const config = loadConfig(dojo);
  const { entries } = await inventory(options([dojo], {}), config);

  function schedule(env: NodeJS.ProcessEnv, ...flags: string[]) {
    const args = options(
      [
        dojo,
        "--plan-only",
        "--workflow",
        "--platform",
        dojo,
        "--only",
        "first/alpha first/beta",
        ...flags,
      ],
      env,
    );

    return planJobs(args, overrides(config, args), entries, {}, {});
  }

  const fork = { HAS_KEY: "false", ALLOW_LOCKED: "true" };
  const { matrix, plan } = schedule(fork);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.untested, ["first/alpha"]);
  assert.deepEqual(plan.scripts, { "first/beta": ["public/test", "private/solve"] });
  assert.deepEqual(plan.locked, [
    "first/alpha/private/solve_1",
    "first/alpha/private/solve_2",
    "first/alpha/public/test",
  ]);
  assert.ok(matrix.length > 0);
  assert.ok(matrix.every((job) => !job.needs_unlock));

  const required = schedule(fork, "--require-solve");
  assert.deepEqual(required.plan.issues, ["Missing private solves: first/alpha"]);

  const push = schedule({ HAS_KEY: "false", ALLOW_LOCKED: "false" });
  assert.deepEqual(push.plan.issues, ["Missing GIT_CRYPT_KEY"]);
  assert.deepEqual(push.plan.scripts, plan.scripts);
  assert.ok(push.matrix.every((job) => !job.needs_unlock));

  const authorized = schedule({ HAS_KEY: "true" });
  assert.deepEqual(authorized.plan.issues, []);
  assert.deepEqual(authorized.plan.locked, []);
  assert.equal(authorized.plan.scripts["first/alpha"].length, 6);
  assert.ok(authorized.matrix.some((job) => job.needs_unlock));
});

test("plan validation catches job duplication, missing assignments and incompatible versions", async (t) => {
  const { generate } = fixture(t);
  const { plan } = await generate(["--target-jobs", "1"]);
  const wrong = structuredClone(plan);
  wrong.details["1"].tests["first/beta"].push("public/test");
  assert.throws(() => validatePlan(wrong), /Tests differ/);
  delete plan.details["1"];
  assert.throws(() => validatePlan(plan), /Invalid job/);
  assert.throws(() => validatePlan({ ...plan, version: 0 }), /Unsupported/);
});

test("assignment lists can reorder scripts but cannot repeat the same ID", async (t) => {
  const { generate } = fixture(t);
  const { plan } = await generate(["--only", "first/alpha", "--target-jobs", "1"]);
  const scripts = plan.scripts["first/alpha"];
  const assigned = plan.details["1"].tests["first/alpha"];

  assigned.reverse();
  validatePlan(plan);

  scripts[1] = scripts[0];
  assert.throws(() => validatePlan(plan), /Tests differ/);
  assigned.splice(0, assigned.length, ...scripts);
  assert.throws(() => validatePlan(plan), /Tests differ/);
});

test("case IDs preserve literal separators in both script and variant names", () => {
  for (const name of ["test", "test_a@_b", "test_%40"]) {
    for (const variant of ["_c", "_b@_c", "_d%40"]) {
      const id = caseId("public", name, variant);
      assert.deepEqual(parseCaseId(id, [variant]), { scope: "public", name, variant });
    }
  }
});
