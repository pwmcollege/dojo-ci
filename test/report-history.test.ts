import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { applyMeasurements, readHistory, timings } from "../src/report/history.ts";
import type {
  Attempt,
  BatchMetrics,
  History,
  ImageInfo,
  Result,
  TestResult,
} from "../src/types.ts";

const key = "demo/task/private/solve";

const baseline: History = {
  version: 1,
  scripts: { [key]: 12 },
  images: {
    fixture: { digest: "first", disk_bytes: 2048, write_bytes_per_worker: 100, pull_seconds: 30 },
  },
};

function solution(seconds: number, details: Attempt[] = []): TestResult {
  return {
    name: "solve",
    verdict: "solved",
    scope: "private",
    seconds,
    attempts: details.length || 1,
    details,
  };
}

function measured(tests: TestResult[], history: History = {}) {
  const result: Result = { key: "demo/task", verdict: "solved", tests, seconds: 10, attempts: 1 };
  return timings([result], {}, { images: {}, history });
}

test("discard malformed timing files but keep valid profiles and legacy history", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dojo-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "warn", () => {});
  const path = join(dir, "timings.json");

  assert.deepEqual(readHistory(), {});
  assert.deepEqual(readHistory(path), {});

  for (const raw of [
    "{",
    "null",
    "[]",
    '{"version":2}',
    '{"version":1,"scripts":[],"images":{}}',
    '{"version":1,"scripts":{"test":-1},"images":{}}',
    '{"version":1,"scripts":{},"images":{"img":{"disk_bytes":"x"}}}',
    '{"version":1,"scripts":{},"images":{"img":{"pull_seconds":1e999}}}',
    '{"version":1,"scripts":{},"images":{"img":{"firecracker_profiles":["unknown"]}}}',
    '{"version":1,"scripts":{},"images":{},"firecracker":{"img":{"worker_hint":-2}}}',
  ]) {
    writeFileSync(path, raw);
    assert.deepEqual(readHistory(path), {});
  }

  writeFileSync(path, JSON.stringify(baseline));
  assert.deepEqual(readHistory(path), baseline);

  const valid = { mean_seconds: 10, retry_rate: 0.3, retry_seconds: 25, deviation_seconds: 5 };
  const profiles = {
    valid,
    badRate: { ...valid, retry_rate: 1.1 },
    unknown: null,
    badDuration: { ...valid, retry_seconds: false },
  };
  writeFileSync(
    path,
    JSON.stringify({ ...baseline, profiles, profile: 0, fingerprints: { invalid: null } }),
  );
  assert.deepEqual(readHistory(path), { ...baseline, profiles: { valid } });
});

test("reuse runtime hints only if the platform digest still matches", () => {
  const history = structuredClone(baseline);
  const images: Record<string, ImageInfo> = { fixture: { digest: "first", estimate_bytes: 400 } };

  applyMeasurements(history, images);

  assert.deepEqual(images.fixture, {
    digest: "first",
    estimate_bytes: 400,
    disk_bytes: 2048,
    write_bytes_per_worker: 100,
  });
  images.fixture = { digest: "second" };
  applyMeasurements(history, images);

  assert.deepEqual(history.images, {});
  assert.deepEqual(history.scripts, baseline.scripts);
  assert.deepEqual(images.fixture, { digest: "second" });
});

test("Docker and Firecracker share image pulls but retain separate execution costs", () => {
  const plan = { images: { fixture: { digest: "first" } } };
  const data = timings(
    [],
    {
      host: {
        image: "fixture",
        engine: "docker",
        host_profiles: ["standard"],
        setup_seconds: 6,
        worker_hint: 12,
      },
      vm: {
        image: "fixture",
        engine: "firecracker",
        fallback_profile: "legacy",
        setup_seconds: 85,
        worker_hint: 3,
        pulled: true,
        pull_seconds: 50,
      },
    },
    plan,
  );

  assert.deepEqual(data.images?.fixture, {
    digest: "first",
    setup_seconds: 6,
    worker_hint: 12,
    pull_seconds: 50,
    firecracker_profiles: ["legacy"],
  });
  assert.equal(data.firecracker?.fixture.setup_seconds, 85);
  assert.equal(data.firecracker?.fixture.worker_hint, 3);

  const host = {
    image: "fixture",
    engine: "cli",
    host_profiles: ["legacy"],
  } satisfies BatchMetrics;
  const recovered = timings([], { host }, { ...plan, history: data });
  assert.equal(recovered.images?.fixture.firecracker_profiles, undefined);
  assert.deepEqual(data.images?.fixture.firecracker_profiles, ["legacy"]);
  assert.equal(recovered.firecracker?.fixture.setup_seconds, 85);

  applyMeasurements(recovered, { fixture: { digest: "next" } });
  assert.deepEqual(recovered.images, {});
  assert.deepEqual(recovered.firecracker, {});
});

test("forcing a VM does not mark a Docker host as incompatible", () => {
  const vm = { image: "fixture", engine: "firecracker", setup_seconds: 25 };
  const data = timings([], { vm }, { images: {} });
  assert.equal(data.images?.fixture.firecracker_profiles, undefined);
  assert.equal(data.images?.fixture.setup_seconds, undefined);
  assert.equal(data.firecracker?.fixture.setup_seconds, 25);
});

