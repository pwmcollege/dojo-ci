import type { Config, History, ImageInfo, Task } from "../types.ts";
import { availableSeconds, minutes, sharedSeconds } from "./budgets.ts";
import { compareKeys } from "./baseline.ts";
import { Estimates } from "./estimates.ts";
import { completion, peak, slots, sum, type Job } from "./queue.ts";
import { executionLimit, RuntimeCosts, type RuntimeCost } from "./runtime.ts";

export function needsUnlock(task: Task) {
  return task.tests.some((script) => script.needsUnlock);
}

export class Forecast {
  readonly workers: number;
  readonly budgets: Map<Task, number>;
  readonly config: Config;
  readonly costs: RuntimeCosts;
  readonly imageCount: number;
  readonly durations = new Map<Task, number>();
  readonly scripts = new Map<Task, number[]>();
  private readonly history: History;
  private readonly images: Record<string, ImageInfo>;

  constructor(
    workers: number,
    budgets: Map<Task, number>,
    history: History,
    images: Record<string, ImageInfo>,
    config: Config,
    costs = new RuntimeCosts(config, workers, history, images),
  ) {
    this.workers = workers;
    this.budgets = budgets;
    this.config = config;
    this.history = history;
    this.images = images;
    this.costs = costs;

    const estimates = new Estimates(history);
    const sharedImages = new Set<string>();
    const references = new Set<string>();
    for (const task of budgets.keys()) {
      references.add(task.image);
      if (workers > 1 && task.tests.length > 1) sharedImages.add(task.image);
    }
    this.imageCount = references.size;

    for (const task of budgets.keys()) {
      if (task.tests.length === 1 && !sharedImages.has(task.image)) {
        this.durations.set(task, estimates.scriptSeconds(task, task.tests[0]));
      } else {
        const { total, times } = estimates.durations(task);
        this.durations.set(task, total);
        if (sharedImages.has(task.image)) this.scripts.set(task, times);
      }
    }
  }

  withBudgets(budgets: Map<Task, number>) {
    return new Forecast(this.workers, budgets, this.history, this.images, this.config, this.costs);
  }

  canShare(tasks: Task[], budget: number, runtime = this.costs.forBatch(tasks)) {
    const timeout = this.config.runtime["timeout-minutes"];
    if (!budget || !timeout) return true;

    const available = availableSeconds(
      timeout === "auto" ? minutes(budget, runtime.overhead) : timeout,
      runtime.overhead * 60,
    );
    return (
      sharedSeconds(
        tasks.flatMap((task) => task.tests),
        runtime.workers,
      ) <= available
    );
  }

  fitsOneWave(tasks: Task[]) {
    const image = this.costs.forBatch(tasks);
    if (image.unlock || tasks.length > image.capacity) return false;
    if (!this.scripts.has(tasks[0])) return true;

    const scripts = tasks.reduce((count, task) => count + task.tests.length, 0);
    if (scripts > image.capacity) return false;

    const budget = peak(tasks.map((task) => this.budgets.get(task)!));
    return this.canShare(tasks, budget, image);
  }

  scriptTime(tasks: Task[], capacity: number) {
    const times: number[] = [];
    for (const task of tasks) {
      for (const seconds of this.scripts.get(task)!) times.push(seconds);
    }

    if (times.length <= capacity) return peak(times);
    times.sort((a, b) => b - a);

    // If every later script can finish before the longest, its time is exact.
    const longest = times[0];
    if (sum(times) + (capacity - 1) * times[capacity] <= capacity * longest) return longest;
    return completion(times, capacity);
  }

  job(tasks: Task[]): Job {
    const image = this.costs.forBatch(tasks);
    const budget = completion(
      tasks.map((task) => this.budgets.get(task)!),
      image.workers,
    );
    const execution =
      this.scripts.has(tasks[0]) && this.canShare(tasks, budget, image)
        ? this.scriptTime(tasks, image.capacity)
        : completion(
            tasks.map((task) => this.durations.get(task)!),
            image.capacity,
          );
    const startup = image.startup + (image.unlock && tasks.some(needsUnlock) ? image.unlock : 0);
    return { tasks, seconds: startup + execution, download: image.bytes, budget };
  }
}

function batches(count: number) {
  return Array.from({ length: count }, (): Task[] => []);
}

// A group shares an image, startup cost, runtime requirements and isolation policy.
export class Group {
  readonly tasks: Task[];
  readonly minimum: number;
  maximum: number;
  readonly startup: number;
  readonly capacity: number;
  readonly work: number;
  private readonly model: Forecast;
  private readonly runtime: RuntimeCost;
  private readonly budgets: number[];
  private readonly seconds: number[];
  private readonly sameBudget: boolean;
  private readonly uniform: boolean;
  private readonly byBudget: Task[];
  private readonly bySize?: Map<number, Omit<Job, "tasks">>;

