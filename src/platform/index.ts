import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, cpSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { BuildInfo, Placement } from "../types.ts";
import { generatedFiles } from "./generated.ts";
import { inventory } from "./inventory.ts";
import { localDefinition, type Definition } from "./manifest.ts";
import { includeSource } from "./source.ts";

export { treeDigest } from "./content.ts";
export { loadPlacements } from "./inventory.ts";

export const PLATFORM_REVISION = "27b6c28ec226b7ddef9df02a70657144a469e8e8";

type Files = Map<string, Uint8Array>;

interface Publication {
  metadata: {
    files: Record<string, string>;
    content?: { paths: string[]; sha256: string };
  };
  image?: string;
  artifact?: string;
}

interface Publisher {
  buildDojoPublication(root: string, uuid: string, output: string): Promise<Publication>;
  runTool(command: string, args: string[]): Promise<void>;
  safeContentPath(path: string): string;
  loadContentSpec(files: Files): Definition;
  validateSpec(spec: Definition): Definition;
  dojoPageFiles(files: Files, spec: Definition): unknown;
}

async function loadPublisher(platform: string): Promise<Publisher> {
  const site = resolve(platform, "site");
  const load = (path: string) => import(pathToFileURL(join(site, path)).href);

  const requireSite = createRequire(join(site, "package.json"));
  const { register }: { register(): () => Promise<void> } = requireSite("tsx/esm/api");
  const unregister = register();
  try {
    const [builder, content, spec] = await Promise.all([
      load("scripts/dojo-artifact.ts"),
      load("src/domain/content.ts"),
      load("src/domain/dojo-spec.ts"),
    ]);

    return {
      buildDojoPublication: builder.buildDojoPublication,
      runTool: builder.runTool,
      safeContentPath: content.safeContentPath,
      loadContentSpec: content.loadContentSpec,
      dojoPageFiles: content.dojoPageFiles,
      validateSpec: spec.validateSpec,
    };
  } finally {
    await unregister();
  }
}

function revision(platform: string): string {
  if (existsSync(join(platform, ".git"))) {
    return execFileSync("git", ["-C", platform, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  }

  return process.env.DOJO_CI_PLATFORM_REVISION ?? PLATFORM_REVISION;
}

function checkPaths(paths: string[], placements: Placement[]) {
  if (paths.length > 65536) throw new Error("Challenge content exceeds 65,536 paths");

  const actual = new Set(paths);
  const expected = new Set(placements.flatMap((item) => item.contentPath ?? []));

  if (
    paths.length !== actual.size ||
    actual.size !== expected.size ||
    paths.some((path) => !expected.has(path))
  ) {
    throw new Error("Packed challenge paths differ from the dojo definition");
  }
}

export async function buildPublication(
  dojo: string,
  platform = process.env.DOJO_CI_PLATFORM,
): Promise<{ build: BuildInfo; placements: Placement[] }> {
  if (!platform) throw new Error("Missing pwncollege/pwncollege checkout");

  const publisher = await loadPublisher(platform);
  const work = mkdtempSync(join(tmpdir(), "dojo-ci-publication-"));
  const source = join(work, "source");
  const output = join(work, "output");
  const content = join(work, "content");

  try {
    cpSync(resolve(dojo), source, {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
      filter: (path) => includeSource(path),
    });

    let publication: Publication;
    try {
      publication = await publisher.buildDojoPublication(
        source,
        "11111111-1111-4111-8111-111111111111",
        output,
      );
    } catch (error) {
      if (error instanceof Error && /interface/i.test(error.message)) {
        localDefinition(source);
      }
      throw error;
    }

    const { metadata, image, artifact } = publication;
    const encoded = JSON.stringify(metadata);
    if (Buffer.byteLength(encoded) > 8 * 1024 ** 2) {
      throw new Error("Encoded website metadata exceeds 8 MiB");
    }

    const files = new Map(
      Object.entries(metadata.files).map(([path, data]) => [path, Buffer.from(data, "base64")]),
    );
    const spec = publisher.validateSpec(publisher.loadContentSpec(files));

    publisher.dojoPageFiles(files, spec);

    const paths = metadata.content?.paths ?? [];
    const declarations = (spec.files ?? []).map(({ path }) => publisher.safeContentPath(path));
    const generated = generatedFiles(dojo, source, paths, declarations);
    rmSync(source, { recursive: true, force: true });

    if (image)
      await publisher.runTool("fsck.erofs", [`--extract=${content}`, "--no-preserve", image]);

    const { placements, imports } = inventory(content, spec);
    checkPaths(paths, placements);

    const build: BuildInfo = {
      revision: revision(platform),
      metadata: createHash("sha256").update(encoded).digest("hex"),
      content: metadata.content?.sha256,
      bytes: image ? statSync(image).size : 0,
      compressed: artifact ? statSync(artifact).size : 0,
      paths: paths.length,
      generated,
      imports,
      images: new Set(placements.map((item) => item.image).filter(Boolean)).size,
    };

    return { build, placements };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
