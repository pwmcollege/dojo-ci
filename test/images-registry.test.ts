import assert from "node:assert/strict";
import test from "node:test";

import { byDigest, inspectImages, runtimeReference, workerCount } from "../src/images/index.ts";
import { transferSize } from "../src/images/registry.ts";

const repository = "ghcr.io/example/fixture";
const index = "sha256:" + "1".repeat(64);
const child = "sha256:" + "2".repeat(64);
const image = `${repository}:latest@${index}`;
const amd64 = { digest: child, platform: { os: "linux", architecture: "amd64" } };
const arm64 = { digest: "other", platform: { os: "linux", architecture: "arm64" } };
const attestation = { platform: { os: "unknown", architecture: "unknown" } };
const layers = {
  config: { size: 3 },
  layers: [
    { digest: "a", size: 100 },
    { digest: "a", size: 100 },
    { digest: "b", size: 200 },
  ],
};

function commands(...responses: unknown[]) {
  const calls: string[][] = [];

  async function run(...args: string[]) {
    calls.push(args);
    if (!responses.length) throw new Error("Unexpected registry command");

    const data = responses.shift();
    if (data instanceof Error) throw data;
    return JSON.stringify(data);
  }

  return { calls, run };
}

test("publisher pins the top-level index and the runner pulls its linux/amd64 child", async () => {
  const command = commands(
    { manifests: [arm64, attestation, amd64] },
    { Descriptor: amd64, OCIManifest: layers },
  );
  const refs = [image, image, image, `${repository}@${index}`, `${repository}:other@${index}`];
  const results = await inspectImages(refs, command.run);

  assert.equal(Object.keys(results).length, 3);
  assert.equal(command.calls.length, 2);
  assert.equal(command.calls[0].at(-1), `${repository}@${index}`);
  assert.deepEqual(command.calls[1], [
    "manifest",
    "inspect",
    "--verbose",
    `${repository}@${child}`,
  ]);

  for (const ref of refs) {
    assert.deepEqual(results[ref], {
      status: "available",
      platform: "linux/amd64",
      estimate_bytes: 303,
      digest: child,
      index_digest: index,
      error: null,
      warning: null,
    });
    assert.equal(runtimeReference(ref, results[ref]), `${repository}@${child}`);
  }
});

test("distinct OCI indexes sharing one amd64 image make one child request", async () => {
  const other = `${repository}@sha256:other`;
  let children = 0;
  const results = await inspectImages([image, other], async (action) => {
    if (action === "buildx") return JSON.stringify({ manifests: [amd64] });
    children++;
    return JSON.stringify({ Descriptor: amd64, SchemaV2Manifest: layers });
  });

  assert.equal(children, 1);
  assert.equal(results[image].index_digest, index);
  assert.equal(results[other].index_digest, "sha256:other");
  assert.equal(results[image].digest, results[other].digest);
});

test("unversioned and tagged names preserve registry ports", () => {
  for (const name of [
    "ubuntu",
    "docker.io/library/ubuntu",
    "example/test",
    "ghcr.io/example/test",
    "registry:5000/example/test",
    "[::1]:5000/example/test",
  ]) {
    for (const suffix of ["", ":tag", "@sha256:previous", ":latest@sha256:previous"]) {
      assert.equal(byDigest(name + suffix, child), `${name}@${child}`);
    }
  }
  assert.equal(runtimeReference(image), `${repository}@${index}`);
  assert.equal(runtimeReference("example/test:latest"), "example/test:latest");
});

test("a single-platform tag is pinned before layer inspection", async () => {
  const command = commands(amd64, { Descriptor: amd64, SchemaV2Manifest: layers });
  const ref = "registry:5000/example/test:v2";
  const info = (await inspectImages([ref], command.run))[ref];

  assert.equal(info.index_digest, child);
  assert.equal(info.digest, child);
  assert.equal(info.estimate_bytes, 303);
  assert.equal(command.calls[1].at(-1), `registry:5000/example/test@${child}`);
});

test("verbose Docker fallback selects one platform without buildx", async () => {
  const command = commands(new Error("buildx unavailable"), [
    { Descriptor: arm64 },
    { Descriptor: amd64, OCIManifest: layers },
  ]);
  const row = (await inspectImages([image], command.run))[image];

  assert.equal(row.index_digest, index);
  assert.equal(row.digest, child);
  assert.equal(row.status, "available");
  assert.equal(command.calls.length, 2);
});

