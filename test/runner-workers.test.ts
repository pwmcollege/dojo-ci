import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ScriptQueue } from "../src/runner/dispatch.ts";
import {
  WorkerLimit,
  cpuTicks,
  diskAvailable,
  memoryAvailable,
  queueBudget,
} from "../src/runner/workers.ts";
import { budgetMinutes } from "../src/scheduler/budgets.ts";
import { parseConfig } from "../src/selection/config.ts";

import type { ImageInfo, Script, Task } from "../src/types.ts";

function script(name: string, attempts = 1, timeout = 3600): Script {
  return {
    name,
    path: name,
    id: `public/${name}`,
    scope: "public",
    solve: false,
    needsUnlock: false,
    attempts,
    timeout,
    initTimeout: 30,
  };
}

function job(...tests: Script[]): Task {
  return { key: "demo/example", image: "shared", privileged: false, tests };
}

function load(history: ImageInfo = {}, capacity = 8) {
  const system = {
    time: 0,
    idle: 30,
    free: 1000,
    memory: 0.5,
    clock: () => system.time,
    cpuTicks: () => ({ total: 100 * system.time, idle: system.idle * system.time }),
    memoryAvailable: () => system.memory,
    diskAvailable: () => system.free,
  };

  const storage = { ready: { store: "/docker", device: 1, free_bytes: 1000 } };
  const limit = new WorkerLimit(capacity, history, { storage }, system);

  function advance(...samples: number[]) {
    for (const seconds of samples) limit.observe(seconds);

    system.time++;
    return limit.adjust();
  }

  return { system, limit, advance };
}

test("the job budget defers low-cost retries to give every script a first attempt", () => {
  const tasks = [job(script("test", 3, 1)), job(script("test_b", 1, 1))];
  assert.equal(queueBudget(tasks, 1, 60, 0).shared, true);
});

test("a long serial retry chain gets its own worker when the budget is tight", () => {
  const tasks = [job(script("test", 3)), ...Array(3).fill(job(script("test")))];
  const minutes = budgetMinutes(tasks, parseConfig(), 2);
  assert.equal(minutes, 192);
  assert.deepEqual(queueBudget(tasks, 2, minutes, 0), { shared: false, slack: 30 });
});

test("two waves retain their parallelism with all retry attempts budgeted", () => {
  const tasks = Array(15).fill(job(script("test_a", 5, 600), script("test_b", 5, 600)));
  const minutes = budgetMinutes(tasks, parseConfig(), 16);
  assert.equal(queueBudget(tasks, 16, minutes, 0).shared, true);
});

test("startup, readiness and elapsed setup consume their own time in the job budget", () => {
  const tasks = Array(8).fill(job(script("test")));
  assert.deepEqual(queueBudget(tasks, 8, 71, 600), { shared: true, slack: 30 });
  assert.deepEqual(queueBudget(tasks, 8, 71, 800), { shared: false, slack: 0 });

  const ready = job({ ...script("test"), readyPort: 80 });
  assert.deepEqual(queueBudget([ready], 1, 71, 0), { shared: true, slack: 0 });
});

test("a zero timeout permits adaptive launches for the lifetime of the batch", () => {
  const tasks = [job(script("test", 5, 0))];
  assert.deepEqual(queueBudget(tasks, 2, 0, 10000), { shared: true, slack: Infinity });
});

test("worker hints never exceed the requested capacity", () => {
  assert.equal(load({ worker_hint: 6 }).limit.limit, 6);
  assert.equal(load({ worker_hint: 17 }).limit.limit, 8);
  assert.equal(load({ worker_hint: 0 }).limit.limit, 8);
});

test("steady throughput keeps all workers active under CPU load", () => {
  const { system, advance } = load({}, 16);
  system.idle = 1;

  for (let i = 0; i < 20; i++) {
    assert.equal(advance(...Array(8).fill(0.05)), 16);
  }
});

test("a drop in throughput under CPU load reduces launches even at stable setup time", () => {
  const { system, advance } = load();
  system.idle = 1;
  assert.equal(advance(0.1, 0.1, 0.1), 8);
  assert.equal(advance(0.1), 6);
});

test("slower setup and lower throughput reduce launches then recover gradually", () => {
  const { limit, advance } = load();

  assert.equal(advance(0.1, 0.1, 0.1, 0.1), 8);
  assert.equal(advance(0.3, 0.5), 6);
  assert.equal(limit.startup, 0.25);
  assert.equal(limit.adjust(), 6);
  assert.equal(advance(), 7);
  assert.equal(advance(), 8);
});

