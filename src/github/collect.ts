import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { MatrixPlan } from "../types.ts";
import { github, latestJobs, message, stepNumber, type Job } from "./api.ts";
import { measurements } from "./payload.ts";

export const BATCH_STEP = "Record batch results";
export const HISTORY_STEP = "Record timing history";
export const COLLECTION_ERRORS = "collection-errors.json";

export function isSummaryJob(job: Job): boolean {
  const name = job.name.split(" / ").at(-1);
  return name === "Summary" || name === "challenges";
}

async function readStep(job: Job, name: string, client = github) {
  const step = stepNumber(job, name);
  if (step === undefined) return;

  const stepLog = `jobs/${job.id}/steps/${step}/logs`;
  const jobLog = `jobs/${job.id}/logs`;
  const attempts = [
    [0, stepLog],
    [2000, stepLog],
    [8000, jobLog],
  ] as const;
  let stepError = "";
  let jobError = "";

  for (const [delay, path] of attempts) {
    if (delay) await client.wait(delay);
    try {
      return measurements(await client.api(path));
    } catch (error) {
      if (path === stepLog) stepError = message(error);
      else jobError = message(error);
    }
  }

  if (stepError === jobError) throw new Error(stepError);
  throw new Error(`Step log (${stepError}) / Job log (${jobError})`);
}

async function batchJobs(run: number, plan: MatrixPlan, client = github) {
  const expected = new Set(Object.keys(plan.batches));
  const candidates = new Map<string, Job[]>();
  let listingError: string | undefined;

  for (const delay of [0, 1000, 3000]) {
    if (delay) await client.wait(delay);

    let jobs: Job[];
    try {
      jobs = await latestJobs(run, client);
    } catch (error) {
      listingError = `Job listing failed (${message(error)})`;
      continue;
    }

    listingError = undefined;
    candidates.clear();
    const completed = new Set<string>();

    for (const job of jobs) {
      const name = job.name.split(" / ").at(-1) ?? "";
      const match = /^#(\d+)\s+(\S+)/.exec(name);
      if (!match) continue;

      const batch = String(Number(match[1]));
      if (!expected.has(batch)) continue;

      const image = plan.details?.[batch]?.image;
      if (image && image !== match[2] && image.split("@", 1)[0] !== match[2]) continue;

      const matches = candidates.get(batch) ?? [];
      matches.push(job);
      candidates.set(batch, matches);
      if (job.status === "completed") completed.add(batch);
    }

    if (completed.size === expected.size) break;
  }

  return { candidates, listingError };
}

async function fetchBatch(
  path: string,
  generation: string,
  batch: string,
  jobs: Job[],
  client = github,
) {
  const failures = new Set<string>();

  for (const job of jobs) {
    let result;
    try {
      result = await readStep(job, BATCH_STEP, client);
    } catch (error) {
      failures.add(`Result collection failed (${message(error)})`);
      continue;
    }

    if (!result) {
      failures.add("Batch results were not recorded");
      continue;
    }

    if (result.data.generation !== generation || result.data.batch !== batch) {
      failures.add("Report belongs to another plan or batch");
      continue;
    }

    writeFileSync(path, result.raw);
    return;
  }

  return [...failures].join(" / ");
}

export async function collect(directory: string, client = github): Promise<void> {
  const plan: MatrixPlan = JSON.parse(readFileSync(join(directory, "plan.json"), "utf8"));
  const batches = Object.keys(plan.batches);
  const errorsPath = join(directory, COLLECTION_ERRORS);
  rmSync(errorsPath, { force: true });

  if (!batches.length) return;
  const resultPath = (batch: string) => join(directory, `results-${batch}.json`);
  for (const batch of batches) rmSync(resultPath(batch), { force: true });

  const run = Number(process.env.GITHUB_RUN_ID);
  if (!Number.isInteger(run)) throw new Error("Missing GITHUB_RUN_ID");

  const { candidates, listingError } = await batchJobs(run, plan, client);
  const errors: Record<string, string> = {};
  const pending = batches.values();

  async function worker() {
    for (const batch of pending) {
      const jobs = candidates.get(batch);
      const reason = jobs
        ? await fetchBatch(resultPath(batch), plan.generation, batch, jobs, client)
        : (listingError ?? "No matching matrix job");

      if (reason) errors[batch] = reason;
    }
  }

  await Promise.all(Array.from({ length: Math.min(8, batches.length) }, worker));

  const missing = Object.keys(errors);
  console.log(`Batch results ${batches.length - missing.length}/${batches.length}`);
  if (!missing.length) return;

  writeFileSync(errorsPath, JSON.stringify(errors));
  console.log(`::warning::Missing batch results ${missing.join(", ")}`);
  for (const batch of missing) console.log(`[Job ${batch}] ${errors[batch]}`);
}

export async function fetchHistory(run: number, output: string, client = github): Promise<void> {
  rmSync(output, { force: true });
  try {
    const jobs = await latestJobs(run, client);
    const summaries = jobs.filter(
      (job) =>
        isSummaryJob(job) &&
        job.conclusion === "success" &&
        stepNumber(job, HISTORY_STEP) !== undefined,
    );

    if (summaries.length === 1) {
      const result = await readStep(summaries[0], HISTORY_STEP, client);
      if (result) {
        writeFileSync(output, result.raw);
        return;
      }
    }

    console.log("Timing history unavailable");
  } catch (error) {
    console.log(`::warning::Timing history unavailable (${message(error)})`);
  }
}
