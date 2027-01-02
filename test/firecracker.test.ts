import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdtempDisposableSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

import { checkSession, verifyGuest } from "./firecracker/agent.ts";
import { markerFixture, prepareGuest, vmConfig } from "./firecracker/fixture.ts";

const platform = process.env.DOJO_CI_PLATFORM;
const guestDir = join(import.meta.dirname, "firecracker/guest");
const guest = [
  "mode=native",
  "kernel=6.18.71",
  "init_Uid=0",
  "init_Gid=0",
  "init_CapInh=0000000000000000",
  "init_CapPrm=000001ffffffffff",
  "init_CapEff=000001ffffffffff",
  "init_CapBnd=000001ffffffffff",
  "init_CapAmb=0000000000000000",
  "init_Seccomp=0",
  "learner_Uid=1000",
  "learner_Gid=1000",
  "learner_CapInh=0000000000000000",
  "learner_CapPrm=0000000000000000",
  "learner_CapEff=0000000000000000",
  "learner_CapBnd=000001ffffffffff",
  "learner_CapAmb=0000000000000000",
  "learner_Seccomp=0",
  "last=40",
  "kvm=absent",
  "tun=present",
  "boot=98a850f3-6293-4927-b2aa-b3d432da5c14",
  "session=ok",
].join("\n");

async function fakeAgent(states: string[], exit = 0) {
  const work = mkdtempDisposableSync("/tmp/dojo-agent-");
  const path = join(work.path, "agent.sock");
  const requests: string[] = [];

  const http = httpServer(async (request, response) => {
    const endpoint = request.url!;
    requests.push(endpoint);
    response.writeHead(200, { "content-type": "application/json" });

    if (endpoint === "/status") {
      const status = states.shift() ?? "initializing";
      response.end(JSON.stringify({ status, message: "fixture" }));
    } else if (endpoint === "/ready") {
      response.end('{"services":[]}');
    } else {
      assert.equal(endpoint, "/exec/");
      assert.equal(request.method, "POST");
      assert.deepEqual(JSON.parse(await text(request)), {
        argv: ["/etc/probe/session"],
        timeout: 5000,
      });
      response.write("\n");
      response.end(JSON.stringify({ output: guest, exit_code: exit }));
    }
  });

  const server = createServer((socket) => {
    socket.once("data", (line) => {
      assert.equal(line.toString(), "CONNECT 8000\n");
      socket.write("OK ");
      setImmediate(() => {
        socket.write("1073741824\n");
        http.emit("connection", socket);
      });
    });
  });
  server.listen(path);
  await once(server, "listening");

  return {
    requests,
    verify: () => verifyGuest(path, "native", () => true, 1500),
    async [Symbol.asyncDispose]() {
      await server[Symbol.asyncDispose]();
      work.remove();
    },
  };
}

test("readiness precedes session execution over the Firecracker vsock protocol", async () => {
  await using api = await fakeAgent(["initializing", "ready"]);
  const result = await api.verify();

  assert.equal(result.kvm, "absent");
  assert.deepEqual(api.requests, ["/status", "/status", "/ready", "/exec/"]);
});

test("failed initialization ends the attempt before executing a session", async () => {
  await using api = await fakeAgent(["failed", "ready"]);
  await assert.rejects(api.verify(), /initialization failed/);
  assert.deepEqual(api.requests, ["/status"]);
});

test("a failing learner session cannot pass readiness", async () => {
  await using api = await fakeAgent(["ready"], 12);
  await assert.rejects(api.verify(), /exit 12/);
});

test("early exit and a missing socket are both failures", async () => {
  using work = mkdtempDisposableSync("/tmp/dojo-absent-");
  const path = join(work.path, "absent");
  await assert.rejects(
    verifyGuest(path, "legacy", () => false),
    /stopped/,
  );
  await assert.rejects(
    verifyGuest(path, "legacy", () => true, 30),
    /timed out/,
  );
});

test("initialization mode and capability mismatches fail the check", () => {
  assert.throws(() => checkSession(guest, "legacy"));
  assert.throws(() => checkSession(guest.replace("last=40", "last=39"), "native"));
  assert.throws(() => checkSession(guest.replace("session=ok", ""), "native"));

  for (const field of guest.split("\n").filter((line) => /^(init|learner)_/.test(line))) {
    assert.throws(() => checkSession(guest.replace(field, ""), "native"));
    assert.throws(() => checkSession(guest.replace(field, field + "1"), "native"));
  }
});

test("the VM uses the upstream default CPU and memory allocation", () => {
  const vm = vmConfig("/build");
  assert.deepEqual(vm["machine-config"], { vcpu_count: 4, mem_size_mib: 4096 });
  assert.deepEqual(
    vm.drives.map((drive) => drive.is_read_only),
    [false, true, false],
  );
  assert.equal(vm.drives[0].is_root_device, true);
});

test(
  "the upstream signer accepts only the normal, unexpired fixture",
  { skip: !platform },
  async () => {
    const first = await markerFixture(platform!);
    const second = await markerFixture(platform!);
    assert.ok(first.marker !== second.marker);
  },
);

for (const mode of ["native", "legacy"] as const) {
  test(
    `${mode} disk contains the intended entrypoint and a fresh ext4 home`,
    {
      skip: !platform || !process.env.BUSYBOX,
    },
    async () => {
      using work = mkdtempDisposableSync("/tmp/dojo-disk-");
      const { path } = work;
      copyFileSync(process.env.BUSYBOX!, join(path, "busybox"));
      writeFileSync(join(path, "profile"), "/nix/store/probe-profile\n");
      await prepareGuest(path, platform!, path, mode);

      for (const [file, gib] of [
        ["root.ext4", 8],
        ["home.ext4", 1],
      ] as const) {
        const image = join(path, file);
        assert.equal(statSync(image).size, gib * 1024 ** 3);
        execFileSync("e2fsck", ["-fn", image], { stdio: "pipe" });
      }

      const read = (name: string) =>
        execFileSync("debugfs", ["-R", "cat " + name, join(path, "root.ext4")], {
          encoding: "utf8",
          stdio: "pipe",
        });
      const init = mode === "native" ? "/run/challenge/init" : "/challenge/.init";
      assert.equal(read(init), readFileSync(join(guestDir, "fixture"), "utf8"));
      assert.equal(read("/sbin/init"), readFileSync(join(guestDir, "init"), "utf8"));
      assert.equal(read("/etc/probe/session"), readFileSync(join(guestDir, "session"), "utf8"));
      if (mode === "native") assert.match(read("/challenge/.init"), /exit 23/);
      else assert.equal(read("/run/challenge/init"), "");
    },
  );
}
