import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { caseId } from "../src/cases.ts";
import { BATCH_STEP, HISTORY_STEP, collect, fetchHistory } from "../src/github/collect.ts";
import { measurementLog, measurements, readPayload } from "../src/github/payload.ts";
import { planOutputs, restorePlan } from "../src/github/transfer.ts";
import { Checkpoint, readHistory, summarize } from "../src/report/index.ts";
import { parseConfig } from "../src/selection/config.ts";
import type { ImageInfo, MatrixEntry, MatrixPlan } from "../src/types.ts";

function temporary(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "dojo-transfer-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}

const image = "registry/sample:latest";
const entry = { id: "1", name: `#001 ${image}`, timeout: 60, needs_unlock: false };
const tests = { "m/c": ["public/test"] };

function plan(): MatrixPlan {
  return {
    version: 4,
    generation: "test-generation",
    config: parseConfig(),
    selected: ["m/c"],
    total: 1,
    batches: { "1": ["m/c"] },
    details: {
      "1": {
        image,
        tests,
        privileged: [],
        checkout: ["/m/c/", "/tests/public/m/c/"],
        timeout: 60,
        needs_unlock: false,
      },
    },
    scripts: tests,
    images: {},
    blocked: {},
    issues: [],
    locked: [],
    untested: [],
  };
}

function env(outputs: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(outputs).map(([key, value]) => [key.toUpperCase(), value]),
  );
}

test("workflow transfer preserves all assignment fields and emits sparse paths", (t) => {
  const root = temporary(t);
  const data = plan();
  const outputs = planOutputs(data, [entry]);
  assert.deepEqual(JSON.parse(outputs.matrix), [entry]);
  assert.equal(outputs.parallel, "8");
  assert.equal(outputs.history, data.config.cache.history);
  assert.equal(outputs.dependencies, data.config.cache.dependencies);
  assert.equal(outputs.generation, data.generation);

  const output = join(root, "github-output");
  const restored = restorePlan(join(root, "worker"), "1", {
    ...env(outputs),
    GITHUB_OUTPUT: output,
  });
  assert.deepEqual(restored, data);
  const lines = readFileSync(output, "utf8").trimEnd().split("\n");
  assert.equal(lines[0], "paths<<" + lines.at(-1));
  assert.deepEqual(lines.slice(1, -1), data.details["1"].checkout);

  const summary = join(root, "summary");
  execFileSync(process.execPath, ["src/github/cli.ts", "transfer", summary], {
    env: { ...process.env, ...env(outputs) },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(summary, "plan.json"), "utf8")), data);
});

test("restore reports missing, corrupt and unknown assignments before dispatch", (t) => {
  const root = temporary(t);
  assert.throws(() => restorePlan(root, undefined, {}), /Missing workflow plan/);
  assert.throws(() => restorePlan(root, undefined, { PLAN_0: "invalid!" }), /base64/);
  const chunks = env(planOutputs(plan(), [entry]));
  assert.throws(() => restorePlan(root, "2", chunks), /Unknown job/);
  assert.throws(() => restorePlan(root, "1", chunks), /GITHUB_OUTPUT/);
});

test("all four plan chunks fit the output budget and round-trip without truncation", (t) => {
  const root = temporary(t);
  const data = { ...plan(), samples: randomBytes(250_000).toString("base64") };
  const outputs = planOutputs(data, [entry]);
  for (let i = 0; i < 4; i++) {
    const chunk = outputs[`plan_${i}`];
    assert.ok(chunk.length > 0 && chunk.length <= 100_000);
  }
  execFileSync(process.execPath, ["src/github/cli.ts", "transfer", root], {
    env: { ...process.env, ...env(outputs) },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(root, "plan.json"), "utf8")), data);

  data.samples = randomBytes(350_000).toString("base64");
  assert.throws(() => planOutputs(data, [entry]), /job output limit/);

  const oversized: MatrixEntry[] = Array.from({ length: 256 }, () => ({
    ...entry,
    name: "X".repeat(2000),
  }));
  assert.throws(() => planOutputs(plan(), oversized), /job output limit/);
});

