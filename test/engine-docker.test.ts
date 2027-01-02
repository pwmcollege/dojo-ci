import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { connectDocker } from "../src/engine/api.ts";
import { createEngine } from "../src/engine/index.ts";
import { profileCheck } from "../src/engine/profile.ts";
import { cli } from "../src/engine/transport.ts";
import { attemptSeconds, solveSeconds } from "../src/report/results.ts";
import { loadConfig } from "../src/selection/config.ts";
import { discoverTests } from "../src/selection/discovery.ts";
import type { Script, Task } from "../src/types.ts";

const image = process.env.DOJO_CI_TEST_IMAGE;

const server = `
import { createServer, type Socket } from "node:net";

const server = createServer((connection: Socket) => {
  server.close();
  connection.end("ready\\n");
});

if (process.argv[2] === "second") {
  createServer().listen(8080, "127.0.0.1");
}

if (process.argv[2] === "sibling") {
  createServer().listen(8081, "127.0.0.2");
}

const host = process.argv[2] === "wildcard" ? "0.0.0.0" : "127.0.0.1";
setTimeout(() => server.listen(8081, host), 450);
`;

const workspace = `
test "$(hostname)" = workspace
test "$PWN_SUDO" = false
test "$PWN_CHALLENGE_REF" = sample/example/basic
test -n "$PWN_USER_UUID"
test -n "$PWN_CHALLENGE_UUID"
test -n "$PWN_WORKSPACE_UUID"
test "$LANG" = C.UTF-8
test "$MANPATH" = /run/workspace/profile/share/man:
test "$TERMINFO" = /run/workspace/profile/share/terminfo
test "$XDG_DATA_DIRS" = /run/workspace/profile/share:/example/data
test "$XDG_CONFIG_DIRS" = /run/workspace/profile/etc/xdg:/etc/xdg
test "$(cat /run/dojo/sys/workspace/privileged)" = 0
test "$(stat -c %a /run/dojo/sys/workspace/privileged)" = 444
`;

const firstConnection = `
read -r status < /dev/tcp/127.0.0.1/8081
test "$status" = ready
`;

const check = `#!/bin/bash
set -eu
${workspace}
grep -q '^CapEff:[[:space:]]*0000000000000000$' /proc/self/status
grep -q '^CapBnd:[[:space:]]*000001ffffffffff$' /proc/self/status
grep -q '^Seccomp:[[:space:]]*0$' /proc/self/status
test "$PWD" = /home/hacker
test "$(id -u)" = 1000
test "$(id -un)" = hacker
test "$(id -gn)" = hacker
test "$SHELL" = /run/workspace/profile/bin/bash
test -x "$SHELL"
test -w /run/workspace/user/services
test "$(cat /tmp/session)" = "$PWN_WORKSPACE_UUID"
test "$(greet)" = "summer"
test -w "$XDG_CACHE_HOME"
${firstConnection}
`;

