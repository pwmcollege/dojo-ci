import { parseCaseId } from "../cases.ts";
import type { BuildInfo, MatrixPlan, Result, TestResult, Verdict } from "../types.ts";
import type { Aggregation } from "./aggregate.ts";
import { flaky, identifier, labels } from "./results.ts";
import { bullets, code, details, fitSummary, type Section } from "./sections.ts";
import {
  attemptTable,
  challengeTable,
  moduleTable,
  runnerTable,
  solutions,
  testTable,
} from "./tables.ts";

export function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds) % 60;
  return minutes ? `${minutes}m ${String(rest).padStart(2, "0")}s` : `${rest}s`;
}

function packageLine(build: BuildInfo) {
  const { paths, images, compressed } = build;
  const size =
    compressed < 1024 ** 2
      ? `${Math.round(compressed / 1024)} KiB`
      : `${(compressed / 1024 ** 2).toFixed(1)} MiB`;

  const parts = [
    "**Package passed**",
    `${paths} ${paths === 1 ? "path" : "paths"}`,
    `${images} ${images === 1 ? "image" : "images"}`,
    paths ? size + " compressed" : "Metadata only",
  ];

  return parts.join(" &nbsp; ");
}

function missingTest(id: string, variants?: string[]): TestResult {
  return {
    ...parseCaseId(id, variants),
    verdict: "missing",
    attempts: 0,
    seconds: -1,
    details: [],
  };
}

function displayTests(result: Result, plan: MatrixPlan) {
  const scripts = plan.scripts[result.key];
  if (!scripts || (result.verdict !== "missing" && result.verdict !== "failed")) return result;

  const recorded = new Map(result.tests.map((test) => [identifier(test), test]));
  const tests = scripts.map(
    (id) => recorded.get(id) ?? missingTest(id, plan.variants?.[result.key]),
  );
  return { ...result, tests };
}

function sections(data: Aggregation, plan: MatrixPlan) {
  const { issues, warnings, batches } = data;
  const results = data.results.map((result) => displayTests(result, plan));
  const mode = plan.config.summary.mode;
  const blocks: Section[] = [];

  if (issues.length) blocks.push(bullets("errors", "Job errors", issues));
  if (warnings.length) blocks.push(bullets("warnings", "Warnings", warnings));

  const failed = results
    .filter((result) => result.verdict === "failed")
    .map((result) => code(result.key));
  if (failed.length) blocks.push(bullets("failures", "Failed", failed));

  const retried = results.flatMap((result) =>
    result.tests
      .filter(flaky)
      .map((test) => `${code(result.key)} ${code(identifier(test))} (attempt ${test.attempts})`),
  );
  if (retried.length) blocks.push(bullets("flaky tests", "Flaky tests", retried));

  const imports = plan.build?.imports;
  if (imports?.length) {
    blocks.push(
      details(
        "imports",
        `Unresolved imports (${imports.length})`,
        imports.map((name) => "- " + code(name)),
      ),
    );
  }

  const solves = solutions(results);
  if (solves.length) blocks.push(moduleTable(solves));

  if (mode === "compact") return blocks;
  if (solves.length) blocks.push(challengeTable(solves));

  if (results.some((result) => result.tests.length)) {
    blocks.push(testTable(results));
    const attempts = attemptTable(results, mode === "full");
    if (attempts.groups.length) blocks.push(attempts);
  }

  const unavailable = results
    .filter((result) => result.verdict === "untested" || result.verdict === "missing")
    .map((result) => `| ${code(result.key)} | ${labels[result.verdict]} |`);

  if (unavailable.length) {
    blocks.push(
      details(
        "challenges",
        `Coverage (${unavailable.length})`,
        unavailable,
        "| Challenge | Result |\n| --- | --- |\n",
      ),
    );
  }

  if (plan.locked.length) {
    const label = plan.locked.some((name) => name.split("/")[2] === "public")
      ? "Locked tests"
      : "Locked private tests";

    blocks.push(
      details(
        "locked tests",
        `${label} (${plan.locked.length})`,
        plan.locked.map((name) => "- " + code(name)),
      ),
    );
  }

  if (Object.keys(batches).length) blocks.push(runnerTable(batches));
  return blocks;
}

export function markdown(data: Aggregation, plan: MatrixPlan, challengeSeconds: number) {
  const { counts, totals, elapsed } = data;
  const badges = Object.entries(labels).map(
    ([key, label]) => `${label} **${counts[key as Verdict]}**`,
  );

  const metrics = [
    `Tested **${totals.tested}/${plan.total}**`,
    `Passed **${totals.passed}**`,
    `Elapsed **${duration(elapsed)}**`,
    `Challenge time **${duration(challengeSeconds)}**`,
  ];

  if (totals.flaky) metrics.push(`Flaky tests **${totals.flaky}**`);

  const header = ["## Test summary", badges.join(" &nbsp; "), metrics.join(" &nbsp; ")];
  if (plan.build) header.push(packageLine(plan.build));
  if (!totals.selected) header.push("No affected challenges");

  return fitSummary(header.join("\n\n"), sections(data, plan));
}
