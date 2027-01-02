import assert from "node:assert/strict";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { extract } from "tar-stream";

import { assignedTasks } from "../src/assignments.ts";
import { Archives } from "../src/engine/archive.ts";
import { planOutputs, restorePlan } from "../src/github/transfer.ts";
import { options } from "../src/options.ts";
import { planJobs } from "../src/planner.ts";
import { walkContent } from "../src/platform/content.ts";
import { stageFiles } from "../src/platform/generated.ts";
import { inventory } from "../src/scope.ts";
import { loadConfig } from "../src/selection/index.ts";

test("generated content can supply the entire challenge, including its variants", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "dojo-generated-"));
  const original = join(root.path, "original");
  const patch = join(root.path, "patch");
  writeFileSync(original, "one");
  writeFileSync(patch, "two");

  const files = new Map([
    ["bin/tool", original],
    ["_second/bin/tool", patch],
  ]);

  const entries = walkContent(root.path, "m/c", "_second", files);
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ["bin", "bin/tool"],
  );
  assert.equal(entries[1].source, patch);
  assert.equal(existsSync(join(root.path, "m")), false);
});

const platform = process.env.DOJO_CI_PLATFORM;

test(
  "the worker reconstructs only assigned files from the published package",
  { skip: !platform },
  async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "dojo-generated-"));
    const dojo = join(root.path, "dojo");
    const path = (file: string) => join(dojo, file);
    const requests: string[] = [];
    let data = Buffer.from([0, 128, 255]);

    await using server = createServer((request, response) => {
      requests.push(request.url!);
      response.end(data);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = "http://127.0.0.1:" + address.port;

    for (const dir of ["m/owner", "shared", "tests/public/m/copy", ".github/dojo-ci"]) {
      mkdirSync(path(dir), { recursive: true });
    }

    writeFileSync(
      path("dojo.yml"),
      `id: course
image: example.com/fixture/shared:latest@sha256:${"1".repeat(64)}
modules:
  - id: m
    challenges:
      - id: owner
      - id: copy
        import: {challenge: owner}
      - id: other
files:
  - {type: text, path: m/owner/nested/../title, content: generated-title}
  - {type: text, path: m/owner/existing, content: ignored}
  - {type: download, path: shared/data, url: ${url}/shared}
  - {type: download, path: m/owner/_a/override, url: ${url}/selected}
  - {type: download, path: m/owner/_b/override, url: ${url}/unused}
  - {type: download, path: m/other/download, url: ${url}/other}
`,
    );
    writeFileSync(
      path(".github/dojo-ci/config.yml"),
      "modules: {m: {challenges: {copy: {variants: [_a]}}}}",
    );
    writeFileSync(path("m/owner/existing"), "checked in");
    writeFileSync(path("tests/public/m/copy/test"), "#!/bin/sh\nexit 0\n");
    symlinkSync("../../shared", path("m/owner/link"));

    const args = options([dojo, "--platform", platform!, "--plan-only", "--only", "m/copy"]);
    const config = loadConfig(dojo);
    const { entries, build } = await inventory(args, config);
    const { plan, matrix } = planJobs(args, config, entries, {}, {}, build);
    assert.equal(matrix.length, 1);
    const output = planOutputs(plan, matrix);
    const env = Object.fromEntries(
      Object.entries(output).map(([key, value]) => [key.toUpperCase(), value]),
    );
    const restored = restorePlan(join(root.path, "worker"), undefined, env);
    assert.doesNotMatch(JSON.stringify(restored), /generated-title|127\.0\.0\.1/);
    assert.deepEqual(requests, ["/shared", "/selected", "/unused", "/other"]);
    requests.length = 0;

    let stagedPath: string;
    {
      using staged = await stageFiles(dojo, restored, "1");
      assert.ok(staged);
      assert.deepEqual(requests.sort(), ["/selected", "/shared"]);
      const [task] = assignedTasks(dojo, restored, "1", staged.files);
      assert.deepEqual(task.workspace, { reference: "course/m/copy", owner: "course/m/owner" });
      assert.equal(task.contentPath, "m/owner");
      assert.equal(task.tests[0].variant, "_a");
      stagedPath = task.generated!.get("link/data")!;
      assert.deepEqual(readFileSync(stagedPath), data);
      const archive = await new Archives().get(dojo, task, "_a");
      assert.ok(Buffer.isBuffer(archive));

      const files = new Map<string, Buffer>();
      const reader = extract();
      reader.end(archive);
      for await (const entry of reader) files.set(entry.header.name, await buffer(entry));

      assert.deepEqual(files.get("challenge/link/data"), data);
      assert.deepEqual(files.get("challenge/override"), data);
      assert.equal(files.get("challenge/title")?.toString(), "generated-title");
      assert.equal(files.get("challenge/existing")?.toString(), "checked in");
    }

    assert.equal(existsSync(stagedPath), false);
    assert.equal(existsSync(path("shared/data")), false);
    assert.equal(existsSync(path("m/owner/title")), false);
    assert.equal(existsSync(path("m/owner/_a")), false);

    data = Buffer.from("changed");
    using changed = await stageFiles(dojo, restored, "1");
    assert.throws(
      () => assignedTasks(dojo, restored, "1", changed?.files),
      /differs from the package/,
    );
  },
);
