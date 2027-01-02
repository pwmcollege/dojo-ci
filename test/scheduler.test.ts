import assert from "node:assert/strict";
import test from "node:test";

import {
  baselineSchedule,
  groupTasks,
  MATRIX_LIMIT,
  type Part,
} from "../src/scheduler/baseline.ts";
import { availableSeconds, scriptSeconds, sharedSeconds } from "../src/scheduler/budgets.ts";
import { needsUnlock } from "../src/scheduler/forecast.ts";
import { allocate, budgetMinutes, type AllocationOptions } from "../src/scheduler/index.ts";
import { parseConfig } from "../src/selection/config.ts";
import type { History, Script, Task } from "../src/types.ts";

function script(name: string, overrides: Partial<Script> = {}): Script {
  const solve = name.startsWith("solve");
  const scope = solve ? "private" : "public";
  return {
    id: `${scope}/${name}`,
    name,
    path: name,
    solve,
    scope,
    timeout: 600,
    initTimeout: 30,
    attempts: 5,
    needsUnlock: solve,
    ...overrides,
  };
}

function task(
  index: number | string,
  tests: Script[] = [script("test")],
  image = "base",
  privileged = false,
): Task {
  return { key: `demo/${index}`, tests, image, privileged };
}

function suite(count: number, tests: Script[] = [script("test")]) {
  return Array.from({ length: count }, (_, i) => task(i, tests));
}

function checks(count: number) {
  return Array.from({ length: count }, (_, i) => script(`test_${i}`));
}

function identifiers(tasks: Task[]) {
  return tasks.flatMap((item) => item.tests.map((s) => `${item.key}/${s.id}`)).sort();
}

function plan(tasks: Task[], options: Partial<AllocationOptions> = {}) {
  const settings = { config: parseConfig(), workers: 16, ...options };
  const jobs = allocate(tasks, settings);

  assert.deepEqual(jobs, allocate(tasks.toReversed(), settings));
  assert.ok(jobs.length <= 256);
  assert.deepEqual(identifiers(jobs.flat()), identifiers(tasks));
  for (const job of jobs) {
    assert.equal(new Set(job.map((item) => item.image)).size, 1);
    assert.equal(new Set(job.map((item) => item.key)).size, job.length);
    if (settings.hosted !== false) {
      assert.ok(
        budgetMinutes(job, settings.config, settings.workers, true, settings.history) <= 360,
      );
    }
    if (job.some((item) => settings.isolate?.includes(item.key))) assert.equal(job.length, 1);
  }
  return jobs;
}

function baseline(tasks: Task[]) {
  const parts = new Map<Task, Part>();
  for (const task of tasks) {
    if (task.tests.length) parts.set(task, { index: 0, unbounded: false });
  }
  const groups = groupTasks(parts, new Set(), MATRIX_LIMIT);
  return baselineSchedule(groups, MATRIX_LIMIT, 0, 0);
}

function manual(tasks: Task[], scheduler: Record<string, number>, isolate: string[] = []) {
  return plan(tasks, { config: parseConfig({ scheduler }), isolate, hosted: false });
}

for (const [count, expected] of [
  [0, 0],
  [1, 1],
  [31, 1],
  [32, 1],
  [33, 2],
  [100, 4],
  [256, 8],
  [257, 9],
  [640, 20],
  [8192, 256],
  [8193, 256],
]) {
  test(`baseline sizing distributes ${count} cases over ${expected} batches`, () => {
    const jobs = baseline(suite(count));
    assert.equal(jobs.length, expected);
    const sizes = jobs.map((group) => group.length);
    if (sizes.length) assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
  });
}

test("a module with 20 images can queue more jobs than max-parallel", () => {
  const tasks = Array.from({ length: 20 }, (_, image) => task(image, undefined, `image:${image}`));
  tasks.push(task("other", undefined, "image:0"));
  const config = parseConfig({
    scheduler: { "max-parallel": 4 },
    modules: { demo: { challenges: { other: { isolate: true } } } },
  });
  assert.equal(plan(tasks, { config }).length, 21);
});

