import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  BatchMetrics,
  History,
  ImageInfo,
  MatrixPlan,
  Profile,
  Result,
  RuntimeProfile,
  TestResult,
} from "../types.ts";
import { firstAttemptSeconds, identifier, roundEven, validNumber } from "./results.ts";

const runtimeMetrics = [
  "disk_bytes",
  "write_bytes_per_worker",
  "worker_hint",
  "startup_seconds",
] as const;

const imageMetrics = [
  "pull_seconds",
  "setup_seconds",
  "plain_setup_seconds",
  "unlock_setup_seconds",
  "estimate_bytes",
  ...runtimeMetrics,
] as const;

const transferMetrics = ["pull_seconds", "estimate_bytes", "disk_bytes"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function profilesOf(value: unknown) {
  const profiles: Record<string, Profile> = {};
  if (!isObject(value)) return profiles;

  for (const [key, row] of Object.entries(value)) {
    if (!isObject(row)) continue;

    const { mean_seconds, deviation_seconds, retry_rate, retry_seconds } = row;
    if (
      validNumber(mean_seconds) &&
      validNumber(deviation_seconds) &&
      validNumber(retry_rate) &&
      retry_rate <= 1 &&
      validNumber(retry_seconds)
    ) {
      profiles[key] = { mean_seconds, deviation_seconds, retry_rate, retry_seconds };
    }
  }

  return profiles;
}

function checkImageHistory(images: unknown) {
  if (!isObject(images)) throw new Error("Invalid image history");

  for (const image of Object.values(images)) {
    if (!isObject(image) || imageMetrics.some((key) => key in image && !validNumber(image[key]))) {
      throw new Error("Invalid image measurements");
    }

    const profiles = image.firecracker_profiles;
    if (profiles === undefined) continue;
    if (
      !Array.isArray(profiles) ||
      profiles.some((value) => value !== "standard" && value !== "legacy")
    ) {
      throw new Error("Invalid runtime profiles");
    }
  }
}

export function readHistory(path?: string): History {
  if (!path || !existsSync(path)) return {};

  try {
    const data: History = JSON.parse(readFileSync(path, "utf8"));

    if (data?.version !== 1) throw new Error("Unknown history version");
    if (!isObject(data.scripts) || !isObject(data.images)) throw new Error("Invalid history");
    if (!Object.values(data.scripts).every(validNumber)) throw new Error("Invalid script timings");

    checkImageHistory(data.images);
    if (data.firecracker !== undefined) checkImageHistory(data.firecracker);

    if (data.profiles !== undefined) data.profiles = profilesOf(data.profiles);

    if (
      data.fingerprints !== undefined &&
      (!isObject(data.fingerprints) ||
        Object.values(data.fingerprints).some((value) => typeof value !== "string"))
    ) {
      delete data.fingerprints;
    }
    if (typeof data.profile !== "string") delete data.profile;

    return data;
  } catch (error) {
    console.warn(`WARNING  Ignoring timing history: ${error}`);
    return {};
  }
}

export function applyMeasurements(history: History, images: Record<string, ImageInfo>) {
  for (const [ref, image] of Object.entries(images)) {
    const guest = history.firecracker?.[ref];
    if (guest && image.digest && guest.digest !== image.digest) {
      delete history.firecracker![ref];
    }

    const previous = history.images?.[ref];
    if (!previous) continue;

    if (image.digest && image.digest !== previous.digest) {
      delete history.images![ref];
      continue;
    }

    for (const field of runtimeMetrics) {
      if (previous[field] !== undefined) image[field] = previous[field];
    }
  }
}

function updateProfile(test: TestResult, previous?: Profile): Profile {
  let mean = firstAttemptSeconds(test);
  let deviation = 0;
  let rate = Number(test.attempts > 1);
  let extra = test.seconds - mean;

  if (previous) {
    const delta = (mean - previous.mean_seconds) / 2;
    mean = previous.mean_seconds + delta;
    deviation = Math.hypot(previous.deviation_seconds / Math.SQRT2, delta);

    extra = rate
      ? (previous.retry_seconds * previous.retry_rate + extra) / (previous.retry_rate + 1)
      : previous.retry_seconds;
    rate = (previous.retry_rate + rate) / 2;
  }

  rate = roundEven(rate * 10_000) / 10_000;
  return {
    mean_seconds: Number(mean.toFixed(3)),
    deviation_seconds: Number(deviation.toFixed(3)),
    retry_rate: rate,
    retry_seconds: rate ? Number(extra.toFixed(3)) : 0,
  };
}

function updateImage(
  image: ImageInfo,
  batches: BatchMetrics[],
  fields: readonly (typeof imageMetrics)[number][] = imageMetrics,
) {
  for (const key of fields) {
    const values: number[] = [];

    for (const batch of batches) {
      if ((key === "pull_seconds" || key === "estimate_bytes") && !batch.pulled) continue;
      if (key === "plain_setup_seconds" && batch.needs_unlock !== false) continue;
      if (key === "unlock_setup_seconds" && batch.needs_unlock !== true) continue;

      const value =
        key === "plain_setup_seconds" || key === "unlock_setup_seconds"
          ? batch.setup_seconds
          : batch[key];

      if (validNumber(value)) values.push(value);
    }

    if (values.length) {
      values.sort((a, b) => a - b);
      image[key] = values[Math.floor(values.length / 2)];
    }
  }
}

function updateRouting(image: ImageInfo, batches: BatchMetrics[]) {
  const profiles = new Set<RuntimeProfile>(image.firecracker_profiles);

  for (const batch of batches) {
    for (const profile of batch.host_profiles ?? []) profiles.delete(profile);
  }

  // A mixed batch may have switched to a VM because of only one profile.
  for (const batch of batches) {
    if (batch.fallback_profile) profiles.add(batch.fallback_profile);
  }

  if (profiles.size) image.firecracker_profiles = [...profiles].sort();
  else delete image.firecracker_profiles;
}

export function timings(
  results: Result[],
  batches: Record<string, BatchMetrics>,
  plan: Pick<MatrixPlan, "images" | "history" | "fingerprints" | "profile">,
): History {
  const previous = plan.history;
  const scripts = { ...previous?.scripts };
  const profiles = profilesOf(previous?.profiles);
  const images = { ...previous?.images };
  const firecracker = { ...previous?.firecracker };

  for (const result of results) {
    for (const test of result.tests) {
      if (test.verdict === "missing" || !test.attempts) continue;

      const key = `${result.key}/${identifier(test)}`;
      profiles[key] = updateProfile(test, profiles[key]);

      const seconds =
        test.attempts === 1 ? test.seconds : (test.seconds + test.seconds / test.attempts) / 2;
      const baseline = scripts[key] ?? seconds;
      scripts[key] = Number(((baseline + seconds) / 2).toFixed(4));
    }
  }

  const grouped = Map.groupBy(Object.values(batches), (batch) => batch.image);
  for (const [ref, group] of grouped) {
    if (!ref) continue;
    const digest = plan.images[ref]?.digest ?? null;
    const hosts = group.filter((batch) => batch.engine !== "firecracker");
    const guests = group.filter((batch) => batch.engine === "firecracker");
    const image = { ...images[ref], digest };

    updateImage(image, hosts);
    updateRouting(image, group);

    if (guests.length) {
      const vm = { ...firecracker[ref], digest };
      updateImage(vm, guests);
      firecracker[ref] = vm;

      // The host pulls the image for either runtime.
      updateImage(image, group, transferMetrics);
    }

    images[ref] = image;
  }

  const data: History = { version: 1, scripts, profiles, images };
  if (Object.keys(firecracker).length) data.firecracker = firecracker;
  if (plan.fingerprints) data.fingerprints = plan.fingerprints;
  if (plan.profile) data.profile = plan.profile;
  return data;
}

export function writeTimings(
  directory: string,
  results: Result[],
  batches: Record<string, BatchMetrics>,
  plan: MatrixPlan,
) {
  const data = timings(results, batches, plan);
  writeFileSync(join(directory, "timings.json"), JSON.stringify(data) + "\n");
}
