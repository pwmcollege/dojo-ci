import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { flaky, identifier, reasons } from "../report/results.ts";
import type { Attempt, Result, Script, Task } from "../types.ts";

function fileLabel(value: string) {
  return encodeURIComponent(value).replaceAll(".", "%2E");
}

export function attemptLog(directory: string, task: Task, script: Script, previous: number) {
  let name = task.key.replace("/", "~");

  if (task.tests.length > 1) {
    name += `.${script.scope}.${fileLabel(script.name)}`;
    if (script.variant) name += `@${fileLabel(script.variant)}`;
  }

  const path = join(directory, "logs", name);

  for (const suffix of [".log", ".init.log"]) {
    const file = path + suffix;
    if (!existsSync(file)) continue;

    if (previous) {
      renameSync(file, `${path}.attempt-${previous}${suffix}`);
    } else {
      rmSync(file);
    }
  }

  return path + ".log";
}

function diagnostic(path?: string) {
  if (!path || !existsSync(path)) return "";

  try {
    return readFileSync(path, "utf8").trimEnd();
  } catch (error) {
    return "Cannot read attempt log: " + error;
  }
}

export function printFailure(
  label: string,
  attempt: number,
  detail: Attempt,
  log: string | undefined,
  retry: boolean,
) {
  const reason = detail.reason || "script";
  const startup = reason === "init" || reason === "init-timeout" || reason === "ready-timeout";

  if (startup || !retry) {
    const code = detail.exitCode === undefined ? "" : `, exit ${detail.exitCode}`;
    const message = `FAILED   ${label}  (${reasons[reason]}, attempt ${attempt}${code})`;
    const output = diagnostic(log);

    console.error(output ? `${message}\n${output}` : message);
  }

  if (retry) console.log(`RETRY    ${label}  (attempt ${attempt + 1})`);
}

export function record(result: Result, directory?: string) {
  if (directory) {
    const name = result.key.replace("/", "~");

    writeFileSync(join(directory, "status", name), result.verdict + "\n");
    writeFileSync(join(directory, "time", name), result.seconds + "\n");
  }

  for (const test of result.tests) {
    if (!flaky(test)) continue;

    const label = result.tests.length === 1 ? result.key : `${result.key}/${identifier(test)}`;
    console.log(`FLAKY    ${label}  (attempt ${test.attempts})`);
  }

  if (result.verdict === "solved" || result.verdict === "checked") {
    console.log(result.verdict.toUpperCase().padEnd(9) + result.key);
  }
}
