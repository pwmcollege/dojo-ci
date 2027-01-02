import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

import { readPayload } from "../github/payload.ts";

interface Batch {
  id: string;
  generation: string;
  keys: string[];
}

function previousOutput(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;

  try {
    const data = JSON.parse(readPayload(path).toString("utf8"));
    if (typeof data?.generation === "string" && data.generation) return data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

const logName =
  /^([^.]+)(?:\.(?:public|private)\.(?:test|solve)(?:_[^.@]*)?(?:@[^.]+)?)?(?:\.attempt-\d+)?(?:\.init)?\.log$/;

export function clearResults(directory: string, history?: string, batch?: Batch) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;

  const keep = history && resolve(history);
  const keys = new Set(batch?.keys);

  if (!batch) {
    const plan = previousOutput(join(directory, "plan.json"));
    if (plan?.batches && plan.scripts && Array.isArray(plan.selected)) {
      for (const key of plan.selected) {
        if (typeof key === "string") keys.add(key);
      }
    }
  }

  for (const file of readdirSync(directory, { withFileTypes: true })) {
    const id = /^results-(\d+)\.json(?:\.tmp)?$/.exec(file.name)?.[1];
    if (!id || !file.isFile()) continue;

    const path = resolve(directory, file.name);
    if (path === keep) continue;

    const report = previousOutput(path);
    if (report?.batch !== id) continue;
    if (batch && batch.id !== id && report.generation === batch.generation) continue;

    if (Array.isArray(report.results)) {
      for (const row of report.results) {
        if (typeof row?.key === "string") keys.add(row.key);
      }
    } else if (!report.setup_error) {
      continue;
    }

    unlinkSync(path);
  }

  if (!keys.size) return;

  const names = new Set(Array.from(keys, (key) => key.replace("/", "~")));

  for (const folder of ["logs", "status", "time"]) {
    const path = resolve(directory, folder);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;

    for (const file of readdirSync(path, { withFileTypes: true })) {
      if (!file.isFile()) continue;

      const name = folder === "logs" ? logName.exec(file.name)?.[1] : file.name;
      const output = join(path, file.name);
      if (name && names.has(name) && output !== keep) unlinkSync(output);
    }
  }
}
