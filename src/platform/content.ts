import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import { includeSource } from "./source.ts";

export interface ContentEntry {
  path: string;
  source: string;
  directory: boolean;
}

interface Entry {
  source: string;
  children?: Tree;
}

type Tree = Map<string, Entry>;

function directory(root: string, source: string, parents: Set<string>, variant?: string): Tree {
  if (parents.has(source) || parents.size >= 32) {
    throw new Error(`Source link cycle or excessive directory depth: ${source}`);
  }

  parents.add(source);
  const tree: Tree = new Map();

  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const name = entry.name;
    let child = join(source, name);

    if (!includeSource(child, name)) continue;

    let info: Pick<typeof entry, "isFile" | "isDirectory"> = entry;

    if (entry.isSymbolicLink()) {
      child = realpathSync.native(child);
      if (!child.startsWith(root + sep)) {
        throw new Error(`Source link leaves the repository: ${join(source, name)}`);
      }

      info = statSync(child);
    }

    if (info.isDirectory()) {
      if (variant && name.startsWith("_") && name !== variant) continue;

      tree.set(name, { source: child, children: directory(root, child, parents) });
    } else if (info.isFile()) {
      tree.set(name, { source: child });
    } else {
      throw new Error(`Unsupported source file: ${child}`);
    }
  }

  parents.delete(source);
  return tree;
}

function checkoutTree(dojo: string, path: string, variant?: string) {
  const root = realpathSync.native(dojo);
  const source = realpathSync.native(join(dojo, path));
  if (!source.startsWith(root + sep)) {
    throw new Error(`Source link leaves the repository: ${path}`);
  }

  return directory(root, source, new Set(), variant);
}

function addGeneratedFile(tree: Tree, path: string, source: string) {
  const parts = path.split("/");
  const filename = parts.pop()!;

  for (const part of parts) {
    if (!tree.has(part)) tree.set(part, { source: dirname(source), children: new Map() });
    const directory = tree.get(part)!.children;
    if (!directory) throw new Error("Expected a directory while staging " + path);
    tree = directory;
  }

  if (!tree.has(filename)) tree.set(filename, { source });
}

function contentLayers(
  dojo: string,
  path: string,
  variant?: string,
  generated?: Map<string, string>,
) {
  const absent = generated && !statSync(join(dojo, path), { throwIfNoEntry: false });
  const base: Tree = absent ? new Map() : checkoutTree(dojo, path, variant);
  if (generated) {
    for (const [path, source] of generated) addGeneratedFile(base, path, source);
  }

  const variants = new Map<string, Tree>();

  for (const [name, entry] of base) {
    if (name.startsWith("_") && entry.children) {
      variants.set(name, entry.children);
      base.delete(name);
    }
  }

  return { base, variants };
}

function entries(base: Tree, overlay?: Tree): ContentEntry[] {
  const result: ContentEntry[] = [];

  function visit(prefix: string, shared?: Tree, selected?: Tree) {
    const names = new Set(shared?.keys());
    if (selected) for (const name of selected.keys()) names.add(name);

    for (const name of [...names].sort()) {
      const common = shared?.get(name);
      const override = selected?.get(name);
      const entry = override ?? common!;
      const path = join(prefix, name);

      result.push({ path, source: entry.source, directory: !!entry.children });

      if (entry.children) visit(path, common?.children, override?.children);
    }
  }

  visit("", base, overlay);
  return result;
}

export function sourceEntries(dojo: string, path: string) {
  return entries(checkoutTree(dojo, path));
}

export function walkContent(
  dojo: string,
  contentPath: string,
  variant?: string,
  generated?: Map<string, string>,
): ContentEntry[] {
  const { base, variants } = contentLayers(dojo, contentPath, variant, generated);

  if (variant === undefined && !variants.size) return entries(base);

  if (!variant || !variants.has(variant)) {
    throw new Error(`${contentPath}: Unknown or missing variant ${variant ?? ""}`.trim());
  }

  return entries(base, variants.get(variant));
}

function fileHash(path: string, buffer: Buffer) {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");

  try {
    for (;;) {
      const count = readSync(fd, buffer);
      if (!count) return hash.digest("hex");

      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}

export function contentHasher() {
  const files = new Map<string, string>();
  const buffer = Buffer.allocUnsafe(128 * 1024);

  return (tree: ContentEntry[]) => {
    const hash = createHash("sha256");

    for (const { path, source, directory } of tree) {
      if (!directory && !files.has(source)) files.set(source, fileHash(source, buffer));

      hash.update(JSON.stringify([path, directory ? null : files.get(source)]));
      hash.update("\n");
    }

    return hash.digest("hex");
  };
}

export function treeDigest(dojo: string, contentPath: string, variant?: string): string {
  const digest = contentHasher();
  return digest(walkContent(dojo, contentPath, variant));
}

function hasFiles(tree: Tree): boolean {
  for (const entry of tree.values()) {
    if (!entry.children || hasFiles(entry.children)) return true;
  }

  return false;
}

export function indexContent(dojo: string, key: string, digest: ReturnType<typeof contentHasher>) {
  const path = join(dojo, key);
  const absent = { variants: [], digests: {} };

  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return absent;

  const { base, variants } = contentLayers(dojo, key);
  const names = [...variants.keys()].sort();
  if (!hasFiles(base) && !Array.from(variants.values()).some(hasFiles)) return absent;

  const digests: Record<string, string> = Object.create(null);

  for (const variant of names.length ? names : [""]) {
    digests[variant] = digest(entries(base, variants.get(variant)));
  }

  return { contentPath: key, variants: names, digests };
}