test("oversize timing history may be dropped without losing current fingerprints", (t) => {
  const root = temporary(t);
  const data: MatrixPlan = {
    ...plan(),
    fingerprints: { "m/c/public/test": "current" },
    history: { version: 1, fingerprints: { huge: randomBytes(350_000).toString("base64") } },
  };
  const outputs = planOutputs(data, [entry]);
  assert.deepEqual(restorePlan(root, undefined, env(outputs)), { ...data, history: {} });
  assert.ok(data.history?.fingerprints?.huge);
});

test("output pressure preserves VM routing when timing samples no longer fit", (t) => {
  const root = temporary(t);
  const data = plan();
  const large = randomBytes(350_000).toString("base64");
  const images: Record<string, ImageInfo> = {
    [image]: { digest: "current", firecracker_profiles: ["legacy"] },
  };
  const firecracker = { [image]: { setup_seconds: 100 } };

  data.history = { images, firecracker, scripts: { [large]: 1 } };
  const trimmed = restorePlan(root, undefined, env(planOutputs(data, [entry])));
  assert.deepEqual(trimmed.history, { images, firecracker });

  data.history = { images, firecracker: { [large]: { setup_seconds: 100 } } };
  const minimal = restorePlan(root, undefined, env(planOutputs(data, [entry])));
  assert.deepEqual(minimal.history, { images });
});

test("record command emits timestamp-safe Unicode measurement chunks", (t) => {
  const root = temporary(t);
  const data = { label: "🟠 No result", times: Array.from({ length: 5000 }, (_, i) => i) };
  const path = join(root, "report.json");
  writeFileSync(path, JSON.stringify(data));
  const log = execFileSync(process.execPath, ["src/github/cli.ts", "record", path], {
    encoding: "utf8",
  });
  assert.ok(log.startsWith("::group::"));
  assert.ok(log.endsWith("::endgroup::\n"));
  assert.ok(log.split("dojo-ci:v1").length > 3);
  const stamped = log
    .split("\n")
    .map((line) => "2027-01-01T08:03:15.4574900Z " + line)
    .join("\r\n");
  assert.deepEqual(measurements(stamped).data, data);
});

test("large records use xz and preserve the original bytes", () => {
  const raw = Buffer.from(JSON.stringify({ times: Array.from({ length: 20_000 }, (_, i) => i) }));
  const log = measurementLog(raw);
  assert.match(log, /dojo-ci:v2/);
  assert.ok(log.length < raw.length / 4);
  assert.deepEqual(measurements(log).raw, raw);
});

test("duplicate, missing, mixed and corrupt chunks never yield a valid report", () => {
  const log = measurementLog(
    Buffer.from(JSON.stringify({ x: randomBytes(20_000).toString("base64") })),
  );
  for (const bad of [
    "",
    log + "\n" + log,
    log.replace(" 1/", " 3/"),
    log.replace("dojo-ci:v1", "dojo-ci:v2"),
    log.replace(/dojo-ci[^\n]+/, ""),
    log.replace(/( 1\/\d+ )\S{4}/, "$1****"),
    log.replace(/( 1\/\d+ )\S{4}/, "$1AAAA"),
    measurementLog(Buffer.from("[]")),
    measurementLog(Buffer.from("null")),
  ]) {
    assert.throws(() => measurements(bad));
  }
});

test("interrupted checkpoints keep only complete rows up to the last newline", (t) => {
  const root = temporary(t);
  const path = join(root, "results-1.json");
  const header =
    '{"complete":false,"generation":"run","batch":"1","started":10,"image":"demo","results":[\n';
  const rows = '{"key":"m/a"}\n,{"key":"m/b"}\n';
  const footer = '],"finished":33,"metadata":{"image":"demo","workers":2},"issues":[]}\n';
  const raw = header + rows + footer;
  writeFileSync(path, raw);
  assert.equal(readPayload(path).toString(), raw);

  for (const [content, expected] of [
    [header, 0],
    [header + rows.slice(0, -2), 1],
    [header + rows, 2],
    [header + rows + footer.slice(0, 14), 2],
  ] as const) {
    writeFileSync(path, content);
    const data = measurements(measurementLog(readPayload(path))).data;
    assert.equal(data.complete, false);
    assert.equal(data.generation, "run");
    assert.equal(data.batch, "1");
    assert.deepEqual(data.metadata, { image: "demo" });
    assert.deepEqual(data.results, [{ key: "m/a" }, { key: "m/b" }].slice(0, expected));
  }
});