for (const mode of ["docker", "cli"]) {
  test(`${mode} engine in the fixture image`, { skip: !image }, async (t) => {
    const transport = mode === "docker" ? await connectDocker() : cli;
    let imageInit = "";
    const engine = createEngine(
      {
        ...transport,
        async start(id) {
          await transport.start(id);
          if (!imageInit) return;
          const prepare = "mkdir -p /run/challenge && " + imageInit;
          const result = await transport.execute(id, ["sh", "-c", prepare], "0");
          assert.equal(result.code, 0, result.stderr.toString());
        },
        create: (options) =>
          transport.create({
            ...options,
            env: [...options.env, "XDG_DATA_DIRS=/example/data"],
            cpus: 1,
          }),
      },
      mode === "docker",
    );

    const dojo = mkdtempSync(join(tmpdir(), "dojo-engine-"));
    const dir = join(dojo, "example/basic");
    const script: Script = {
      path: join(dojo, "test"),
      name: "test",
      scope: "public",
      id: "public/test",
      solve: false,
      needsUnlock: false,
      attempts: 1,
      timeout: 5,
      initTimeout: 5,
    };
    const task: Task = {
      key: "example/basic",
      workspace: { reference: "sample/example/basic", owner: "sample/example/basic" },
      image: image!,
      privileged: false,
      tests: [script],
    };
    const log = join(dojo, "result.log");

    t.after(async () => {
      await engine.close();
      rmSync(dojo, { recursive: true, force: true });
    });

    mkdirSync(join(dir, "_summer/bin"), { recursive: true });
    writeFileSync(join(dir, "_summer/bin/greet"), "#!/bin/sh\necho summer\n");
    writeFileSync(join(dir, "server.mts"), server);

    function init(body: string) {
      engine.discard(dojo, task.key);
      writeFileSync(
        join(dir, ".init"),
        `#!/bin/bash
set -eu
${workspace}
grep -q '^CapEff:[[:space:]]*000001ffffffffff$' /proc/self/status
grep -q '^Seccomp:[[:space:]]*0$' /proc/self/status
test "$PWD" = /
test "$0" = /challenge/.init
echo "$PWN_WORKSPACE_UUID" >/tmp/session
if command -v greet; then exit 12; fi
${body}
`,
      );
    }

    await t.test("direct-read reports only the private solve duration", async () => {
      const root = join(import.meta.dirname, "fixture-dojo");
      const key = "basics/direct-read";
      const tests = discoverTests(root, key, loadConfig(root));
      assert.deepEqual(
        tests.map((test) => test.id),
        ["private/solve"],
      );

      const [solve] = tests;
      const challenge = { key, image: task.image, privileged: false, tests };
      const attempt = await engine.run(root, challenge, solve, log);
      assert.equal(attempt.verdict, "solved", readFileSync(log, "utf8"));
      assert.equal(attempt.exitCode, 0);
      assert.ok(attempt.init != null && attempt.script != null);

      const seconds = attemptSeconds(attempt)!;
      const measured = solveSeconds({
        name: solve.name,
        scope: solve.scope,
        verdict: attempt.verdict,
        seconds,
        attempts: 1,
        details: [attempt],
      });

      assert.equal(measured, attempt.script);
      assert.ok(measured < seconds);
    });

    await t.test("challenge IDs can contain the word flag", async () => {
      const challenge: Task = {
        key: "example/flag-read",
        contentPath: null,
        image: task.image,
        privileged: false,
        tests: [script],
      };

      writeFileSync(script.path, '#!/bin/sh\ntest "$PWN_CHALLENGE_REF" = dojo/example/flag-read\n');
      const result = await engine.run(dojo, challenge, script, log);
      assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
    });

    await t.test("blank status lines do not interrupt the profile check", async () => {
      const checkStatus = profileCheck("init").replace("/proc/self/status", "/tmp/status");

      init(`
printf '\\n \\t\\n:\\n' >/tmp/status
cat /proc/self/status >>/tmp/status
${checkStatus}
`);
      writeFileSync(script.path, "#!/bin/sh\nexit 0\n");

      const result = await engine.run(dojo, task, { ...script, variant: "_summer" }, log);
      assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
    });

    for (const privileged of [false, true]) {
      const profile = privileged ? "legacy" : "standard";

      await t.test(`${profile} init creates a named network namespace for the test`, async () => {
        init("ip netns add probe");
        writeFileSync(script.path, "#!/bin/sh\nmountpoint -q /run/netns/probe\n");

        const probe = { ...script, variant: "_summer" };
        const result = await engine.run(dojo, { ...task, privileged }, probe, log);
        assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
      });
    }

    await t.test("a passive startup check keeps the first connection for the test", async () => {
      init("node /challenge/server.mts &");
      writeFileSync(script.path, check);
      const result = await engine.run(dojo, task, { ...script, variant: "_summer" }, log);
      assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
      assert.ok(result.init != null);
      assert.ok(result.ready != null && result.ready > 0.3);
      assert.ok(result.script != null);
      assert.ok(result.cleanup != null);
    });

    await t.test("passive startup works without /proc/1/task/1/children", async (t) => {
      const fallback = createEngine(
        {
          ...transport,
          create: (options) => transport.create({ ...options, cpus: 1 }),
          execute(id, args, user, input) {
            const command = args.map((arg) =>
              arg.replaceAll("/proc/1/task/1/children", "/proc/1/task/1/unavailable"),
            );
            return transport.execute(id, command, user, input);
          },
          close() {},
        },
        false,
      );
      t.after(() => fallback.close());

      writeFileSync(join(dir, ".init"), "#!/bin/sh\nnode /challenge/server.mts &\n");
      writeFileSync(script.path, `#!/bin/bash\nset -eu\n${firstConnection}`);

      const result = await fallback.run(dojo, task, { ...script, variant: "_summer" }, log);
      assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
      assert.ok(result.ready != null && result.ready > 0.3);
    });

    await t.test("legacy privileged metadata uses the same root and learner profiles", async () => {
      init("node /challenge/server.mts &");
      writeFileSync(script.path, check);
      const result = await engine.run(
        dojo,
        { ...task, privileged: true },
        { ...script, variant: "_summer", readyPort: 8081 },
        log,
      );
      assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
    });

    await t.test("Docker accepting a reduced capability set fails before init", async (t) => {
      const reduced = createEngine(
        {
          ...transport,
          create: (options) => transport.create({ ...options, capabilities: [], cpus: 1 }),
          close() {},
        },
        false,
      );
      t.after(() => reduced.close());
      const result = await reduced.run(
        dojo,
        { ...task, contentPath: null, entrypoint: ["sh", "-c", "exit 27"] },
        script,
        log,
      );
      assert.equal(result.reason, "infrastructure", readFileSync(log, "utf8"));
      assert.equal(result.retryable, false);
      assert.equal(result.init, null);
      assert.match(readFileSync(log, "utf8"), /Workspace profile mismatch .*Cap/);
    });

    await t.test("a session running as root fails before the learner script", async (t) => {
      const wrongUser = createEngine(
        {
          ...transport,
          execute: (id, args, _, input) => transport.execute(id, args, "0", input),
          close() {},
        },
        false,
      );
      t.after(() => wrongUser.close());
      writeFileSync(script.path, "#!/bin/sh\nexit 0\n");
      const result = await wrongUser.run(dojo, { ...task, contentPath: null }, script, log);
      assert.equal(result.reason, "infrastructure", readFileSync(log, "utf8"));
      assert.equal(result.retryable, false);
      assert.equal(result.script, null);
      assert.match(readFileSync(log, "utf8"), /Workspace profile mismatch \(learner\).*Uid/);
    });

    await t.test(
      "a second listener is awaited and a true script failure is preserved",
      async () => {
        init("node /challenge/server.mts second &");
        writeFileSync(script.path, check + "exit 17\n");
        const result = await engine.run(
          dojo,
          task,
          { ...script, variant: "_summer", readyPort: 8081 },
          log,
        );
        assert.equal(result.verdict, "failed");
        assert.equal(result.reason, "script");
        assert.equal(result.exitCode, 17, readFileSync(log, "utf8"));
        assert.ok(result.ready != null && result.ready > 0.3);
      },
    );

    for (const binding of ["sibling", "wildcard"]) {
      await t.test(`ready-port waits for IPv4 loopback access (${binding})`, async () => {
        init(`node /challenge/server.mts ${binding} &`);
        writeFileSync(script.path, check);
        const result = await engine.run(
          dojo,
          task,
          { ...script, variant: "_summer", readyPort: 8081 },
          log,
        );
        assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
        assert.ok(result.ready != null && result.ready > 0.3);
      });
    }

    await t.test("init stderr is available before a script starts", async () => {
      init("echo startup-diagnostic >&2; exit 23");
      const result = await engine.run(dojo, task, { ...script, variant: "_summer" }, log);
      assert.equal(result.reason, "init");
      assert.equal(result.exitCode, 23);
      assert.equal(result.script, null);
      assert.match(readFileSync(log, "utf8"), /startup-diagnostic/);
    });

    await t.test(
      "the image initializer wins and its symlink is resolved before execution",
      async (t) => {
        imageInit = "ln -s /challenge/entry /run/challenge/init";
        t.after(() => {
          imageInit = "";
        });
        init("exit 23");
        writeFileSync(
          join(dir, "entry"),
          '#!/bin/sh\ntest "$0" = /challenge/entry && touch /tmp/ready\n',
        );
        writeFileSync(script.path, "#!/bin/sh\ntest -f /tmp/ready\n");

        const result = await engine.run(dojo, task, { ...script, variant: "_summer" }, log);
        assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
      },
    );

    for (const [failure, prepare] of [
      ["broken link", "ln -s /absent /run/challenge/init"],
      ["nonexecutable file", "touch /run/challenge/init"],
    ]) {
      await t.test(
        "an invalid image initializer blocks the legacy fallback: " + failure,
        async (t) => {
          imageInit = prepare;
          t.after(() => {
            imageInit = "";
          });

          init("exit 23");
          writeFileSync(script.path, "#!/bin/sh\nexit 0\n");
          const result = await engine.run(dojo, task, { ...script, variant: "_summer" }, log);
          assert.equal(result.reason, "init", readFileSync(log, "utf8"));
          assert.notEqual(result.exitCode, 23);
          assert.equal(result.script, null);
        },
      );
    }

    await t.test("an initialization timeout ends the attempt before readiness", async () => {
      init("sleep 8");
      const result = await engine.run(
        dojo,
        task,
        { ...script, initTimeout: 1, variant: "_summer" },
        log,
      );
      assert.equal(result.reason, "init-timeout", readFileSync(log, "utf8"));
      assert.equal(result.ready, null);
      assert.equal(result.script, null);
    });

    await t.test("image-only explicit init runs with unchanged argv and no service", async () => {
      writeFileSync(script.path, "#!/bin/sh\ntest \"$(cat /tmp/value)\" = 'two words'\n");
      const result = await engine.run(
        dojo,
        {
          ...task,
          contentPath: null,
          entrypoint: ["/bin/sh", "-c", 'echo "$1" >/tmp/value', "init", "two words"],
        },
        { ...script, timeout: 0, initTimeout: 0 },
        log,
      );
      assert.equal(result.verdict, "checked", readFileSync(log, "utf8"));
      assert.ok(result.ready != null && result.ready < 1);
    });

    await t.test("script ignoring TERM is killed after the timeout grace", async () => {
      writeFileSync(script.path, "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n");
      const result = await engine.run(
        dojo,
        { ...task, contentPath: null },
        { ...script, timeout: 1 },
        log,
      );
      assert.equal(result.reason, "timeout", readFileSync(log, "utf8"));
      assert.equal(result.exitCode, 137);
      assert.ok(result.script != null && result.script >= 11 && result.script < 30);
    });

    await t.test("script timeout leaves no fabricated initialization duration", async () => {
      writeFileSync(script.path, "#!/bin/sh\nsleep 8\n");
      const result = await engine.run(
        dojo,
        { ...task, contentPath: null },
        { ...script, timeout: 1 },
        log,
      );
      assert.equal(result.reason, "timeout");
      assert.equal(result.init, null);
      assert.ok(result.script != null && result.script >= 1);
    });
  });
}