test("preserve scoped and variant-specific timings and unselected scripts", () => {
  const tests: TestResult[] = [
    { ...solution(4), name: "test", verdict: "checked", scope: "public" },
    { ...solution(8), name: "test", verdict: "checked" },
    { ...solution(72), attempts: 2 },
    { ...solution(3.123456), variant: "_blue" },
    { ...solution(9), variant: "_red" },
  ];

  const history = measured(tests, baseline);
  assert.deepEqual(history.scripts, {
    "demo/task/public/test": 4,
    "demo/task/private/test": 8,
    [key]: 33,
    [key + "@_blue"]: 3.1235,
    [key + "@_red"]: 9,
  });
  assert.equal(history.profiles?.[key].mean_seconds, 36);
  assert.equal(history.profiles?.[key + "@_blue"].mean_seconds, 3.123);

  assert.deepEqual(
    measured([{ ...solution(-1), attempts: 0, verdict: "missing" }], history),
    history,
  );
  assert.deepEqual(measured([], history), history);
});

test("profile includes startup and readiness time but keeps retries separate", () => {
  const history = measured([
    solution(52.75, [
      {
        verdict: "failed",
        setup: 1.5,
        init: 1,
        ready: 0.25,
        script: 30,
        cleanup: 0.25,
        reason: "timeout",
      },
      { verdict: "failed", setup: 1.5, init: 1.25, script: 10, cleanup: 0.25, reason: "script" },
      { verdict: "solved", setup: 1.5, init: 1.25, script: 2, cleanup: 0.25 },
    ]),
  ]);

  assert.deepEqual(history.profiles?.[key], {
    mean_seconds: 33,
    deviation_seconds: 0,
    retry_rate: 1,
    retry_seconds: 19.75,
  });

  assert.equal(history.scripts?.[key], 35.1667);
  assert.ok(!JSON.stringify(history).includes("details"));
});

test("variability, retry rate and conditional retry overhead roll forward independently", () => {
  const fast = solution(8);
  const slow = solution(32, [
    { verdict: "failed", script: 16 },
    { verdict: "solved", script: 15 },
  ]);
  const later = solution(19, [
    { verdict: "failed", script: 8 },
    { verdict: "solved", script: 10 },
  ]);

  const first = measured([fast]);
  const second = measured([slow], first);
  const third = measured([fast], second);
  const fourth = measured([later], third);

  assert.equal(first.profiles?.[key].retry_rate, 0);
  assert.deepEqual(second.profiles?.[key], {
    mean_seconds: 12,
    deviation_seconds: 4,
    retry_rate: 0.5,
    retry_seconds: 16,
  });
  assert.equal(third.profiles?.[key].deviation_seconds, 3.464);
  assert.equal(third.profiles?.[key].retry_rate, 0.25);
  assert.equal(third.profiles?.[key].retry_seconds, 16);
  assert.equal(fourth.profiles?.[key].retry_rate, 0.625);
  assert.equal(fourth.profiles?.[key].retry_seconds, 12);
});

test("a single long retry stops affecting clean runs", () => {
  let history = measured([
    solution(3601, [
      { verdict: "failed", script: 1 },
      { verdict: "solved", script: 3600 },
    ]),
  ]);
  for (let i = 0; i < 30; i++) history = measured([solution(1)], history);

  assert.equal(history.profiles?.[key].retry_rate, 0);
  assert.equal(history.profiles?.[key].retry_seconds, 0);
  assert.equal(history.profiles?.[key].mean_seconds, 1);
});

test("a zero-duration failed attempt differs from missing timing data", () => {
  const history = measured([
    solution(3, [
      { verdict: "failed", setup: 0 },
      { verdict: "solved", script: 3 },
    ]),
  ]);
  assert.equal(history.profiles?.[key].mean_seconds, 0);
  assert.equal(history.profiles?.[key].retry_seconds, 3);
});

test("skip warm image hits and aggregate setup costs by unlock requirements", () => {
  const batches: Record<string, BatchMetrics> = {
    "1": {
      image: "fixture",
      needs_unlock: false,
      setup_seconds: 3,
      pull_seconds: 0,
      worker_hint: 4,
      startup_seconds: 2.5,
    },
    "2": {
      image: "fixture",
      needs_unlock: true,
      setup_seconds: 12,
      pulled: true,
      pull_seconds: 20,
      worker_hint: 8,
      startup_seconds: 2.25,
    },
    "3": {
      image: "fixture",
      setup_seconds: 30,
      pulled: true,
      pull_seconds: 90,
      worker_hint: 6,
      startup_seconds: 1.5,
    },
    "4": { image: "fixture", pulled: true, pull_seconds: 30 },
  };

  const images = { fixture: { digest: "first" } };
  const history = timings([], batches, { images, history: baseline });
  const row = history.images?.fixture;
  assert.equal(row?.plain_setup_seconds, 3);
  assert.equal(row?.unlock_setup_seconds, 12);
  assert.equal(row?.worker_hint, 6);
  assert.equal(row?.startup_seconds, 2.25);
  assert.equal(row?.pull_seconds, 30);

  const later = timings([], { "1": { image: "fixture" } }, { images, history });
  assert.deepEqual(later.images, history.images);
});

test("write current input fingerprints alongside scheduling history", () => {
  const fingerprints = { [key]: "sha256:new" };
  const history = timings([], {}, { images: {}, history: baseline, fingerprints, profile: "v2" });

  assert.equal(history.profile, "v2");
  assert.deepEqual(history.fingerprints, fingerprints);
  assert.deepEqual(history.scripts, baseline.scripts);
});