test("split variant jobs reach one summary and the next push's history", async (t) => {
  const root = temporary(t);
  const settings = {
    GITHUB_RUN_ID: "42",
    GITHUB_OUTPUT: join(root, "outputs"),
    GITHUB_STEP_SUMMARY: join(root, "summary.md"),
  };

  const before = { ...process.env };
  Object.assign(process.env, settings);
  t.after(() => {
    for (const key of Object.keys(settings)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });

  const data = plan();
  const key = "m/c";
  const variant = "_small@25%";
  const test = caseId("public", "test", variant);
  const solve = caseId("private", "solve", variant);
  const pinned = image + "@sha256:" + "a".repeat(64);
  const matrix = [entry, { ...entry, id: "2", name: `#002 ${image}`, needs_unlock: true }];

  data.batches["2"] = [key];
  data.scripts = { [key]: [test, solve] };
  data.profile = "fixture-v2";
  data.fingerprints = { [key + "/" + variant]: "snapshot" };
  data.variants = { [key]: [variant] };

  const logs = new Map<string, string>();
  for (const { id, needs_unlock } of matrix) {
    const script = needs_unlock ? solve : test;
    data.details[id] = {
      ...data.details["1"],
      image: pinned,
      tests: { [key]: [script] },
      needs_unlock,
    };
    const verdict = needs_unlock ? "solved" : "checked";
    const path = join(root, `checkpoint-${id}`);
    const checkpoint = new Checkpoint(path, data.generation, id, Date.now() / 1000 - 5);
    checkpoint.write(
      [
        {
          key,
          verdict,
          seconds: 4,
          attempts: 1,
          tests: [
            {
              name: needs_unlock ? "solve" : "test",
              scope: needs_unlock ? "private" : "public",
              verdict,
              variant,
              seconds: 4,
              attempts: 1,
              details: [{ verdict, init: 1, ready: 1.5, script: 1.5 }],
            },
          ],
        },
      ],
      [],
      { image: pinned },
      true,
    );
    logs.set(`jobs/${id}/steps/9/logs`, measurementLog(readPayload(path)));
  }

  const jobs = [...matrix, { id: "3", name: "Summary" }].map(({ id, name }) => ({
    name: `Dojo / ${name}`,
    id: Number(id),
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    steps: [{ name: id === "3" ? HISTORY_STEP : BATCH_STEP, number: 9, conclusion: "success" }],
  }));
  logs.set("runs/42/jobs?filter=all&per_page=100", JSON.stringify([{ jobs }]));
  const client = {
    async api(path: string) {
      return logs.get(path) ?? "";
    },
    async wait() {},
  };

  const directory = join(root, "summary");
  const restored = restorePlan(directory, undefined, env(planOutputs(data, matrix)));
  await collect(directory, client);
  assert.equal(await summarize(directory, "success", restored), 0);
  const summary = JSON.parse(readFileSync(join(directory, "summary.json"), "utf8"));
  assert.equal(summary.totals.jobs, 2);
  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.solve_seconds, 1.5);

  logs.set("jobs/3/steps/9/logs", measurementLog(readPayload(join(directory, "timings.json"))));
  const previous = join(root, "previous.json");
  await fetchHistory(42, previous, client);
  const history = readHistory(previous);
  assert.equal(history.profile, data.profile);
  assert.deepEqual(history.fingerprints, data.fingerprints);
  assert.deepEqual(history.scripts, { [`${key}/${test}`]: 4, [`${key}/${solve}`]: 4 });
});
