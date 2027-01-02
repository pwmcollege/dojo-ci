import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { BatchMetrics } from "../src/types.ts";
import { ImageError, ensureImage } from "../src/images/prepare.ts";
import {
  GiB,
  cleanupSdks,
  diskSnapshot,
  estimateSpace,
  formatSize,
  storagePath,
  trackStorage,
  usedBytes,
} from "../src/images/storage.ts";
import { parseConfig } from "../src/selection/config.ts";

const image = "ghcr.io/example/demo:latest@sha256:index";
const pinned = "ghcr.io/example/demo@sha256:amd64";
const metadata = { index_digest: "sha256:index", digest: "sha256:amd64", estimate_bytes: 200 };

function snapshot(free: number, device = 1, store = "/fake/store") {
  return { store, device, free_bytes: free };
}

function environment(...free: (number | null)[]) {
  const calls: string[] = [];
  let cached = false;
  return {
    calls,
    cache() {
      cached = true;
    },
    async command(...args: string[]): Promise<string> {
      calls.push(args.join(" "));

      if (args[0] === "image") {
        if (!cached) throw new Error("not found");
        return "sha256:local";
      }
      assert.equal(args[0], "pull");
      cached = true;
      return "";
    },
    async snapshot() {
      const bytes = free.shift();
      assert.notEqual(bytes, undefined, "Unexpected disk measurement");
      return bytes == null ? null : snapshot(bytes);
    },
    async cleanup() {
      calls.push("cleanup");
      return true;
    },
  };
}

function configuration(reserve: number | "auto" = 0, cleanup = "auto") {
  return parseConfig({ storage: { "disk-reserve-gib": reserve, "disk-cleanup": cleanup } });
}

test("storage measurement requires a local Linux daemon", async () => {
  const command = async () => {
    throw new Error("No Docker query expected");
  };

  assert.equal(await storagePath(command, "darwin"), null);
  assert.equal(await storagePath(command, "linux", "ssh://remote"), null);
  assert.equal(await storagePath(command, "linux", "tcp://localhost:2375"), null);
  assert.equal(await storagePath(async () => "ssh://context", "linux", ""), null);
});

test("a local Docker daemon supplies the store path", async () => {
  const command = async (service: string) =>
    service === "context" ? "unix:///docker.sock" : "/data/docker\n[]";

  assert.equal(await storagePath(command, "linux", ""), "/data/docker");
  assert.equal(await storagePath(command, "linux", "unix:///docker.sock"), "/data/docker");
});

test("containerd snapshots use the dedicated store when it exists", async () => {
  const command = async () => "/data/docker\nio.containerd.snapshotter.v1";
  const installed = statSync("/var/lib/containerd", { throwIfNoEntry: false })?.isDirectory();

  const path = await storagePath(command, "linux", "unix:///docker.sock");
  assert.equal(path, installed ? "/var/lib/containerd" : "/data/docker");
});

test("cleanup is restricted to GitHub-hosted Linux SDK paths", async () => {
  const commands: string[][] = [];
  const record = async (file: string, args: string[]) => commands.push([file, ...args]);

  for (const [runner, system] of [
    ["self-hosted", "Linux"],
    ["github-hosted", "macOS"],
    ["", ""],
  ]) {
    const env = { RUNNER_ENVIRONMENT: runner, RUNNER_OS: system };
    assert.equal(await cleanupSdks(env, record), false);
  }

  assert.equal(commands.length, 0);
  assert.equal(
    await cleanupSdks({ RUNNER_ENVIRONMENT: "github-hosted", RUNNER_OS: "Linux" }, record),
    true,
  );
  assert.deepEqual(commands, [
    ["sudo", "rm", "-rf", "/usr/local/lib/android/sdk", "/usr/share/dotnet", "/usr/local/.ghcup"],
  ]);
});

test("a shared mount never doubles the store capacity", () => {
  const data = diskSnapshot(tmpdir(), tmpdir());
  assert.deepEqual(data.mnt, { device: data.device, shared: true, free_bytes: data.free_bytes });
});

test("missing /mnt preserves the image store measurement", () => {
  const data = diskSnapshot(tmpdir(), join(tmpdir(), "missing-mount", "unavailable"));
  assert.ok(data.free_bytes >= 0);
  assert.equal(data.mnt, undefined);
});

