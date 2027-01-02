import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { listenerCheck } from "../src/engine/guest.ts";
import { createEngine, openEngine } from "../src/engine/index.ts";
import { containerOptions, type Transport } from "../src/engine/transport.ts";
import type { Script, Task } from "../src/types.ts";

function returned(code: number, stdout = "", stderr = "") {
  return { code, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

function fixture(t: TestContext, overrides: Partial<Transport> = {}) {
  const dojo = mkdtempSync(join(tmpdir(), "dojo-engine-"));
  const script: Script = {
    scope: "public",
    name: "test",
    path: join(dojo, "test"),
    id: "public/test",
    needsUnlock: false,
    solve: false,
    attempts: 1,
    initTimeout: 30,
    timeout: 600,
  };
  const task: Task = {
    key: "sample/basic",
    privileged: false,
    tests: [script],
    image: "fixture:latest",
  };
  const log = join(dojo, "result.log");
  mkdirSync(join(dojo, task.key), { recursive: true });
  writeFileSync(script.path, "#!/bin/sh\nexit 0\n");

  const removed: string[] = [];
  const runs = new Map<string, string>();
  const uploads: string[] = [];
  const transport: Transport = {
    name: "docker",
    async create(options) {
      return options.name;
    },
    async upload(_, path) {
      uploads.push(path);
    },
    async start() {},
    async execute(id, args, user, input) {
      if (user === "0") {
        assert.ok(input);
        assert.equal(args.join(" ").includes(input.trim()), false);
        runs.set(id, input);
        return returned(0, "started\n", "init 0.100\nready 0.200\n");
      }
      assert.equal(user, "1000");
      assert.equal(input, undefined);
      return returned(0, script.solve ? runs.get(id) : "", "script 0.150\n");
    },
    async remove(id) {
      removed.push(id);
    },
    close() {},
    ...overrides,
  };
  const engine = createEngine(transport, true);
  t.after(async () => {
    await engine.close();
    rmSync(dojo, { recursive: true, force: true });
  });

  return {
    dojo,
    task,
    script,
    log,
    runs,
    removed,
    uploads,
    engine,
    run: () => engine.run(dojo, task, script, log),
  };
}

test("engine falls back only in auto mode for unavailable transports", async (t) => {
  t.mock.property(process, "env", {
    ...process.env,
    DOCKER_HOST: "tcp://example",
    DOCKER_CONTEXT: "",
  });
  assert.equal((await openEngine("auto")).name, "cli");
  assert.equal((await openEngine("cli")).name, "cli");
  await assert.rejects(openEngine("docker"), /local Unix socket/);
});

test("an unavailable Unix socket does not silently override an explicit Docker engine", async (t) => {
  t.mock.property(process, "env", {
    ...process.env,
    DOCKER_HOST: "unix:///unavailable.sock",
    DOCKER_CONTEXT: "",
  });
  assert.equal((await openEngine("auto")).name, "cli");
  await assert.rejects(openEngine("docker"), /Docker engine unavailable/);
});

test("aliases retain their reference and share the owner's synthetic challenge UUID", (t) => {
  const { task, script } = fixture(t);
  const owner = "sample/module/original";

  function environment(reference: string, source = owner) {
    const workspace = { reference, owner: source };
    const options = containerOptions({ ...task, workspace, privileged: true }, script);
    assert.equal(options.hostname, "workspace");
    return Object.fromEntries(options.env.map((value) => value.split("=")));
  }

  const first = environment(owner);
  const alias = environment("sample/other/copy");
  const second = environment("sample/module/other", "sample/module/other");

  assert.equal(alias.PWN_SUDO, "false");
  assert.equal(alias.PWN_CHALLENGE_REF, "sample/other/copy");
  assert.match(
    alias.PWN_CHALLENGE_UUID,
    /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  assert.equal(first.PWN_CHALLENGE_UUID, alias.PWN_CHALLENGE_UUID);
  assert.notEqual(first.PWN_CHALLENGE_UUID, second.PWN_CHALLENGE_UUID);
  assert.equal(first.PWN_USER_UUID, alias.PWN_USER_UUID);
  assert.notEqual(first.PWN_WORKSPACE_UUID, alias.PWN_WORKSPACE_UUID);
});

test("job runtime keeps inherited long and unlimited timeouts", (t) => {
  const { task, script } = fixture(t);
  assert.equal(containerOptions(task, script).args.at(-1), "3600");
  assert.equal(containerOptions(task, { ...script, timeout: 3600 }).args.at(-1), "3930");
  assert.equal(containerOptions(task, { ...script, timeout: 0 }).args.at(-1), "infinity");
  assert.equal(containerOptions(task, { ...script, initTimeout: 0 }).args.at(-1), "infinity");
});

test("container host aliases match the workspace hosts file", (t) => {
  const { task, script } = fixture(t);
  assert.deepEqual(containerOptions(task, script).hosts, [
    "workspace:127.0.0.1",
    "challenge.localhost:127.0.0.1",
    "hacker.localhost:127.0.0.1",
  ]);
});

test("targeted readiness checks the IPv4 loopback binding and per-socket dual-stack mode", () => {
  const probe = `
set -eu
port=8081
snapshot=$2
if [ -n "$snapshot" ]; then
  ss() { echo "$snapshot"; }
else
  PATH=/missing
fi

${listenerCheck}

if accepts_loopback "$1" 42; then
  echo ready
else
  echo waiting
fi
`;

  function ready(address: string, snapshot = "") {
    const args = ["-c", probe, "probe", address, snapshot];
    return execFileSync("bash", args, { encoding: "utf8" }).trim() === "ready";
  }

  const anyIPv6 = "00000000000000000000000000000000";
  assert.ok(ready("0100007F"));
  assert.ok(ready("00000000"));
  assert.ok(ready("0000000000000000FFFF00000100007F"));
  assert.ok(!ready("0200007F"));
  assert.ok(!ready("0000000000000000FFFF00000200007F"));
  assert.ok(!ready("00000000000000000000000001000000"));
  assert.ok(ready(anyIPv6, "LISTEN ino:42 sk:1 v6only:0"));
  assert.ok(!ready(anyIPv6, "LISTEN ino:42 sk:1 v6only:1"));
  assert.ok(!ready(anyIPv6, "LISTEN ino:420 sk:1 v6only:0"));
  assert.ok(!ready(anyIPv6));
});

test("standard and legacy workspaces use the same Docker profile", (t) => {
  const { task, script } = fixture(t);

  for (const privileged of [false, true]) {
    const options = containerOptions({ ...task, privileged }, script);

    assert.deepEqual(options.capabilities, ["ALL"]);
    assert.deepEqual(options.security, ["seccomp=unconfined", "apparmor=unconfined"]);
    assert.equal(options.sysctls["net.ipv4.ip_unprivileged_port_start"], "1024");
  }
});

for (const phase of ["init", "learner"]) {
  test(`${phase} capability mismatch stops without retrying or running the script`, async (t) => {
    const message = `Workspace profile mismatch (${phase}): CapEff expected full, got partial`;
    const { run, uploads, removed, log } = fixture(t, {
      async execute(_, __, user) {
        if (phase === "learner" && user === "0") return returned(0, "", "init 0.02\n");
        return returned(125, "", message);
      },
    });

    const result = await run();
    assert.equal(result.reason, "infrastructure");
    assert.equal(result.retryable, false);
    assert.equal(result.exitCode, 125);
    assert.equal(result.script, null);
    assert.equal(result.init, phase === "learner" ? 0.02 : null);
    assert.equal(removed.length, 1);
    assert.deepEqual(uploads, phase === "init" ? ["/"] : ["/", "/tmp"]);
    assert.match(readFileSync(log, "utf8"), /CapEff expected full, got partial/);
  });
}

test("initializer exit 3 follows the configured retry policy", async (t) => {
  const { run } = fixture(t, {
    async execute() {
      return returned(3);
    },
  });

  const result = await run();
  assert.equal(result.reason, "init");
  assert.equal(result.exitCode, 3);
  assert.notEqual(result.retryable, false);
  assert.equal(result.script, null);
});

test("ordinary exit 125 retains the script failure", async (t) => {
  const { run } = fixture(t, {
    async execute(_, __, user) {
      return user === "0" ? returned(0) : returned(125, "Workspace profile mismatch");
    },
  });
  assert.equal((await run()).reason, "script");
});

test("public checks capture startup and script timing independently", async (t) => {
  const { run, removed, uploads, dojo } = fixture(t);
  const result = await run();

  assert.equal(result.verdict, "checked");
  assert.equal(result.init, 0.1);
  assert.equal(result.ready, 0.2);
  assert.equal(result.script, 0.15);
  assert.ok(result.cleanup != null && result.cleanup >= 0);
  assert.ok(result.setup != null && result.setup >= 0);
  assert.equal(readFileSync(join(dojo, "result.init.log"), "utf8"), "started\n");
  assert.deepEqual(uploads, ["/", "/tmp"]);
  assert.equal(removed.length, 1);
});

test("guest timings retain microseconds across second boundaries", async (t) => {
  const { run } = fixture(t, {
    async execute(_, __, user) {
      if (user === "0") return returned(0, "", "init 1.999940\nready 0.000107\n");
      return returned(0, "", "script 0,999865\n");
    },
  });

  const result = await run();

  assert.equal(result.init, 1.99994);
  assert.equal(result.ready, 0.000107);
  assert.equal(result.script, 0.999865);
});

test("parallel private attempts reuse content and keep independent markers and containers", async (t) => {
  const { engine, script, task, dojo, runs, removed } = fixture(t);
  script.solve = true;
  script.scope = "private";

  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      engine.run(dojo, task, script, join(dojo, `attempt-${i}.log`)),
    ),
  );

  assert.ok(results.every((row) => row.verdict === "solved"));
  assert.equal(new Set(removed).size, 12);
  assert.equal(new Set(runs.values()).size, 12);
  assert.deepEqual(new Set(removed), new Set(runs.keys()));
});

test("each workspace receives a local marker with a seven-day expiration", async (t) => {
  const { run, runs } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
  await run();

  const [input] = runs.values();
  assert.match(input, /^pwn\.college\{[\w-]{27}\}\n$/);

  const payload = Buffer.from(input.slice(12, -2), "base64url");
  assert.equal(payload.length, 20);
  assert.equal(payload.readUInt32BE(16), 1800000000 + 7 * 86400);
});

test("a private check is independent of the solve verdict", async (t) => {
  const { run, script } = fixture(t);
  script.scope = "private";
  assert.equal((await run()).verdict, "checked");
});

test("a missing success marker prevents an empty solve from passing", async (t) => {
  const { run, script } = fixture(t, {
    async execute() {
      return returned(0);
    },
  });
  script.solve = true;
  script.scope = "private";
  assert.equal((await run()).verdict, "failed");
});

for (const scope of ["public", "private"] as const) {
  test(`${scope} marker output is non-retryable and absent from logs`, async (t) => {
    let marker = "";
    const { run, script, log } = fixture(t, {
      async execute(_, __, user, input) {
        if (user === "0") {
          marker = input!.trim();
          return returned(0);
        }
        return returned(1, marker.slice(0, 10) + "\n\0" + marker.slice(10));
      },
    });

    script.scope = scope;
    const result = await run();
    assert.equal(result.verdict, "failed");
    assert.equal(result.retryable, false);
    const output = readFileSync(log, "utf8");
    assert.match(output, /LEAK/);
    assert.ok(!output.includes(marker.slice(10)));
  });
}

test("missing or invalid scripts fail before creating a container", async (t) => {
  const { run, removed, script } = fixture(t);
  rmSync(script.path);
  assert.equal((await run()).reason, "script");
  writeFileSync(script.path, "missing shebang");
  assert.equal((await run()).reason, "script");
  assert.deepEqual(removed, []);
});

test("attempt always cleans up after transport failure", async (t) => {
  const { run, removed, log } = fixture(t, {
    async start() {
      throw new Error("cannot start");
    },
  });
  const result = await run();
  assert.equal(result.verdict, "failed");
  assert.equal(result.reason, "infrastructure");
  assert.equal(removed.length, 1);
  assert.match(readFileSync(log, "utf8"), /cannot start/);
});

for (const [code, initTimeout, timings, reason] of [
  [7, 10, "init 1\n", "init"],
  [124, 10, "init 10\n", "init-timeout"],
  [124, 0, "init 1\n", "init"],
  [124, 0, "ready 30\n", "ready-timeout"],
  [124, 10, "init 1\nready 30\n", "ready-timeout"],
  [137, 1, "init 11.05\n", "init-timeout"],
  [137, 1, "init 0.25\n", "init"],
  [137, 0, "init 11.05\n", "init"],
] as const) {
  test(`${reason} (exit ${code}, init ${initTimeout}s) stops before script upload`, async (t) => {
    const { run, script, removed, uploads, log } = fixture(t, {
      async execute() {
        return returned(code, "startup log", "startup stderr\n" + timings);
      },
    });
    script.initTimeout = initTimeout;

    const result = await run();
    assert.equal(result.reason, reason);
    assert.equal(result.exitCode, code);
    assert.equal(result.script, null);
    assert.deepEqual(uploads, ["/"]);
    assert.equal(removed.length, 1);
    assert.match(readFileSync(log, "utf8"), /startup log\nstartup stderr/);
  });
}

test("ordinary status 124 is only a timeout when a timer is active", async (t) => {
  const { run, script } = fixture(t, {
    async execute(_, __, user) {
      return user === "0" ? returned(0) : returned(124);
    },
  });

  assert.equal((await run()).reason, "timeout");
  script.timeout = 0;
  assert.equal((await run()).reason, "script");
});

test("a forced kill is a timeout only after the configured deadline and grace", async (t) => {
  let elapsed = 0.25;
  const { run, script } = fixture(t, {
    async execute(_, __, user) {
      return user === "0" ? returned(0) : returned(137, "", `script ${elapsed}\n`);
    },
  });

  script.timeout = 1;
  assert.equal((await run()).reason, "script");
  elapsed = 11.05;
  assert.equal((await run()).reason, "timeout");
  script.timeout = 0;
  assert.equal((await run()).reason, "script");
});

test("a solve that prints a marker and then times out cannot pass", async (t) => {
  let marker = "";
  const { run, script, log } = fixture(t, {
    async execute(_, __, user, input) {
      if (user !== "0") return returned(137, marker, "script 11.05\n");
      marker = input!.trim();
      return returned(0);
    },
  });

  script.solve = true;
  script.scope = "private";
  script.timeout = 1;
  const result = await run();
  assert.equal(result.verdict, "failed");
  assert.equal(result.reason, "timeout");
  assert.ok(!readFileSync(log, "utf8").includes(marker));
});

test("image-only task skips challenge payload and accepts an explicit entrypoint", async (t) => {
  const { run, uploads, task } = fixture(t, {
    async execute(_, args, user) {
      if (user === "0") assert.deepEqual(args.slice(-2), ["/bin/echo", "two words"]);
      return returned(0);
    },
  });
  task.contentPath = null;
  task.entrypoint = ["/bin/echo", "two words"];
  assert.equal((await run()).verdict, "checked");
  assert.deepEqual(uploads, ["/tmp"]);
});
