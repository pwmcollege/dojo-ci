import { createReadStream, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { pack, type Pack } from "tar-stream";

import { walkContent } from "../platform/content.ts";
import type { Task } from "../types.ts";

export type Archive = Buffer | Readable;

export function scriptArchive(name: string, contents: Buffer) {
  const archive = pack();
  archive.entry({ name, mode: 0o555 }, contents);
  archive.finalize();
  return buffer(archive);
}

function inventory(dojo: string, path: string, variant?: string, generated?: Map<string, string>) {
  return walkContent(dojo, path, variant, generated).map(({ path, source, directory }) => {
    const { size, mode } = statSync(source);
    return { name: `challenge/${path}`, source, directory, size, mode: mode & 0o777 };
  });
}

async function writeTree(archive: Pack, entries: ReturnType<typeof inventory>) {
  archive.entry({ name: "challenge", type: "directory", mode: 0o755 });

  for (const { name, source, directory, size, mode } of entries) {
    if (directory) {
      archive.entry({ name, type: "directory", mode });
    } else {
      await pipeline(createReadStream(source), archive.entry({ name, size, mode }));
    }
  }

  archive.finalize();
}

function treeArchive(entries: ReturnType<typeof inventory>) {
  const archive = pack();
  void writeTree(archive, entries).catch((error) => archive.destroy(error));
  return archive;
}

export class Archives {
  private limit: number;
  private bytes = 0;
  private building = 0;
  private cached = new Map<string, Buffer>();
  private pending = new Map<string, Promise<Buffer>>();

  constructor(limit = 128 * 1024 * 1024) {
    this.limit = limit;
  }

  async get(dojo: string, task: Task, variant?: string): Promise<Archive | null> {
    const path = task.contentPath;
    if (path === null || (path === undefined && !existsSync(join(dojo, task.key)))) return null;

    const key = `${dojo}\0${path ?? task.key}\0${variant ?? ""}`;
    const previous = this.cached.get(key);

    if (previous) {
      this.cached.delete(key);
      this.cached.set(key, previous);
      return previous;
    }

    const pending = this.pending.get(key);
    if (pending) return pending;

    const entries = inventory(dojo, path ?? task.key, variant, task.generated);
    const blocks = entries.reduce(
      (total, entry) => total + 1 + (entry.directory ? 0 : Math.ceil(entry.size / 512)),
      3,
    );
    const size = blocks * 512;
    const stream = treeArchive(entries);

    if (size + this.building > this.limit) {
      return Readable.from(stream, { objectMode: false });
    }

    this.building += size;

    const built = buffer(stream);
    this.pending.set(key, built);

    try {
      const payload = await built;
      if (this.pending.get(key) === built && payload.length <= this.limit) {
        this.remember(key, payload);
      }
      return payload;
    } finally {
      this.building -= size;
      if (this.pending.get(key) === built) this.pending.delete(key);
    }
  }

  private remember(key: string, payload: Buffer) {
    for (const [oldest, value] of this.cached) {
      if (this.bytes + payload.length <= this.limit) break;
      this.cached.delete(oldest);
      this.bytes -= value.length;
    }

    this.cached.set(key, payload);
    this.bytes += payload.length;
  }

  discard(dojo: string, key: string) {
    const prefix = `${dojo}\0${key}\0`;
    for (const [path, value] of this.cached) {
      if (path.startsWith(prefix)) {
        this.cached.delete(path);
        this.bytes -= value.length;
      }
    }
    for (const path of this.pending.keys()) {
      if (path.startsWith(prefix)) this.pending.delete(path);
    }
  }

  clear() {
    this.cached.clear();
    this.pending.clear();
    this.bytes = 0;
  }
}
