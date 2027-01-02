import { testVerdict } from "../report/results.ts";
import { Estimates } from "../scheduler/estimates.ts";
import { slots } from "../scheduler/queue.ts";

import type { Attempt, History, Result, Task, TestResult } from "../types.ts";

interface Challenge {
  task: Task;
  tests: TestResult[];
  remaining: number;
}

export interface Progress {
  challenge: Challenge;
  index: number;
  attempts: Attempt[];
  seconds: number;
  worker: number;
}

function begin(challenge: Challenge, index: number): Progress {
  return { challenge, index, attempts: [], seconds: 0, worker: 0 };
}

function completed(item: Progress): Result | undefined {
  const { challenge, index, attempts, seconds } = item;
  const { task, tests } = challenge;
  const script = task.tests[index];

  tests[index] = {
    scope: script.scope,
    name: script.name,
    variant: script.variant,
    verdict: attempts.at(-1)!.verdict,
    attempts: attempts.length,
    seconds: Number(seconds.toFixed(6)),
    details: attempts,
  };

  challenge.remaining--;
  if (challenge.remaining) return;

  return {
    key: task.key,
    tests,
    verdict: testVerdict(tests),
    seconds: Number(tests.reduce((sum, test) => sum + test.seconds, 0).toFixed(6)),
    attempts: tests.reduce((max, test) => Math.max(max, test.attempts), 0),
  };
}

function assign(challenges: Challenge[], capacity: number, history: History) {
  const estimates = new Estimates(history);
  const queues = Array.from({ length: capacity }, (): Progress[] => []);
  const scripts = challenges.flatMap((challenge) =>
    challenge.task.tests.map((_, index) => begin(challenge, index)),
  );

  if (estimates.empty) {
    scripts.forEach((item, index) => queues[index % capacity].push(item));
  } else {
    const workers = slots(capacity);
    const work = scripts.map((item) => {
      const { task } = item.challenge;
      const seconds = estimates.scriptSeconds(task, task.tests[item.index]);

      return { item, seconds };
    });

    work.sort((a, b) => b.seconds - a.seconds);

    for (const { item, seconds } of work) {
      const worker = workers.first;
      queues[worker.index].push(item);
      worker.load += seconds;
      workers.replace(worker);
    }
  }

  for (const queue of queues) queue.reverse();
  return queues;
}

export class ScriptQueue {
  readonly capacity: number;

  private readonly consumers = new Map<string, number>();
  private readonly shared: boolean;
  private readonly queues: Progress[][] = [];
  private readonly idle: number[] = [];
  private unstarted = 0;
  private ready: Progress[] = [];
  private deferred: Progress[] = [];

  constructor(tasks: Task[], workers: number, history: History, shared: boolean) {
    const challenges = tasks.map((task) => ({
      task,
      tests: new Array<TestResult>(task.tests.length),
      remaining: task.tests.length,
    }));

    this.shared = shared;

    for (const task of tasks) {
      const path = task.contentPath ?? task.key;
      this.consumers.set(path, (this.consumers.get(path) ?? 0) + 1);
    }

    if (shared) {
      this.unstarted = tasks.reduce((count, task) => count + task.tests.length, 0);
      this.capacity = Math.min(workers, this.unstarted);
      this.queues = assign(challenges, this.capacity, history);
      this.idle = this.queues.map((_, index) => index);
    } else {
      this.capacity = Math.min(workers, challenges.length);
      this.ready = challenges.reverse().map((challenge) => begin(challenge, 0));
    }
  }

  get available() {
    return this.unstarted + this.ready.length + this.deferred.length > 0;
  }

  take(): Progress {
    if (!this.unstarted) {
      if (!this.ready.length) {
        this.ready = this.deferred.reverse();
        this.deferred = [];
      }

      return this.ready.pop()!;
    }

    const worker = this.idle.shift()!;
    let queue = this.queues[worker];

    if (!queue.length) {
      queue = this.queues.reduce((largest, candidate) =>
        candidate.length > largest.length ? candidate : largest,
      );
    }

    const item = queue.pop()!;
    item.worker = worker;
    this.unstarted--;

    return item;
  }

  finish(item: Progress, detail: Attempt, seconds: number) {
    if (this.unstarted) this.idle.push(item.worker);

    item.attempts.push(detail);
    item.seconds += seconds;

    const script = item.challenge.task.tests[item.index];

    if (
      detail.verdict === "failed" &&
      detail.retryable !== false &&
      item.attempts.length < script.attempts
    ) {
      if (this.shared) this.deferred.push(item);
      else this.ready.push(item);
      return { retry: true };
    }

    const result = completed(item);

    if (!result) {
      if (!this.shared) this.ready.push(begin(item.challenge, item.index + 1));
      return { retry: false };
    }

    const { task } = item.challenge;
    const path = task.contentPath ?? task.key;
    const remaining = this.consumers.get(path)! - 1;
    this.consumers.set(path, remaining);

    return { retry: false, result, release: remaining ? undefined : path };
  }
}
