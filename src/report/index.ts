import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MatrixPlan, Result } from "../types.ts";
import { aggregate } from "./aggregate.ts";
import { writeTimings } from "./history.ts";
import { solveSeconds, sumTimes } from "./results.ts";
import { duration, markdown } from "./summary.ts";

export { Checkpoint } from "./checkpoint.ts";
export { readHistory, applyMeasurements } from "./history.ts";

function writeTables(directory: string, results: Result[]) {
  const summary = [];
  const tests = [];

  const readiness = results.some((result) =>
    result.tests.some((test) => test.details.at(-1)?.ready != null),
  );
  const variants = results.some((result) => result.tests.some((test) => test.variant));

  for (const result of results) {
    summary.push([result.key.replace("/", "\t"), result.verdict, result.seconds].join("\t") + "\n");

    for (const test of result.tests) {
      const final = test.details.at(-1);
      const columns = [
        result.key,
        test.name,
        test.verdict,
        test.attempts,
        test.seconds,
        test.scope,
        final?.init,
        final?.script,
      ];

      if (readiness || variants) columns.push(final?.ready);
      if (variants) columns.push(test.variant);
      tests.push(columns.join("\t") + "\n");
    }
  }

  writeFileSync(join(directory, "summary.tsv"), summary.join(""));
  writeFileSync(join(directory, "tests.tsv"), tests.join(""));
}

export async function summarize(
  directory: string,
  status: string,
  plan: MatrixPlan,
  output: "local" | "github" = "local",
): Promise<number> {
  const data = aggregate(directory, status, plan);
  const { results, batches, counts, totals, elapsed, issues, warnings } = data;

  console.log(
    `\n${counts.solved} solved, ${counts.checked} checked, ${counts.failed} failed, ` +
      `${counts.untested} untested, ${counts.missing} missing, ${duration(elapsed)}`,
  );

  for (const issue of issues) console.error(`ERROR    ${issue}`);
  for (const warning of warnings) console.warn(`WARNING  ${warning}`);

  for (const result of results) {
    if (result.verdict === "failed" || result.verdict === "missing") {
      console.log(`  ${result.verdict.toUpperCase()}  ${result.key}`);
    }
  }

  const challengeSeconds = sumTimes(results.map((result) => Math.max(result.seconds, 0))) ?? 0;
  const failed = totals.failed > 0 || totals.missing > 0 || issues.length > 0;

  if (output === "local") {
    const summary = {
      total: plan.total,
      totals,
      elapsed_seconds: elapsed,
      challenge_seconds: challengeSeconds,
      solve_seconds: sumTimes(results.flatMap((result) => result.tests.map(solveSeconds))),
      issues,
      warnings,
      locked: plan.locked,
      build: plan.build,
      batches,
      results,
    };

    writeTables(directory, results);
    writeFileSync(join(directory, "summary.json"), JSON.stringify(summary) + "\n");
  }

  const { GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `totals=${JSON.stringify(totals)}\n`);
  if (GITHUB_STEP_SUMMARY) {
    appendFileSync(GITHUB_STEP_SUMMARY, markdown(data, plan, challengeSeconds) + "\n");
  }

  if (plan.config.cache.history !== "off" && (output === "local" || !failed)) {
    writeTimings(directory, results, batches, plan);
  }

  return Number(failed);
}
