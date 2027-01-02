import assert from "node:assert/strict";
import test from "node:test";

import { exportImage } from "../src/engine/firecracker/image.ts";

const reference = "ghcr.io/example/demo:latest";
const inspect = ["image", "inspect", "--format", "{{.Id}} {{.Size}}", reference];
const select = ["image", "inspect", "--platform", "linux/amd64", "--format", "{{.Id}}"];

test("Firecracker exports the immutable store ID for the prepared platform", async () => {
  const calls: string[][] = [];

  const result = await exportImage(reference, "sha256:child", async (...args) => {
    calls.push(args);
    return args.includes("--platform") ? "sha256:child" : "sha256:index 2048";
  });

  assert.deepEqual(calls, [inspect, [...select, "sha256:index"]]);
  assert.deepEqual(result, { id: "sha256:index", size: 2048 });
});

test("a moved tag cannot replace the prepared child during export", async () => {
  const command = async (...args: string[]) => {
    if (!args.includes("--platform")) return "sha256:replacement 2048";
    assert.deepEqual(args, [...select, "sha256:replacement"]);
    return "sha256:other";
  };

  await assert.rejects(exportImage(reference, "sha256:child", command), /differs from prepared/);
});

test("classic Docker IDs and direct VM launches need only the export inspection", async () => {
  for (const prepared of ["sha256:classic", undefined]) {
    const result = await exportImage(reference, prepared, async (...args) => {
      assert.deepEqual(args, inspect);
      return "sha256:classic 1024";
    });

    assert.deepEqual(result, { id: "sha256:classic", size: 1024 });
  }
});

test("older Docker APIs still check the selected image architecture", async () => {
  for (const arch of ["amd64", "arm64"]) {
    const result = exportImage(reference, "sha256:child", async (...args) => {
      if (args.at(-1) === reference) return "sha256:index 2048";
      if (args.includes("--platform")) throw new Error("unknown flag: --platform");
      return `linux/${arch} sha256:child`;
    });

    if (arch === "amd64") assert.equal((await result).id, "sha256:index");
    else await assert.rejects(result, /differs from prepared/);
  }
});

test("failed preparation and invalid image sizes block export", async () => {
  await assert.rejects(
    exportImage(reference, null, async () => ""),
    /Missing prepared image/,
  );

  for (const value of ["", "sha256:id 0", "sha256:id -1", "sha256:id NaN"]) {
    await assert.rejects(
      exportImage(reference, undefined, async () => value),
      /Invalid Docker/,
    );
  }
});
