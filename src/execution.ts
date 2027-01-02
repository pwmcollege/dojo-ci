import { join } from "node:path";

import { assignedTasks } from "./assignments.ts";
import { openRuntime } from "./engine/runtime.ts";
import {
  exitSnapshot,
  ImageError,
  prepareImage,
  trackStorage,
  workerCount,
} from "./images/index.ts";
import { stageFiles } from "./platform/generated.ts";
import { Checkpoint } from "./report/index.ts";
import { runTasks } from "./runner/index.ts";

import type { Options } from "./options.ts";
import type { BatchMetrics, MatrixPlan, Result, RuntimeProfile, Task } from "./types.ts";

function elapsed(start: number) {
  return Math.max(0, Date.now() / 1000 - start);
}

function missing(key: string): Result {
  return { key, verdict: "missing", seconds: -1, attempts: 0, tests: [] };
}

export async function executeBatch(
  args: Options,
  plan: MatrixPlan,
  batch: string,
  localTasks?: Task[],
) {
  const assignment = plan.details[batch];
  if (!assignment) throw new Error("Unknown job: " + batch);

  const { image, timeout } = assignment;
  const { config, generation } = plan;
  const results: Result[] = [];
  const issues: string[] = [];

  const started = Number(process.env.DOJO_CI_JOB_START) || Date.now() / 1000;
  const path = join(args.directory, "results-" + batch + ".json");
  const checkpoint = new Checkpoint(path, generation, batch, started);
  const metadata: BatchMetrics = { image, challenges: plan.batches[batch].length };
  checkpoint.write(results, issues, metadata);

  let executionStart: number | undefined;

  try {
    using staged = await stageFiles(args.dojo, plan, batch);
    const tasks =
      localTasks && !plan.build ? localTasks : assignedTasks(args.dojo, plan, batch, staged?.files);
    const count = tasks.reduce((total, task) => total + task.tests.length, 0);
    const capacity = workerCount(config.scheduler.workers);
    const workers = Math.min(capacity, count);
    metadata.workers = workers;

    if (!localTasks) {
      process.env.DOJO_CI_GENERATION = generation;
      process.env.BATCH = batch;
    }

    const prepared = await prepareImage(image, config, plan.images, workers);
    Object.assign(metadata, prepared);

    const runnable = tasks.map((task) => ({ ...task, image: prepared.reference ?? image }));
    const runtime = await openRuntime(
      runnable,
      config.runtime.engine,
      config.cache.archives !== "off",
      {
        image: prepared.reference ?? image,
        imageId: prepared.image_id,
        workers,
        reserve: prepared.reserve_bytes ?? 0,
        store: prepared.storage?.before?.store,
      },
    );
    const { engine } = runtime;
    const slots = Math.min(capacity, runtime.guestCapacity ?? capacity);
    const history = plan.history ?? {};

    if (engine.name === "firecracker") {
      metadata.guest_capacity = runtime.guestCapacity;
      metadata.fallback_profile = runtime.fallbackProfile;
      if (slots < workers) metadata.worker_hint = slots;
    } else {
      const profiles = tasks.map<RuntimeProfile>((task) =>
        task.privileged ? "legacy" : "standard",
      );
      metadata.host_profiles = [...new Set(profiles)];
    }

    metadata.engine = engine.name;
    metadata.setup_seconds = Math.max(0, elapsed(started) - (metadata.pull_seconds ?? 0));
    executionStart = Date.now() / 1000;
    const stop = trackStorage(metadata);

    try {
      console.log(`Engine ${engine.name}  Workers ${Math.min(slots, count)}  Scripts ${count}`);
      await runTasks(runtime.tasks, {
        dojo: args.dojo,
        directory: args.directory,
        workers: slots,
        adaptive: !config.scheduler.workers,
        minutes: timeout,
        started,
        workflow: args.workflow,
        history:
          engine.name === "firecracker" ? { ...history, images: history.firecracker } : history,
        metadata,
        engine,
        onResult(result) {
          results.push(result);
          metadata.execution_seconds = elapsed(executionStart!);
          checkpoint.write(results, issues, metadata);
        },
      });
    } finally {
      stop();
      await engine.close();
    }
  } catch (error) {
    if (error instanceof ImageError) Object.assign(metadata, error.metadata);
    const reason = error instanceof Error ? error.message : String(error);
    console.error("ERROR  " + reason);
    issues.push(reason);
  }

  const finished = new Set(results.map(({ key }) => key));
  for (const key of plan.batches[batch]) {
    if (!finished.has(key)) results.push(missing(key));
  }

  if (executionStart) metadata.execution_seconds = elapsed(executionStart);
  metadata.exit_storage = await exitSnapshot();
  checkpoint.write(results, issues, metadata, true);

  return Number(
    issues.length > 0 || results.some(({ verdict }) => ["failed", "missing"].includes(verdict)),
  );
}
