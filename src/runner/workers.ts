import { readFileSync, statfsSync } from "node:fs";

import { availableSeconds, scriptSeconds, sharedSeconds } from "../scheduler/budgets.ts";
import { completion } from "../scheduler/queue.ts";

import type { BatchMetrics, ImageInfo, Task } from "../types.ts";

export function queueBudget(tasks: Task[], workers: number, minutes: number, elapsed: number) {
  if (!minutes || !tasks.length) return { shared: true, slack: Infinity };

  const available = availableSeconds(minutes, elapsed);
  const scripts = tasks.flatMap((task) => task.tests);
  const bound = sharedSeconds(scripts, workers);

  if (bound <= available) return { shared: true, slack: available - bound };

  const costs = tasks.map((task) =>
    task.tests.reduce((total, script) => total + scriptSeconds(script), 0),
  );

  return { shared: false, slack: Math.max(0, available - completion(costs, workers)) };
}

interface CpuTicks {
  total: number;
  idle: number;
}

export function cpuTicks(path = "/proc/stat"): CpuTicks | undefined {
  try {
    const line = readFileSync(path, "utf8").split("\n", 1)[0];
    const [name, ...values] = line.trim().split(/\s+/);
    const ticks = values.slice(0, 8).map(Number);

    if (name !== "cpu" || ticks.length < 5 || !ticks.every(Number.isFinite)) return;

    return { total: ticks.reduce((a, b) => a + b), idle: ticks[3] + ticks[4] };
  } catch {
    return;
  }
}

export function memoryAvailable(
  path = "/proc/meminfo",
  constraint = process.constrainedMemory(),
  available = process.availableMemory(),
) {
  try {
    const values = readFileSync(path, "utf8");
    const total = Number(/^MemTotal:\s+(\d+)/m.exec(values)?.[1]);
    const free = Number(/^MemAvailable:\s+(\d+)/m.exec(values)?.[1]);

    if (!(total > 0) || !Number.isFinite(free)) return;

    const host = free / total;

    if (constraint > 0 && constraint < total * 1024) {
      return Math.min(host, available / constraint);
    }

    return host;
  } catch {
    return;
  }
}

export function diskAvailable(path: string) {
  try {
    const { bavail, bsize } = statfsSync(path);
    return bavail * bsize;
  } catch {
    return;
  }
}

const resources = {
  clock: () => performance.now() / 1000,
  cpuTicks,
  memoryAvailable,
  diskAvailable,
};

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function saturated(previous?: CpuTicks, current?: CpuTicks) {
  if (!previous || !current) return false;

  const total = current.total - previous.total;
  return total > 0 && current.idle - previous.idle < total * 0.05;
}

export class WorkerLimit {
  limit: number;
  startup?: number;

  private readonly capacity: number;
  private readonly resources: typeof resources;
  private readonly writes?: number;
  private readonly store?: string;
  private readonly samples: number[] = [];

  private previous?: CpuTicks;
  private updated: number;
  private rate = 0;

  constructor(capacity: number, history: ImageInfo, metadata: BatchMetrics, system = resources) {
    const storage = metadata.storage;
    const snapshot = storage?.ready ?? storage?.after_pull ?? storage?.before;

    this.capacity = capacity;
    this.resources = system;
    this.writes = history.write_bytes_per_worker;
    this.store = snapshot?.store;
    this.startup = history.startup_seconds;
    this.previous = system.cpuTicks();
    this.updated = system.clock();

    const hint = Math.max(1, Math.trunc(history.worker_hint || capacity));
    this.limit = Math.min(hint, this.available());
  }

  private available() {
    let capacity = this.capacity;

    if (this.store && this.writes) {
      const free = this.resources.diskAvailable(this.store);
      if (free !== undefined) capacity = Math.min(capacity, Math.floor(free / this.writes));
    }

    const memory = this.resources.memoryAvailable();
    if (memory !== undefined && memory < 0.1) {
      capacity = Math.min(capacity, Math.floor(this.capacity / 2));
    }

    return Math.max(1, capacity);
  }

  observe(setup?: number | null) {
    if (setup != null) this.samples.push(setup);
  }

  adjust() {
    const now = this.resources.clock();
    const elapsed = now - this.updated;

    if (elapsed < 1) return this.limit;

    const current = this.resources.cpuTicks();
    const busy = saturated(this.previous, current);
    this.previous = current;
    this.updated = now;

    let slower = false;

    if (this.samples.length) {
      const rate = this.samples.length / elapsed;
      const startup = median(this.samples);
      this.samples.length = 0;

      if (this.startup && this.rate) {
        slower = rate < 0.9 * this.rate && (busy || startup > 1.5 * this.startup);
      }

      this.startup = this.startup ? (startup + this.startup) / 2 : startup;
      this.rate = rate;
    }

    if (slower) {
      this.limit = Math.max(1, this.limit - Math.max(1, Math.floor(this.limit / 4)));
    } else if (!busy || !this.rate) {
      this.limit++;
    }

    this.limit = Math.min(this.limit, this.available());
    return this.limit;
  }
}
