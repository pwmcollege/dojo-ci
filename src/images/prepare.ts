import { availableParallelism } from "node:os";

import type { BatchMetrics, Config, ImageInfo } from "../types.ts";
import { docker, inspectImages, platform, runtimeReference } from "./registry.ts";
import {
  cleanupSdks,
  estimateSpace,
  exitSnapshot,
  formatSize,
  trackStorage,
  usedBytes,
} from "./storage.ts";
import type { DiskSnapshot } from "./storage.ts";

export class ImageError extends Error {
  readonly metadata: BatchMetrics;

  constructor(message: string, metadata: BatchMetrics = {}) {
    super(message);
    this.metadata = metadata;
  }
}

export function workerCount(requested: number) {
  return requested || Math.min(16, availableParallelism() * 4);
}

export function verifyReserve(
  metadata: BatchMetrics,
  snapshot: DiskSnapshot | null,
  reserve: number | "auto",
  stage: string,
) {
  const required = metadata.reserve_bytes;
  if (!snapshot || reserve === "auto" || typeof required !== "number") return;

  if (snapshot.free_bytes < required) {
    throw new ImageError(
      `Insufficient space ${stage} ${metadata.image} (${formatSize(required)} reserved, ${formatSize(snapshot.free_bytes)} free)`,
      metadata,
    );
  }
}

const system = { command: docker, snapshot: exitSnapshot, cleanup: cleanupSdks };
type ImageOptions = Pick<Config, "storage" | "images">;
type PullMetrics = BatchMetrics & {
  reference: string;
  storage: NonNullable<BatchMetrics["storage"]>;
};

async function checkSpace(
  image: string,
  pull: boolean,
  config: ImageOptions,
  workers: number,
  metadata: ImageInfo | undefined,
  host: typeof system,
) {
  const { "disk-cleanup": cleanup, "disk-reserve-gib": reserve } = config.storage;
  let snapshot = await host.snapshot();
  if (pull && snapshot && !metadata) {
    metadata = (await inspectImages([image], host.command))[image];
  }

  const bytes = pull ? (metadata?.estimate_bytes ?? null) : 0;
  const space = estimateSpace(snapshot, bytes, reserve, workers, metadata ?? {});
  const storage: NonNullable<BatchMetrics["storage"]> = { before: snapshot };
  const result: PullMetrics = {
    image,
    reference: runtimeReference(image, metadata),
    platform,
    digest: metadata?.digest,
    index_digest: metadata?.index_digest ?? image.split("@")[1],
    image_id: null,
    workers,
    pulled: false,
    pull_seconds: 0,
    estimate_bytes: bytes,
    estimated_disk_bytes: space.image,
    reserve_bytes: space.reserve,
    cleanup: false,
    storage,
  };

  const pressure = snapshot && space.needsCleanup(snapshot.free_bytes);
  if (cleanup === "always" || (cleanup === "auto" && pressure)) {
    try {
      result.cleanup = await host.cleanup();
    } catch (error) {
      throw new ImageError(`SDK cleanup failed for ${image} (${String(error)})`, result);
    }

    if (result.cleanup) {
      snapshot = await host.snapshot();
      storage.after_cleanup = snapshot;
    }
  }

  if (!snapshot) return result;

  const transfer = bytes === null ? "unknown size" : `${formatSize(bytes)} in registry`;
  const usage = [
    pull ? transfer : "cached",
    `${formatSize(space.reserve)} reserved`,
    `${formatSize(snapshot.free_bytes)} free on ${snapshot.store}`,
  ];

  if (space.insufficient(snapshot.free_bytes)) {
    throw new ImageError(`Insufficient space for ${image} (${usage.join(", ")})`, result);
  }

  if (space.image !== null) usage.push(`${formatSize(space.image)} estimated on disk`);
  console.log(`Image size: ${image} (${usage.join(", ")})`);

  if (space.needsCleanup(snapshot.free_bytes)) {
    console.warn(`Estimated disk usage exceeds available space for ${image}`);
  }

  return result;
}

async function pullImage(result: PullMetrics, host: typeof system) {
  const { reference } = result;
  console.log(`Pulling ${reference}`);

  const stop = trackStorage(result, true);
  const start = performance.now();

  try {
    await host.command("pull", "--platform", platform, "-q", reference);
    result.pulled = true;
  } catch (error) {
    const { stderr, code } = error as { stderr?: string; code?: number };
    const reason = stderr?.trim().split("\n").at(-1) || String(error);

    if (stderr) console.error(stderr);
    throw new ImageError(`Pull failed for ${reference} (exit ${code}). ${reason}`, result);
  } finally {
    result.pull_seconds = Math.round(performance.now() - start) / 1000;
    result.storage.after_pull = await host.snapshot();
    stop();
  }
}

export async function localImage(reference: string, command = docker) {
  const inspect = ["image", "inspect"];

  try {
    return await command(...inspect, "--platform", platform, "--format", "{{.Id}}", reference);
  } catch (error) {
    if (!/unknown flag: --platform|--platform"? requires API version/i.test(String(error))) {
      return null;
    }
  }

  const format = "{{.Os}}/{{.Architecture}} {{.Id}}";
  const output = await command(...inspect, "--format", format, reference).catch(() => "");
  const [target, id] = output.split(" ");

  return target === platform ? id : null;
}

export async function ensureImage(
  image: string,
  config: ImageOptions,
  metadata: ImageInfo | undefined,
  workers: number,
  host = system,
): Promise<BatchMetrics> {
  if (metadata?.error) throw new ImageError(metadata.error, { image });

  const reuse = config.images["pull-policy"] === "missing";
  let id = reuse ? await localImage(runtimeReference(image, metadata), host.command) : null;

  const result = await checkSpace(image, !id, config, workers, metadata, host);
  const { reference, storage } = result;

  if (!id) {
    await pullImage(result, host);

    const before = storage.after_cleanup ?? storage.before;
    const after = storage.after_pull ?? null;
    result.disk_bytes = usedBytes(before, after);

    verifyReserve(result, after, config.storage["disk-reserve-gib"], "after pulling");

    id = await localImage(reference, host.command);

    if (!id) {
      throw new ImageError(`Image inspection failed for ${image} after pull`, result);
    }
  }

  console.log(`Image: ${reference} ${id}`);
  return { ...result, image_id: id };
}
