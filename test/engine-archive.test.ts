import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test, type TestContext } from "node:test";

import { extract } from "tar-stream";

import { Archives, scriptArchive, type Archive } from "../src/engine/archive.ts";
import type { Task } from "../src/types.ts";

function fixture(t: TestContext) {
  const dojo = mkdtempSync(join(tmpdir(), "dojo-archive-"));
  const task: Task = { key: "sample/basic", image: "fixture", privileged: false, tests: [] };
  const dir = join(dojo, task.key);
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dojo, { recursive: true }));
  return { dojo, task, dir };
}

async function unpack(payload: Archive | null) {
  assert.ok(payload);
  const files = new Map<string, { data: Buffer; mode?: number; directory: boolean }>();
  const reader = extract();
  reader.end(Buffer.isBuffer(payload) ? payload : await buffer(payload));

  for await (const file of reader) {
    const { name, type, mode } = file.header;
    files.set(name, { data: await buffer(file), mode, directory: type === "directory" });
  }
  return files;
}

test("both transports receive the same flat script archive with executable mode", async () => {
  const data = Buffer.from("#!/bin/sh\nexit 0\n");
  const files = await unpack(await scriptArchive("test", data));
  assert.deepEqual([...files], [["test", { data, mode: 0o555, directory: false }]]);
});

test("preserve binary data, long paths, empty directories and resolved links", async (t) => {
  const { dojo, task, dir } = fixture(t);
  const long = "x".repeat(125);
  const data = Buffer.from([0, 255, 63, 0]);
  writeFileSync(join(dir, long), data);
  mkdirSync(join(dir, "empty"));
  mkdirSync(join(dojo, "shared"));
  writeFileSync(join(dojo, "shared/tool"), "run");
  symlinkSync("../../shared", join(dir, "bin"));

  const files = await unpack(await new Archives().get(dojo, task));
  assert.equal(files.get("challenge")?.directory, true);
  assert.equal(files.get("challenge/empty")?.directory, true);
  assert.equal(files.get("challenge/bin/tool")?.data.toString(), "run");
  assert.deepEqual(files.get(`challenge/${long}`)?.data, data);
});

test("streaming and cached trees agree on overrides, inherited files and removed entries", async (t) => {
  const { dojo, task, dir } = fixture(t);
  mkdirSync(join(dir, "nested"));
  mkdirSync(join(dir, "_a/nested"), { recursive: true });
  mkdirSync(join(dir, "_b"));
  writeFileSync(join(dir, "_b/nested"), "b");
  writeFileSync(join(dir, "nested/common"), "base");
  writeFileSync(join(dir, "_a/nested/extra"), "a");

  const archives = new Archives();
  const first = await unpack(await archives.get(dojo, task, "_a"));
  assert.deepEqual(
    [...first.keys()],
    ["challenge", "challenge/nested", "challenge/nested/common", "challenge/nested/extra"],
  );
  const second = await unpack(await archives.get(dojo, task, "_b"));
  assert.deepEqual([...second.keys()], ["challenge", "challenge/nested"]);
  assert.equal(second.get("challenge/nested")?.data.toString(), "b");

  const stream = await new Archives(0).get(dojo, task, "_a");
  assert.equal(Buffer.isBuffer(stream), false);
  assert.deepEqual(await unpack(stream), first);
  await assert.rejects(archives.get(dojo, task), /missing variant/);
});

test("cached and streamed archives omit Python caches without dropping legitimate variants", async (t) => {
  const { dojo, task, dir } = fixture(t);
  for (const prefix of ["", "_one", "_one/pkg"]) {
    mkdirSync(join(dir, prefix, "__pycache__"), { recursive: true });
    writeFileSync(join(dir, prefix, "__pycache__/data.pyc"), "cached");
  }
  writeFileSync(join(dir, "_one/pkg/source.py"), "content");
  writeFileSync(join(dir, "__pycache__-notes"), "keep");

  for (const archives of [new Archives(), new Archives(0)]) {
    const files = await unpack(await archives.get(dojo, task, "_one"));
    assert.deepEqual(
      [...files.keys()],
      ["challenge", "challenge/__pycache__-notes", "challenge/pkg", "challenge/pkg/source.py"],
    );
  }
});

test("image-only challenges skip the copy even if local files exist", async (t) => {
  const { dojo, task } = fixture(t);
  const archives = new Archives();
  assert.equal(await archives.get(dojo, { ...task, contentPath: null }), null);
  assert.equal(await archives.get(dojo, { ...task, key: "missing/dir" }), null);

  const files = await unpack(await archives.get(dojo, task));
  assert.deepEqual([...files.keys()], ["challenge"]);
});

test("concurrent scripts share one archive, discard invalidates pending builds", async (t) => {
  const { dojo, task, dir } = fixture(t);
  const path = join(dir, "data");
  writeFileSync(path, "first");

  const archives = new Archives();
  const first = archives.get(dojo, task);
  const second = archives.get(dojo, task);
  archives.discard(dojo, task.key);

  assert.equal(await first, await second);
  writeFileSync(path, "updated");
  const current = await archives.get(dojo, task);

  assert.notEqual(current, await first);
  assert.equal((await unpack(current)).get("challenge/data")?.data.toString(), "updated");
  assert.equal(current, await archives.get(dojo, task));

  archives.clear();
  assert.notEqual(current, await archives.get(dojo, task));
});

test("LRU evicts only the oldest archive within the memory budget", async (t) => {
  const { dojo, task } = fixture(t);
  const tasks = ["a", "b", "c"].map((name) => ({ ...task, key: `sample/${name}` }));
  for (const { key } of tasks) mkdirSync(join(dojo, key));

  const archives = new Archives(3072);
  const first = await archives.get(dojo, tasks[0]);
  const second = await archives.get(dojo, tasks[1]);
  assert.equal(first, await archives.get(dojo, tasks[0]));
  await archives.get(dojo, tasks[2]);
  assert.equal(first, await archives.get(dojo, tasks[0]));
  assert.notEqual(second, await archives.get(dojo, tasks[1]));
});

test("a broken link fails before uploading and a corrected retry succeeds", async (t) => {
  const { dojo, task, dir } = fixture(t);
  const archives = new Archives();
  symlinkSync("../../shared", join(dir, "file"));
  await assert.rejects(archives.get(dojo, task), /ENOENT/);

  writeFileSync(join(dojo, "shared"), "ready");
  const files = await unpack(await archives.get(dojo, task));
  assert.equal(files.get("challenge/file")?.data.toString(), "ready");
});

test("simultaneous large trees stream once pending archives occupy the cache budget", async (t) => {
  const { dojo, task } = fixture(t);
  const second = { ...task, key: "sample/second" };
  mkdirSync(join(dojo, second.key));

  const archives = new Archives(1536);
  const [cached, streamed] = await Promise.all([
    archives.get(dojo, task),
    archives.get(dojo, second),
  ]);

  assert.ok(Buffer.isBuffer(cached));
  assert.ok(streamed && !Buffer.isBuffer(streamed));
  assert.deepEqual(await unpack(cached), await unpack(streamed));
  assert.ok(Buffer.isBuffer(await archives.get(dojo, second)));
});
