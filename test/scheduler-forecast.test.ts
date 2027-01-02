import assert from "node:assert/strict";
import test from "node:test";

import { Estimates } from "../src/scheduler/estimates.ts";
import { Forecast, Group } from "../src/scheduler/forecast.ts";
import { allocate } from "../src/scheduler/index.ts";
import { completion, evaluate, lanes, launch, MinHeap, type Job } from "../src/scheduler/queue.ts";
import { candidates, tolerance, type SearchStats } from "../src/scheduler/search.ts";
import { parseConfig } from "../src/selection/config.ts";
import type { History, Script, Task } from "../src/types.ts";

const check: Script = {
  id: "public/test",
  name: "test",
  path: "test",
  scope: "public",
  solve: false,
  needsUnlock: false,
  attempts: 5,
  initTimeout: 30,
  timeout: 600,
};

const solve: Script = {
  ...check,
  id: "private/solve",
  name: "solve",
  path: "solve",
  scope: "private",
  solve: true,
  needsUnlock: true,
};

function task(index: number, tests: Script[] = [check], image = "base"): Task {
  return { key: "demo/" + index, image, privileged: false, tests };
}

function randomSource(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
}

function queueSeconds(durations: number[], parallel: number) {
  const slots = Array<number>(parallel).fill(0);
  for (const seconds of durations) {
    const earliest = slots.indexOf(Math.min(...slots));
    slots[earliest] += seconds;
  }
  return Math.max(...slots);
}

test("heap operations agree with a sorted list for mixed replacements and removals", () => {
  const random = randomSource(702);
  const heap = new MinHeap<number>([], (a, b) => a - b);
  const values: number[] = [];

  for (let i = 0; i < 3000; i++) {
    const op = random(3);
    const value = random(50);
    if (!values.length || op === 0) {
      values.push(value);
      heap.push(value);
    } else if (op === 1) {
      values[0] = value;
      heap.replace(value);
    } else {
      assert.equal(heap.pop(), values.shift());
    }
    values.sort((a, b) => a - b);
    assert.equal(heap.first, values[0]);
    assert.equal(heap.items.length, values.length);
  }
});

test("completion matches a first-free worker simulation", () => {
  const random = randomSource(17);
  for (const parallel of [1, 2, 8, 16, 32]) {
    const times: number[] = [];
    for (let round = 0; round < 100; round++) {
      assert.equal(completion(times, parallel), queueSeconds(times, parallel));
      times.push([0, 0.1, 1, 2, 3.25][random(5)]);
    }
  }
});

function queue(seconds: number[]): Job[] {
  return seconds.map((value, index) => ({
    tasks: [task(index)],
    seconds: value,
    download: index,
    budget: value,
  }));
}

test("forecast accounts for either scheduler launch order", () => {
  const jobs = queue([11, 10, 7, 1, 1]);
  const result = evaluate(jobs, 2);
  assert.equal(result.elapsed, 19);
  assert.equal(result.runnerSeconds, 30);
  assert.equal(result.download, 10);
  assert.deepEqual(evaluate(jobs.toReversed(), 2).elapsed, result.elapsed);
});

test("one swap can shorten the critical path", () => {
  const jobs = queue([8, 7, 6, 5, 4]);
  assert.equal(Math.max(...lanes(jobs, 2).loads), 17);
  const ordered = launch(jobs, 2);
  assert.equal(Math.max(...lanes(ordered, 2).loads), 15);
  assert.deepEqual(new Set(ordered), new Set(jobs));
});

test("launch optimization never increases predicted time or drops jobs", () => {
  const random = randomSource(152);
  for (let round = 0; round < 100; round++) {
    const parallel = random(16) + 1;
    const times = Array.from({ length: random(150) + 1 }, () => random(300) + 1).sort(
      (a, b) => b - a,
    );
    const jobs = queue(times);
    const reordered = launch(jobs, parallel);
    assert.deepEqual(new Set(reordered), new Set(jobs));
    assert.ok(
      queueSeconds(
        reordered.map((job) => job.seconds),
        parallel,
      ) <= queueSeconds(times, parallel),
    );
  }
});

test("a missing script uses its module, then category, then the global median", () => {
  const scripts: Record<string, number> = {};
  for (let i = 0; i < 3; i++) {
    scripts[`demo/${i}/private/solve`] = 100 + i;
    scripts[`other/${i}/private/solve`] = 300 + i;
    scripts[`demo/${i}/public/test`] = 2 + i;
  }

  const estimates = new Estimates({ scripts });
  const local = task(4, [check, solve]);
  const remote = { ...local, key: "third/4" };
  assert.deepEqual(estimates.durations(local), { total: 104, times: [3, 101] });
  assert.deepEqual(estimates.durations(remote), { total: 204, times: [3, 201] });
  assert.equal(
    estimates.scriptSeconds(local, { ...check, scope: "private", id: "private/test" }),
    101,
  );
});

