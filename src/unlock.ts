import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { locked } from "./selection/checkout.ts";

function unlock(key: string) {
  if (spawnSync("git-crypt", ["--version"]).error) {
    execFileSync("sudo", ["apt-get", "update", "-qq"], { stdio: "inherit" });
    execFileSync("sudo", ["apt-get", "install", "-y", "-qq", "git-crypt"], { stdio: "inherit" });
  }

  const dir = mkdtempSync(join(tmpdir(), "dojo-ci-unlock-"));
  const file = join(dir, "key");

  try {
    writeFileSync(file, Buffer.from(key, "base64"), { mode: 0o600 });
    execFileSync("git", ["crypt", "unlock", file], { stdio: "inherit" });
  } finally {
    spawnSync("shred", ["-u", file]);
    rmSync(dir, { recursive: true, force: true });
  }

  const status = execFileSync("git", ["crypt", "status", "-e"], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 ** 2,
  });

  const remaining = status
    .split("\n")
    .map((line) => line.replace(/^\s*encrypted: /, ""))
    .filter((name) => name && existsSync(name) && locked(name));

  if (remaining.length) throw new Error("Unlock failed\n" + remaining.join("\n"));
}

try {
  const key = process.env.GIT_CRYPT_KEY;
  if (!key) throw new Error("Missing GIT_CRYPT_KEY");
  unlock(key);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