test("a large image can use several runners while rare images keep separate slots", () => {
  const tasks = suite(861).map((t, i) => ({ ...t, image: i < 847 ? "main" : "extra:" + (i % 8) }));
  const jobs = plan(tasks);
  const byImage = Map.groupBy(jobs, (job) => job[0].image);
  assert.equal(byImage.size, 9);
  assert.ok(byImage.get("main")!.length > 1);
});

test("manifest references are opaque to the pool allocator", () => {
  const images = ["host:5000/app", "host:5000/app:latest", "host:5000/app@sha256:abc"];
  const jobs = baseline(images.map((image, i) => task(i, undefined, image)));
  assert.deepEqual(
    jobs.map((job) => job[0].image),
    images,
  );
});

test("largest pending work breaks ties between groups", () => {
  const tasks = [...suite(4), ...suite(8).map((t) => ({ ...t, key: t.key + "b", image: "other" }))];
  const jobs = manual(tasks, { "target-jobs": 4 });
  assert.deepEqual(
    jobs.map((job) => job.length),
    [4, 3, 3, 2],
  );
});

test("manual challenge quotas preserve even counts with uneven case weights", () => {
  const tasks = [task("slow", checks(9)), ...suite(4)];
  assert.deepEqual(
    manual(tasks, { "challenges-per-job": 3 }).map((job) => job.length),
    [3, 2],
  );
  assert.deepEqual(
    manual(suite(80, checks(4)), { "challenges-per-job": 32 }).map((job) => job.length),
    [27, 27, 26],
  );
});

test("weighted balancing keeps a whole challenge on one runner", () => {
  const tasks = [20, 15, 9, 5, 4, 3].map((n) => task(n, checks(n)));
  const jobs = baseline(tasks);
  assert.deepEqual(jobs, [
    [tasks[0], tasks[3], tasks[5]],
    [tasks[1], tasks[2], tasks[4]],
  ]);
});

test("optional privileged work splits precede isolating a heavy suite", () => {
  const normal = task("normal");
  const large = task("large", checks(32));
  const special = task("special", undefined, "base", true);
  const tasks = [normal, large, special];
  assert.deepEqual(baseline(tasks), [[large], [normal], [special]]);
  assert.deepEqual(manual(tasks, { "target-jobs": 2 }), [[large, normal], [special]]);
  assert.equal(manual(tasks, { "target-jobs": 1 }).length, 1);
});

test("empty tasks and isolation of unselected cases use no slots", () => {
  const ready = task("ready");
  const empty = task("empty", []);
  assert.deepEqual(manual([empty, ready], { "target-jobs": 20 }, ["demo/empty", "demo/outside"]), [
    [ready],
  ]);
  assert.deepEqual(plan([empty]), []);
});

test("mandatory isolation can exceed a requested target", () => {
  const tasks = suite(32);
  const keys = tasks.slice(0, 9).map((t) => t.key);
  const jobs = manual(tasks, { "target-jobs": 4 }, keys);
  assert.deepEqual(
    jobs.map((job) => job.length),
    [23, ...Array(9).fill(1)],
  );
  assert.deepEqual(
    jobs.slice(1).map((job) => job[0].key),
    keys,
  );
});

test("every image keeps a slot before optional runtime splits", () => {
  const tasks = Array.from({ length: 256 }, (_, i) => task(i, undefined, `base:${i}`));
  const special = task("special", checks(40), "base:0", true);
  const jobs = baseline([...tasks, special]);
  assert.equal(jobs.length, 256);
  assert.deepEqual(jobs[0], [special, tasks[0]]);
});