test("an unseen script with fewer than three samples uses the default", () => {
  const estimates = new Estimates({ scripts: { "demo/0/public/test": 8 } });
  assert.deepEqual(estimates.durations(task(0, [check, solve])), { total: 20, times: [8, 12] });
});

test("script forecasts account for retry cost and independent variance", () => {
  const profiles = {
    "demo/0/public/test": {
      mean_seconds: 6,
      deviation_seconds: 3,
      retry_rate: 0,
      retry_seconds: 0,
    },
    "demo/0/private/solve": {
      mean_seconds: 10,
      deviation_seconds: 0,
      retry_rate: 0.5,
      retry_seconds: 8,
    },
  };
  const estimates = new Estimates({ profiles, scripts: { "demo/0/private/solve": 50 } });
  const item = task(0, [check, solve]);
  assert.deepEqual(estimates.durations(item), { total: 25, times: [9, 18] });
  assert.equal(estimates.durations(task(0, [check, { ...solve, attempts: 1 }])).total, 19);
});

test("a shared job retains the complete serial retry budget", () => {
  const item = task(0, [check, solve]);
  const history = { scripts: { "demo/0/public/test": 5, "demo/0/private/solve": 100 } };
  for (const [timeout, expected] of [
    ["auto", 100],
    [0, 100],
    [60, 105],
  ] as const) {
    const config = parseConfig({ runtime: { "timeout-minutes": timeout } });
    const forecast = new Forecast(2, new Map([[item, 6300]]), history, {}, config);
    const job = forecast.job([item]);
    assert.equal(job.budget, 6300);
    assert.equal(job.seconds - forecast.costs.forBatch([item]).startup, expected);
  }
});

test("git-crypt setup is charged once for every batch that needs it", () => {
  const items = [task(0), task(1, [solve]), task(2, [solve])];
  const history = {
    images: {
      base: {
        pull_seconds: 15,
        setup_seconds: 25,
        plain_setup_seconds: 5,
        unlock_setup_seconds: 20,
      },
    },
  };
  const forecast = new Forecast(4, new Map(items.map((t) => [t, 120])), history, {}, parseConfig());
  assert.equal(forecast.job(items.slice(0, 1)).seconds, 32);
  assert.equal(forecast.job(items.slice(1)).seconds, 47);
  assert.equal(forecast.job(items).seconds, 47);
  const split = new Group(items, forecast, 600).feasible(3, 600);
  assert.deepEqual(
    split.map((job) => job.seconds),
    [32, 47, 47],
  );
});

test("a mixed batch pays for one VM and one unlock using only guest setup history", () => {
  const plain = task(1);
  const legacy = { ...task(2, [solve]), privileged: true };
  const tasks = [plain, legacy];
  const history: History = {
    images: {
      base: {
        firecracker_profiles: ["legacy"],
        pull_seconds: 10,
        setup_seconds: 20,
        worker_hint: 4,
      },
    },
    firecracker: {
      base: { plain_setup_seconds: 80, unlock_setup_seconds: 95, worker_hint: 1 },
    },
  };
  const budgets = new Map(tasks.map((item) => [item, 3150]));
  const model = new Forecast(4, budgets, history, {}, parseConfig());
  assert.equal(model.job([plain]).seconds, 10 + 20 + 12);
  assert.equal(model.job([legacy]).seconds, 10 + 95 + 12);
  assert.equal(model.job(tasks).seconds, 10 + 95 + 24);
  assert.equal(model.job(tasks).budget, 6300);

  const split = new Group(tasks, model, 21000).feasible(2, 21000);
  assert.deepEqual(
    split.map((job) => job.seconds),
    [42, 117],
  );

  for (const engine of ["docker", "cli"]) {
    const config = parseConfig({ runtime: { engine } });
    const host = new Forecast(4, budgets, history, {}, config);
    assert.equal(host.job(tasks).seconds, 10 + 20 + 12);
    assert.equal(host.job(tasks).budget, 3150);
  }
});

test("a first VM boot has a single setup estimate independent of host capacity", () => {
  const tasks = [task(1), task(2)];
  const budgets = new Map(tasks.map((item) => [item, 3150]));
  const history = { images: { base: { pull_seconds: 8, setup_seconds: 100, worker_hint: 1 } } };
  const config = parseConfig({ runtime: { engine: "firecracker" } });
  const model = new Forecast(4, budgets, history, {}, config);
  assert.equal(model.job(tasks).seconds, 8 + 60 + 12);
  assert.ok(model.fitsOneWave(tasks));
});

