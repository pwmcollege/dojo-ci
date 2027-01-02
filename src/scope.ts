import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { caseId } from "./cases.ts";
import { buildPublication, loadPlacements } from "./platform/index.ts";
import { inPythonCache } from "./platform/source.ts";
import {
  affected,
  dependencies,
  discoverTests,
  isolated,
  selectedVariants,
  validateReferences,
} from "./selection/index.ts";

import type { Options } from "./options.ts";
import type { BuildInfo, Config, History, ImageInfo, Placement, Script } from "./types.ts";

export interface Entry extends Placement {
  tests: Script[];
}

export async function inventory(args: Options, config: Config) {
  let placements: Placement[];
  let build: BuildInfo | undefined;

  if (args.platform) {
    ({ build, placements } = await buildPublication(args.dojo, args.platform));

    console.log(
      `Package  Paths ${build.paths}  Images ${build.images}  Compressed bytes ${build.compressed}`,
    );
    if (build.imports.length) console.log("Unresolved imports  " + build.imports.join(", "));
  } else {
    placements = loadPlacements(args.dojo, args.only);
  }

  const keys = placements.map(({ key }) => key);
  const scripts: Record<string, string[]> = {};
  const requested = new Set(args.only);

  const entries = placements.map((placement) => {
    const { key } = placement;
    if (requested.size && !requested.has(key)) return { ...placement, tests: [] };

    const tests = discoverTests(args.dojo, key, config, placement.contentPath);
    scripts[key] = tests.map(({ name }) => name);
    const variants = selectedVariants(config, key, placement.variants, placement.workspace?.owner);
    return { ...placement, tests, variants };
  });

  validateReferences(config, keys, scripts);
  const known = new Set(keys);
  for (const key of [...args.only, ...args.isolate]) {
    if (!known.has(key)) throw new Error("Unknown challenge: " + key);
  }

  return { entries, build };
}

export function cases(tests: Script[], variants: string[]) {
  if (!variants.length) return tests;

  return variants.flatMap((variant) =>
    tests.map((test) => ({ ...test, variant, id: caseId(test.scope, test.name, variant) })),
  );
}

export function fingerprint(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("base64url");
}

export function snapshot(
  args: Options,
  config: Config,
  entries: Entry[],
  images: Record<string, ImageInfo>,
  build?: BuildInfo,
) {
  const profile = fingerprint([
    "v2.0",
    process.env.DOJO_CI_REVISION,
    build?.revision,
    config.runtime.engine,
    config.runtime["require-solve"],
    config.runtime["timeout-minutes"],
    config["tests-dir"],
    config.checkout.include,
  ]);

  const fingerprints: Record<string, string> = {};

  for (const entry of entries) {
    const { key, variants, tests, image, interfaces } = entry;

    for (const { path, ...test } of tests) {
      fingerprints[key + "/" + test.id] = fingerprint([relative(args.dojo, path), test]);
    }

    const shared = [
      entry.workspace,
      entry.contentPath,
      entry.imported,
      entry.privileged,
      isolated(config, key),
      images[image]?.digest ?? image,
      interfaces.map(({ service, port }) => service ?? port),
      tests.length > 0,
      config.runtime["require-solve"] && tests.some((test) => test.solve),
    ];

    if (!variants.length) {
      fingerprints[key] = fingerprint([...shared, entry.digests[""]]);
      continue;
    }

    for (const variant of variants) {
      fingerprints[key + "/" + variant] = fingerprint([...shared, entry.digests[variant]]);
    }
  }

  return { fingerprints, profile };
}

function changes(args: Options) {
  const paths = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", "--relative", args.since!, "--", "."],
    { cwd: args.dojo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\0")
    .filter((path) => path && !inPythonCache(path));

  writeFileSync(join(args.directory, "changed.txt"), paths.map((path) => path + "\n").join(""));
  return paths;
}

export function select(
  args: Options,
  config: Config,
  entries: Entry[],
  current: ReturnType<typeof snapshot>,
  previous: History,
): Entry[] {
  if (args.only.length) {
    const ids = new Set(args.only);
    return entries.filter(({ key }) => ids.has(key));
  }
  if (!args.since) return entries;

  const changed = changes(args);
  const before = previous.fingerprints;

  if (!before || previous.profile !== current.profile) {
    if (args.automaticPush || previous.profile !== undefined) {
      console.log("Full suite  No comparable runtime inventory");
      return entries;
    }

    const keys = entries.map(({ key }) => key);
    const hits = new Set(affected(args.dojo, keys, changed, config, args.since));
    return entries.filter(
      ({ key, contentPath }) => hits.has(key) || (contentPath && hits.has(contentPath)),
    );
  }

  const included = config.checkout.include.flatMap((path) => dependencies(args.dojo, path, config));
  if (
    changed.some((path) => included.some((root) => path === root || path.startsWith(root + "/")))
  ) {
    return entries;
  }

  const removedVariants = new Set<string>();

  for (const id of Object.keys(before)) {
    if (id in current.fingerprints) continue;

    const [module, challenge, variant, script] = id.split("/");
    if (variant && !script) removedVariants.add(module + "/" + challenge);
  }

  function differs(id: string) {
    return current.fingerprints[id] !== before![id];
  }

  const selected: Entry[] = [];

  for (const entry of entries) {
    const { key, tests, variants } = entry;
    const scriptChanged = tests.some((test) => differs(key + "/" + test.id));

    if (scriptChanged || removedVariants.has(key) || (!variants.length && differs(key))) {
      selected.push(entry);
      continue;
    }

    const changedVariants = variants.filter((name) => differs(key + "/" + name));
    if (changedVariants.length) selected.push({ ...entry, variants: changedVariants });
  }

  return selected;
}
