import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { loadPlan } from "./plan-file.ts";
import { summarize } from "./report/index.ts";

const [directory, status] = process.argv.slice(2);

try {
  const plan = loadPlan(join(directory, "plan.json"));
  process.exitCode = await summarize(directory, status, plan, "github");
} catch (error) {
  console.error(error);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, "## Test summary\n\n🔴 Aggregation failed\n");
  }
  process.exitCode = 1;
}