test("a retry-prone short script can become the highest priority", () => {
  const history = {
    profiles: {
      "demo/0/public/test": {
        mean_seconds: 60,
        deviation_seconds: 0,
        retry_rate: 0,
        retry_seconds: 0,
      },
      "demo/1/public/test": {
        mean_seconds: 5,
        deviation_seconds: 0,
        retry_rate: 0.5,
        retry_seconds: 90,
      },
    },
  };
  const tasks = [task(0, [check], "a"), task(1, [check], "b")];
  const jobs = allocate(tasks, { workers: 1, config: parseConfig(), history });
  assert.equal(jobs[0][0].key, "demo/1");
});

function pool(seconds: number[], budgets: number[], workers = 1, capacity = 1) {
  const tasks = seconds.map((_, index) => task(index));
  const history = {
    scripts: Object.fromEntries(tasks.map((t, i) => [t.key + "/public/test", seconds[i]])),
    images: { base: { worker_hint: capacity } },
  };
  const forecast = new Forecast(
    workers,
    new Map(tasks.map((t, i) => [t, budgets[i]])),
    history,
    {},
    parseConfig(),
  );
  return { group: new Group(tasks, forecast, 600), forecast };
}

test("a skewed duration distribution reverts to balanced counts for a bounded queue", () => {
  const { group, forecast } = pool([500, ...Array(11).fill(1)], Array(12).fill(100));
  assert.deepEqual(
    group.distribute(2).map((job) => job.tasks.length),
    [1, 11],
  );
  const jobs = group.feasible(2, 600);
  assert.deepEqual(
    jobs.map((job) => job.tasks.length),
    [6, 6],
  );
  assert.deepEqual(
    jobs.map((job) => job.budget),
    [600, 600],
  );
  assert.deepEqual(
    jobs,
    jobs.map((job) => forecast.job(job.tasks)),
  );
});

test("an uncapped queue can retain the skewed split", () => {
  const { group } = pool([500, ...Array(11).fill(1)], Array(12).fill(0));
  assert.deepEqual(
    group.feasible(2, 600).map((job) => job.tasks.length),
    [1, 11],
  );
});

test("worker hints never narrow the configured retry capacity", () => {
  const { group, forecast } = pool(
    [8, 8, 7, 7, 2, 2, 1, 1, 1],
    [50, 70, 80, 20, 20, 25, 200, 150, 50],
    4,
    2,
  );
  for (const count of [1, 2, 3, 5, 9]) {
    const jobs = group.feasible(count, 600);
    assert.equal(jobs.length, count);
    assert.deepEqual(
      jobs,
      jobs.map((job) => forecast.job(job.tasks)),
    );
  }
});

test("a small observed worker hint cannot inflate a full burst's budget", () => {
  const { group } = pool([500, 20, 19, 18, 17], [50, 270, 250, 220, 200], 4, 1);
  const jobs = group.feasible(2, 600);
  assert.deepEqual(
    jobs.map((job) => job.tasks.length),
    [1, 4],
  );
  assert.deepEqual(
    jobs.map((job) => job.budget),
    [50, 270],
  );
});

test("the longest script shortcut agrees with queue simulation", () => {
  const random = randomSource(29);
  const sample = task(0);
  const forecast = new Forecast(1, new Map(), {}, {}, parseConfig());
  for (const parallel of [1, 2, 8, 16]) {
    for (let size = 1; size < 90; size++) {
      const times = Array.from({ length: size }, () => random(30) + 1);
      times[times.length - 1] *= [1, 2, 100][random(3)];
      forecast.scripts.set(sample, times);
      assert.equal(
        forecast.scriptTime([sample], parallel),
        queueSeconds(
          times.sort((a, b) => b - a),
          parallel,
        ),
      );
    }
  }
});

test("economy permits more slack unless manually increased", () => {
  const config = parseConfig();
  assert.equal(tolerance(config.scheduler), 3);
  config.scheduler.objective = "speed";
  assert.equal(tolerance(config.scheduler), 0);
  config.scheduler.objective = "economy";
  assert.equal(tolerance(config.scheduler), 15);
  config.scheduler["tolerance-percent"] = 25;
  assert.equal(tolerance(config.scheduler), 25);
});

test("exact search prunes dominated subtrees", () => {
  const groups = Array.from({ length: 5 }, (_, i) =>
    Array.from({ length: 5 }, (_, j) => task(5 * i + j, [check], "image:" + i)),
  );
  const tasks = groups.flat();
  const config = parseConfig({ scheduler: { "max-parallel": 5 } });
  const model = new Forecast(1, new Map(tasks.map((t) => [t, 120])), {}, {}, config);
  const stats: SearchStats = { method: "branch-and-bound", evaluated: 0, pruned: 0 };
  const options = [...candidates(groups, model, 1, 21000, stats)];
  assert.ok(options.length > 0);
  assert.ok(stats.evaluated < 5 ** 5);
  assert.ok(stats.pruned > 0);
});