test("disk units are explicit", () => {
  assert.equal(formatSize(1056), "1,056 bytes");
  assert.equal(formatSize(1.5 * 1024 ** 2), "1.50 MiB");
  assert.equal(formatSize(1.5 * GiB), "1.50 GiB");
});

test("cold containerd computes extraction and worker overhead as estimates", () => {
  const space = estimateSpace(snapshot(500, 1, "/var/lib/containerd"), 250, "auto", 8, {});
  assert.equal(space.image, 500);
  assert.equal(space.reserve, GiB);
  assert.equal(space.needsCleanup(499), true);
  assert.equal(space.insufficient(499), false);
  assert.equal(space.insufficient(249), true);
});

test("observed writes and extraction replace cold estimates", () => {
  const plan = estimateSpace(snapshot(500), 200, "auto", 4, {
    write_bytes_per_worker: 55,
    disk_bytes: 900,
  });
  assert.equal(plan.reserve, 220);
  assert.equal(plan.image, 900);
  assert.equal(plan.needsCleanup(1119), true);
  assert.equal(plan.needsCleanup(1120), false);
});

test("fixed reserves remain binding when size is unknown or a local image exists", () => {
  for (const transfer of [null, 0, 300]) {
    const plan = estimateSpace(snapshot(500), transfer, 1.5, 4, { write_bytes_per_worker: 55 });
    assert.equal(plan.reserve, 1.5 * GiB);
    const lowerBound = plan.reserve + (transfer ?? 0);
    assert.equal(plan.insufficient(lowerBound), false);
    assert.equal(plan.insufficient(lowerBound - 1), true);
  }
});

test("storage changes are comparable only on the same device", () => {
  assert.equal(usedBytes(snapshot(500), snapshot(600)), 0);
  assert.equal(usedBytes(snapshot(500), snapshot(400)), 100);
  assert.equal(usedBytes(snapshot(500), snapshot(10, 2)), undefined);
  assert.equal(usedBytes(null, snapshot(400)), undefined);
});

test("storage sampling separates peak, extraction, setup and temporary worker writes", () => {
  const metrics: BatchMetrics = {
    workers: 3,
    storage: {
      before: snapshot(100),
      after_cleanup: snapshot(1000),
      after_pull: snapshot(600),
      ready: snapshot(500),
    },
  };

  const stop = trackStorage(metrics, false, () => snapshot(300));
  stop();
  assert.equal(metrics.peak_bytes, 700);
  assert.equal(metrics.write_bytes_per_worker, 67);
});

test("sampling failure leaves existing peaks intact", () => {
  const data: BatchMetrics = {
    peak_bytes: 450,
    storage: { before: snapshot(500), after_pull: snapshot(200) },
  };
  const stop = trackStorage(data, false, () => {
    throw new Error("device unavailable");
  });
  stop();

  assert.equal(data.peak_bytes, 450);
  assert.equal(data.write_bytes_per_worker, 0);
});

test("missing snapshots and device changes skip sampling", () => {
  for (const before of [null, snapshot(500, 2)]) {
    const data: BatchMetrics = { storage: { before, after_pull: snapshot(300) } };
    trackStorage(data, false, () => snapshot(20))();
    assert.equal(data.peak_bytes, undefined);
  }
});

test("a cached image skips the registry and requires no transfer", async () => {
  const host = environment(500);
  host.cache();

  const result = await ensureImage(image, configuration(), metadata, 1, host);
  assert.deepEqual(host.calls, [`image inspect --platform linux/amd64 --format {{.Id}} ${pinned}`]);
  assert.equal(result.pulled, false);
  assert.equal(result.estimate_bytes, 0);
  assert.equal(result.estimated_disk_bytes, 0);
  assert.equal(result.pull_seconds, 0);
});

