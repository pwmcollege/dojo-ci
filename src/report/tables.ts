import type { BatchMetrics, Result } from "../types.ts";
import { cell, code, codeCell, details, row, table } from "./sections.ts";
import {
  flaky,
  identifier,
  isSolve,
  labels,
  reasons,
  roundEven,
  solveSeconds,
  sumTimes,
} from "./results.ts";

function preciseTime(seconds?: number | null) {
  if (seconds == null || seconds < 0) return "—";

  const ms = roundEven(seconds * 1000);
  const minutes = Math.floor(ms / 60_000);
  const fraction = ((ms % 60_000) / 1000).toFixed(3);

  return minutes ? `${minutes}m ${fraction.padStart(6, "0")}s` : fraction + "s";
}

export function solutions(results: Result[]) {
  return results.flatMap((result) => {
    const tests = result.tests.filter(isSolve);
    if (!tests.length) return [];

    const seconds = sumTimes(tests.map(solveSeconds));
    const byName = Map.groupBy(tests, (test) => test.name);

    return [{ key: result.key, seconds, tests, byName }];
  });
}

type Solutions = ReturnType<typeof solutions>;

export function moduleTable(solves: Solutions) {
  const modules = Map.groupBy(solves, (result) => result.key.split("/", 1)[0]);
  const rows = [];

  for (const [module, challenges] of modules) {
    const passed = challenges.filter((result) =>
      result.tests.every((test) => test.verdict === "solved"),
    ).length;
    const seconds = sumTimes(challenges.map((result) => result.seconds));
    rows.push(`| ${code(module)} | ${passed} / ${challenges.length} | ${preciseTime(seconds)} |`);
  }

  return details(
    "modules",
    "Solve time by module",
    rows,
    "| Module | Solved | Solve time |\n| --- | ---: | ---: |\n",
  );
}

export function challengeTable(solves: Solutions) {
  const named = solves.some((result) => result.byName.size > 1);
  const variants = solves.some((result) => result.tests.some((test) => test.variant));
  const columns = ["Challenge"];
  if (named) columns.push("Solution");
  if (variants) columns.push("Variant");
  columns.push("Result", "Time");

  const groups = [];

  for (const result of solves.toSorted((a, b) => (b.seconds ?? 0) - (a.seconds ?? 0))) {
    const width = named && result.byName.size === 1 ? 2 : 1;
    const rows: string[] = [];

    for (const [name, tests] of result.byName) {
      for (const [index, test] of tests.entries()) {
        rows.push(
          row(
            codeCell(result.key, rows.length ? 0 : result.tests.length, width),
            result.byName.size > 1 && !index ? codeCell(name, tests.length) : "",
            variants ? codeCell(test.variant ?? "—") : "",
            cell(labels[test.verdict]),
            cell(preciseTime(solveSeconds(test))),
          ),
        );
      }
    }

    groups.push(rows);
  }

  return table("solutions", "Solve time by challenge", columns, groups);
}

function orderedTests(result: Result) {
  return result.tests.toSorted(
    (a, b) =>
      Number(a.scope === "private") - Number(b.scope === "private") ||
      Number(isSolve(a)) - Number(isSolve(b)) ||
      (a.name < b.name ? -1 : Number(a.name > b.name)),
  );
}

function hasReadiness(results: Result[]) {
  return results.some((result) =>
    result.tests.some((test) => test.details.some((attempt) => attempt.ready != null)),
  );
}

export function testTable(results: Result[]) {
  const variants = results.some((result) => result.tests.some((test) => test.variant));
  const readiness = hasReadiness(results);
  const columns = ["Challenge", "Scope", "Case"];
  if (variants) columns.push("Variant");
  columns.push("Result", "Attempts", "Init");
  if (readiness) columns.push("Ready");
  columns.push("Script", "Total");

  const groups = [];
  let count = 0;

  for (const result of results) {
    if (!result.tests.length) continue;
    const tests = orderedTests(result);
    const scopes = Map.groupBy(tests, (test) => test.scope);
    const cases = Map.groupBy(tests, (test) => test.scope + "/" + test.name);

    const rows = tests.map((test, index) => {
      const key = test.scope + "/" + test.name;
      const scope = test.scope === "private" ? "Private" : "Public";
      const scopeRows = scopes.get(test.scope)?.length ?? 0;
      const caseRows = cases.get(key)?.length ?? 0;
      scopes.delete(test.scope);
      cases.delete(key);

      const final = test.details.at(-1);
      return row(
        codeCell(result.key, index ? 0 : tests.length),
        cell(scope, scopeRows),
        codeCell(test.name, caseRows),
        variants ? codeCell(test.variant ?? "—") : "",
        cell(labels[test.verdict] + (flaky(test) ? " (flaky)" : "")),
        cell(test.attempts || "—"),
        cell(preciseTime(final?.init)),
        readiness ? cell(preciseTime(final?.ready)) : "",
        cell(preciseTime(final?.script)),
        cell(preciseTime(test.seconds)),
      );
    });

    groups.push(rows);
    count += rows.length;
  }

  return table("tests", `Tests (${count})`, columns, groups);
}

export function attemptTable(results: Result[], full: boolean) {
  const groups = [];
  const readiness = hasReadiness(results);
  const columns = ["Challenge", "Case", "Attempt", "Setup", "Init"];
  if (readiness) columns.push("Ready");
  columns.push("Script", "Cleanup", "Result");

  for (const result of results) {
    const tests = orderedTests(result).filter(
      (test) => test.details.length && (full || flaky(test) || test.verdict === "failed"),
    );

    const count = tests.reduce((n, test) => n + test.attempts, 0);
    const rows: string[] = [];

    for (const test of tests) {
      for (const [index, attempt] of test.details.entries()) {
        const reason = attempt.reason ? ` (${reasons[attempt.reason]})` : "";

        rows.push(
          row(
            codeCell(result.key, rows.length ? 0 : count),
            codeCell(identifier(test), index ? 0 : test.attempts),
            cell(index + 1),
            cell(preciseTime(attempt.setup)),
            cell(preciseTime(attempt.init)),
            readiness ? cell(preciseTime(attempt.ready)) : "",
            cell(preciseTime(attempt.script)),
            cell(preciseTime(attempt.cleanup)),
            cell(labels[attempt.verdict] + reason),
          ),
        );
      }
    }

    if (rows.length) groups.push(rows);
  }

  return table("attempts", "Attempt details", columns, groups);
}

export function runnerTable(batches: Record<string, BatchMetrics>) {
  const groups = Object.entries(batches).map(([batch, data]) => {
    const job = /^\d+$/.test(batch) ? "#" + batch.padStart(3, "0") : batch;
    const disk = data.peak_bytes ?? data.disk_bytes;

    return [
      row(
        cell(job),
        cell(data.challenges ?? "—"),
        cell(data.workers ?? "—"),
        cell(preciseTime(data.pull_seconds)),
        cell(preciseTime(data.setup_seconds)),
        cell(preciseTime(data.execution_seconds)),
        cell(disk != null ? `${(disk / 1024 ** 3).toFixed(2)} GiB` : "—"),
      ),
    ];
  });

  const columns = ["Job", "Challenges", "Workers", "Pull", "Setup", "Execution", "Disk"];
  return table("runners", "Runner statistics", columns, groups);
}
