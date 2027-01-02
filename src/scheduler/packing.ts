import type { Task } from "../types.ts";
import { scriptSeconds } from "./budgets.ts";
import { compareKeys, MATRIX_LIMIT } from "./baseline.ts";
import { Forecast, needsUnlock } from "./forecast.ts";
import { evaluate, MinHeap, peak, sum, type Candidate, type Job } from "./queue.ts";
import { executionLimit } from "./runtime.ts";

function poolKey(task: Task, model: Forecast, isolated: Set<string>) {
  return JSON.stringify([
    task.image,
    model.costs.needsGuest(task) ? "firecracker" : task.privileged,
    isolated.has(task.key) ? task.key : "",
    model.budgets.get(task) === 0,
  ]);
}

function splitMixed(model: Forecast, isolated: Set<string>) {
  const parts = new Map<Task, number>();
  for (const [task, budget] of model.budgets) {
    if (isolated.has(task.key) || task.tests.length === 1) {
      parts.set(task, budget);
      continue;
    }
    const locked = task.tests.filter((test) => test.needsUnlock);
    if (!locked.length || locked.length === task.tests.length) {
      parts.set(task, budget);
      continue;
    }
    const plain = task.tests.filter((test) => !test.needsUnlock);
    const lockedBudget = sum(locked.map(scriptSeconds));
    parts.set({ ...task, tests: locked }, lockedBudget);
    parts.set({ ...task, tests: plain }, budget - lockedBudget);
  }
  return parts;
}

function minimumJobs(tasks: Task[], model: Forecast, limit: number) {
  const counts = new Map<string, number>();
  for (const task of tasks) counts.set(task.key, (counts.get(task.key) ?? 0) + 1);
  const repeats = peak(Array.from(counts.values()));

  if (!Number.isFinite(limit) || !model.budgets.get(tasks[0])) return repeats;
  const workers = model.costs.forBatch(tasks).workers;
  const budgets = tasks.map((task) => model.budgets.get(task)!);
  if (budgets.every((cost) => cost === budgets[0])) {
    const slots = workers * Math.floor(limit / budgets[0]);
    return Math.max(repeats, Math.ceil(tasks.length / slots));
  }
  return Math.max(repeats, Math.ceil(sum(budgets) / (limit * workers)));
}

// Keep sibling splits out of the same batch by holding their slots
// off the heap until every part of a challenge has been placed.
function distribute(tasks: Task[], bins: Task[][], model: Forecast, weighted: boolean) {
  const duration = (task: Task) => model.durations.get(task)!;
  const groups = Map.groupBy(tasks, (task) => task.key);
  const siblings = Array.from(groups.values(), (group) =>
    group.sort((a, b) => duration(b) - duration(a)),
  );
  siblings.sort(
    (a, b) =>
      b.length - a.length || duration(b[0]) - duration(a[0]) || compareKeys(a[0].key, b[0].key),
  );

  const workers = bins.map((batch, index) => ({
    index,
    batch,
    load: sum(batch.map(duration)),
    used: new Set(batch.map((task) => task.key)),
  }));
  const available = new MinHeap(workers, (a, b) => {
    const count = a.batch.length - b.batch.length;
    const load = a.load - b.load;
    return (weighted ? load || count : count || load) || a.index - b.index;
  });

  for (const group of siblings) {
    const pending: typeof workers = [];
    for (const task of group) {
      while (available.items.length && available.first.used.has(task.key)) {
        pending.push(available.pop());
      }
      if (!available.items.length) return false;

      const worker = available.pop();
      worker.batch.push(task);
      worker.load += duration(task);
      pending.push(worker);
    }
    for (const worker of pending) available.push(worker);
  }
  return true;
}

function pack(tasks: Task[], count: number, model: Forecast, limit: number, weighted: boolean) {
  const bins = Array.from({ length: count }, (): Task[] => []);
  const encrypted = tasks.filter(needsUnlock);
  const plain = tasks.filter((task) => !needsUnlock(task));

  if (encrypted.length) {
    const density = Math.ceil(tasks.length / count);
    const width = Math.max(
      minimumJobs(encrypted, model, limit),
      Math.ceil(encrypted.length / density),
    );
    if (!distribute(encrypted, bins.slice(0, width), model, weighted)) return;
  }

  if (plain.length && !distribute(plain, bins, model, weighted)) return;

  const jobs: Job[] = [];
  for (const batch of bins) {
    if (!batch.length) return;
    batch.sort(
      (a, b) =>
        model.budgets.get(b)! - model.budgets.get(a)! ||
        model.durations.get(b)! - model.durations.get(a)! ||
        compareKeys(a.key, b.key),
    );
    const job = model.job(batch);
    if (job.budget > limit) return;
    jobs.push(job);
  }
  return jobs;
}

function* layouts(
  model: Forecast,
  counts: Map<string, number>,
  isolated: Set<string>,
  limit: number,
  floor: number,
) {
  const groups = Map.groupBy(model.budgets.keys(), (task) => poolKey(task, model, isolated));
  const pools = Array.from(groups.entries()).sort(([a], [b]) => compareKeys(a, b));

  const minimum: number[] = [];
  const current: number[] = [];
  const capacity: number[] = [];
  const limits: number[] = [];
  for (const [key, tasks] of pools) {
    const runtime = model.costs.forBatch(tasks);
    const ceiling = executionLimit(limit, runtime);
    limits.push(ceiling);
    const low = minimumJobs(tasks, model, ceiling);
    minimum.push(low);
    current.push(Math.max(low, counts.get(key) ?? 0));
    const scripts = tasks.reduce((total, task) => total + task.tests.length, 0);
    const width = Math.ceil(scripts / runtime.capacity);
    capacity.push(Math.max(low, Math.min(width, tasks.length)));
  }

  const strategies = new Set(model.durations.values()).size === 1 ? [false] : [false, true];
  const seen = new Set<string>();
  for (const widths of [minimum, current, capacity]) {
    const size = sum(widths);
    const id = widths.join(",");
    if (size < floor || size > MATRIX_LIMIT || seen.has(id)) continue;
    seen.add(id);

    for (const weighted of strategies) {
      const jobs: Job[] = [];
      for (const [index, [, tasks]] of pools.entries()) {
        const group = pack(tasks, widths[index], model, limits[index], weighted);
        if (!group) break;
        jobs.push(...group);
      }
      if (jobs.length === size) yield evaluate(jobs, model.config.scheduler["max-parallel"]);
    }
  }
}

export function* repack(
  best: Candidate | undefined,
  model: Forecast,
  isolated: Set<string>,
  limit: number,
  floor: number,
) {
  const counts = new Map<string, number>();
  for (const job of best?.jobs ?? []) {
    const key = poolKey(job.tasks[0], model, isolated);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const tasks = Array.from(model.budgets.keys());
  const hasPlain = tasks.some((task) => !needsUnlock(task));
  const hasSplits = new Set(tasks.map((task) => task.key)).size < tasks.length;
  if (hasPlain || hasSplits) yield* layouts(model, counts, isolated, limit, floor);

  const split = splitMixed(model, isolated);
  if (split.size !== tasks.length) {
    yield* layouts(model.withBudgets(split), counts, isolated, limit, floor);
  }
}