test("older Docker clients only reuse a matching local architecture", async () => {
  for (const arch of ["amd64", "arm64"]) {
    const host = environment(700, 300);
    let pulled = false;

    host.command = async (...args) => {
      if (args[0] === "pull") {
        assert.equal(pulled, false);
        pulled = true;
        return "";
      }

      if (args.includes("--platform")) throw new Error("unknown flag: --platform");
      return `linux/${pulled ? "amd64" : arch} sha256:legacy`;
    };

    const result = await ensureImage(image, configuration(), metadata, 2, host);
    assert.equal(result.image_id, "sha256:legacy");
    assert.equal(result.pulled, arch === "arm64");
  }
});

test("explicit setup cleanup runs even when an image is cached", async () => {
  const host = environment(100, 500);
  host.cache();
  const result = await ensureImage(image, configuration(0, "always"), metadata, 1, host);

  assert.equal(result.cleanup, true);
  assert.equal(result.pulled, false);
  assert.equal(result.storage?.after_cleanup?.free_bytes, 500);
  assert.equal(host.calls.length, 2);
});

test("a planned digest avoids a second registry inspection on the worker", async () => {
  const host = environment(700, 200);
  const result = await ensureImage(image, configuration(), metadata, 4, host);

  assert.deepEqual(host.calls, [
    `image inspect --platform linux/amd64 --format {{.Id}} ${pinned}`,
    `pull --platform linux/amd64 -q ${pinned}`,
    `image inspect --platform linux/amd64 --format {{.Id}} ${pinned}`,
  ]);
  assert.equal(result.pulled, true);
  assert.equal(result.image, image);
  assert.equal(result.image_id, "sha256:local");
  assert.equal(result.reference, pinned);
  assert.equal(result.digest, "sha256:amd64");
  assert.equal(result.index_digest, "sha256:index");
  assert.equal(result.estimate_bytes, 200);
  assert.equal(result.disk_bytes, 500);
  assert.equal(result.peak_bytes, 500);
});

test("cache off and always refresh bypass the local lookup", async () => {
  for (const override of [{ cache: "off" }, { images: { "pull-policy": "always" } }]) {
    const config = parseConfig({ ...override, storage: { "disk-cleanup": "never" } });
    const host = environment(1000, 500);
    host.cache();
    const result = await ensureImage(image, config, metadata, 1, host);
    assert.equal(host.calls.length, 2);
    assert.equal(host.calls[0], `pull --platform linux/amd64 -q ${pinned}`);
    assert.equal(result.pulled, true);
  }
});

test("an explicit pull policy takes precedence over the global cache switch", async () => {
  const config = parseConfig({ cache: "off", images: { "pull-policy": "missing" } });
  const host = environment(2 * GiB);
  host.cache();

  const result = await ensureImage(image, config, metadata, 1, host);
  assert.equal(result.pulled, false);
  assert.deepEqual(host.calls, [`image inspect --platform linux/amd64 --format {{.Id}} ${pinned}`]);
});

test("preflight failure reports the image before contacting Docker", async () => {
  const host = environment();
  await assert.rejects(
    ensureImage(image, configuration(), { error: "manifest missing" }, 1, host),
    /manifest missing/,
  );
  assert.deepEqual(host.calls, []);
});

test("unknown registry metadata avoids a duplicate worker probe", async () => {
  const host = environment(500, 250);
  const result = await ensureImage(image, configuration(), { status: "unknown" }, 2, host);

  assert.equal(result.estimate_bytes, null);
  assert.equal(result.index_digest, "sha256:index");
  assert.equal(result.platform, "linux/amd64");
  assert.equal(result.reference, "ghcr.io/example/demo@sha256:index");
  assert.equal(host.calls.length, 3);
});

test("a cached publisher pin stays identifiable when image preflight is disabled", async () => {
  const host = environment(700);
  host.cache();
  const result = await ensureImage(image, configuration(), undefined, 1, host);

  assert.equal(result.index_digest, "sha256:index");
  assert.equal(result.reference, "ghcr.io/example/demo@sha256:index");
  assert.equal(result.digest, undefined);
  assert.equal(host.calls.length, 1);
});

test("a remote daemon does not trigger storage estimates or automatic cleanup", async () => {
  const host = environment(null, null);
  const result = await ensureImage(image, configuration(), undefined, 1, host);
  assert.equal(host.calls.length, 3);
  assert.equal(result.cleanup, false);
  assert.equal(result.storage?.after_pull, null);
  assert.equal(result.disk_bytes, undefined);
});

