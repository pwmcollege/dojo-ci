import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import { ImageError, prepareImage } from "../src/images/index.ts";
import { preparedImage } from "../src/images/warm.ts";
import { parseConfig } from "../src/selection/config.ts";

const image = "ghcr.io/example/demo:latest@sha256:index";
const digest = "sha256:child";
const pinned = "ghcr.io/example/demo@sha256:child";
const info = { [image]: { index_digest: "sha256:index", digest, estimate_bytes: 499 } };

const docker = `#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/calls"
case "$1" in
  image)
    test -f "$FIXTURE/local" || exit 1
    echo "sha256:fixture"
    ;;
  pull)
    echo "$RUNNER_TRACKING_ID" > "$FIXTURE/started"
    if test -f "$FIXTURE/fail"; then
      echo "Unavailable fixture" >&2
      exit 125
    fi
    for i in $(seq 1 500); do
      if test -f "$FIXTURE/release"; then
        touch "$FIXTURE/local"
        exit 0
      fi
      sleep 0.02
    done
    exit 124
    ;;
  *) exit 90 ;;
esac
`;

function fixture(t: TestContext, config = parseConfig()) {
  const root = mkdtempSync(join(tmpdir(), "image fixture "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "docker"), docker, { mode: 0o755 });

  const plan = {
    generation: "current",
    details: {
      "2": {
        image,
        tests: {
          "intro/a": ["public/test", "private/test"],
          "intro/b": ["public/test"],
        },
      },
    },
    images: info,
    config,
  };
  const file = join(root, "plan.json");
  const env = join(root, "github.env");

  function start() {
    writeFileSync(file, JSON.stringify(plan));
    const launcher = join(import.meta.dirname, "../src/images/warm.ts");
    execFileSync(process.execPath, [launcher, file, "2"], {
      timeout: 5000,
      env: {
        ...process.env,
        RUNNER_TRACKING_ID: "fixture",
        RUNNER_ENVIRONMENT: "self-hosted",
        GITHUB_ENV: env,
        DOCKER_HOST: "ssh://fixture",
        PATH: `${root}:${process.env.PATH}`,
        FIXTURE: root,
      },
    });

    const assignment = readFileSync(env, "utf8").trim();
    assert.match(assignment, /^DOJO_CI_IMAGE=/);
    return assignment.slice("DOJO_CI_IMAGE=".length);
  }

  const touch = (name: string) => writeFileSync(join(root, name), "");
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n");
  return { root, start, touch, calls };
}

