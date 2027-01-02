import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  globSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { includeSource, inPythonCache } from "../platform/source.ts";
import { configPath, type Config } from "./config.ts";

const manifests = ["dojo.yml", "*/module.yml", "*/*/challenge.yml"];
const gitCryptHeader = Buffer.from("\0GITCRYPT");

export function encryptedBytes(bytes: Buffer) {
  return bytes.subarray(0, gitCryptHeader.length).equals(gitCryptHeader);
}

export function locked(path: string): boolean {
  const file = openSync(path, "r");
  try {
    const header = Buffer.alloc(gitCryptHeader.length);
    return readSync(file, header) === header.length && encryptedBytes(header);
  } finally {
    closeSync(file);
  }
}

export function* ancestors(path: string): Generator<string> {
  for (let current = path; current !== "." && current !== "/"; current = dirname(current)) {
    yield current;
  }
}

function gitAttributes(root: string) {
  const encrypted = new Set<string>();
  const submodules = new Set<string>();

  if (!existsSync(join(root, ".git"))) return { encrypted, submodules };

  const options = { cwd: root, encoding: "utf8", maxBuffer: Infinity } as const;
  const entries = execFileSync("git", ["ls-files", "--stage", "-z"], options);
  const files = [];

  for (const entry of entries.split("\0")) {
    if (!entry) continue;

    const path = entry.slice(entry.indexOf("\t") + 1);

    if (inPythonCache(path)) continue;
    if (entry.startsWith("160000 ")) submodules.add(path);

    files.push(path);
  }

  const args = ["check-attr", "--cached", "-z", "--stdin", "filter"];
  const input = files.length ? files.join("\0") + "\0" : "";
  const records = execFileSync("git", args, { ...options, input }).split("\0");

  for (let i = 0; i + 2 < records.length; i += 3) {
    const filter = records[i + 2];
    if (filter === "git-crypt" || filter.startsWith("git-crypt-")) encrypted.add(records[i]);
  }

  return { encrypted, submodules };
}

function relativePath(root: string, path: string) {
  const local = relative(root, resolve(root, path));
  if (local === ".." || local.startsWith("../")) {
    throw new Error("Path escapes the dojo root: " + path);
  }
  return local || ".";
}

function* nestedLinks(root: string, path: string) {
  const pending = [path];

  while (pending.length) {
    const directory = pending.pop()!;
    const folder = join(root, directory);

    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!includeSource(join(folder, entry.name), entry.name)) continue;

      if (entry.isSymbolicLink()) yield join(directory, entry.name);
      if (entry.isDirectory()) pending.push(join(directory, entry.name));
    }
  }
}

function dependencyPaths(
  root: string,
  path: string,
  submodules: Set<string>,
  directories = new Set<string>(),
) {
  let complete = true;
  const paths = new Set<string>();
  const visited = new Set<string>();
  const pending = [path];

  while (pending.length) {
    const current = pending.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    paths.add(current);
    if (current === ".") continue;

    for (const part of [...ancestors(current)].reverse()) {
      if (submodules.has(part)) paths.add(part);
      if (part !== current && directories.has(part)) continue;

      const absolute = join(root, part);
      const stat = lstatSync(absolute, { throwIfNoEntry: false });
      if (!stat) {
        complete = false;
        break;
      }

      if (stat.isSymbolicLink()) {
        paths.add(part);
        try {
          realpathSync.native(absolute);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }

        const target = resolve(dirname(absolute), readlinkSync(absolute), relative(part, current));
        pending.push(relativePath(root, target));
        break;
      }

      if (stat.isDirectory()) {
        directories.add(part);
        if (part === current) {
          for (const link of nestedLinks(root, current)) pending.push(link);
        }
      }
    }
  }

  return { paths, complete };
}

function sparsePattern(path: string) {
  if (path === "." || /[\r\n]| $/.test(path)) return undefined;
  return "/" + path.replace(/[\\*?\[\]]/g, "\\$&");
}