test("matrix errors distinguish too many images, isolation and workload partitions", () => {
  const tasks = Array.from({ length: 256 }, (_, i) => task(i, undefined, `base:${i}`));
  assert.throws(() => plan([...tasks, task("extra")]), /257 runnable images/);
  assert.throws(
    () => plan([...tasks, task("extra", undefined, "base:0")], { isolate: ["demo/extra"] }),
    /Isolation requires 257 jobs/,
  );
  const tooMany = checks(257).map((test) => ({ ...test, timeout: 0 }));
  assert.throws(() => plan([task("large", tooMany)]), /Workload partitioning requires 257 jobs/);
});

test("explicit sizing still splits work that exceeds hosted budgets", () => {
  const config = parseConfig({ scheduler: { "target-jobs": 1 } });
  const jobs = plan(suite(32), { config, workers: 1 });
  assert.deepEqual(
    jobs.map((job) => job.length),
    [6, 6, 6, 6, 6, 2],
  );
});

test("one hour scripts preserve all five attempts", () => {
  const config = parseConfig({ runtime: { "solve-timeout": 3600 } });
  const slow = script("solve", { timeout: 3600 });
  const faster = script("test");
  const jobs = plan([task("hour", [faster, slow])], { config });
  assert.deepEqual(
    jobs.map((job) => budgetMinutes(job, config, 16)).sort((a, b) => a - b),
    [63, 313],
  );
});

test("a script override can keep a slow script with shorter siblings", () => {
  const item = task(1, [
    script("test"),
    script("solve"),
    script("solve_b", { attempts: 2, timeout: 5400 }),
  ]);
  assert.equal(plan([item]).length, 1);
  assert.equal(budgetMinutes([item], parseConfig(), 16), 296);
});

test("each named variant gets an independent budget and assignment", () => {
  const variants = ["_a", "_b", "_c"].map((variant) =>
    script("test", { id: "public/test@" + variant, variant, timeout: 3600 }),
  );
  const jobs = plan([task("variants", variants)]);
  assert.equal(jobs.length, 3);
  assert.deepEqual(jobs.map((job) => job[0].tests[0].variant).sort(), ["_a", "_b", "_c"]);
});

test("unlimited attempts stay separate from bounded siblings", () => {
  const config = parseConfig();
  const jobs = plan([
    task("one", [script("test"), script("solve_a", { timeout: 0 }), script("solve_b")]),
    task("two", [script("solve", { initTimeout: 0 })]),
  ]);
  assert.deepEqual(
    jobs.map((job) => budgetMinutes(job, config, 16)).sort((a, b) => a - b),
    [0, 115],
  );
  for (const job of jobs) {
    assert.equal(new Set(job.flatMap((t) => t.tests.map((test) => !!scriptSeconds(test)))).size, 1);
  }
});

test("zero and fixed workflow timeouts override the automatic estimate", (t) => {
  const print = t.mock.method(console, "log", () => {});
  const tasks = [task(1)];
  assert.equal(budgetMinutes(tasks, parseConfig({ runtime: { "timeout-minutes": 0 } }), 1), 0);
  assert.equal(budgetMinutes(tasks, parseConfig({ runtime: { "timeout-minutes": 25 } }), 1), 25);
  assert.match(String(print.mock.calls[0].arguments[0]), /Estimated budget 63m/);
});

test("readiness time counts once per attempt only for explicit targets", () => {
  const check = script("test", { timeout: 4140, readyPort: 3000 });
  assert.equal(scriptSeconds(check), 21000);
  assert.equal(budgetMinutes([task(1, [check])], parseConfig(), 1), 360);
  assert.equal(scriptSeconds({ ...check, readyPort: undefined }), 20850);
  assert.throws(() => plan([task(1, [{ ...check, timeout: 4141 }])]), /361m/);
  assert.equal(scriptSeconds({ ...check, timeout: 0 }), 0);
});

test("the hosted limit rejects indivisible deadlines and lists possible attempts", () => {
  const tasks = [task("one", [script("solve", { timeout: 5400 })])];
  assert.throws(() => plan(tasks), /demo\/one\/private\/solve.*360m.*maximum 3 full attempts/);
  assert.deepEqual(plan(tasks, { hosted: false }), [tasks]);
  assert.equal(budgetMinutes(tasks, parseConfig(), 1, false), 463);
});

