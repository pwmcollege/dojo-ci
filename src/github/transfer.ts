import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { History, ImageInfo, MatrixEntry, MatrixPlan } from "../types.ts";
import { compress, decompress } from "./payload.ts";

const CHUNKS = 4;
const CHUNK_SIZE = 100_000;

function encodePlan(data: MatrixPlan): string {
  return compress(Buffer.from(JSON.stringify(data))).toString("base64");
}

function runtimeProfiles(images: History["images"]): History {
  const profiles: Record<string, ImageInfo> = {};

  for (const [image, metrics] of Object.entries(images ?? {})) {
    if (metrics.firecracker_profiles?.length) {
      profiles[image] = {
        digest: metrics.digest,
        firecracker_profiles: metrics.firecracker_profiles,
      };
    }
  }

  return Object.keys(profiles).length ? { images: profiles } : {};
}

export function planOutputs(data: MatrixPlan, matrix: MatrixEntry[]): Record<string, string> {
  const jobs = JSON.stringify(matrix);
  const available = Math.min(CHUNKS * CHUNK_SIZE, 500_000 - jobs.length);
  let encoded = encodePlan(data);

  if (encoded.length > available && data.history && Object.keys(data.history).length) {
    console.warn("Trimming timing history to fit the GitHub job output limit");
    const { images, firecracker } = data.history;
    encoded = encodePlan({ ...data, history: { images, firecracker } });

    if (encoded.length > available && (images || firecracker)) {
      encoded = encodePlan({ ...data, history: runtimeProfiles(images) });
    }
  }

  if (encoded.length > available) {
    throw new Error("Matrix plan exceeds the GitHub job output limit");
  }

  const outputs: Record<string, string> = {
    matrix: jobs,
    generation: data.generation,
    parallel: String(data.config.scheduler["max-parallel"]),
    history: data.config.cache.history,
    dependencies: data.config.cache.dependencies,
  };

  for (let index = 0; index < CHUNKS; index++) {
    const offset = index * CHUNK_SIZE;
    outputs["plan_" + index] = encoded.slice(offset, offset + CHUNK_SIZE);
  }

  return outputs;
}

export function restorePlan(directory: string, batch?: string, env = process.env): MatrixPlan {
  const encoded = Array.from({ length: CHUNKS }, (_, i) => env["PLAN_" + i] ?? "").join("");
  if (!encoded) throw new Error("Missing workflow plan");

  const payload = decompress(encoded);
  const data: MatrixPlan = JSON.parse(payload.toString("utf8"));

  if (batch) {
    const patterns = data.details[batch]?.checkout;
    if (!Array.isArray(patterns)) throw new Error("Unknown job: " + batch);
    if (!env.GITHUB_OUTPUT) throw new Error("Missing GITHUB_OUTPUT");

    const delimiter = randomUUID();
    const lines = ["paths<<" + delimiter, ...patterns, delimiter, ""];
    appendFileSync(env.GITHUB_OUTPUT, lines.join("\n"));
  }

  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "plan.json"), payload);
  return data;
}