class Checkout {
  root: string;
  full: boolean;
  unknown = false;
  submodules = new Set<string>();
  filtered = new Set<string>();
  unlockPaths = new Set<string>();
  shared = new Set<string>();
  directories = new Set<string>();
  cache = new Map<string, ReturnType<typeof dependencyPaths>>();

  constructor(root: string, config: Config) {
    this.root = root;
    this.full = config.checkout.mode === "full";

    try {
      const { encrypted, submodules } = gitAttributes(root);
      this.submodules = submodules;
      if (submodules.size) this.full = true;

      const privateFolders = config["tests-dir"].map((dir) => join(dir, "private"));
      for (const path of encrypted) {
        for (const parent of ancestors(path)) this.filtered.add(parent);
        this.unlockPaths.add(privateFolders.find((dir) => path.startsWith(dir + "/")) ?? path);
      }
    } catch {
      this.full = true;
      this.unknown = true;
    }

    const shared = new Set(config.checkout.include);
    const canonicalRoot = realpathSync.native(root);
    for (const name of globSync([...manifests, configPath], { cwd: root })) {
      const path = join(root, name);
      if (!existsSync(path) || realpathSync.native(path) !== join(canonicalRoot, name)) {
        shared.add(name);
      }
    }

    for (const path of shared) {
      if (!this.include(path, this.shared)) {
        this.full = true;
        if (this.filtered.size) this.unknown = true;
      }
    }
  }

  lookup(path: string) {
    const local = relativePath(this.root, path);
    const cached = this.cache.get(local);
    if (cached) return cached;

    const entry = dependencyPaths(this.root, local, this.submodules, this.directories);
    this.cache.set(local, entry);
    return entry;
  }

  dependencies(path: string) {
    return this.lookup(path).paths;
  }

  include(path: string, checkout: Set<string>, optional = false) {
    try {
      const { paths, complete } = this.lookup(path);
      if (!complete)
        return optional && !lstatSync(resolve(this.root, path), { throwIfNoEntry: false });
      for (const item of paths) checkout.add(item);
      return true;
    } catch {
      return false;
    }
  }

  requiresUnlock(path: string) {
    if (this.unknown) return true;
    if (!this.filtered.size) return false;
    for (const part of this.shared) {
      if (this.filtered.has(part)) return true;
    }

    try {
      for (const part of this.dependencies(path)) {
        if (this.filtered.has(part)) return true;
      }
      return false;
    } catch {
      return true;
    }
  }
}

const checkouts = new WeakMap<Config, Checkout>();

export function checkoutFor(dojo: string, config: Config) {
  const root = resolve(dojo);
  const cached = checkouts.get(config);
  if (cached?.root === root) return cached;

  const checkout = new Checkout(root, config);
  checkouts.set(config, checkout);
  return checkout;
}

export function checkoutPatterns(
  dojo: string,
  keys: string[],
  scripts: string[],
  unlock: boolean,
  config: Config,
): string[] {
  const checkout = checkoutFor(dojo, config);
  if (checkout.full) return [];

  const included = new Set(checkout.shared);
  for (const key of keys) {
    if (!checkout.include(key, included, true)) return [];
  }
  for (const script of scripts) {
    if (!checkout.include(script, included)) return [];
  }

  const patterns = new Set(manifests.map((name) => "/" + name));
  patterns.add(".gitattributes");
  patterns.add("/" + configPath);

  if (unlock) {
    patterns.add("/.git-crypt/");
    for (const path of checkout.unlockPaths) included.add(path);
  }

  for (const path of included) {
    const pattern = sparsePattern(path);
    if (!pattern) return [];
    patterns.add(pattern);
  }

  return [...patterns].sort();
}

export function dependencies(dojo: string, path: string, config?: Config): string[] {
  if (config) return [...checkoutFor(dojo, config).dependencies(path)];
  const root = resolve(dojo);
  return [...dependencyPaths(root, relativePath(root, path), new Set()).paths];
}