function setEnv(t: TestContext, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

test("image preparation overlaps checkout and reuses the warm worker exactly once", async (t) => {
  const config = parseConfig({ scheduler: { workers: 16 } });
  const { root, start, touch, calls } = fixture(t, config);
  const status = start();
  const marker = join(root, "started");
  const deadline = performance.now() + 5000;

  while (!existsSync(marker) && performance.now() < deadline) await delay(10);
  assert.equal(readFileSync(marker, "utf8").trim(), "fixture");

  setEnv(t, {
    DOJO_CI_IMAGE: status,
    DOJO_CI_GENERATION: "current",
    BATCH: "2",
    DOCKER_HOST: "ssh://fixture",
  });

  const pending = prepareImage(image, config, info, 3);
  try {
    assert.equal(await Promise.race([pending, delay(50, "pending")]), "pending");
  } finally {
    touch("release");
  }

  const result = await pending;
  assert.equal(result.workers, 3);
  assert.equal(result.reference, pinned);
  assert.equal(result.image_id, "sha256:fixture");
  assert.equal(result.estimate_bytes, 499);
  assert.equal(result.pulled, true);
  assert.ok(Number(result.image_wait_seconds) > 0);
  assert.ok(result.pull_seconds! > 0);
  assert.deepEqual(calls(), [
    `image inspect --platform linux/amd64 --format {{.Id}} ${pinned}`,
    `pull --platform linux/amd64 -q ${pinned}`,
    `image inspect --platform linux/amd64 --format {{.Id}} ${pinned}`,
  ]);
});

test("a local image skips the warm pull", async (t) => {
  const { start, touch, calls } = fixture(t);
  touch("local");
  const metadata = await preparedImage(start(), image, pinned, "current", "2", async () => null);

  assert.equal(metadata.pulled, false);
  assert.equal(calls().length, 1);
});

test("cache off forces a single refresh during warm setup", async (t) => {
  const { start, touch, calls } = fixture(t, parseConfig({ cache: "off" }));
  touch("local");
  touch("release");

  const result = await preparedImage(start(), image, pinned, "current", "2", async () => null);
  assert.equal(result.pulled, true);
  assert.equal(calls().length, 2);
  assert.match(calls()[0], /^pull /);
});

test("a warm prep failure retains detailed image metadata", async (t) => {
  const { start, touch } = fixture(t);
  touch("fail");

  await assert.rejects(
    preparedImage(start(), image, pinned, "current", "2"),
    (error: ImageError) => {
      assert.match(error.message, /Unavailable fixture/);
      assert.equal(error.metadata.reference, pinned);
      assert.equal(error.metadata.pulled, false);
      return true;
    },
  );
});

test("an incomplete worker fails rather than launching a duplicate pull", async (t) => {
  const { root, touch } = fixture(t);
  touch("image.json");

  await assert.rejects(
    preparedImage(join(root, "image.json"), image, pinned, "current", "2"),
    /interrupted/,
  );
});

test("a dead background process releases the waiting step", async (t) => {
  const { root } = fixture(t);
  const path = join(root, "missing.json");
  writeFileSync(path + ".pid", "2147483647");

  await assert.rejects(preparedImage(path, image, pinned, "current", "2"), /interrupted/);
});

test(
  "a failed background launch releases waiters before the OS reaps the worker",
  { timeout: 8000 },
  async (t) => {
    const { root } = fixture(t);
    const plan = join(root, "invalid.json");
    const path = join(root, "image-7.json");
    writeFileSync(plan, "{}");

    const launcher = join(import.meta.dirname, "../src/images/warm.ts");
    execFileSync(process.execPath, [launcher, plan, "7"], {
      env: { ...process.env, GITHUB_ENV: join(root, "env") },
    });
    await assert.rejects(preparedImage(path, image, pinned, "current", "7"), /interrupted/);
  },
);

test("a warm image can only be used by its own generation, job, image and digest", async (t) => {
  const { start, touch } = fixture(t);
  touch("local");
  const status = start();

  for (const [generation, batch, requested, reference] of [
    ["previous", "2", image, pinned],
    ["current", "3", image, pinned],
    ["current", "2", "other", pinned],
    ["current", "2", image, "other"],
  ]) {
    await assert.rejects(
      preparedImage(status, requested, reference, generation, batch),
      /assignment|mismatched/,
    );
  }
});

test("checkout and dependency installation can consume the explicit reserve", async (t) => {
  const { start, touch } = fixture(t, parseConfig({ storage: { "disk-reserve-gib": 1 } }));
  touch("local");

  const status = start();
  const snapshot = async () => ({ store: "/data/docker", device: 1, free_bytes: 1000 });
  await assert.rejects(
    preparedImage(status, image, pinned, "current", "2", snapshot),
    /during setup/,
  );
});

test("a local batch without a warm worker prepares the selected image once", async (t) => {
  const config = parseConfig({ images: { "pull-policy": "always" } });
  const { root, touch, calls } = fixture(t, config);
  touch("release");

  setEnv(t, {
    PATH: `${root}:${process.env.PATH}`,
    DOJO_CI_IMAGE: "",
    DOCKER_HOST: "ssh://fixture",
    RUNNER_ENVIRONMENT: "self-hosted",
    RUNNER_TRACKING_ID: "fixture",
    FIXTURE: root,
  });

  const result = await prepareImage(image, config, info, 3);
  assert.equal(result.reference, pinned);
  assert.equal(result.pulled, true);
  assert.deepEqual(calls(), [
    `pull --platform linux/amd64 -q ${pinned}`,
    `image inspect --platform linux/amd64 --format {{.Id}} ${pinned}`,
  ]);
});
