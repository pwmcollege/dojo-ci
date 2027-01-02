import { execFile } from "node:child_process";
import { statSync, statfsSync } from "node:fs";
import { promisify } from "node:util";

import type { BatchMetrics, ImageInfo } from "../types.ts";
import { docker } from "./registry.ts";

export const GiB = 1024 ** 3;

export interface DiskSnapshot {
  store: string;
  device: number;
  free_bytes: number;
  mnt?: { device: number; shared: boolean; free_bytes: number };
}

export function formatSize(bytes: number): string {
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
  return `${bytes.toLocaleString("en-US")} bytes`;
}

export async function storagePath(
  command = docker,
  os: string = process.platform,
  endpoint = process.env.DOCKER_HOST,
): Promise<string | null> {
  if (os !== "linux") return null;
  const host =
    endpoint || (await command("context", "inspect", "--format", "{{.Endpoints.docker.Host}}"));
  if (!host.startsWith("unix://")) return null;

  const data = await command("info", "--format", "{{.DockerRootDir}}\n{{json .DriverStatus}}");
  const [root, drivers] = data.split("\n");

  if (
    drivers?.includes("io.containerd.snapshotter.v1") &&
    statSync("/var/lib/containerd", { throwIfNoEntry: false })?.isDirectory()
  ) {
    return "/var/lib/containerd";
  }

  return root || null;
}

function freeBytes(path: string): number {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
}

export function diskSnapshot(store: string, mount = "/mnt"): DiskSnapshot {
  const device = statSync(store).dev;
  const free = freeBytes(store);
  const result: DiskSnapshot = { store, device, free_bytes: free };

  try {
    const mounted = statSync(mount).dev;
    const shared = mounted === device;
    result.mnt = {
      device: mounted,
      shared,
      free_bytes: shared ? free : freeBytes(mount),
    };
  } catch {
    return result;
  }

  return result;
}

export async function exitSnapshot(): Promise<DiskSnapshot | null> {
  try {
    const path = await storagePath();
    if (!path) return null;

    const data = diskSnapshot(path);
    console.log(
      `Disk snapshot: ${path}  Device ${data.device}  Free ${formatSize(data.free_bytes)}`,
    );

    if (data.mnt) {
      const capacity = data.mnt.shared ? "Shared" : `Free ${formatSize(data.mnt.free_bytes)}`;
      console.log(`Disk snapshot: /mnt  Device ${data.mnt.device}  ${capacity}`);
    }

    return data;
  } catch (error) {
    console.warn(`Disk snapshot unavailable (${String(error)})`);
    return null;
  }
}

export function estimateSpace(
  snapshot: DiskSnapshot | null,
  transfer: number | null,
  reserveGiB: number | "auto",
  workers: number,
  measured: ImageInfo,
) {
  const perWorker = measured.write_bytes_per_worker || 128 * 1024 ** 2;
  const reserve =
    reserveGiB === "auto" ? perWorker * Math.max(1, workers) : Math.round(reserveGiB * GiB);

  let image = transfer;
  if (transfer) {
    if (measured.disk_bytes) image = Math.max(transfer, measured.disk_bytes);
    else if (snapshot?.store === "/var/lib/containerd") image = 2 * transfer;
  }

  const required = (transfer ?? 0) + (reserveGiB === "auto" ? 0 : reserve);
  return {
    image,
    reserve,
    needsCleanup: (free: number) => (image ?? 0) + reserve > free,
    insufficient: (free: number) => required > free,
  };
}

export function usedBytes(before?: DiskSnapshot | null, after?: DiskSnapshot | null) {
  if (!before || !after || before.device !== after.device) return undefined;
  return Math.max(0, before.free_bytes - after.free_bytes);
}

export function trackStorage(
  metadata: BatchMetrics,
  pulling = false,
  sampleDisk = diskSnapshot,
): () => void {
  const storage = metadata.storage;
  const before = storage?.after_cleanup ?? storage?.before;
  const start = pulling ? before : (storage?.ready ?? storage?.after_pull ?? before);

  if (!before || !start || before.device !== start.device) return () => {};

  let minimum = start.free_bytes;
  const sample = () => {
    try {
      const next = sampleDisk(start.store);
      if (next.device === start.device) minimum = Math.min(minimum, next.free_bytes);
    } catch {
      return;
    }
  };

  const timer = setInterval(sample, 1000).unref();
  return () => {
    clearInterval(timer);
    sample();

    const after = storage?.after_pull;
    if (pulling && after?.device === before.device) minimum = Math.min(minimum, after.free_bytes);

    metadata.peak_bytes = Math.max(metadata.peak_bytes ?? 0, before.free_bytes - minimum);
    if (!pulling) {
      const workers = Math.max(1, metadata.workers ?? 1);
      metadata.write_bytes_per_worker = Math.ceil((start.free_bytes - minimum) / workers);
    }
  };
}

export async function cleanupSdks(
  environment = process.env,
  execute: (file: string, args: string[]) => Promise<unknown> = promisify(execFile),
): Promise<boolean> {
  if (environment.RUNNER_ENVIRONMENT !== "github-hosted" || environment.RUNNER_OS !== "Linux") {
    console.log("SDK cleanup skipped (runner type)");
    return false;
  }

  console.log("Removing unused SDKs");
  await execute("sudo", [
    "rm",
    "-rf",
    "/usr/local/lib/android/sdk",
    "/usr/share/dotnet",
    "/usr/local/.ghcup",
  ]);
  return true;
}