test("the job budget follows worker queue order", () => {
  const config = parseConfig();
  const check = script("test", { attempts: 1, timeout: 1170 });
  const tasks = [
    task("a", [check]),
    task("b", [check]),
    task(
      "c",
      checks(4).map((test) => ({ ...test, attempts: 1, timeout: 1170 })),
    ),
  ];
  assert.equal(budgetMinutes(tasks, config, 2), 110);
  assert.equal(budgetMinutes(tasks.toReversed(), config, 2), 90);
  assert.throws(() => budgetMinutes(tasks, config, 0), /positive worker count/);
  assert.throws(() => plan(tasks, { workers: -1 }), /positive worker count/);
});

test("the retry queue accounts for previous elapsed time and serial chains", () => {
  assert.equal(availableSeconds(60), 3000);
  assert.equal(availableSeconds(60, 900), 2700);
  assert.equal(sharedSeconds(checks(32), 16), 6300);
  const quick = script("test", { attempts: 1 });
  assert.equal(sharedSeconds([quick, script("solve")], 2), 3150);
  assert.equal(sharedSeconds([quick, quick, script("solve")], 2), 3780);
});

test("skewed forecasts cannot displace a feasible full matrix", () => {
  const history = { scripts: { "demo/8/public/test": 500 } };
  const jobs = plan(suite(256 * 6), { workers: 1, history });
  assert.equal(jobs.length, 256);
  assert.ok(jobs.every((job) => job.length === 6));
  assert.equal(jobs[0][0].key, "demo/8");
});

test("the matrix cap still applies when script retries require independent jobs", () => {
  const slow = script("solve", { timeout: 3600 });
  const tasks = suite(128, [slow, script("solve_b", { timeout: 3600 })]);
  assert.equal(plan(tasks, { workers: 1 }).length, 256);
  assert.throws(() => plan([...tasks, task("extra", [slow])], { workers: 1 }), /256-job/);
});

test("estimated pull expense cannot eliminate the first wave of a single image", (t) => {
  const history = { images: { base: { setup_seconds: 30, pull_seconds: 60 } } };
  const images = { base: { estimate_bytes: 6 * 1024 ** 3 } };
  const print = t.mock.method(console, "log", () => {});

  const jobs = plan(suite(640), { history, images, explain: true });
  assert.equal(jobs.length, 8);
  const messages = print.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(messages, /Estimated 150.0s/);
  assert.match(messages, /Known downloads 48.00 GiB/);
  assert.match(messages, /Critical path/);
  assert.equal(plan(suite(640, [script("test"), script("solve")]), { history, images }).length, 16);
});

test("small pushes expand only while another worker can help", () => {
  const tasks = suite(80);
  assert.equal(plan(tasks.slice(0, 12)).length, 1);
  assert.equal(plan(tasks).length, 5);
  assert.equal(
    plan(tasks, { config: parseConfig({ scheduler: { "max-parallel": 2 } }) }).length,
    2,
  );
});

test("independent scripts can use a second runner", () => {
  const config = parseConfig({ scheduler: { objective: "speed" } });
  const tasks = suite(10, [script("test"), script("solve", { needsUnlock: false })]);
  assert.deepEqual(
    plan(tasks, { config }).map((job) => job.length),
    [5, 5],
  );
  assert.equal(plan(tasks.slice(0, 8), { config }).length, 1);
});

test("small mixed pushes keep one runner", () => {
  const tasks = [task("one", [script("test"), script("solve")])];
  assert.deepEqual(plan(tasks), [tasks]);
});

test("one wave on the same image needs one pull across both legacy privilege settings", () => {
  const tasks = [task("plain"), task("legacy", undefined, "base", true)];
  const jobs = plan(tasks, { workers: 2 });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].length, 2);
  assert.equal(plan(tasks, { workers: 1 }).length, 2);
  assert.equal(plan(tasks, { isolate: [tasks[0].key] }).length, 2);
  assert.equal(baseline(tasks).length, 2);
});

