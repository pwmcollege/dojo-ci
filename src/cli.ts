import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPlan } from "./plan-file.ts";
import { help, options, overrides } from "./options.ts";
import { clearResults } from "./runner/outputs.ts";
import { inventory } from "./scope.ts";
import { loadConfig } from "./selection/index.ts";

function writeList(directory: string, file: string, lines: string[]) {
  writeFileSync(join(directory, file), lines.map((line) => line + "\n").join(""));
}

export async function main(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(help);
    return 0;
  }

  const args = options(argv);
  const { directory, dojo } = args;

  if (args.planFile && args.batch) {
    const plan = loadPlan(args.planFile);
    plan.config = overrides(plan.config, args);
    const keys = plan.batches[args.batch];
    if (!Array.isArray(keys)) throw new Error("Unknown job: " + args.batch);

    clearResults(directory, args.history, { id: args.batch, generation: plan.generation, keys });
    mkdirSync(directory, { recursive: true });

    const { executeBatch } = await import("./execution.ts");
    return executeBatch(args, plan, args.batch);
  }

  const config = overrides(loadConfig(dojo), args);
  const { entries, build } = await inventory(args, config);

  if (args.validate || args.packageOnly) {
    console.log(`Valid configuration  Challenges ${entries.length}`);
    if (!build) console.log("Package not checked. Use --platform to run the upstream builder.");
    if (build && args.values.results) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "build.json"), JSON.stringify(build, null, 2) + "\n");
    }
    return 0;
  }

  mkdirSync(directory, { recursive: true });
  const { planJobs, previousHistory, probes, savePlan } = await import("./planner.ts");
  const [history, images] = await Promise.all([
    previousHistory(args, config),
    probes(entries, config, !!build),
  ]);

  for (const info of Object.values(images)) {
    if (info.warning) console.warn("WARNING  " + info.warning);
  }

  const { plan, matrix, jobs } = planJobs(args, config, entries, history, images, build);

  if (!args.planning) clearResults(directory, args.history);
  savePlan(args, plan, matrix);
  if (args.planning) return 0;

  writeList(directory, "selected.txt", plan.selected);
  writeList(directory, "locked-tests.txt", plan.locked);
  writeList(directory, "untested.txt", plan.untested);

  const { executeBatch } = await import("./execution.ts");
  const { summarize } = await import("./report/index.ts");

  let status = jobs.length ? "success" : "skipped";
  for (const [index, tasks] of jobs.entries()) {
    const failed = await executeBatch(args, plan, matrix[index].id, tasks);
    if (failed) status = "failure";
  }

  return summarize(directory, status, plan);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, "error=" + message.replace(/[\r\n]+/g, " ") + "\n");
    }
    process.exitCode = 1;
  }
}
