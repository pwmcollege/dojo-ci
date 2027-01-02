import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Job, Client } from "../src/github/api.ts";
import {
  BATCH_STEP,
  COLLECTION_ERRORS,
  HISTORY_STEP,
  collect,
  fetchHistory,
} from "../src/github/collect.ts";
import { measurementLog } from "../src/github/payload.ts";

const image = "registry/sample:latest";
const generation = "current-generation";

function job(id: number, batch = 1, options: Partial<Job> = {}): Job {
  const name = batch ? `#${String(batch).padStart(3, "0")} ${image} (1/2)` : "Summary";
  return {
    id,
    name: `Dojo / ${name}`,
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    steps: [{ number: 9, name: batch ? BATCH_STEP : HISTORY_STEP, conclusion: "success" }],
    ...options,
  };
}

function listing(...jobs: Job[]) {
  return JSON.stringify([{ jobs }]);
}

function record(data: object) {
  return measurementLog(Buffer.from(JSON.stringify(data)));
}

function result(batch = 1, fields: object = {}) {
  return record({ batch: String(batch), generation, ...fields });
}

function fixture(t: TestContext, count = 1) {
  const directory = mkdtempSync(join(tmpdir(), "dojo-collect-"));
  const previous = process.env.GITHUB_RUN_ID;
  process.env.GITHUB_RUN_ID = "42";
  t.after(() => {
    rmSync(directory, { force: true, recursive: true });
    if (previous === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = previous;
  });

  const ids = Array.from({ length: count }, (_, i) => String(i + 1));
  const batches = Object.fromEntries(ids.map((id) => [id, [`m/c${id}`]]));
  const details = Object.fromEntries(ids.map((id) => [id, { image }]));
  const plan = { generation, batches, details };
  const save = () => writeFileSync(join(directory, "plan.json"), JSON.stringify(plan));
  save();

  const calls: string[] = [];
  const delays: number[] = [];
  const log = t.mock.method(console, "log", () => {});

  function client(request: (path: string) => string | Promise<string>): Client {
    return {
      async wait(ms) {
        delays.push(ms);
      },
      async api(path, paginate = false) {
        calls.push(path);
        assert.equal(paginate, path.startsWith("runs/"));
        return request(path);
      },
    };
  }

  function read(file: string) {
    const path = join(directory, file);
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  }

  return {
    directory,
    plan,
    save,
    calls,
    delays,
    client,
    run: (request: (path: string) => string | Promise<string>) =>
      collect(directory, client(request)),
    readResult: (batch = 1) => read(`results-${batch}.json`),
    errors: () => read(COLLECTION_ERRORS),
    output: () => log.mock.calls.map((call) => call.arguments[0]).join("\n"),
  };
}

test("full digest and shortened job names both match, foreign tags do not", async (t) => {
  const state = fixture(t, 2);
  const full = image + "@sha256:" + "b".repeat(64);
  state.plan.details["1"].image = full;
  state.plan.details["2"].image = full;
  state.save();

  const jobs = listing(
    job(8, 1, { name: "Other / #001 unrelated" }),
    job(1),
    job(2, 2, { name: `#002 ${full}` }),
  );
  await state.run((path) => (path.startsWith("runs/") ? jobs : result(Number(path.split("/")[1]))));
  assert.deepEqual(state.calls.sort(), [
    "jobs/1/steps/9/logs",
    "jobs/2/steps/9/logs",
    "runs/42/jobs?filter=all&per_page=100",
  ]);
  assert.equal(state.readResult(1).batch, "1");
  assert.equal(state.readResult(2).batch, "2");
});

test("pagination deduplicates job IDs and disambiguates callers by generation", async (t) => {
  const state = fixture(t);
  const wrong = job(10, 1, { name: `Other / #001 ${image}` });
  const pages = JSON.stringify([{ jobs: [wrong] }, { jobs: [wrong, job(11)] }]);
  await state.run((path) => {
    if (path.startsWith("runs/")) return pages;
    return path.includes("/10/") ? result(1, { generation: "foreign" }) : result();
  });
  assert.deepEqual(state.calls.slice(1), ["jobs/10/steps/9/logs", "jobs/11/steps/9/logs"]);
  assert.equal(state.readResult().generation, generation);
});

test("reports from a different batch or generation never populate the assignment", async (t) => {
  const state = fixture(t, 3);
  await state.run((path) => {
    if (path.startsWith("runs/")) return listing(job(1), job(2, 2), job(3, 3));
    if (path.includes("/2/")) return result(2, { generation: "old" });
    return result();
  });

  assert.equal(state.readResult().generation, generation);
  assert.deepEqual(Object.keys(state.errors()), ["2", "3"]);
  for (const id of [2, 3]) {
    assert.equal(state.readResult(id), undefined);
    assert.match(state.errors()[id], /another plan or batch/);
  }
});

test("partial reruns replace only the jobs they repeat", async (t) => {
  const state = fixture(t, 2);
  const pages = listing(job(11), job(22, 2), job(33, 1, { run_attempt: 2 }));
  await state.run((path) => {
    if (path.startsWith("runs/")) return pages;
    return path.includes("/33/") ? result(1, { attempt: 2 }) : result(2, { attempt: 1 });
  });
  assert.equal(state.readResult(1).attempt, 2);
  assert.equal(state.readResult(2).attempt, 1);
  assert.equal(
    state.calls.some((path) => path.includes("/11/")),
    false,
  );
});

test("a repeated job with a failed recording cannot reuse the previous success", async (t) => {
  const state = fixture(t);
  writeFileSync(join(state.directory, "results-1.json"), "{}");
  const pages = listing(job(1), job(2, 1, { run_attempt: 2, conclusion: "failure" }));
  await state.run((path) => (path.startsWith("runs/") ? pages : "unfinished"));
  assert.equal(state.readResult(), undefined);
  assert.match(state.errors()["1"], /Missing measurements/);
  assert.equal(
    state.calls.some((path) => path.includes("/1/")),
    false,
  );
});

test("partial listings survive later API outages and preserve diagnostics", async (t) => {
  const state = fixture(t, 2);
  let first = true;
  await state.run((path) => {
    if (!path.startsWith("runs/")) return result();
    if (!first) throw new Error("gh api timed out after 30s");
    first = false;
    return listing(job(1));
  });
  assert.equal(state.readResult(1).batch, "1");
  assert.equal(state.readResult(2), undefined);
  assert.match(state.errors()["2"], /Job listing failed.*timed out after 30s/);
  assert.match(state.output(), /Batch results 1\/2/);
});

test("listing and step log retries fall back to a complete job log", async (t) => {
  const state = fixture(t);
  const responses = [
    new Error("503"),
    listing(),
    listing(job(7)),
    "",
    "dojo-ci:v1 1/2 xxxx",
    result(),
  ];
  await state.run(() => {
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response ?? "";
  });
  assert.deepEqual(state.calls.slice(-3), [
    "jobs/7/steps/9/logs",
    "jobs/7/steps/9/logs",
    "jobs/7/logs",
  ]);
  assert.deepEqual(state.delays, [1000, 3000, 2000, 8000]);
  assert.equal(state.readResult().batch, "1");
});

test("a failed step and job log leave distinct reasons, then successful retry clears errors", async (t) => {
  const state = fixture(t);
  await state.run((path) => {
    if (path.startsWith("runs/")) return listing(job(7));
    if (path.includes("steps")) return "";
    throw new Error("HTTP 403");
  });
  assert.match(state.errors()["1"], /Step log .*Missing measurements.*Job log .*403/);
  assert.match(state.output(), /HTTP 403/);
  await state.run((path) => (path.startsWith("runs/") ? listing(job(7)) : result()));
  assert.equal(state.errors(), undefined);
  assert.equal(state.readResult().batch, "1");
});

test("skipped recording and missing jobs require no log downloads", async (t) => {
  const state = fixture(t, 2);
  const skipped = job(1, 1, { steps: [{ number: 9, name: BATCH_STEP, conclusion: "skipped" }] });
  await state.run(() => listing(skipped));
  assert.match(state.errors()["1"], /not recorded/);
  assert.match(state.errors()["2"], /No matching matrix job/);
  assert.ok(state.calls.every((path) => path.startsWith("runs/")));
});

test("a test-free package requires no API calls", async (t) => {
  const state = fixture(t, 0);
  await state.run(() => {
    throw new Error("unexpected request");
  });
  assert.deepEqual(state.calls, []);
});

test("a 256-job run reads one paginated listing and eight logs concurrently", async (t) => {
  const state = fixture(t, 256);
  const jobs = Array.from({ length: 256 }, (_, i) => job(i + 1, i + 1));
  const pages = JSON.stringify(
    [0, 100, 200].map((offset) => ({ jobs: jobs.slice(offset, offset + 100) })),
  );
  let active = 0;
  let maximum = 0;

  await state.run(async (path) => {
    if (path.startsWith("runs/")) return pages;
    active++;
    maximum = Math.max(maximum, active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return result(Number(path.split("/")[1]));
  });

  assert.equal(maximum, 8);
  assert.equal(state.calls.length, 257);
  assert.equal(state.errors(), undefined);
  for (let i = 1; i <= 256; i++) assert.equal(state.readResult(i).batch, String(i));
});

test("history reads a single successful summary and preserves its fingerprints", async (t) => {
  const state = fixture(t);
  const file = join(state.directory, "history.json");
  const data = { scripts: { "m/c/public/test": 1.5 }, fingerprints: { "m/c": "xyz" } };
  await fetchHistory(
    41,
    file,
    state.client((path) => (path.startsWith("runs/") ? listing(job(1), job(7, 0)) : record(data))),
  );
  assert.deepEqual(state.calls, ["runs/41/jobs?filter=all&per_page=100", "jobs/7/steps/9/logs"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), data);
});

test("timing history recognizes the previous job name and ignores unrelated jobs", async (t) => {
  const state = fixture(t);
  const file = join(state.directory, "history.json");
  const jobs = listing(
    job(1, 0, { name: "Dojo / Build" }),
    job(2, 0, { name: "Test dojo / challenges" }),
  );
  const data = { scripts: { "m/c/public/test": 2 } };

  await fetchHistory(
    41,
    file,
    state.client((path) => (path.startsWith("runs/") ? jobs : record(data))),
  );

  assert.deepEqual(state.calls, ["runs/41/jobs?filter=all&per_page=100", "jobs/2/steps/9/logs"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), data);
});

test("ambiguous, missing or broken history never reuses stale output", async (t) => {
  const state = fixture(t);
  const file = join(state.directory, "history.json");
  for (const response of [
    listing(),
    listing(job(11, 0, { conclusion: "failure" })),
    listing(job(1, 0), job(2, 0, { name: "Other / Summary" })),
    "[]",
    "bad",
    "[{}]",
    "[null]",
  ]) {
    writeFileSync(file, "{}");
    await fetchHistory(
      41,
      file,
      state.client(() => response),
    );
    assert.equal(existsSync(file), false);
  }
});
