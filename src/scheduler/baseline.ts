import type { Task } from "../types.ts";
import { MinHeap } from "./queue.ts";
import type { RuntimeCosts } from "./runtime.ts";

export const MATRIX_LIMIT = 256;
const TESTS_PER_JOB = 32;

export function compareKeys(a: string, b: string) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function taskOrder(a: Task, b: Task) {
  return b.tests.length - a.tests.length || compareKeys(a.key, b.key);
}

function groupOrder(a: Task[], b: Task[]) {
  return (
    compareKeys(a[0].image, b[0].image) ||
    Number(a.some((t) => t.privileged)) - Number(b.some((t) => t.privileged)) ||
    compareKeys(a.length === 1 ? a[0].key : "", b.length === 1 ? b[0].key : "")
  );
}

export interface Part {
  index: number;
  unbounded: boolean;
}

export function groupTasks(
  parts: Map<Task, Part>,
  isolated: Set<string>,
  budget: number,
  workers = 0,
  runtime?: RuntimeCosts,
) {
  const required = new Map<string, Task[]>();
  for (const [task, part] of parts) {
    const key = isolated.has(task.key) ? task.key : "";
    const id = JSON.stringify([task.image, key, part.index, part.unbounded]);
    const group = required.get(id);
    if (group) group.push(task);
    else required.set(id, [task]);
  }

  if (required.size > MATRIX_LIMIT) {
    const images = new Set(Array.from(parts.keys(), (t) => t.image)).size;
    if (images > MATRIX_LIMIT) {
      throw new Error(`${images} runnable images exceed the ${MATRIX_LIMIT}-job matrix limit`);
    }
    const split = Array.from(parts.values()).some((p) => p.index || p.unbounded);
    const reason = split ? "Workload partitioning" : "Isolation";
    throw new Error(
      `${reason} requires ${required.size} jobs for ${images} images (matrix limit ${MATRIX_LIMIT})`,
    );
  }

  // Use optional preflight splits only after every mandatory group has a slot.
  let spare = budget - required.size;
  const groups: Task[][] = [];
  const ordered = Array.from(required.values()).sort((a, b) => {
    const left = a[0];
    const right = b[0];
    const x = parts.get(left)!;
    const y = parts.get(right)!;
    return (
      compareKeys(left.image, right.image) ||
      compareKeys(
        isolated.has(left.key) ? left.key : "",
        isolated.has(right.key) ? right.key : "",
      ) ||
      x.index - y.index ||
      Number(x.unbounded) - Number(y.unbounded)
    );
  });

  const mismatches: Task[][] = [];
  const optional: Task[][] = [];
  for (const group of ordered) {
    const first = group[0];
    const other = group.find((task) => task.privileged !== first.privileged);
    if (spare <= 0 || !other) {
      groups.push(group);
      continue;
    }

    const guest = runtime?.needsGuest(first);
    const oneWave =
      group.length <= workers &&
      group.reduce((count, task) => count + task.tests.length, 0) <= workers;

    if (guest !== runtime?.needsGuest(other)) mismatches.push(group);
    else if (guest || oneWave) groups.push(group);
    else optional.push(group);
  }

  // Separate previous host mismatches before spending slots on optional splits.
  for (const group of [...mismatches, ...optional]) {
    if (spare <= 0) {
      groups.push(group);
      continue;
    }

    groups.push(
      group.filter((task) => !task.privileged),
      group.filter((task) => task.privileged),
    );
    spare--;
  }

  if (spare > 0) {
    const heavy: { task: Task; group: Task[] }[] = [];
    for (const group of groups) {
      for (const task of group) {
        if (task.tests.length >= TESTS_PER_JOB) heavy.push({ task, group });
      }
    }
    heavy.sort((a, b) => taskOrder(a.task, b.task));
    for (const { task, group } of heavy) {
      if (group.length === 1) continue;
      group.splice(group.indexOf(task), 1);
      groups.push([task]);
      if (--spare === 0) break;
    }
  }

  return groups.sort(groupOrder);
}

function balance(tasks: Task[], jobs: number, evenCounts: boolean) {
  const batches = Array.from({ length: jobs }, (): Task[] => []);
  const width = Math.floor(tasks.length / jobs);
  const extra = tasks.length % jobs;

  const queue = new MinHeap(
    batches.map((_, index) => ({ index, load: 0, count: 0 })),
    (a, b) => a.load - b.load || a.count - b.count || a.index - b.index,
  );

  for (const task of tasks.toSorted(taskOrder)) {
    const worker = queue.first;
    batches[worker.index].push(task);
    worker.count++;
    worker.load += task.tests.length;
    const quota = width + Number(worker.index < extra);
    if (evenCounts && worker.count === quota) queue.pop();
    else queue.replace(worker);
  }
  return batches;
}

export function baselineSchedule(groups: Task[][], budget: number, target: number, size: number) {
  const pools = groups.map((tasks) => {
    const work = size
      ? tasks.length
      : tasks.reduce((total, task) => total + Math.min(task.tests.length, TESTS_PER_JOB), 0);
    const requested = target ? tasks.length : Math.ceil(work / (size || TESTS_PER_JOB));
    return { tasks, work, requested, jobs: 1 };
  });

  for (let slots = pools.length; slots < budget; slots++) {
    let largest: (typeof pools)[number] | undefined;
    let priority = 0;
    for (const pool of pools) {
      if (pool.jobs >= pool.requested) continue;
      const score = Math.ceil(pool.work / pool.jobs);
      if (!largest || score > priority || (score === priority && pool.work > largest.work)) {
        priority = score;
        largest = pool;
      }
    }
    if (!largest) break;
    largest.jobs++;
  }
  return pools.flatMap((pool) => balance(pool.tasks, pool.jobs, size > 0));
}
