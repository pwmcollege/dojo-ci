import type { Config, History, ImageInfo, Task } from "../types.ts";
import { isolated } from "../selection/config.ts";
import { fitJobs, HOSTED_LIMIT, splitChallenge } from "./budgets.ts";
import { baselineSchedule, compareKeys, groupTasks, MATRIX_LIMIT, type Part } from "./baseline.ts";
import { Forecast, needsUnlock } from "./forecast.ts";
import { repack } from "./packing.ts";
import { evaluate, lanes, launch, peak, type Candidate } from "./queue.ts";
import { executionLimit, GIB, RuntimeCosts } from "./runtime.ts";
import { candidates, choose, tolerance, type SearchStats } from "./search.ts";

export { budgetMinutes } from "./budgets.ts";
export { MATRIX_LIMIT } from "./baseline.ts";

export interface AllocationOptions {
  config: Config;
  workers: number;
  isolate?: string[];
  history?: History;
  images?: Record<string, ImageInfo>;
  hosted?: boolean;
  explain?: boolean;
}

function explainAllocation(
  best: Candidate,
  jobs: Candidate["jobs"],
  settings: Config["scheduler"],
  stats: SearchStats,
) {
  const parallel = settings["max-parallel"];
  const { queues, loads } = lanes(jobs, parallel);
  const longest = peak(loads);
  const critical = queues[loads.indexOf(longest)];
  const path = critical.map((i) => "#" + String(i + 1).padStart(3, "0")).join(" → ");

  console.log(
    `Objective ${settings.objective}  Search ${stats.method}  Schedules ${stats.evaluated}  Pruned ${stats.pruned}`,
  );
  console.log(
    `Jobs ${jobs.length}  Parallel ${parallel}  Estimated ${best.elapsed.toFixed(1)}s  ` +
      `Runner time ${best.runnerSeconds.toFixed(1)}s  Known downloads ${(best.download / GIB).toFixed(2)} GiB`,
  );
  console.log(`Critical path ${path}  ${longest.toFixed(1)}s`);
}

export function allocate(tasks: Task[], options: AllocationOptions): Task[][] {
  const {
    config,
    workers,
    isolate = [],
    history = {},
    images = {},
    hosted = true,
    explain = false,
  } = options;
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("Expected a positive worker count");
  }

  const settings = config.scheduler;
  const limit = hosted ? HOSTED_LIMIT : Infinity;
  const runtime = new RuntimeCosts(config, workers, history, images);
  const separate = new Set(isolate);
  const parts = new Map<Task, Part>();
  const budgets = new Map<Task, number>();

  for (const task of tasks) {
    if (isolated(config, task.key)) separate.add(task.key);
    let bounded = 0;
    let unbounded = 0;
    const profile = runtime.forBatch([task]);
    const maximum = executionLimit(limit, profile);
    for (const [part, budget] of splitChallenge(task, maximum, profile.overhead)) {
      budgets.set(part, budget);
      parts.set(part, { index: budget ? bounded++ : unbounded++, unbounded: !budget });
      if (explain && bounded + unbounded > 1) {
        console.log(`Split ${task.key}  Part ${bounded + unbounded}  Tests ${part.tests.length}`);
      }
    }
  }
  if (!parts.size) return [];

  const target = settings["target-jobs"];
  const size = settings["challenges-per-job"];
  const manual = target > 0 || size > 0;
  const slots = Math.min(target || MATRIX_LIMIT, MATRIX_LIMIT);
  const groups = groupTasks(parts, separate, slots, manual ? 0 : workers, runtime);
  const initial = baselineSchedule(groups, slots, target, size);
  const fitted = Array.from(fitJobs(initial, budgets, runtime, limit));

  if (manual && fitted.length <= MATRIX_LIMIT) {
    if (explain) console.log(`Manual allocation  Jobs ${fitted.length}  Workers ${workers}`);
    return fitted;
  }

  const parallel = settings["max-parallel"];
  const model = new Forecast(workers, budgets, history, images, config, runtime);

  // A second runner cannot shorten one concurrent wave with a common setup cost.
  if (fitted.length === 1 && model.fitsOneWave(fitted[0])) {
    const job = fitted[0].toSorted(
      (a, b) => model.durations.get(b)! - model.durations.get(a)! || compareKeys(a.key, b.key),
    );
    if (explain) {
      const result = evaluate([model.job(job)], parallel);
      explainAllocation(result, result.jobs, settings, {
        method: "single-wave",
        evaluated: 1,
        pruned: 0,
      });
    }
    return [job];
  }

  const baseline =
    fitted.length <= MATRIX_LIMIT
      ? evaluate(
          fitted.map((job) => model.job(job)),
          parallel,
        )
      : undefined;
  const floor = model.imageCount === 1 ? Math.min(initial.length, parallel) : 1;
  const stats: SearchStats = { method: "branch-and-bound", evaluated: 0, pruned: 0 };
  const mixed = !manual && tasks.some(needsUnlock);

  function optimize(pools: Task[][], minimum: number) {
    function* alternatives(best?: Candidate) {
      for (const option of repack(best, model, separate, limit, minimum)) {
        stats.evaluated++;
        yield option;
      }
    }
    const options = candidates(pools, model, minimum, limit, stats);
    return choose(options, baseline, tolerance(settings), mixed ? alternatives : undefined);
  }

  const best = optimize(groups, floor) ?? optimize(groupTasks(parts, separate, 0), 1);
  if (!best) throw new Error(`Execution budgets exceed the ${MATRIX_LIMIT}-job matrix limit`);

  const jobs = launch(best.jobs, parallel);
  if (explain) explainAllocation(best, jobs, settings, stats);
  return jobs.map((job) => job.tasks);
}