test("automatic fallback separates only profiles with a previous host mismatch", () => {
  const tasks = [task("plain"), task("legacy", undefined, "base", true)];
  const history: History = { firecracker: { base: { worker_hint: 1 } } };
  assert.equal(plan(tasks, { history }).length, 1);

  for (const profile of ["standard", "legacy"] as const) {
    history.images = { base: { firecracker_profiles: [profile] } };
    const jobs = plan(tasks, { history });
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0][0].privileged, profile === "legacy");

    const config = parseConfig({ scheduler: { "target-jobs": 1 } });
    const combined = plan(tasks, { config, history });
    assert.equal(combined.length, 1);
    assert.equal(budgetMinutes(combined[0], config, 16, true, history), 120);
  }
});

test("profiles sharing one VM keep the single-wave fast path", () => {
  const tasks = [task("plain"), task("legacy", undefined, "base", true)];
  const history: History = { images: { base: { firecracker_profiles: ["legacy", "standard"] } } };
  assert.equal(plan(tasks, { history }).length, 1);

  const config = parseConfig({ runtime: { engine: "firecracker" } });
  assert.equal(plan(tasks, { config }).length, 1);
});

test("the last available slot goes to separating VM work before an optional profile split", () => {
  const tasks = ["a", "b"].flatMap((image) => [
    task(image, undefined, image),
    task(image + "-legacy", undefined, image, true),
  ]);
  const config = parseConfig({ scheduler: { "target-jobs": 3 } });
  const history: History = { images: { b: { firecracker_profiles: ["legacy"] } } };
  const jobs = plan(tasks, { config, history });
  assert.deepEqual(
    jobs.map((batch) => batch.map((item) => item.image)),
    [["a", "a"], ["b"], ["b"]],
  );
});

test("VM capacity and cold setup apply to both the hosted split and the timeout", () => {
  const config = parseConfig({
    runtime: { engine: "firecracker" },
    scheduler: { "target-jobs": 1, workers: 2 },
  });
  const history = { firecracker: { base: { worker_hint: 1 } } };
  const jobs = plan(suite(7), { config, history, workers: 2 });
  assert.deepEqual(
    jobs.map((job) => job.length),
    [6, 1],
  );
  assert.deepEqual(
    jobs.map((job) => budgetMinutes(job, config, 2, true, history)),
    [330, 68],
  );

  history.firecracker.base.worker_hint = 8;
  assert.equal(budgetMinutes(suite(3), config, 2, true, history), 120);
  config.runtime["timeout-minutes"] = 135;
  assert.equal(budgetMinutes(suite(3), config, 2, true, history), 135);
  config.runtime["timeout-minutes"] = 0;
  assert.equal(budgetMinutes(suite(3), config, 2, true, history), 0);
});

test("a host-only deadline cannot be charged for a cold VM boot", () => {
  const host = task("plain", [script("test", { timeout: 4170 })]);
  const legacy = task("legacy", undefined, "base", true);
  const history: History = { images: { base: { firecracker_profiles: ["legacy"] } } };
  const config = parseConfig({ scheduler: { "target-jobs": 1 } });
  assert.equal(plan([host, legacy], { config, history }).length, 2);

  const forced = parseConfig({ runtime: { engine: "firecracker" } });
  assert.throws(() => plan([host], { config: forced }), /365m/);
  const limit = task("limit", [script("test", { timeout: 4110 })]);
  assert.equal(budgetMinutes([limit], forced, 1), 360);
});

test("manual sizing keeps mixed suites intact", () => {
  const tasks = suite(12, [...checks(2), script("solve")]);
  for (const scheduler of [{ "target-jobs": 3 }, { "challenges-per-job": 4 }]) {
    const jobs = plan(tasks, { config: parseConfig({ scheduler }) });
    assert.deepEqual(
      jobs.flat().sort((a, b) => a.key.localeCompare(b.key)),
      tasks.toSorted((a, b) => a.key.localeCompare(b.key)),
    );
  }
});