  constructor(tasks: Task[], model: Forecast, limit: number) {
    this.model = model;
    const image = model.costs.forBatch(tasks);
    this.runtime = image;
    const seconds = executionLimit(limit, image);
    this.startup = image.startup;
    this.capacity = image.capacity;
    this.tasks = tasks.toSorted(
      (a, b) => model.durations.get(b)! - model.durations.get(a)! || compareKeys(a.key, b.key),
    );
    this.seconds = this.tasks.map((task) => model.durations.get(task)!);
    this.budgets = this.tasks.map((task) => model.budgets.get(task)!);
    this.work = sum(this.seconds) / this.capacity;
    this.sameBudget = this.budgets.every((value) => value === this.budgets[0]);
    this.uniform = this.sameBudget && this.seconds[0] === this.seconds.at(-1);
    if (this.uniform && this.identicalCosts()) this.bySize = new Map();
    this.byBudget = this.sameBudget
      ? this.tasks
      : this.tasks.toSorted((a, b) => model.budgets.get(b)! - model.budgets.get(a)!);

    const largest = model.scripts.has(tasks[0]) ? peak(tasks.map((task) => task.tests.length)) : 1;
    const width = Math.max(1, Math.floor(this.capacity / largest));
    this.maximum = Math.ceil(tasks.length / width);

    if (this.sameBudget && this.budgets[0] && Number.isFinite(seconds)) {
      const perWorker = Math.floor(seconds / this.budgets[0]);
      this.minimum = Math.ceil(tasks.length / (perWorker * image.workers));
    } else {
      this.minimum = Math.max(1, Math.ceil(sum(this.budgets) / (seconds * image.workers)));
    }
  }

  private identicalCosts() {
    const first = this.tasks[0];
    const unlock = needsUnlock(first);
    const times = this.model.scripts.get(first);

    return this.tasks.every((task) => {
      if (this.model.costs.needsGuest(task) !== this.runtime.guest) return false;
      if (unlock !== needsUnlock(task)) return false;
      if (!times) return true;

      const current = this.model.scripts.get(task)!;
      return (
        current.length === times.length &&
        task.tests.every((script, i) => {
          const reference = first.tests[i];
          return (
            current[i] === times[i] &&
            script.attempts === reference.attempts &&
            script.initTimeout === reference.initTimeout &&
            script.timeout === reference.timeout &&
            script.readyPort === reference.readyPort
          );
        })
      );
    });
  }

  firstPeak(index: number, byBudget = false) {
    const task = (byBudget ? this.byBudget : this.tasks)[index];
    const times = this.model.scripts.get(task);
    return times ? peak(times) : this.model.durations.get(task)!;
  }

  private roundRobin(count: number) {
    const groups = batches(count);
    for (let i = 0; i < this.tasks.length; i++) groups[i % count].push(this.tasks[i]);
    if (!this.bySize) return groups.map((group) => this.model.job(group));

    // Homogeneous batches with the same script policies and measured costs
    // have just two sizes per split, even for very large image groups.
    const bySize = this.bySize;
    return groups.map((tasks) => {
      let cost = bySize.get(tasks.length);
      if (!cost) {
        const { seconds, budget, download } = this.model.job(tasks);
        cost = { seconds, budget, download };
        bySize.set(tasks.length, cost);
      }
      return { tasks, ...cost };
    });
  }

  distribute(count: number, limit = Infinity) {
    const firstWave = this.capacity * count;
    if (this.uniform || firstWave >= this.tasks.length) return this.roundRobin(count);

    const groups = batches(count);
    const workers = slots(firstWave);
    const maximum =
      this.sameBudget && this.budgets[0]
        ? this.runtime.workers * Math.floor(limit / this.budgets[0])
        : Infinity;

    for (let i = 0; i < this.tasks.length; i++) {
      const worker = workers.first;
      const group = groups[worker.index % count];
      if (group.length >= maximum) return this.roundRobin(count);

      group.push(this.tasks[i]);
      worker.load += this.seconds[i];
      workers.replace(worker);
    }
    return groups.map((group) => this.model.job(group));
  }

  private fitByBudget(count: number, limit: number) {
    const groups = batches(count);
    const width = Math.min(this.runtime.workers, Math.ceil(this.tasks.length / count));
    const workers = slots(width * count);

    for (const task of this.byBudget) {
      const worker = workers.first;
      worker.load += this.model.budgets.get(task)!;
      if (worker.load > limit) return [];

      groups[worker.index % count].push(task);
      workers.replace(worker);
    }
    return groups.map((group) => this.model.job(group));
  }

  feasible(count: number, maximum: number) {
    const limit = executionLimit(maximum, this.runtime);
    const jobs = this.distribute(count, limit);
    if (jobs.some((job) => job.budget > limit)) return this.fitByBudget(count, limit);
    return jobs;
  }
}
