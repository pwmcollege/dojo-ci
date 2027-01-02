import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type Mode = "native" | "legacy";

export async function markerFixture(platform: string) {
  const entry = pathToFileURL(join(platform, "site/src/domain/flags.ts")).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === entry && specifier === "../flag-format") {
        return next("../flag-format.ts", context);
      }
      return next(specifier, context);
    },
  });

  try {
    const { createFlag, flagLifetime, verifyFlag } = await import(entry);

    const user = randomUUID();
    const challenge = randomUUID();
    const key = randomBytes(32).toString("hex");

    const now = Math.floor(Date.now() / 1000);
    const expires = now + flagLifetime;
    const marker = createFlag(user, challenge, expires, key);

    assert.equal(flagLifetime, 7 * 86400);
    assert.ok(/^pwn\.college\{[\w-]{27}\}$/.test(marker), "Unexpected marker format");
    assert.ok(verifyFlag(marker, user, challenge, key, now));
    assert.ok(!verifyFlag(marker, user, challenge, key, expires));

    const privileged = createFlag(user, challenge, 0, key);
    assert.ok(!verifyFlag(privileged, user, challenge, key, now));

    return { user, challenge, marker };
  } finally {
    hooks.deregister();
  }
}

function disk(path: string, gib: number, tree?: string) {
  writeFileSync(path, "");
  truncateSync(path, gib * 1024 ** 3);

  const contents = tree ? ["-d", tree] : [];
  execFileSync("mkfs.ext4", ["-q", "-F", "-m", "0", ...contents, path]);
}

export function vmConfig(build: string) {
  return {
    "boot-source": {
      kernel_image_path: join(build, "vmlinux"),
      boot_args: [
        "console=ttyS0",
        "reboot=k",
        "panic=1",
        "pci=off",
        "rootfstype=ext4",
        "init=/sbin/init",
        "cgroup_no_v1=all",
        "loglevel=3",
        "page_reporting.page_reporting_order=3",
      ].join(" "),
    },
    "machine-config": { vcpu_count: 4, mem_size_mib: 4096 },
    drives: [
      { drive_id: "root", path_on_host: "root.ext4", is_root_device: true, is_read_only: false },
      {
        drive_id: "store",
        path_on_host: join(build, "store.erofs"),
        is_root_device: false,
        is_read_only: true,
      },
      { drive_id: "home", path_on_host: "home.ext4", is_root_device: false, is_read_only: false },
    ],
    vsock: { guest_cid: 3, uds_path: "agent.sock" },
    entropy: {},
  };
}

export async function prepareGuest(directory: string, platform: string, build: string, mode: Mode) {
  const root = join(directory, "root");
  const guest = join(import.meta.dirname, "guest");
  const probe = join(root, "etc/probe");

  for (const name of [
    "bin",
    "challenge",
    "dev",
    "etc/probe",
    "home/hacker",
    "nix/store",
    "proc",
    "root",
    "run/challenge",
    "sbin",
    "sys",
    "tmp",
    "var/cache",
  ]) {
    mkdirSync(join(root, name), { recursive: true });
  }

  copyFileSync(join(build, "busybox"), join(root, "bin/busybox"));

  for (const name of [
    "awk",
    "cat",
    "chmod",
    "cut",
    "hostname",
    "id",
    "ip",
    "mkdir",
    "mount",
    "rm",
    "sh",
    "sha256sum",
    "stat",
    "touch",
    "uname",
  ]) {
    symlinkSync("busybox", join(root, "bin", name));
  }

  writeFileSync(join(root, "etc/passwd"), "root:x:0:0:root:/root:/bin/sh\n");
  writeFileSync(join(root, "etc/group"), "root:x:0:\n");

  const { user, challenge, marker } = await markerFixture(platform);

  const checksum = createHash("sha256")
    .update(marker + "\n")
    .digest("hex");

  writeFileSync(join(probe, "user"), user);
  writeFileSync(join(probe, "challenge"), challenge);
  writeFileSync(join(probe, "marker"), marker, { mode: 0o600 });
  writeFileSync(join(probe, "checksum"), checksum);

  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-subj",
      "/CN=Ephemeral Boot Probe",
      "-keyout",
      "/dev/null",
      "-out",
      join(probe, "ca.pem"),
      "-days",
      "1",
    ],
    { stdio: "pipe" },
  );

  copyFileSync(join(build, "profile"), join(probe, "profile"));
  copyFileSync(join(guest, "init"), join(root, "sbin/init"));
  copyFileSync(join(guest, "session"), join(probe, "session"));

  const entry = mode === "legacy" ? "challenge/.init" : "run/challenge/init";
  copyFileSync(join(guest, "fixture"), join(root, entry));

  if (mode === "native") {
    writeFileSync(join(root, "challenge/.init"), "#!/bin/sh\nexit 23\n", { mode: 0o755 });
  }

  disk(join(directory, "root.ext4"), 8, root);
  disk(join(directory, "home.ext4"), 1);

  writeFileSync(join(directory, "vm.json"), JSON.stringify(vmConfig(build), null, 2));
}