test("insufficient free bytes block a pull even without cleanup", async () => {
  const host = environment(100);
  await assert.rejects(
    ensureImage(image, configuration(0, "never"), metadata, 1, host),
    /200 bytes.*100 bytes free/,
  );
  assert.equal(host.calls.length, 1);
});

test("an explicit reserve applies to cached images", async () => {
  const host = environment(300);
  host.cache();
  await assert.rejects(
    ensureImage(image, configuration(1.5, "never"), metadata, 1, host),
    /1.50 GiB reserved/,
  );
});

test("cleanup pressure is remeasured before the pull", async () => {
  const host = environment(50, 99);
  await assert.rejects(
    ensureImage(image, configuration(), metadata, 1, host),
    (error: ImageError) => {
      assert.match(error.message, /99 bytes free/);
      assert.equal(error.metadata.storage?.after_cleanup?.free_bytes, 99);
      return true;
    },
  );

  assert.equal(host.calls.length, 2);
  assert.equal(host.calls[1], "cleanup");
});

test("cleanup at exact reserve boundary is skipped", async () => {
  const host = environment(GiB + 200, GiB);
  const result = await ensureImage(image, configuration(1), metadata, 1, host);
  assert.equal(result.cleanup, false);
  assert.equal(host.calls.length, 3);
});

test("cleanup can make a cold pull fit", async () => {
  const host = environment(50, GiB + 200, GiB);
  const result = await ensureImage(image, configuration(1), metadata, 1, host);

  assert.equal(result.cleanup, true);
  assert.equal(result.disk_bytes, 200);
  assert.equal(result.storage?.after_cleanup?.free_bytes, GiB + 200);
});

test("an overestimate may trigger cleanup without blocking the download", async () => {
  const host = environment(200, 250, 100);
  const result = await ensureImage(
    image,
    configuration(),
    { ...metadata, disk_bytes: 500 },
    1,
    host,
  );
  assert.equal(result.cleanup, true);
  assert.equal(result.estimated_disk_bytes, 500);
  assert.equal(result.pulled, true);
});

test("an unavailable measurement after cleanup preserves the pull", async () => {
  const host = environment(50, null, null);
  const result = await ensureImage(image, configuration(), metadata, 1, host);
  assert.equal(result.cleanup, true);
  assert.equal(result.storage?.after_cleanup, null);
  assert.equal(result.pulled, true);
});

test("cleanup failures retain original storage measurements", async () => {
  const host = environment(300);
  host.cleanup = async () => {
    throw new Error("cleanup failure");
  };

  await assert.rejects(
    ensureImage(image, configuration(0, "always"), metadata, 1, host),
    (error: ImageError) => {
      assert.match(error.message, /SDK cleanup failed/);
      assert.equal(error.metadata.storage?.before?.free_bytes, 300);
      assert.equal(error.metadata.pulled, false);
      return true;
    },
  );
});

test("an explicit reserve is rechecked after pulling", async () => {
  const host = environment(GiB + 200, 200);
  await assert.rejects(
    ensureImage(image, configuration(1), metadata, 1, host),
    (error: ImageError) => {
      assert.match(error.message, /after pulling/);
      assert.equal(error.metadata.pulled, true);
      return true;
    },
  );
});

test("pull failures and a missing local image retain the measurements", async () => {
  for (const phase of ["pull", "inspect"]) {
    const host = environment(500, 300);
    host.command = async (action) => {
      if (action === "pull") {
        if (phase === "pull")
          throw Object.assign(new Error("docker"), {
            code: 1,
            stderr: "Layer\nNo space left on device\n",
          });
        return "";
      }
      throw new Error("image not found");
    };

    await assert.rejects(
      ensureImage(image, configuration(), metadata, 1, host),
      (error: ImageError) => {
        assert.match(error.message, phase === "pull" ? /exit 1.*No space/ : /inspection failed/);
        assert.equal(error.metadata.storage?.before?.free_bytes, 500);
        assert.equal(error.metadata.storage?.after_pull?.free_bytes, 300);
        assert.equal(error.metadata.pulled, phase === "inspect");
        return true;
      },
    );
  }
});
