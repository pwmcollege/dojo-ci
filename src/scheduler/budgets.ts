import type { Config, History, Script, Task } from "../types.ts";
import { completion, MinHeap, sum } from "./queue.ts";
import { executionLimit, OVERHEAD_MINUTES, RuntimeCosts } from "./runtime.ts";

const HOSTED_MINUTES = 360;
export const HOSTED_LIMIT = (HOSTED_MINUTES - OVERHEAD_MINUTES) * 60;

export function availableSeconds(timeoutMinutes: number, elapsedSeconds = 0) {
  return timeoutMinutes * 60 - Math.max(elapsedSeconds, OVERHEAD_MINUTES * 60);
}

export function minutes(seconds: number, overhead = OVERHEAD_MINUTES) {
  return Math.max(60, Math.ceil(seconds / 60) + overhead);
}

function attemptSeconds(script: Script) {
  if (!script.initTimeout || !script.timeout) return 0;
  const readiness = script.readyPort == null ? 0 : 30;
  return script.initTimeout + readiness + script.timeout;
}

export function scriptSeconds(script: Script) {
  return script.attempts * attemptSeconds(script);
}

// A retry can wait behind one attempt of each remaining script. Use the
// tighter of this FIFO bound and the longest chain plus shared work.
export function sharedSeconds(scripts: Script[], workers: number) {
  let total = 0;
  let longest = 0;
  let maxAttempts = 0;
  let maxTime = 0;

  for (const script of scripts) {
    const seconds = attemptSeconds(script);
    const cost = seconds * script.attempts;
    total += cost;
    longest = Math.max(longest, cost);
    maxAttempts = Math.max(maxAttempts, script.attempts);
    maxTime = Math.max(maxTime, seconds);
  }

  const chain = longest + (total - longest) / workers;
  const rounds = Math.ceil(scripts.length / workers) * maxAttempts * maxTime;
  return Math.min(chain, rounds);
}

export function budgetMinutes(
  tasks: Task[],
  config: Config,
  workers: number,
  hosted = true,
  history: History = {},
) {
  const requested = config.runtime["timeout-minutes"];
  if (requested === 0) return 0;
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("Expected a positive worker count");
  }

  const durations: number[] = [];
  for (const task of tasks) {
    const budgets = task.tests.map(scriptSeconds);
    if (budgets.includes(0)) return requested === "auto" ? 0 : requested;
    durations.push(sum(budgets));
  }

  const runtime = new RuntimeCosts(config, workers, history);
  const cost = tasks.length ? runtime.forBatch(tasks) : undefined;
  const estimate = minutes(completion(durations, cost?.workers ?? workers), cost?.overhead);
  if (requested !== "auto") {
    if (estimate > requested) console.log(`Estimated budget ${estimate}m  Timeout ${requested}m`);
    return requested;
  }

  if (hosted && estimate > HOSTED_MINUTES) {
    throw new Error(`Estimated budget ${estimate}m exceeds ${HOSTED_MINUTES}m`);
  }
  return estimate;
}

export function* splitChallenge(
  task: Task,
  limit: number,
  overhead = OVERHEAD_MINUTES,
): Generator<[Task, number]> {
  let scripts: Script[] = [];
  let seconds = 0;
  const unbounded: Script[] = [];

  for (const script of task.tests) {
    const cost = scriptSeconds(script);
    if (!cost) {
      unbounded.push(script);
      continue;
    }

    if (cost > limit) {
      const maximum = Math.floor(limit / attemptSeconds(script));
      throw new Error(
        `${task.key}/${script.id} needs ${minutes(cost, overhead)}m ` +
          `(hosted limit ${HOSTED_MINUTES}m, maximum ${maximum} full attempts)`,
      );
    }

    if (seconds + cost > limit) {
      yield [{ ...task, tests: scripts }, seconds];
      scripts = [];
      seconds = 0;
    }
    scripts.push(script);
    seconds += cost;
  }

  if (scripts.length) {
    yield [scripts.length === task.tests.length ? task : { ...task, tests: scripts }, seconds];
  }
  for (const test of unbounded) {
    yield [task.tests.length === 1 ? task : { ...task, tests: [test] }, 0];
  }
}

export function* fitJobs(
  jobs: Task[][],
  budgets: Map<Task, number>,
  runtime: RuntimeCosts,
  maximum: number,
): Generator<Task[]> {
  for (const job of jobs) {
    const profile = runtime.forBatch(job);
    const workers = profile.workers;
    const limit = executionLimit(maximum, profile);

    // A Docker-only task may fit right up to the host deadline. Keep it off
    // a shared VM if its boot allowance would make the task impossible.
    if (profile.guest && job.some((task) => budgets.get(task)! > limit)) {
      const guest = job.filter((task) => runtime.needsGuest(task));
      const host = job.filter((task) => !runtime.needsGuest(task));
      if (!guest.length || !host.length) throw new Error("Job exceeds the hosted runtime budget");
      yield* fitJobs([host, guest], budgets, runtime, maximum);
      continue;
    }

    if (job.length <= workers || limit === Infinity) {
      yield job;
      continue;
    }

    const costs = job.map((task) => budgets.get(task)!);
    if (costs.every((cost) => cost === costs[0])) {
      const capacity = costs[0] ? workers * Math.floor(limit / costs[0]) : job.length;
      for (let index = 0; index < job.length; index += capacity) {
        yield job.slice(index, index + capacity);
      }
      continue;
    }

    const loads = new MinHeap(Array<number>(workers).fill(0), (a, b) => a - b);
    let start = 0;
    for (const [index, cost] of costs.entries()) {
      if (loads.first + cost > limit) {
        yield job.slice(start, index);
        loads.items.fill(0);
        start = index;
      }
      loads.replace(loads.first + cost);
    }
    yield job.slice(start);
  }
}
