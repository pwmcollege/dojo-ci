import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Script } from "../types.ts";
import { checkoutFor, encryptedBytes } from "./checkout.ts";
import { scriptPolicy, type Config } from "./config.ts";

export function discoverTests(
  dojo: string,
  key: string,
  config: Config,
  contentPath?: string | null,
): Script[] {
  const checkout = checkoutFor(dojo, config);
  const tests: Script[] = [];

  for (const scope of ["public", "private"] as const) {
    const names = new Map<string, string>();

    for (const directory of config["tests-dir"]) {
      const folder = resolve(dojo, directory, scope, key);
      if (!existsSync(folder)) continue;

      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;

        const name = entry.name;
        if (!/^test(_|$)/.test(name) && !(scope === "private" && /^solve(_|$)/.test(name))) {
          continue;
        }

        const path = join(folder, name);
        const other = names.get(name);
        if (other) {
          throw new Error(`Duplicate script ${key}/${scope}/${name}: ${other} and ${path}`);
        }
        names.set(name, path);
      }
    }

    if (!names.size) continue;
    const sharedUnlock = checkout.requiresUnlock(contentPath ?? key);
    const sorted = [...names.keys()].sort();
    const checks = sorted.filter((name) => name.startsWith("test"));
    const solves = sorted.filter((name) => name.startsWith("solve"));

    for (const name of [...checks, ...solves]) {
      const path = names.get(name)!;
      const bytes = readFileSync(path);
      const encrypted = encryptedBytes(bytes);

      tests.push({
        id: scope + "/" + name,
        path,
        name,
        scope,
        solve: name.startsWith("solve"),
        needsUnlock: encrypted || sharedUnlock || checkout.requiresUnlock(path),
        encrypted,
        digest: createHash("sha256").update(bytes).digest("base64url"),
        ...scriptPolicy(config, key, name),
      });
    }
  }

  return tests;
}
