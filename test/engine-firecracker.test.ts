import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

import { serveDocker } from "../src/engine/firecracker/vsock.ts";
import { openRuntime } from "../src/engine/runtime.ts";
import type { Script, Task } from "../src/types.ts";

test("the Docker bridge keeps reading after exec closes stdin", { timeout: 5000 }, async () => {
  using work = mkdtempDisposableSync("/tmp/dojo-bridge-");
  const guest = join(work.path, "guest.sock");
  const socket = join(work.path, "docker.sock");
  await using server = createServer((stream) => {
    stream.once("data", (line) => {
      assert.equal(line.toString(), "CONNECT 2375\n");
      stream.write("OK 123\n");
      stream.once("data", (data) => {
        assert.equal(data.toString(), "input\n");
        setImmediate(() => stream.end("output\n"));
      });
    });
  });
  server.listen(guest);
  await once(server, "listening");

  const close = await serveDocker(socket, guest);
  try {
    const client = createConnection(socket);
    client.end("input\n");
    assert.equal(await text(client), "output\n");
  } finally {
    await close();
  }
});

test("closing the Docker bridge releases active connections", { timeout: 5000 }, async () => {
  using work = mkdtempDisposableSync("/tmp/dojo-bridge-");
  const guest = join(work.path, "guest.sock");
  const socket = join(work.path, "docker.sock");
  await using server = createServer((stream) => {
    stream.once("data", () => {
      stream.write("OK 123\n");
      stream.once("data", () => stream.write("running"));
    });
    stream.on("error", () => stream.destroy());
  });
  server.listen(guest);
  await once(server, "listening");

  const close = await serveDocker(socket, guest);
  const client = createConnection(socket);
  const closed = once(client, "close");
  client.write("request");
  await once(client, "data");
  await close();
  await closed;
});

const image = process.env.DOJO_CI_FIRECRACKER_TEST_IMAGE;

test(
  "one Firecracker batch isolates attempts and preserves failure phases",
  { skip: !image },
  async () => {
    using work = mkdtempDisposableSync(join(tmpdir(), "dojo-vm-test-"));
    const script: Script = {
      path: join(work.path, "test"),
      name: "test",
      scope: "public",
      id: "public/test",
      solve: false,
      needsUnlock: false,
      attempts: 1,
      timeout: 10,
      initTimeout: 10,
    };
    const tasks: Task[] = ["standard", "legacy"].map((profile) => ({
      key: "example/" + profile,
      privileged: profile === "legacy",
      image: image!,
      tests: [script],
    }));

    for (const task of tasks) {
      const directory = join(work.path, task.key);
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, ".init"),
        "#!/bin/bash\nset -eu\ntest ! -e /tmp/started\nsleep 1\ntouch /tmp/started\n",
      );
    }

    const runtime = await openRuntime(tasks, "firecracker", true, {
      image: image!,
      workers: 2,
      reserve: 0,
    });
    const { engine } = runtime;

    try {
      assert.equal(engine.name, "firecracker");
      writeFileSync(
        script.path,
        "#!/bin/bash\nset -eu\ntest -f /tmp/started\ntest $(id -u) = 1000\n",
      );

      await Promise.all(
        runtime.tasks.map(async (task) => {
          const log = join(work.path, task.key + ".log");
          const result = await engine.run(work.path, task, script, log);
          assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
        }),
      );

      const [task] = runtime.tasks;
      const log = join(work.path, "failed.log");
      writeFileSync(script.path, "#!/bin/sh\nexit 23\n");
      const failed = await engine.run(work.path, task, script, log);
      assert.equal(failed.reason, "script", readFileSync(log, "utf8"));
      assert.equal(failed.exitCode, 23);

      engine.discard(work.path, task.key);
      writeFileSync(join(work.path, task.key, ".init"), "#!/bin/sh\nexit 17\n");
      const init = await engine.run(work.path, task, script, log);
      assert.equal(init.reason, "init", readFileSync(log, "utf8"));
      assert.equal(init.exitCode, 17);
      assert.equal(init.script, null);
    } finally {
      await engine.close();
    }
  },
);
