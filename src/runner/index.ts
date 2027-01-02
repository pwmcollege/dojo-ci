import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Engine } from "../engine/index.ts";
import type { Attempt, BatchMetrics, History, Result, Task } from "../types.ts";

import { ScriptQueue, type Progress } from "./dispatch.ts";
import { attemptLog, printFailure, record } from "./logs.ts";
import { queueBudget, WorkerLimit } from "./workers.ts";

export interface RunnerOptions {
  dojo: string;
  directory: string;
  workers: number;
  adaptive: boolean;
  minutes: number;
  started: number;
  workflow?: boolean;
  history: History;
  metadata: BatchMetrics;
  engine: Pick<Engine, "run" | "discard">;
  onResult: (result: Result) => void;
}

async function advance(
  item: Progress,
  queue: ScriptQueue,
  options: RunnerOptions,
  limit?: WorkerLimit,
) {
  const { task } = item.challenge;
  const script = task.tests[item.index];
  const label = `${task.key}/${script.id}`;
  const { dojo, directory, engine } = options;

  let log: string | undefined;
  let detail: Attempt;
  const started = performance.now();

  try {
    log = attemptLog(directory, task, script, item.attempts.length);
    detail = await engine.run(dojo, task, script, log);
  } catch (error) {
    console.error(`ERROR    ${label}  (${error})`);
    detail = { verdict: "failed", reason: "infrastructure", retryable: false };
  }

  const seconds = (performance.now() - started) / 1000;
  limit?.observe(detail.setup);

  const { retry, result, release } = queue.finish(item, detail, seconds);

  if (detail.verdict === "failed") {
    printFailure(label, item.attempts.length, detail, log, retry);
  }

  if (!result) return;

  if (release) engine.discard(dojo, release);
  record(result, options.workflow ? undefined : directory);
  options.onResult(result);
}

async function dispatch(
  queue: ScriptQueue,
  options: RunnerOptions,
  fullSpeedAt: number,
  limit?: WorkerLimit,
) {
  const { metadata } = options;
  let pending = 0;
  let failure: Error | undefined;
  let wake = Promise.withResolvers<void>();

  async function launch(item: Progress) {
    try {
      await advance(item, queue, options, limit);
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
    } finally {
      pending--;
      wake.resolve();
    }
  }

  metadata.workers = 0;

  while (pending || (queue.available && !failure)) {
    const throttled = limit && performance.now() < fullSpeedAt && queue.available && !failure;
    const slots = throttled ? limit.adjust() : queue.capacity;

    while (!failure && queue.available && pending < slots) {
      pending++;
      void launch(queue.take());
    }

    metadata.workers = Math.max(metadata.workers, pending);

    const timer =
      queue.available && slots < queue.capacity
        ? setTimeout(wake.resolve, Math.min(1000, fullSpeedAt - performance.now()))
        : undefined;

    await wake.promise;
    clearTimeout(timer);
    wake = Promise.withResolvers<void>();
  }

  if (failure) throw failure;
}

export async function runTasks(tasks: Task[], options: RunnerOptions): Promise<void> {
  const { workers, minutes, started, adaptive, history, metadata, directory } = options;

  if (!tasks.length) return;
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("Expected a positive worker count");
  }

  const folders = options.workflow ? ["logs"] : ["logs", "time", "status"];
  for (const subdirectory of folders) {
    mkdirSync(join(directory, subdirectory), { recursive: true });
  }

  const elapsed = Date.now() / 1000 - started;
  const budget = queueBudget(tasks, workers, minutes, elapsed);
  const fullSpeedAt = performance.now() + budget.slack * 1000;
  const queue = new ScriptQueue(tasks, workers, history, budget.shared);

  let limit: WorkerLimit | undefined;

  if (adaptive && queue.capacity > 1) {
    const hints = history.images?.[metadata.image ?? tasks[0].image];
    limit = new WorkerLimit(queue.capacity, { ...hints, ...metadata }, metadata);
  }

  await dispatch(queue, options, fullSpeedAt, limit);

  if (limit) {
    if (queue.capacity === workers) metadata.worker_hint = limit.limit;
    if (limit.startup !== undefined) metadata.startup_seconds = Number(limit.startup.toFixed(4));
  }
}
