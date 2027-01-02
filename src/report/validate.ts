import type { Attempt, BatchMetrics, MatrixPlan, Result, TestResult } from "../types.ts";
import { readPayload } from "../github/index.ts";
import { emptyResult, identifier, isSolve, reasons, testVerdict, validNumber } from "./results.ts";

interface BatchReport {
  generation: string;
  batch: string;
  started: number;
  finished: number;
  complete: boolean;
  metadata: BatchMetrics;
  issues: string[];
  results: Result[];
}

function validateAttempt(attempt: Attempt) {
  if (!["solved", "checked", "failed"].includes(attempt.verdict)) {
    throw new Error("Invalid attempt verdict");
  }

  if (attempt.reason === undefined) attempt.reason = "";

  if (
    attempt.reason !== "" &&
    (attempt.verdict !== "failed" ||
      typeof attempt.reason !== "string" ||
      !Object.hasOwn(reasons, attempt.reason))
  ) {
    throw new Error("Invalid attempt failure reason");
  }

  for (const seconds of [
    attempt.setup,
    attempt.init,
    attempt.ready,
    attempt.script,
    attempt.cleanup,
  ]) {
    if (seconds != null && !validNumber(seconds)) {
      throw new Error("Invalid attempt duration");
    }
  }
}

function validateTest(test: TestResult, key: string) {
  if (test.scope === undefined) test.scope = "private";

  if (test.scope !== "public" && test.scope !== "private") {
    throw new Error("Invalid test scope");
  }

  if (
    typeof test.name !== "string" ||
    (test.variant !== undefined && typeof test.variant !== "string")
  ) {
    throw new Error(`Invalid test name for ${key}`);
  }

  const expected = isSolve(test) ? "solved" : "checked";
  if (test.verdict !== expected && test.verdict !== "failed") {
    throw new Error(`Invalid test verdict for ${key}`);
  }

  if (!validNumber(test.seconds) || !Number.isInteger(test.attempts) || test.attempts < 1) {
    throw new Error(`Invalid test metrics for ${key}`);
  }

  if (test.details === undefined) test.details = [];
  const details = test.details;

  if (!Array.isArray(details) || (details.length && details.length !== test.attempts)) {
    throw new Error("Inconsistent attempt history");
  }

  for (const [index, attempt] of details.entries()) {
    validateAttempt(attempt);
    const verdict = index === details.length - 1 ? test.verdict : "failed";
    if (attempt.verdict !== verdict) throw new Error("Inconsistent attempt history");
  }
}

function validateResult(result: Result, expected: string[], variants?: string[]) {
  const { key, verdict, seconds, attempts } = result;

  if (!["solved", "checked", "failed", "missing"].includes(verdict)) {
    throw new Error(`Invalid verdict for ${key}`);
  }

  if (!Number.isFinite(seconds) || !Number.isInteger(attempts) || attempts < 0) {
    throw new Error(`Invalid result metrics for ${key}`);
  }

  if (result.tests === undefined) result.tests = [];
  if (!Array.isArray(result.tests)) throw new Error(`Invalid tests for ${key}`);

  if (!result.tests.length) {
    if (verdict === "solved" || verdict === "checked") {
      throw new Error(`Missing test details for ${key}`);
    }
    return;
  }

  if (result.tests.length !== expected.length) {
    throw new Error(`Test names differ from plan for ${key}`);
  }

  let maxAttempts = 0;

  for (const [index, test] of result.tests.entries()) {
    validateTest(test, key);
    if (variants?.length && !test.variant) {
      throw new Error(`Variant differs from plan for ${key}`);
    }
    if (identifier(test) !== expected[index]) {
      throw new Error(`Test names differ from plan for ${key}`);
    }
    maxAttempts = Math.max(maxAttempts, test.attempts);
  }

  if (verdict !== testVerdict(result.tests) || attempts !== maxAttempts || seconds < 0) {
    throw new Error(`Inconsistent test results for ${key}`);
  }
}

function validateMetrics(metadata: BatchMetrics, image: string) {
  if (metadata?.image !== image) throw new Error("Image differs from plan");

  if (metadata.image_id != null && typeof metadata.image_id !== "string") {
    throw new Error("Invalid image ID");
  }

  const profiles = metadata.host_profiles ?? [];
  if (
    !Array.isArray(profiles) ||
    [...profiles, metadata.fallback_profile].some(
      (value) => value !== undefined && value !== "legacy" && value !== "standard",
    )
  ) {
    throw new Error("Invalid runtime profile");
  }

  const measurements = [
    "setup_seconds",
    "pull_seconds",
    "execution_seconds",
    "peak_bytes",
    "disk_bytes",
    "estimate_bytes",
    "write_bytes_per_worker",
    "challenges",
    "workers",
    "worker_hint",
    "guest_capacity",
    "startup_seconds",
  ] as const;

  for (const field of measurements) {
    if (metadata[field] != null && !validNumber(metadata[field])) {
      throw new Error(`Invalid job measurement: ${field}`);
    }
  }
}

export function readResults(path: string, plan: MatrixPlan, batch: string) {
  const report: BatchReport = JSON.parse(readPayload(path).toString("utf8"));
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new Error("Invalid report");
  }
  if ("setup_error" in report) throw new Error(String(report.setup_error));

  if (report.generation !== plan.generation || report.batch !== batch) {
    throw new Error("Wrong plan generation or job ID");
  }

  const expected = plan.details[batch];
  validateMetrics(report.metadata, expected.image);
  const digest = plan.images[expected.image]?.digest;
  if (digest && report.metadata.digest && digest !== report.metadata.digest) {
    throw new Error("Image digest differs from plan");
  }

  if (
    !Number.isFinite(report.started) ||
    !Number.isFinite(report.finished) ||
    report.finished < report.started
  ) {
    throw new Error("Invalid job times");
  }

  if (!Array.isArray(report.issues) || report.issues.some((issue) => typeof issue !== "string")) {
    throw new Error("Invalid job issues");
  }

  if (typeof report.complete !== "boolean" || !Array.isArray(report.results)) {
    throw new Error("Invalid checkpoint");
  }

  const remaining = new Set(plan.batches[batch]);

  for (const result of report.results) {
    if (!remaining.delete(result.key)) throw new Error("Result keys differ from plan");
    validateResult(result, expected.tests[result.key], plan.variants?.[result.key]);
  }

  if (remaining.size && report.complete) throw new Error("Result keys differ from plan");

  if (!report.complete) {
    report.issues.push(`Incomplete job (${remaining.size} missing)`);
    for (const key of remaining) report.results.push(emptyResult(key, "missing"));
  }

  return report;
}
