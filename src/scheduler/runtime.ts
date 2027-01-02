import type { Config, History, ImageInfo, Task } from "../types.ts";

export const GIB = 1024 ** 3;
export const OVERHEAD_MINUTES = 10;

const DEFAULT_SETUP_SECONDS = 30;
const GUEST_OVERHEAD_MINUTES = 15;

export interface RuntimeCost {
  guest: boolean;
  capacity: number;
  workers: number;
  overhead: number;
  startup: number;
  unlock: number;
  bytes: number;
}

export function executionLimit(limit: number, cost: RuntimeCost) {
  return limit - (cost.overhead - OVERHEAD_MINUTES) * 60;
}

export class RuntimeCosts {
  private readonly config: Config;
  private readonly workers: number;
  private readonly history: History;
  private readonly images: Record<string, ImageInfo>;
  private readonly hosts = new Map<string, RuntimeCost>();
  private readonly guests = new Map<string, RuntimeCost>();

  constructor(
    config: Config,
    workers: number,
    history: History,
    images: Record<string, ImageInfo> = {},
  ) {
    this.config = config;
    this.workers = Math.min(workers, config.scheduler.workers || workers);
    this.history = history;
    this.images = images;
  }

  needsGuest(task: Task) {
    const mode = this.config.runtime.engine;
    if (mode !== "auto") return mode === "firecracker";

    const mismatches = this.history.images?.[task.image]?.firecracker_profiles;
    return mismatches?.includes(task.privileged ? "legacy" : "standard") ?? false;
  }

  forBatch(tasks: Task[]) {
    const ref = tasks[0].image;
    const host = this.history.images?.[ref];
    const guest =
      this.config.runtime.engine === "firecracker" ||
      (this.config.runtime.engine === "auto" &&
        !!host?.firecracker_profiles?.length &&
        tasks.some((task) => this.needsGuest(task)));
    const cache = guest ? this.guests : this.hosts;
    const previous = cache.get(ref);
    if (previous) return previous;

    const observed = guest ? this.history.firecracker?.[ref] : host;
    const image = this.images[ref];

    const bytes = image?.estimate_bytes ?? host?.estimate_bytes ?? observed?.estimate_bytes;
    const pull =
      observed?.pull_seconds ?? host?.pull_seconds ?? (bytes == null ? 38 : (23 * bytes) / GIB);

    // VM setup includes the guest boot and image import once per batch.
    const fallback = DEFAULT_SETUP_SECONDS * (guest ? 2 : 1);
    const setup = observed?.plain_setup_seconds ?? observed?.setup_seconds ?? fallback;
    const unlock = Math.max(0, (observed?.unlock_setup_seconds ?? setup) - setup);

    const hint = guest ? observed?.worker_hint : (image?.worker_hint ?? host?.worker_hint);
    const automatic = !this.config.scheduler.workers;
    const capacity =
      (guest || automatic) && hint && hint >= 1
        ? Math.min(this.workers, Math.floor(hint))
        : this.workers;

    const cost = {
      guest,
      capacity,
      workers: guest ? capacity : this.workers,
      overhead: guest ? GUEST_OVERHEAD_MINUTES : OVERHEAD_MINUTES,
      startup: setup + pull,
      unlock,
      bytes: bytes ?? 0,
    };
    cache.set(ref, cost);
    return cost;
  }
}
