import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { BatchMetrics, MatrixPlan } from "../types.ts";
import { ensureImage, ImageError, verifyReserve, workerCount } from "./prepare.ts";
import { exitSnapshot } from "./storage.ts";

interface Preparation {
  generation: string;
  batch: string;
  image: string;
  reserve: number | "auto";
  metadata?: BatchMetrics;
  error?: string;
}

async function prepare(plan: MatrixPlan, batch: string): Promise<Preparation> {
  const { image, tests } = plan.details[batch];
  const { config, generation } = plan;
  const scripts = Object.values(tests).reduce((count, group) => count + group.length, 0);
  const workers = Math.min(workerCount(config.scheduler.workers), scripts);

  const result: Preparation = {
    generation,
    batch,
    image,
    reserve: config.storage["disk-reserve-gib"],
  };

  try {
    result.metadata = await ensureImage(image, config, plan.images[image], workers);
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    if (error instanceof ImageError) result.metadata = error.metadata;
  }

  return result;
}

function logPath(path: string) {
  return path.replace(/\.json$/, ".log");
}

function start(file: string, batch: string, path: string) {
  const env = process.env.GITHUB_ENV;
  if (!env) throw new Error("Missing GITHUB_ENV");

  rmSync(path, { force: true });
  const log = openSync(logPath(path), "w");
  try {
    const child = spawn(process.execPath, [import.meta.filename, file, batch, "--prepare"], {
      detached: true,
      stdio: ["ignore", log, log],
    });
    child.unref();

    if (!child.pid) throw new Error("Unable to start image preparation");
    writeFileSync(path + ".pid", String(child.pid));
    appendFileSync(env, `DOJO_CI_IMAGE=${path}\n`);
  } finally {
    closeSync(log);
  }
}

function workerActive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;

  try {
    if (process.platform === "linux") {
      const state = readFileSync(`/proc/${pid}/status`, "utf8");
      return !/^State:\s+Z/m.test(state);
    }

    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForImage(path: string) {
  if (existsSync(path)) return;
  const pid = Number(readFileSync(path + ".pid", "utf8"));

  await new Promise<void>((resolve, reject) => {
    const watcher = watch(dirname(path), check);
    const timer = setInterval(check, 1000);
    watcher.on("error", stop);

    function stop(error?: Error) {
      watcher.close();
      clearInterval(timer);
      if (error) reject(error);
      else resolve();
    }

    function check() {
      if (existsSync(path) || !workerActive(pid)) stop();
    }

    check();
  });
}

export async function preparedImage(
  path: string,
  image: string,
  reference: string | undefined,
  generation: string | undefined,
  batch: string | undefined,
  snapshot = exitSnapshot,
): Promise<BatchMetrics> {
  const started = performance.now();

  let result: Preparation;
  try {
    await waitForImage(path);
    result = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ImageError(`Image preparation interrupted for ${image}`);
  } finally {
    if (existsSync(logPath(path))) process.stdout.write(readFileSync(logPath(path)));
  }

  if (
    !generation ||
    !batch ||
    result?.generation !== generation ||
    result.batch !== batch ||
    result.image !== image
  ) {
    throw new ImageError("Prepared image differs from job assignment");
  }

  const metadata = result.metadata ?? {};
  metadata.image_wait_seconds = Math.round(performance.now() - started) / 1000;

  if (result.error) throw new ImageError(result.error, metadata);

  if (
    metadata.image !== image ||
    !metadata.reference ||
    (reference && metadata.reference !== reference) ||
    !metadata.image_id ||
    !metadata.storage
  ) {
    throw new ImageError(`Missing or mismatched image metadata for ${image}`, metadata);
  }

  const ready = await snapshot();
  metadata.storage.ready = ready;
  verifyReserve(metadata, ready, result.reserve, "during setup for");
  return metadata;
}

if (import.meta.main) {
  const [file, batch, mode] = process.argv.slice(2);
  const path = join(dirname(file), `image-${batch}.json`);

  if (mode === "--prepare") {
    try {
      const plan: MatrixPlan = JSON.parse(readFileSync(file, "utf8"));
      if (!plan.details?.[batch]) throw new Error("Unknown image preparation job: " + batch);
      const result = await prepare(plan, batch);

      writeFileSync(path + ".tmp", JSON.stringify(result));
      renameSync(path + ".tmp", path);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  } else {
    start(file, batch, path);
  }
}