for (const [workers, count, unlocks] of [
  [16, 32, 7],
  [8, 64, 13],
]) {
  test(`long queues with ${workers} workers cluster encrypted cases into ${unlocks} unlocks`, () => {
    const tasks = Array.from({ length: 97 }, (_, i) => {
      const plain = i < 43 ? 4 : i < 45 ? 3 : i < 69 ? 5 : 4;
      const tests = checks(plain);
      if (i !== 96) tests.push(script("solve"));
      return task(
        i,
        tests.map((test) => ({ ...test, timeout: 3600 })),
        "base",
        i >= 45,
      );
    });

    const jobs = plan(tasks, { workers });
    assert.equal(identifiers(tasks).length, 506);
    assert.equal(jobs.length, count);
    assert.equal(jobs.filter((job) => job.some(needsUnlock)).length, unlocks);
    assert.ok(jobs.every((job) => new Set(job.map((t) => t.privileged)).size === 1));
  });
}

test("a slow public job launches ahead of short private work", () => {
  const tasks = [
    task(1, [script("test", { timeout: 3600 })]),
    task(2, [script("solve", { timeout: 3600 })]),
  ];
  const history = { scripts: { "demo/1/public/test": 150, "demo/2/private/solve": 2 } };
  const jobs = plan(tasks, { workers: 1, history });
  assert.deepEqual(jobs[0], [tasks[0]]);
});

test("worker hints affect estimates without changing the configured budget", () => {
  const tasks = suite(8);
  const history = { images: { base: { worker_hint: 2 } } };
  const config = parseConfig();
  const jobs = plan(tasks, { config, history });
  assert.equal(jobs.length, 4);
  assert.ok(jobs.every((job) => budgetMinutes(job, config, 16) === 63));
  config.scheduler.workers = 16;
  assert.equal(plan(tasks, { config, history }).length, 1);
});

test("speed, balanced and economy choose distinct batch counts", () => {
  const tasks = suite(4);
  const scripts = Object.fromEntries(tasks.map((t) => [t.key + "/public/test", 1]));
  for (const [objective, count] of Object.entries({ speed: 4, balanced: 2, economy: 1 })) {
    const config = parseConfig({ scheduler: { objective, "max-parallel": 4 } });
    assert.equal(plan(tasks, { config, workers: 1, history: { scripts } }).length, count);
  }
});

test("local search crosses equal bottlenecks in a saturated matrix", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const tasks = suite(80).map((item, i) => ({ ...item, image: "img:" + (i % 4) }));
  const config = parseConfig({ scheduler: { "max-parallel": 16 } });
  const jobs = plan(tasks, { config, workers: 1, explain: true });
  const groups = Map.groupBy(jobs, (group) => group[0].image);
  assert.ok([...groups.values()].every((group) => group.length === 4));
  assert.ok(log.mock.calls.some((call) => String(call.arguments[0]).includes("Search local")));
});

test("randomized isolation, encrypted scripts and retry splits preserve every assignment", () => {
  let state = 160;
  function random(max: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  }
  for (let run = 0; run < 50; run++) {
    const tasks = Array.from({ length: 2 + random(15) }, (_, i) => {
      const tests = checks(random(5) + 1);
      const count = random(3);
      for (let n = 0; n < count; n++)
        tests.push(script("solve_" + n, { timeout: [0, 600, 1200, 3600][random(4)] }));
      return task(i, tests, "image:" + random(2), Boolean(i % 5));
    });
    const scripts = Object.fromEntries(identifiers(tasks).map((key) => [key, 1 + random(100)]));
    const jobs = plan(tasks, {
      workers: [1, 2, 4, 8][random(4)],
      isolate: [tasks[0].key],
      history: { scripts },
    });
    for (const job of jobs) {
      assert.equal(
        new Set(job.flatMap((item) => item.tests.map((test) => !!scriptSeconds(test)))).size,
        1,
      );
    }
  }
});
