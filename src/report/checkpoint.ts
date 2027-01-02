import { closeSync, ftruncateSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs";
import type { BatchMetrics, Result } from "../types.ts";

export class Checkpoint {
  private readonly path: string;
  private readonly identity: { generation: string; batch: string; started: number };

  private count = 0;
  private offset = 0;

  constructor(path: string, generation: string, batch: string, started: number) {
    this.path = path;
    this.identity = { generation, batch, started };
  }

  write(results: Result[], issues: string[], metadata: BatchMetrics, complete = false) {
    const progress = { finished: Date.now() / 1000, issues, metadata };

    if (complete) {
      const data = { ...this.identity, ...progress, complete, results };
      const temporary = this.path + ".tmp";

      writeFileSync(temporary, JSON.stringify(data) + "\n");
      renameSync(temporary, this.path);
      return;
    }

    const fd = openSync(this.path, this.offset ? "r+" : "w");

    try {
      if (this.offset) {
        ftruncateSync(fd, this.offset);
      } else {
        const header = { complete, ...this.identity, image: metadata.image };
        this.append(fd, JSON.stringify(header).slice(0, -1) + ',"results":[\n');
      }

      for (; this.count < results.length; this.count++) {
        const prefix = this.count ? "," : "";
        this.append(fd, prefix + JSON.stringify(results[this.count]) + "\n");
      }

      const footer = "]," + JSON.stringify(progress).slice(1) + "\n";
      writeAt(fd, footer, this.offset);
    } finally {
      closeSync(fd);
    }
  }

  private append(fd: number, text: string) {
    this.offset += writeAt(fd, text, this.offset);
  }
}

function writeAt(fd: number, text: string, offset: number) {
  const bytes = Buffer.from(text);
  let position = 0;

  while (position < bytes.length) {
    position += writeSync(fd, bytes, position, bytes.length - position, offset + position);
  }

  return bytes.length;
}
