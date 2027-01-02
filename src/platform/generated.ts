import {
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import { parseCaseId } from "../cases.ts";
import type { MatrixPlan } from "../types.ts";
import { sourceEntries } from "./content.ts";

export function generatedFiles(
  dojo: string,
  source: string,
  paths: string[],
  declarations: string[],
) {
  const missing = new Map<string, number>();

  for (const [index, path] of declarations.entries()) {
    if (existsSync(join(dojo, path))) continue;
    const actual = realpathSync.native(join(source, path));
    if (!missing.has(actual)) missing.set(actual, index);
  }

  if (!missing.size) return;

  const generated: Record<string, number> = {};
  for (const key of paths) {
    for (const entry of sourceEntries(source, key)) {
      const index = missing.get(entry.source);
      if (index !== undefined) generated[key + "/" + entry.path] = index;
    }
  }

  return Object.keys(generated).length ? generated : undefined;
}

function assignedVariants(plan: MatrixPlan, batch: string) {
  const assignment = plan.details[batch];
  const selected = new Map<string, Set<string>>();

  for (const [key, ids] of Object.entries(assignment.tests)) {
    const owner = assignment.content?.[key];
    if (!owner) continue;

    const variants = selected.get(owner) ?? new Set<string>();
    for (const id of ids) {
      const { variant } = parseCaseId(id, plan.variants?.[key]);
      if (variant) variants.add(variant);
    }
    selected.set(owner, variants);
  }

  return selected;
}

type Declaration = { type: "text"; content: string } | { type: "download"; url: string };

async function materialize(file: Declaration, path: string) {
  if (file?.type === "text" && typeof file.content === "string") return Buffer.from(file.content);
  if (file?.type === "download") {
    const response = await fetch(file.url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok || !response.body) {
      throw new Error(`Cannot download ${path} (HTTP ${response.status})`);
    }
    return response.bytes();
  }

  throw new Error("Missing file declaration for " + path);
}

export type StagedFiles = Map<string, Map<string, string>>;

function assignedFiles(plan: MatrixPlan, batch: string) {
  const generated = plan.build?.generated;
  if (!generated) return [];

  const selected = assignedVariants(plan, batch);
  const pending = [];

  for (const [path, index] of Object.entries(generated)) {
    const [module, challenge, ...parts] = path.split("/");
    const owner = module + "/" + challenge;
    const variants = selected.get(owner);
    if (!variants) continue;

    const isVariant = parts.length > 1 && parts[0].startsWith("_");
    if (isVariant && !variants.has(parts[0])) continue;

    pending.push({ owner, path: parts.join("/"), index });
  }

  return pending;
}

export async function stageFiles(dojo: string, plan: MatrixPlan, batch: string) {
  const pending = assignedFiles(plan, batch);
  if (!pending.length) return;

  const declarations = parse(readFileSync(join(dojo, "dojo.yml"), "utf8")).files;
  const directory = mkdtempDisposableSync(join(tmpdir(), "dojo-ci-files-"));
  const files: StagedFiles = new Map();
  const written = new Set<number>();

  try {
    for (const { owner, path, index } of pending) {
      const source = join(directory.path, String(index));
      if (!written.has(index)) {
        const bytes = await materialize(declarations?.[index], owner + "/" + path);
        writeFileSync(source, bytes);
        written.add(index);
      }

      const tree = files.get(owner) ?? new Map();
      tree.set(path, source);
      files.set(owner, tree);
    }

    return { files, [Symbol.dispose]: () => directory.remove() };
  } catch (error) {
    directory.remove();
    throw error;
  }
}
