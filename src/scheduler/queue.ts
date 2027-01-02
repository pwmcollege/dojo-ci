import type { Task } from "../types.ts";

export interface Job {
  tasks: Task[];
  seconds: number;
  download: number;
  budget: number;
}

export interface Candidate {
  jobs: Job[];
  elapsed: number;
  runnerSeconds: number;
  download: number;
}

export class MinHeap<T> {
  readonly items: T[];
  private readonly compare: (left: T, right: T) => number;

  constructor(items: T[], compare: (left: T, right: T) => number) {
    this.items = items;
    this.compare = compare;

    for (let i = Math.floor(items.length / 2) - 1; i >= 0; i--) {
      this.siftDown(i, items[i]);
    }
  }

  get first() {
    return this.items[0];
  }

  replace(value: T) {
    this.siftDown(0, value);
  }

  pop(): T {
    const first = this.first;
    const last = this.items.pop()!;
    if (this.items.length) this.replace(last);
    return first;
  }

  push(value: T) {
    const items = this.items;
    let index = items.length;

    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.compare(items[parent], value) <= 0) break;

      items[index] = items[parent];
      index = parent;
    }
    items[index] = value;
  }

  private siftDown(index: number, value: T) {
    const items = this.items;
    while (2 * index + 1 < items.length) {
      let child = 2 * index + 1;
      if (child + 1 < items.length && this.compare(items[child + 1], items[child]) < 0) {
        child++;
      }

      if (this.compare(value, items[child]) <= 0) break;
      items[index] = items[child];
      index = child;
    }
    items[index] = value;
  }
}

export function slots(count: number) {
  const items = Array.from({ length: count }, (_, index) => ({ load: 0, index }));
  return new MinHeap(items, (a, b) => a.load - b.load || a.index - b.index);
}

export function sum(values: number[]) {
  let total = 0;
  let correction = 0;

  // Avoid choosing different schedules solely from rounding nearly equal costs.
  for (const value of values) {
    const next = total + value;
    correction += total >= value ? total - next + value : value - next + total;
    total = next;
  }
  return total + correction;
}

export function peak(values: number[]) {
  let maximum = 0;
  for (const value of values) {
    if (value > maximum) maximum = value;
  }
  return maximum;
}

// Simulate the next free worker, including the specified order for unequal jobs.
export function completion(durations: number[], parallel: number) {
  if (durations.length <= parallel) return peak(durations);
  if (parallel === 1) return durations.reduce((time, next) => time + next, 0);

  const workers = new MinHeap(durations.slice(0, parallel), (a, b) => a - b);
  for (let i = parallel; i < durations.length; i++) {
    workers.replace(workers.first + durations[i]);
  }
  return peak(workers.items);
}

export function compareCost(a: Candidate, b: Candidate) {
  return (
    a.runnerSeconds - b.runnerSeconds ||
    a.download - b.download ||
    a.jobs.length - b.jobs.length ||
    a.elapsed - b.elapsed
  );
}

export function evaluate(jobs: Job[], parallel: number): Candidate {
  const ordered = jobs.toSorted((a, b) => b.seconds - a.seconds);
  const seconds = ordered.map((job) => job.seconds);
  const runnerSeconds = sum(seconds);
  let elapsed = seconds[0] ?? 0;

  // GitHub can start queued runners out of order. Score both extremes.
  if (ordered.length > parallel) {
    elapsed = completion(seconds, parallel);
    if (seconds[0] !== seconds.at(-1)) {
      elapsed = Math.max(elapsed, completion(seconds.reverse(), parallel));
    }
  }

  let download = 0;
  for (const job of ordered) download += job.download;
  return { jobs: ordered, elapsed, runnerSeconds, download };
}

export function lanes(jobs: Job[], parallel: number) {
  const count = Math.min(jobs.length, parallel);
  const queues = Array.from({ length: count }, (): number[] => []);
  const loads = Array<number>(count).fill(0);
  const workers = slots(count);

  for (const [index, job] of jobs.entries()) {
    const worker = workers.first;
    queues[worker.index].push(index);
    worker.load += job.seconds;
    loads[worker.index] = worker.load;
    workers.replace(worker);
  }
  return { queues, loads };
}

// Trade work with the critical lane, keeping a change only if GitHub's
// single launch order can realize the improvement.
export function launch(jobs: Job[], parallel: number) {
  if (parallel === 1 || jobs.length <= parallel) return jobs;

  const { queues, loads } = lanes(jobs, parallel);
  const initial = peak(loads);

  for (let iteration = 0; iteration < 8; iteration++) {
    const slow = loads.indexOf(peak(loads));
    let gain = 0;
    let move: { from: number; to: number; lane: number; delta: number } | undefined;

    for (const [lane, queue] of queues.entries()) {
      const gap = loads[slow] - loads[lane];
      if (gap <= 0) continue;

      for (const from of queues[slow]) {
        for (let i = 0; i <= queue.length; i++) {
          const to = queue[i] ?? -1;
          const delta = jobs[from].seconds - (to < 0 ? 0 : jobs[to].seconds);
          const saving = Math.min(delta, gap - delta);
          if (saving > gain) {
            gain = saving;
            move = { from, to, lane, delta };
          }
        }
      }
    }

    if (!move) break;

    const { from, to, lane, delta } = move;
    queues[slow].splice(queues[slow].indexOf(from), 1);
    queues[lane].push(from);
    if (to >= 0) {
      queues[lane].splice(queues[lane].indexOf(to), 1);
      queues[slow].push(to);
    }
    loads[slow] -= delta;
    loads[lane] += delta;
  }

  if (peak(loads) >= initial) return jobs;

  const starts: { index: number; start: number }[] = [];
  for (const queue of queues) {
    let start = 0;
    for (const index of queue.sort((a, b) => a - b)) {
      starts.push({ index, start });
      start += jobs[index].seconds;
    }
  }

  starts.sort((a, b) => a.start - b.start || a.index - b.index);
  const proposed = starts.map(({ index }) => jobs[index]);
  const elapsed = completion(
    proposed.map((job) => job.seconds),
    parallel,
  );
  return elapsed < initial ? proposed : jobs;
}
