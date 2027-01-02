import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { guestCapacity, machine } from "../src/engine/firecracker/index.ts";
import { createEngine } from "../src/engine/index.ts";
import { RuntimeMismatch } from "../src/engine/preflight.ts";
import { openRuntime } from "../src/engine/runtime.ts";
import { cli } from "../src/engine/transport.ts";
import type { Config, Task } from "../src/types.ts";

const image = "example/fixture@sha256:" + "a".repeat(64);
const tasks: Task[] = [false, true].map((privileged) => ({
  key: "module/" + (privileged ? "legacy" : "standard"),
  image,
  tests: [],
  privileged,
}));
const batch = { image, workers: 2, reserve: 0 };

function fixture(t: TestContext) {
  t.mock.method(console, "log", () => {});

  const calls: string[] = [];
  const failures: Record<string, Error> = {};

  function record(step: string) {
    calls.push(step);
    if (failures[step]) throw failures[step];
  }

  const tools: Parameters<typeof openRuntime>[4] = {
    async check(selected, options) {
      assert.deepEqual(
        selected.map((task) => task.privileged),
        [false, true],
      );
      if (!options) {
        assert.equal(selected, tasks);
        record("host");
        return;
      }

      assert.equal(options.prepareModules, false);
      assert.ok(selected.every((task) => task.image === "dojo-ci.local/batch:current"));
      record("guest");
    },
    async open(mode) {
      record("open " + mode);
      return createEngine(cli, false);
    },
    async start(input) {
      assert.deepEqual(input, batch);
      record("start");
      return {
        socket: "/test/guest.sock",
        capacity: 1,
        async close() {
          record("stop");
        },
      };
    },
    async connect(path) {
      assert.equal(path, "/test/guest.sock");
      record("connect");
      return { ...cli, close: () => record("disconnect") };
    },
  };

  return {
    calls,
    failures,
    run: (mode: Config["runtime"]["engine"] = "auto") =>
      openRuntime(tasks, mode, true, batch, tools),
  };
}

test("a compatible host stays on Docker without preparing a VM", async (t) => {
  const host = fixture(t);
  const runtime = await host.run();

  assert.equal(runtime.tasks, tasks);
  await runtime.engine.close();
  assert.deepEqual(host.calls, ["host", "open auto"]);
});

test("one VM covers every profile in a mismatched batch", async (t) => {
  const host = fixture(t);
  host.failures.host = new RuntimeMismatch("Seccomp expected 0, got 2", { profile: "legacy" });

  const runtime = await host.run();
  assert.equal(runtime.engine.name, "firecracker");
  assert.equal(runtime.fallbackProfile, "legacy");
  assert.equal(runtime.guestCapacity, 1);
  assert.ok(tasks.every((task) => task.image === image));
  assert.deepEqual(
    runtime.tasks.map((task) => task.key),
    tasks.map((task) => task.key),
  );

  await runtime.engine.close();
  assert.deepEqual(host.calls, ["host", "start", "guest", "connect", "disconnect", "stop"]);
});

test("explicit Firecracker selection skips host probes and still checks the guest", async (t) => {
  const host = fixture(t);
  const runtime = await host.run("firecracker");
  assert.equal(runtime.fallbackProfile, undefined);
  await runtime.engine.close();
  assert.deepEqual(host.calls, ["start", "guest", "connect", "disconnect", "stop"]);
});

for (const mode of ["docker", "cli"] as const) {
  test(mode + " never changes the requested runtime after a mismatch", async (t) => {
    const host = fixture(t);
    host.failures.host = new RuntimeMismatch("profile");
    await assert.rejects(host.run(mode), host.failures.host);
    assert.deepEqual(host.calls, ["host"]);
  });
}

test("ordinary errors never trigger fallback, even if the text mentions the profile", async (t) => {
  for (const phase of ["host", "open auto"]) {
    const host = fixture(t);
    host.failures[phase] = new Error("Workspace profile mismatch (init): example");
    await assert.rejects(host.run(), host.failures[phase]);
    assert.ok(!host.calls.includes("start"));
  }
});

test("setup failures keep both diagnostics and never try a second VM", async (t) => {
  for (const phase of ["start", "guest", "connect"]) {
    const host = fixture(t);
    host.failures.host = new RuntimeMismatch("host profile");
    host.failures[phase] = new RuntimeMismatch("guest unavailable");

    await assert.rejects(host.run(), /host profile\nFirecracker setup failed: guest unavailable/);
    assert.equal(host.calls.filter((name) => name === "start").length, 1);
    assert.equal(host.calls.includes("stop"), phase !== "start");
  }
});

test("a Docker close error still releases the VM", async (t) => {
  const host = fixture(t);
  host.failures.disconnect = new Error("close failed");
  const { engine } = await host.run("firecracker");
  await assert.rejects(engine.close(), /close failed/);
  assert.equal(host.calls.at(-1), "stop");
});

test("guest capacity accounts for the per-container CPU and memory settings", () => {
  const gib = 1024 ** 3;
  assert.equal(guestCapacity(machine(16, 20, 16 * gib)), 3);
  assert.equal(guestCapacity(machine(16, 4, 64 * gib)), 1);
  assert.equal(guestCapacity(machine(16, 32, 5 * gib)), 1);
  assert.equal(guestCapacity(machine(2, 16, 16 * gib)), 2);
  assert.deepEqual(machine(1, 20, 16 * gib), { vcpu_count: 4, mem_size_mib: 5120 });
  assert.deepEqual(machine(2, 2, 7 * gib), { vcpu_count: 4, mem_size_mib: 6144 });
  assert.deepEqual(machine(2, 16, 16 * gib), { vcpu_count: 8, mem_size_mib: 9216 });
  assert.throws(() => machine(1, 4, 4 * gib), /4 GiB/);
});
