import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { checkRuntime, RuntimeMismatch } from "../src/engine/preflight.ts";
import { docker, DockerCommandError } from "../src/engine/transport.ts";
import type { Task } from "../src/types.ts";

function task(image = "fixture", privileged = false): Task {
  return { key: "example/basic", image, privileged, tests: [] };
}

function assertNetworkChecks(commands: string[]) {
  const required = [
    "sh -c ip netns add probe && ip netns del probe",
    "unshare --net iptables-legacy -t filter -S",
    "unshare --net ip6tables-legacy -t filter -S",
  ];

  for (const command of required) {
    assert.ok(commands.includes(command), "Missing network check: " + command);
  }
}

function runtime(t: TestContext) {
  t.mock.method(console, "log", () => {});

  const starts: string[][] = [];
  const commands: string[] = [];
  const pivots: string[] = [];
  const removed: string[] = [];
  const host: string[] = [];

  const state = {
    installed: ["ip", "iptables-legacy", "ip6tables-legacy"],
    loaded: new Set<string>(),
    hasModprobe: true,
    modprobeStatus: 0,
    failure: "",
    error: new Error("probe failed"),
  };

  const tools = {
    moduleLoaded: (name: string) => state.loaded.has(name),

    async command(name: string, args: string[]) {
      host.push([name, ...args].join(" "));
      const code = name === "sudo" ? state.modprobeStatus : Number(!state.hasModprobe);

      return { code, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },

    async docker(args: string[]) {
      if (args[0] === "run") {
        starts.push(args);
        if (state.failure === "run") throw state.error;
        return "probe-" + starts.length;
      }

      if (args[0] === "rm") {
        removed.push(args.at(-1)!);
        return "";
      }

      assert.equal(args[0], "exec");
      const command = args.slice(2).join(" ");
      commands.push(command);
      if (command.startsWith("unshare -m")) pivots.push(args[1]);

      if (state.failure && command.startsWith(state.failure)) throw state.error;
      return args[2] === "bash" ? state.installed.join("\n") : "";
    },
  };

  return {
    state,
    starts,
    commands,
    pivots,
    removed,
    host,
    run: (tasks: Task[]) => checkRuntime(tasks, tools),
  };
}

const image = process.env.DOJO_CI_TEST_IMAGE;

for (const privileged of [false, true]) {
  const profile = privileged ? "legacy" : "standard";

  test(`${profile} preflight checks both legacy filters with the task's Docker profile`, async (t) => {
    const probe = runtime(t);
    const first = task("fixture", privileged);

    await probe.run([first, { ...first, key: "example/other" }]);

    assert.equal(probe.starts.length, 1);
    const [start] = probe.starts;
    const security = start.filter((_, index) => start[index - 1] === "--security-opt");

    assert.equal(start[start.indexOf("--cpus") + 1], "4");
    assert.equal(start[start.indexOf("--cap-add") + 1], "ALL");
    assert.deepEqual(security, ["seccomp=unconfined", "apparmor=unconfined"]);
    assert.ok(!start.includes("--privileged"));
    assert.ok(
      probe.commands.some(
        (cmd) => cmd.startsWith("1000:1000") && cmd.includes("expect_field Uid 1000"),
      ),
    );

    assertNetworkChecks(probe.commands);
    assert.equal(
      probe.commands.some((cmd) => cmd.includes("pivot_root")),
      privileged,
    );
    assert.deepEqual(probe.removed, ["probe-1"]);
  });

  test(`${profile} preflight accepts an image without network tools`, async (t) => {
    const probe = runtime(t);
    probe.state.installed = [];

    await probe.run([task("minimal", privileged)]);

    assert.equal(probe.starts.length, 1);
    assert.ok(!probe.commands.some((cmd) => cmd.startsWith("unshare --net")));
    assert.ok(!probe.commands.some((cmd) => cmd.includes("ip netns add")));
    assert.deepEqual(probe.host, []);
  });

  test(`${profile} Docker preflight runs every network check`, { skip: !image }, async () => {
    const commands: string[] = [];

    await checkRuntime([task(image, privileged)], {
      async docker(args) {
        const output = await docker(args);
        if (args[0] === "exec") commands.push(args.slice(2).join(" "));
        return output;
      },
    });

    assertNetworkChecks(commands);
  });
}

test("a shared image is checked once for each active profile, in either order", async (t) => {
  const probe = runtime(t);
  const standard = task();
  const legacy = task("fixture", true);

  await probe.run([standard, legacy, task("other"), standard, legacy]);
  await probe.run([legacy, standard, legacy]);

  assert.equal(probe.starts.length, 5);
  assert.deepEqual(probe.pivots, ["probe-2", "probe-4"]);
  assert.equal(probe.removed.length, 5);
});

test("container checks determine support when the host cannot load modules", async (t) => {
  const probe = runtime(t);
  probe.state.modprobeStatus = 1;

  await probe.run([task()]);

  assert.ok(
    probe.host.includes("sudo -n modprobe -a ip_tables iptable_filter ip6_tables ip6table_filter"),
  );
  assert.ok(probe.commands.includes("unshare --net ip6tables-legacy -t filter -S"));
});

test("the host loads only the missing filter family", async (t) => {
  const probe = runtime(t);
  probe.state.loaded.add("iptable_filter");

  await probe.run([task()]);

  assert.ok(probe.host.includes("sudo -n modprobe -a ip6_tables ip6table_filter"));
  assert.ok(probe.commands.includes("unshare --net iptables-legacy -t filter -S"));
});

test("Docker Desktop can provide both filters without modprobe on the client", async (t) => {
  const probe = runtime(t);
  probe.state.hasModprobe = false;

  await probe.run([task()]);

  assert.ok(!probe.host.some((command) => command.startsWith("sudo ")));
  assert.ok(probe.commands.includes("unshare --net iptables-legacy -t filter -S"));
  assert.ok(probe.commands.includes("unshare --net ip6tables-legacy -t filter -S"));
});

test("loaded modules need no host command", async (t) => {
  const probe = runtime(t);
  probe.state.loaded.add("iptable_filter");
  probe.state.loaded.add("ip6table_filter");

  await probe.run([task()]);

  assert.deepEqual(probe.host, []);
  assert.ok(probe.commands.includes("unshare --net iptables-legacy -t filter -S"));
});

test("IPv6 filter failures identify the host modules and clean up the probe", async (t) => {
  const probe = runtime(t);
  probe.state.failure = "unshare --net ip6tables-legacy";

  await assert.rejects(probe.run([task()]), /probe failed.*ip6_tables and ip6table_filter/);
  assert.deepEqual(probe.removed, ["probe-1"]);
});

test("a generic IPv6 command cannot replace the missing legacy tool", async (t) => {
  const probe = runtime(t);
  probe.state.installed = ["ip", "iptables-legacy", "ip6tables"];

  await assert.rejects(probe.run([task()]), /install ip6tables-legacy in fixture/);
  assert.ok(!probe.commands.some((cmd) => cmd.startsWith("unshare --net ip6tables ")));
  assert.deepEqual(probe.removed, ["probe-1"]);
});

test("legacy mount failures remain fatal and clean up the probe", async (t) => {
  const probe = runtime(t);
  probe.state.failure = "unshare -m";

  await assert.rejects(
    probe.run([task(), task("fixture", true)]),
    /fixture \(legacy\)\npivot_root.*probe failed/,
  );
  assert.deepEqual(probe.removed, ["probe-1", "probe-2"]);
});

test("tool discovery failure removes the probe before returning", async (t) => {
  const probe = runtime(t);
  probe.state.failure = "bash";

  await assert.rejects(probe.run([task()]), /probe failed/);
  assert.deepEqual(probe.removed, ["probe-1"]);
});

test("a namespace failure still reports both filter checks", async (t) => {
  const probe = runtime(t);
  probe.state.failure = "sh -c ip netns add";

  await assert.rejects(probe.run([task()]), /netns.*network namespace support/);
  assert.ok(probe.commands.includes("unshare --net iptables-legacy -t filter -S"));
  assert.ok(probe.commands.includes("unshare --net ip6tables-legacy -t filter -S"));
  assert.deepEqual(probe.removed, ["probe-1"]);
});

for (const [phase, command] of [
  ["init", "bash"],
  ["learner", "1000:1000"],
]) {
  test(phase + " capability mismatches qualify for fallback", async (t) => {
    const probe = runtime(t);
    probe.state.failure = command;
    probe.state.error = new DockerCommandError(
      125,
      "Workspace profile mismatch (" + phase + "): Seccomp expected 0, got 2",
    );

    await assert.rejects(probe.run([task()]), RuntimeMismatch);
    assert.deepEqual(probe.removed, ["probe-1"]);
  });
}

for (const [command, code] of [
  ["sh -c ip netns add", 1],
  ["unshare --net ip6tables-legacy", 3],
  ["unshare -m", 1],
] as const) {
  test(command + " identifies a host operation failure", async (t) => {
    const probe = runtime(t);
    probe.state.failure = command;
    probe.state.error = new DockerCommandError(code, "Operation not permitted");

    await assert.rejects(probe.run([task("fixture", true)]), RuntimeMismatch);
    assert.deepEqual(probe.removed, ["probe-1"]);
  });
}

test("a denied namespace mount triggers fallback on a standard image", async (t) => {
  const probe = runtime(t);
  probe.state.failure = "sh -c ip netns add";
  probe.state.error = new DockerCommandError(
    1,
    "Error: mount --make-shared /run/netns failed: Permission denied",
  );

  await assert.rejects(
    probe.run([task()]),
    (error) => error instanceof RuntimeMismatch && error.profile === "standard",
  );
  assert.deepEqual(probe.removed, ["probe-1"]);
});

test("a Docker CPU quota rejection qualifies for fallback before any attempt", async (t) => {
  const probe = runtime(t);
  probe.state.failure = "run";
  probe.state.error = new DockerCommandError(
    125,
    "docker: Error response from daemon: Range of CPUs is from 0.01 to 2.00",
  );

  await assert.rejects(probe.run([task()]), RuntimeMismatch);
  assert.equal(probe.commands.length, 0);
  assert.equal(probe.removed.length, 0);
});

test("a missing kernel filter table qualifies for fallback", async (t) => {
  const probe = runtime(t);
  probe.state.failure = "unshare --net ip6tables-legacy";
  probe.state.error = new DockerCommandError(3, "Table does not exist (do you need to insmod?)");

  await assert.rejects(probe.run([task()]), RuntimeMismatch);
});

test("missing image tools and Docker failures do not qualify for fallback", async (t) => {
  for (const error of [
    new DockerCommandError(127, "unshare: command not found"),
    new DockerCommandError(1, "failed to connect to the Docker API: permission denied"),
    new DockerCommandError(1, "no space left on device"),
    new DockerCommandError(1, "Install pivot_root or Python 3 in the image"),
    new DockerCommandError(1, "Error response from daemon: container is not running"),
  ]) {
    const probe = runtime(t);
    probe.state.failure = "unshare -m";
    probe.state.error = error;
    await assert.rejects(
      probe.run([task("fixture", true)]),
      (e) => !(e instanceof RuntimeMismatch),
    );
  }

  const probe = runtime(t);
  probe.state.installed = ["iptables", "ip"];
  probe.state.failure = "sh -c ip netns add";
  probe.state.error = new DockerCommandError(1, "Operation not permitted");
  await assert.rejects(probe.run([task()]), (e) => !(e instanceof RuntimeMismatch));
});