test("the median filters isolated slow startup measurements", () => {
  const { limit, advance } = load();

  limit.observe(null);
  limit.observe(undefined);
  advance(10, 0.05, 0.08);
  assert.equal(limit.startup, 0.08);
});

test("disk and memory pressure cap active slots without halting progress", () => {
  const { system, advance } = load({ worker_hint: 7, write_bytes_per_worker: 10 });

  system.free = 35;
  assert.equal(advance(), 3);

  system.free = 1000;
  assert.equal(advance(), 4);
  assert.equal(advance(), 5);

  system.memory = 0.05;
  assert.equal(advance(), 4);
  assert.equal(advance(), 4);

  system.free = 0;
  assert.equal(advance(), 1);
});

test("Linux CPU and available memory samples use aggregate ticks and MemAvailable", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dojo-metrics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "sample");

  writeFileSync(path, "cpu 11 22 33 44 55 66 77 88 99\ncpu0 5 2 3\n");
  assert.deepEqual(cpuTicks(path), { total: 396, idle: 99 });

  writeFileSync(path, "MemTotal: 200 kB\nMemFree: 40 kB\nMemAvailable: 100 kB\n");
  assert.equal(memoryAvailable(path), 0.5);

  writeFileSync(path, "cpu 0 NaN 2 3 4\nMemTotal: 0 kB\nMemAvailable: 1 kB\n");
  assert.equal(cpuTicks(path), undefined);
  assert.equal(memoryAvailable(path), undefined);
  assert.ok((diskAvailable(dir) ?? -1) >= 0);
});

test("unavailable host metrics do not fail execution", () => {
  const missing = "/nonexistent/dojo-metrics";

  assert.equal(cpuTicks(missing), undefined);
  assert.equal(memoryAvailable(missing), undefined);
  assert.equal(diskAvailable(missing), undefined);
});

test("memory pressure uses the narrower of the runner and cgroup budgets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dojo-memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "meminfo");
  writeFileSync(path, "MemTotal: 4096 kB\nMemAvailable: 2048 kB\n");

  const mib = 1024 * 1024;
  assert.equal(memoryAvailable(path, mib, mib / 16), 1 / 16);
  assert.equal(memoryAvailable(path, mib, mib), 0.5);
  assert.equal(memoryAvailable(path, mib, 0), 0);
  assert.equal(memoryAvailable(path, 0, 0), 0.5);
  assert.equal(memoryAvailable(path, 2 ** 64, mib), 0.5);
});

test("idle workers steal the longest queued script before a slower sibling completes", () => {
  const task = job(script("test_a"), script("test_b"), script("test_c"), script("test_d"));
  const scripts = Object.fromEntries(
    task.tests.map((item, index) => [`${task.key}/${item.id}`, [1, 2, 3, 10][index]]),
  );

  const queue = new ScriptQueue([task], 2, { scripts }, true);
  const first = queue.take();
  const second = queue.take();

  assert.deepEqual([first.index, second.index], [3, 2]);
  assert.equal(queue.finish(first, { verdict: "checked" }, 10).result, undefined);

  const stolen = queue.take();
  assert.equal(stolen.worker, first.worker);
  assert.equal(stolen.index, 1);
});

test("a tight budget keeps each task and its retries in planned order", () => {
  const task = job(script("test", 2), script("test_long"));
  const history = { scripts: { "demo/example/public/test_long": 500 } };
  const queue = new ScriptQueue([task], 8, history, false);

  assert.equal(queue.capacity, 1);
  const first = queue.take();
  assert.equal(first.index, 0);
  assert.equal(queue.available, false);

  assert.equal(queue.finish(first, { verdict: "failed" }, 1).retry, true);
  assert.equal(queue.take(), first);

  queue.finish(first, { verdict: "checked" }, 2);
  const next = queue.take();
  assert.equal(next.index, 1);
  const { result } = queue.finish(next, { verdict: "checked" }, 3);
  assert.equal(result?.seconds, 6);
  assert.equal(result?.attempts, 2);
});

test("a shared queue handles thousands of scripts and retries in FIFO order", () => {
  const tests = Array.from({ length: 5000 }, (_, i) => script(`test_${i}`, 3, 1));
  const queue = new ScriptQueue([job(...tests)], 1, {}, true);

  for (let attempt = 0; attempt < 3; attempt++) {
    for (let index = 0; index < tests.length; index++) {
      const item = queue.take();
      assert.equal(item.index, index);

      const { retry, result } = queue.finish(item, { verdict: "failed" }, 1);
      assert.equal(retry, attempt < 2);
      if (attempt === 2 && index === tests.length - 1) {
        assert.equal(result?.seconds, 15000);
      } else {
        assert.equal(result, undefined);
      }
    }
  }

  assert.equal(queue.available, false);
});
