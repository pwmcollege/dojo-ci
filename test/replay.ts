import { deepStrictEqual, strictEqual } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { caseId } from "../src/cases.ts";
import { api, latestJobs, message, stepNumber, type Job } from "../src/github/api.ts";
import { BATCH_STEP, collect, isSummaryJob } from "../src/github/collect.ts";
import { restorePlan } from "../src/github/transfer.ts";
import { summarize } from "../src/report/index.ts";
import type { Result } from "../src/types.ts";

async function readPlan(jobs: Job[], directory: string) {
  const summaries = jobs.filter(
    (job) => isSummaryJob(job) && stepNumber(job, "Read plan") !== undefined,
  );
  if (summaries.length !== 1) throw new Error("Expected one summary job with a recorded plan");

  const job = summaries[0];
  const step = stepNumber(job, "Read plan");
  const log = await api(`jobs/${job.id}/steps/${step}/logs`);
  const chunks = Object.fromEntries(
    Array.from(log.matchAll(/\b(PLAN_\d+): ([A-Za-z0-9+/=]+)/g), ([, key, chunk]) => [key, chunk]),
  );

  return restorePlan(directory, undefined, chunks);
}

async function replay(directory: string, run: number) {
  const jobs = await latestJobs(run);
  const plan = await readPlan(jobs, directory);
  await collect(directory);

  const workers = jobs.filter((job) => stepNumber(job, BATCH_STEP) !== undefined);
  const status = workers.some((job) => job.conclusion !== "success")
    ? "failure"
    : workers.length
      ? "success"
      : "skipped";

  delete process.env.GITHUB_OUTPUT;
  process.env.GITHUB_STEP_SUMMARY = join(directory, "summary.md");
  const code = await summarize(directory, status, plan);

  const summary = JSON.parse(readFileSync(join(directory, "summary.json"), "utf8"));
  const results: Result[] = summary.results;
  const expected = Object.entries(plan.scripts).flatMap(([key, names]) =>
    names.map((name) => `${key}/${name}`),
  );
  const recorded = results.flatMap(({ key, tests }) =>
    tests.map(({ scope, name, variant }) => `${key}/${caseId(scope, name, variant)}`),
  );

  deepStrictEqual(recorded.sort(), expected.sort(), "Script assignments differ from plan");
  deepStrictEqual(summary.issues, [], "Unexpected workflow issues");
  strictEqual(summary.totals.missing, 0, "Replay incomplete");
  strictEqual(code, Number(summary.totals.failed > 0), "Unexpected summary status");

  console.log(`Verified ${results.length} challenges and ${recorded.length} scripts`);
}

const [repository, run] = process.argv.slice(2);
if (!repository || !Number.isSafeInteger(Number(run))) {
  throw new Error("Usage: node test/replay.ts OWNER/REPO RUN_ID");
}

process.env.GITHUB_REPOSITORY = repository;
process.env.GITHUB_RUN_ID = run;
const directory = mkdtempSync(join(tmpdir(), "dojo-replay-"));

try {
  await replay(directory, Number(run));
} catch (error) {
  console.error(`Replay failed: ${message(error)}`);
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