test("a malformed layer estimate preserves the known runnable child", async () => {
  const command = commands(
    { manifests: [amd64] },
    { config: { size: 2 }, layers: [{ size: -1, digest: "bad" }] },
  );
  const row = (await inspectImages([image], command.run))[image];

  assert.equal(row.status, "unknown");
  assert.equal(row.digest, child);
  assert.equal(row.index_digest, index);
  assert.equal(row.estimate_bytes, null);
  assert.equal(runtimeReference(image, row), `${repository}@${child}`);
});

test("a confirmed mismatch blocks only the affected image", async () => {
  for (const unsupported of [
    { manifests: [arm64, attestation] },
    { Descriptor: arm64, OCIManifest: layers },
  ]) {
    const results = await inspectImages([image, "ubuntu"], async (...args) =>
      JSON.stringify(
        args.at(-1) === "ubuntu" ? { Descriptor: amd64, OCIManifest: layers } : unsupported,
      ),
    );
    assert.equal(results[image].status, "unsupported");
    assert.match(results[image].error!, /linux\/amd64/);
    assert.equal(results.ubuntu.status, "available");
  }
});

test("incomplete platform metadata defers resolution to Docker", async () => {
  for (const indexData of [
    { manifests: [attestation] },
    { manifests: [arm64, {}] },
    { manifests: [{ platform: {} }] },
    { manifests: [{ platform: amd64.platform }] },
    null,
  ]) {
    const info = (await inspectImages([image], commands(indexData).run))[image];
    assert.equal(info.status, "unknown");
    assert.ok(info.warning);
    assert.equal(info.error, null);
    assert.equal(runtimeReference(image, info), `${repository}@${index}`);
  }
});

test("transfer size rejects invalid layers and counts repeated digests only once", () => {
  assert.equal(transferSize(layers), 303);
  assert.equal(transferSize({ config: { size: 0 }, layers: [] }), 0);

  for (const size of [NaN, -1, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => transferSize({ ...layers, config: { size } }), /config size/);
    assert.throws(() => transferSize({ ...layers, layers: [{ digest: "a", size }] }), /layer/);
  }
  assert.throws(() => transferSize({}), /Missing layer/);
  assert.throws(
    () =>
      transferSize({
        ...layers,
        layers: [
          { digest: "a", size: 100 },
          { digest: "a", size: 101 },
        ],
      }),
    /Inconsistent/,
  );
});

for (const stderr of [
  "unauthorized",
  "access denied: no such manifest",
  "403 Forbidden",
  "429 Too Many Requests",
  "503 Service unavailable",
  "request timeout",
  "authentication endpoint 404 Not Found",
]) {
  test(`ambiguous registry error defers to pull for ${stderr}`, async () => {
    const error = Object.assign(new Error("docker"), { code: 1, stderr });
    const info = (await inspectImages([image], commands(error, error).run))[image];
    assert.equal(info.status, "unknown");
    assert.equal(info.error, null);
    assert.ok(info.warning);
  });
}

test("missing references are isolated within a registry batch", async () => {
  const results = await inspectImages(["missing", "present"], async (...args) => {
    if (args.at(-1) === "missing")
      throw Object.assign(new Error("docker"), { stderr: "manifest_unknown" });
    return JSON.stringify({ Descriptor: amd64, OCIManifest: layers });
  });

  assert.equal(results.missing.status, "missing");
  assert.match(results.missing.error!, /manifest missing/);
  assert.equal(results.present.status, "available");
});

test("preflight concurrency stays bounded with duplicate inputs and many images", async () => {
  const refs = Array.from({ length: 1000 }, (_, i) => `ubuntu:${i % 20}`);
  let active = 0;
  let peak = 0;
  let calls = 0;
  const results = await inspectImages(refs, async () => {
    peak = Math.max(peak, ++active);
    calls++;
    await Promise.resolve();
    active--;
    return JSON.stringify({ Descriptor: amd64, OCIManifest: layers });
  });

  assert.equal(Object.keys(results).length, 20);
  assert.equal(calls, 20);
  assert.equal(peak, 8);
  assert.deepEqual(await inspectImages([]), {});
});

test("manual worker counts take precedence over CPU scaling", () => {
  assert.ok(workerCount(0) >= 1 && workerCount(0) <= 16);
  assert.equal(workerCount(40), 40);
});
