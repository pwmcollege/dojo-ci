import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BatchMetrics, MatrixPlan, Result } from "../types.ts";
import { COLLECTION_ERRORS } from "../github/index.ts";
import { addDurations, emptyResult, flaky, identifier, testVerdict } from "./results.ts";
import { readResults } from "./validate.ts";

function mergeResults(plan: MatrixPlan, rows: Result[]): Result[] {
  const parts = Map.groupBy(rows, (result) => result.key);

  return plan.selected
    .map((key) => {
      const group = parts.get(key);
      if (!group) return emptyResult(key, "missing");
      if (group.length === 1) return group[0];

      const byName = new Map(
        group.flatMap((result) => result.tests).map((test) => [identifier(test), test]),
      );
      const tests = plan.scripts[key].flatMap((id) => byName.get(id) ?? []);
      const seconds = addDurations(group.map((result) => Math.max(result.seconds, 0)));
      const attempts = Math.max(...group.map((result) => result.attempts));

      let verdict: Result["verdict"] = testVerdict(tests);
      if (group.some((result) => result.verdict === "missing")) verdict = "missing";
      else if (group.some((result) => result.verdict === "failed")) verdict = "failed";

      return { key, verdict, seconds, attempts, tests };
    })
    .sort((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)));
}

function collectionErrors(directory: string): Record<string, string> {
  const path = join(directory, COLLECTION_ERRORS);
  if (!existsSync(path)) return {};

  const errors = JSON.parse(readFileSync(path, "utf8"));
  if (
    !errors ||
    typeof errors !== "object" ||
    Array.isArray(errors) ||
    !Object.values(errors).every((reason) => typeof reason === "string")
  ) {
    throw new Error("Invalid collection diagnostics");
  }

  return errors;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function totalsOf(results: Result[], jobs: number, images: number) {
  const counts = { solved: 0, checked: 0, failed: 0, untested: 0, missing: 0 };
  let flakyCount = 0;
  for (const result of results) {
    counts[result.verdict]++;
    for (const test of result.tests) {
      if (flaky(test)) flakyCount++;
    }
  }

  const passed = counts.solved + counts.checked;
  const totals = {
    selected: results.length,
    tested: passed + counts.failed,
    passed,
    failed: counts.failed,
    untested: counts.untested,
    missing: counts.missing,
    flaky: flakyCount,
    images,
    jobs,
  };

  return { counts, totals };
}

export function aggregate(directory: string, status: string, plan: MatrixPlan) {
  const rows: Result[] = [];
  for (const key of plan.untested) rows.push(emptyResult(key, "untested"));
  for (const key of Object.keys(plan.blocked)) rows.push(emptyResult(key, "missing"));

  const issues = [...plan.issues];
  const warnings: string[] = [];
  const batches: Record<string, BatchMetrics> = {};
  const images = new Map<string, Set<string>>();
  const unavailable = new Map<string, string[]>();
  let started = Infinity;
  let finished = -Infinity;

  let collection: Record<string, string> = {};
  try {
    collection = collectionErrors(directory);
  } catch (error) {
    warnings.push(`Collection diagnostics unavailable (${message(error)})`);
  }

  for (const [batch, keys] of Object.entries(plan.batches)) {
    const { image, needs_unlock } = plan.details[batch];
    if (!images.has(image)) images.set(image, new Set());
    const path = join(directory, `results-${batch}.json`);

    try {
      const data = readResults(path, plan, batch);

      for (const result of data.results) rows.push(result);
      for (const issue of data.issues) issues.push(`[Job ${batch}] ${issue}`);

      started = Math.min(started, data.started);
      finished = Math.max(finished, data.finished);
      batches[batch] = { ...data.metadata, needs_unlock };

      if (data.metadata.image_id) images.get(image)?.add(data.metadata.image_id);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        const reason = collection[batch] ?? "No results";
        const jobs = unavailable.get(reason) ?? [];
        jobs.push(batch);
        unavailable.set(reason, jobs);
      } else {
        issues.push(`[Job ${batch}] ${message(error)}`);
      }

      for (const key of keys) rows.push(emptyResult(key, "missing"));
    }
  }

  for (const [reason, missing] of unavailable) {
    const label = missing.length === 1 ? "Job" : "Jobs";
    issues.push(`[${label} ${missing.join(", ")}] ${reason}`);
  }

  for (const [image, identifiers] of images) {
    if (identifiers.size > 1) {
      warnings.push(`Image IDs differ for ${image} (${[...identifiers].sort().join(", ")})`);
    }
  }

  const results = mergeResults(plan, rows);
  const elapsed = Number.isFinite(started) ? Math.floor(finished - started) : 0;
  const blockedImages = Object.values(plan.blocked).filter((ref) =>
    Object.hasOwn(plan.images, ref),
  );
  const imageCount = new Set([...images.keys(), ...blockedImages]).size;
  const { counts, totals } = totalsOf(results, Object.keys(plan.batches).length, imageCount);
  const expected = totals.jobs ? "success" : "skipped";

  if (status !== expected && !totals.failed && !issues.length) {
    issues.push(`Unexpected matrix status '${status}'`);
  }

  return { results, counts, totals, elapsed, batches, issues, warnings };
}

export type Aggregation = ReturnType<typeof aggregate>;
