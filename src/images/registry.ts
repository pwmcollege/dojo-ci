import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { ImageInfo } from "../types.ts";

const run = promisify(execFile);

export const platform = "linux/amd64";

export async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run("docker", args, { maxBuffer: 8 * 1024 ** 2 });
  return stdout.trim();
}

export function byDigest(image: string, digest: string): string {
  const [name] = image.split("@");
  const tag = name.lastIndexOf(":");
  const repository = tag > name.lastIndexOf("/") ? name.slice(0, tag) : name;
  return `${repository}@${digest}`;
}

export function runtimeReference(image: string, info?: ImageInfo): string {
  const digest = info?.digest ?? info?.index_digest ?? image.split("@")[1];
  return digest ? byDigest(image, digest) : image;
}

interface Descriptor {
  platform?: { os?: string; architecture?: string };
  digest?: string;
}

interface Layers {
  config: { size: number };
  layers: { digest: string; size: number }[];
}

interface Manifest extends Descriptor, Partial<Layers> {
  Descriptor?: Descriptor;
  OCIManifest?: Layers;
  SchemaV2Manifest?: Layers;
  manifests?: Manifest[];
}

class UnsupportedPlatform extends Error {}

function selectPlatform(entries: Manifest[]): Manifest {
  let known = false;
  let incomplete = false;

  for (const entry of entries) {
    const { os, architecture } = (entry.Descriptor ?? entry).platform ?? {};
    const name = `${os}/${architecture}`;

    if (name === platform) return entry;

    if (!os || !architecture) incomplete = true;
    else if (name !== "unknown/unknown") known = true;
  }

  if (known && !incomplete) throw new UnsupportedPlatform(`No ${platform} manifest`);
  throw new Error("Platform metadata unavailable");
}

export function transferSize(data: Partial<Layers>): number {
  if (!data.config || !Array.isArray(data.layers)) throw new Error("Missing layer metadata");

  const sizes = new Map<string, number>();

  for (const layer of data.layers) {
    if (
      typeof layer.digest !== "string" ||
      !layer.digest ||
      !Number.isSafeInteger(layer.size) ||
      layer.size < 0
    ) {
      throw new Error("Invalid registry layer");
    }

    if (sizes.has(layer.digest) && sizes.get(layer.digest) !== layer.size) {
      throw new Error("Inconsistent registry layer sizes");
    }
    sizes.set(layer.digest, layer.size);
  }

  let bytes = data.config.size;
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid registry config size");

  for (const size of sizes.values()) bytes += size;

  return bytes;
}

function registryIssue(image: string, error: unknown): ImageInfo {
  if (error instanceof UnsupportedPlatform) {
    return { status: "unsupported", error: `${image}: ${error.message}` };
  }

  const { stderr, code } = (error ?? {}) as { stderr?: string; code?: number };
  const message = stderr ?? "";

  if (/denied|unauthorized|forbidden/i.test(message)) {
    return { warning: `Registry access unavailable for ${image}` };
  }

  if (/429|too many requests|rate limit/i.test(message)) {
    return { warning: `Registry rate limit for ${image}` };
  }

  if (/no such manifest|manifest[ _]unknown/i.test(message)) {
    return { status: "missing", error: `Image manifest missing: ${image}` };
  }

  if (typeof code === "number") {
    return { warning: `Registry lookup failed for ${image} (exit ${code})` };
  }

  return { warning: `Registry metadata unavailable for ${image} (${String(error)})` };
}

function manifestReader(command: typeof docker) {
  const cache = new Map<string, Promise<Manifest>>();

  return (ref: string) => {
    const pending = cache.get(ref);
    if (pending) return pending;

    const request = command("manifest", "inspect", "--verbose", ref).then((output) => {
      const data: Manifest | Manifest[] = JSON.parse(output);
      return Array.isArray(data) ? selectPlatform(data) : data;
    });

    cache.set(ref, request);
    return request;
  };
}

async function inspectRegistry(
  image: string,
  command: typeof docker,
  read: ReturnType<typeof manifestReader>,
): Promise<ImageInfo> {
  const info: ImageInfo = {
    status: "unknown",
    platform,
    index_digest: image.split("@")[1] ?? null,
    digest: null,
    estimate_bytes: null,
    warning: null,
    error: null,
  };

  const ref = runtimeReference(image);

  try {
    let index: Manifest;
    try {
      const raw = await command(
        "buildx",
        "imagetools",
        "inspect",
        "--format",
        "{{json .Manifest}}",
        ref,
      );
      index = JSON.parse(raw);
    } catch {
      index = await read(ref);
    }

    info.index_digest ??= index.digest ?? null;
    let leaf: Manifest;

    if (index.manifests) {
      const selected = selectPlatform(index.manifests);
      if (!selected.digest) throw new Error("Missing platform digest");

      info.digest = selected.digest;
      leaf = await read(byDigest(ref, selected.digest));
    } else if (index.Descriptor || index.layers) {
      leaf = index;
    } else {
      leaf = await read(runtimeReference(image, info));
    }

    const descriptor = leaf.Descriptor ?? leaf;
    if (descriptor.platform) selectPlatform([descriptor]);

    info.digest = descriptor.digest ?? info.digest ?? info.index_digest;
    info.index_digest ??= info.digest;
    info.estimate_bytes = transferSize(leaf.OCIManifest ?? leaf.SchemaV2Manifest ?? leaf);
    info.status = "available";
  } catch (error) {
    Object.assign(info, registryIssue(image, error));
  }

  return info;
}

export async function inspectImages(
  refs: string[],
  command = docker,
): Promise<Record<string, ImageInfo>> {
  const images = [...new Set(refs)].sort();
  const canonical = [...new Set(images.map((image) => runtimeReference(image)))];
  const remaining = canonical.values();
  const resolved = new Map<string, ImageInfo>();
  const read = manifestReader(command);

  async function inspect() {
    for (const image of remaining) {
      resolved.set(image, await inspectRegistry(image, command, read));
    }
  }

  await Promise.all(Array.from({ length: Math.min(8, canonical.length) }, inspect));

  return Object.fromEntries(
    images.map((image) => [image, { ...resolved.get(runtimeReference(image)) }]),
  );
}