interface ImageGroup {
  tasks: number;
  setup: number;
  seconds: number;
  size: number;
}

function score(groups: ImageGroup[], counts: number[], parallel: number) {
  const times: number[] = [];
  let downloads = 0;
  for (const [index, group] of groups.entries()) {
    const count = counts[index];
    const size = Math.floor(group.tasks / count);
    for (let job = 0; job < count; job++) {
      const items = size + Number(job < group.tasks % count);
      times.push(group.setup + 23 * group.size + items * group.seconds);
    }
    downloads += group.size * count;
  }
  times.sort((a, b) => a - b);
  const elapsed = Math.max(queueSeconds(times, parallel), queueSeconds(times.reverse(), parallel));
  return [times.reduce((total, value) => total + value, 0), downloads, times.length, elapsed];
}

function oracle(groups: ImageGroup[], parallel: number, slack: number) {
  const scores: number[][] = [];
  function enumerate(counts: number[]) {
    if (counts.length === groups.length) {
      scores.push(score(groups, counts, parallel));
      return;
    }
    for (let i = 1; i <= groups[counts.length].tasks; i++) enumerate([...counts, i]);
  }
  enumerate([]);

  const fastest = Math.min(...scores.map((row) => row[3]));
  const bound = Math.min(fastest * (1 + slack / 100), scores[0][3]);
  return scores
    .filter((row) => row[3] <= bound)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3])[0];
}

for (const [objective, slack] of [
  ["balanced", 3],
  ["speed", 0],
  ["economy", 15],
] as const) {
  test(`${objective} matches exhaustive enumeration on 30 mixed-image queues`, () => {
    const random = randomSource(14);
    for (let round = 0; round < 30; round++) {
      const parallel = 2 + random(7);
      const groups = Array.from({ length: 2 + (round % 3) }, () => ({
        tasks: 2 + random(6),
        size: [1, 5, 10][random(3)],
        seconds: [1, 20, 95][random(3)],
        setup: 1 + random(40),
      }));
      const tasks: Task[] = [];
      const history: Required<Pick<History, "scripts" | "images">> = { scripts: {}, images: {} };
      for (const [index, group] of groups.entries()) {
        const image = String(index);
        history.images[image] = {
          setup_seconds: group.setup,
          estimate_bytes: group.size * 1024 ** 3,
        };
        for (let i = 0; i < group.tasks; i++) {
          const t = task(tasks.length, [{ ...check, attempts: 1 }], image);
          tasks.push(t);
          history.scripts[t.key + "/public/test"] = group.seconds;
        }
      }

      const config = parseConfig({
        runtime: { attempts: 1 },
        scheduler: { objective, "max-parallel": parallel },
      });
      const jobs = allocate(tasks, { workers: 1, config, history });
      const counts = groups.map((_, i) => jobs.filter((job) => job[0].image === String(i)).length);
      assert.deepEqual(score(groups, counts, parallel), oracle(groups, parallel, slack));
    }
  });
}

test("new variants use historical solve timings without mixing in private checks", () => {
  const scripts = {
    "demo/0/private/solve@_a": 30,
    "demo/0/private/solve@_b": 31,
    "demo/0/private/solve@_c": 32,
    "demo/0/private/test@_a": 4,
    "demo/0/private/test@_b": 5,
    "demo/0/private/test@_c": 6,
  };
  const model = new Estimates({ scripts });
  assert.equal(
    model.scriptSeconds(task(1), { ...solve, id: "private/solve@_d", variant: "_d" }),
    31,
  );
});

test("a single-wave shortcut requires capacity and no additional unlock cost", () => {
  const item = task(0, [check, solve]);
  const budgets = new Map([[item, 6300]]);
  const common = new Forecast(2, budgets, {}, {}, parseConfig());
  assert.equal(common.fitsOneWave([item]), true);

  const hinted = new Forecast(
    2,
    budgets,
    { images: { base: { worker_hint: 1 } } },
    {},
    parseConfig(),
  );
  assert.equal(hinted.fitsOneWave([item]), false);

  const slow = new Forecast(
    2,
    budgets,
    { images: { base: { unlock_setup_seconds: 100 } } },
    {},
    parseConfig(),
  );
  assert.equal(slow.fitsOneWave([item]), false);

  const constrained = new Forecast(
    2,
    budgets,
    {},
    {},
    parseConfig({ runtime: { "timeout-minutes": 60 } }),
  );
  assert.equal(constrained.fitsOneWave([item]), false);
});
