import type { BatchMetrics, Config, ImageInfo } from "../types.ts";
import { ensureImage } from "./prepare.ts";
import { runtimeReference } from "./registry.ts";
import { preparedImage } from "./warm.ts";

export { workerCount, ImageError } from "./prepare.ts";
export { inspectImages, runtimeReference, byDigest } from "./registry.ts";
export { exitSnapshot, trackStorage } from "./storage.ts";

export async function prepareImage(
  image: string,
  config: Config,
  images: Record<string, ImageInfo>,
  workers: number,
): Promise<BatchMetrics> {
  const info = images[image];
  const path = process.env.DOJO_CI_IMAGE;

  if (!path) return ensureImage(image, config, info, workers);

  const reference = info?.digest ? runtimeReference(image, info) : undefined;
  return preparedImage(path, image, reference, process.env.DOJO_CI_GENERATION, process.env.BATCH);
}
