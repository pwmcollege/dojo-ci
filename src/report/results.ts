import { caseId } from "../cases.ts";
import type { Attempt, Result, TestResult } from "../types.ts";

export const labels = {
  solved: "🟢 Solved",
  checked: "🟡 Checked",
  failed: "🔴 Failed",
  untested: "⚪ No test",
  missing: "🟠 No result",
};

export const reasons = {
  infrastructure: "infrastructure",
  init: "initialization",
  "init-timeout": "initialization timeout",
  "ready-timeout": "readiness timeout",
  script: "script",
  timeout: "script timeout",
};

export function identifier(test: TestResult) {
  return caseId(test.scope, test.name, test.variant);
}

export function flaky(test: TestResult) {
  return test.attempts > 1 && (test.verdict === "solved" || test.verdict === "checked");
}

export function isSolve(test: TestResult) {
  return test.scope === "private" && (test.name === "solve" || test.name.startsWith("solve_"));
}

export function testVerdict(tests: TestResult[]) {
  if (tests.some((test) => test.verdict === "failed")) return "failed";
  if (tests.some((test) => test.verdict === "solved")) return "solved";
  return "checked";
}

export function emptyResult(key: string, verdict: "untested" | "missing"): Result {
  return { key, verdict, seconds: -1, attempts: 0, tests: [] };
}

export function sumTimes(values: Iterable<number | null | undefined>) {
  const seconds = Array.from(values).filter((value) => value != null);
  return seconds.length ? Number(addDurations(seconds).toFixed(6)) : null;
}

export function addDurations(seconds: number[]) {
  let total = 0;
  let rounding = 0;

  for (const value of seconds) {
    const next = total + value;
    rounding += total >= value ? total - next + value : value - next + total;
    total = next;
  }

  return total + rounding;
}

export function roundEven(value: number) {
  const down = Math.floor(value);
  return value - down === 0.5 && down % 2 === 0 ? down : Math.round(value);
}

export function solveSeconds(test: TestResult) {
  return isSolve(test) && test.verdict === "solved" ? (test.details.at(-1)?.script ?? null) : null;
}

export function firstAttemptSeconds(test: TestResult) {
  if (test.attempts <= 1) return test.seconds;

  const first = test.details[0];
  const seconds = first ? attemptSeconds(first) : null;
  return seconds === null ? test.seconds / test.attempts : Math.min(seconds, test.seconds);
}

export function attemptSeconds(attempt: Attempt) {
  return sumTimes([attempt.setup, attempt.init, attempt.ready, attempt.script, attempt.cleanup]);
}

export function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
