import { readFile, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import { workspaceMarker } from "../platform/workspace.ts";
import type { Attempt, Script, Task } from "../types.ts";
import { connectDocker } from "./api.ts";
import { Archives, scriptArchive } from "./archive.ts";
import { initialize, killGraceSeconds, runScript } from "./guest.ts";
import { profileFailure } from "./profile.ts";
import { cli, containerOptions, type CommandResult, type Transport } from "./transport.ts";

export { checkRuntime } from "./preflight.ts";

export interface Engine {
  name: Transport["name"] | "firecracker";
  run(dojo: string, task: Task, script: Script, log: string): Promise<Attempt>;
  discard(dojo: string, key: string): void;
  close(): Promise<void>;
}

function elapsed(started: number) {
  return Math.round((performance.now() - started) * 1000) / 1e6;
}

function timings(stderr: Buffer, attempt: Attempt) {
  const diagnostics: string[] = [];
  for (const line of stderr.toString().trim().split("\n")) {
    const [phase, value] = line.split(" ");
    if (phase === "init" || phase === "ready" || phase === "script") {
      const seconds = Number(value?.replace(",", "."));
      if (Number.isFinite(seconds) && seconds >= 0) {
        attempt[phase] = seconds;
        continue;
      }
    }
    if (line) diagnostics.push(line);
  }
  return diagnostics.join("\n");
}

function timedOut(code: number, limit: number, seconds?: number | null) {
  if (!limit) return false;
  if (code === 124) return true;
  return code === 137 && seconds != null && seconds >= limit + killGraceSeconds;
}

function verdict(
  task: Task,
  test: Script,
  marker: string,
  result: CommandResult,
  attempt: Attempt,
) {
  const diagnostics = timings(result.stderr, attempt);
  const output = result.stdout.toString().replaceAll("\0", "");
  const label = test.solve ? "solve" : `${test.scope} test`;
  attempt.exitCode = result.code;

  if (!test.solve && output.replace(/\s/g, "").includes(marker)) {
    attempt.reason = "script";
    attempt.retryable = false;
    return `LEAK     ${task.key}  (flag in ${label} output)`;
  }

  const expired = timedOut(result.code, test.timeout, attempt.script);
  if (!expired && (test.solve ? output.includes(marker) : result.code === 0)) {
    attempt.verdict = test.solve ? "solved" : "checked";
    attempt.reason = "";
    return `${attempt.verdict.toUpperCase().padEnd(9)}${task.key}`;
  }

  attempt.reason = expired ? "timeout" : "script";
  return [
    `FAILED   ${task.key}  (${label} exit ${result.code})`,
    diagnostics,
    `${test.solve ? "Solve" : "Test"} output (last 40 lines)`,
    output.replaceAll(marker, "[marker]").trimEnd().split("\n").slice(-40).join("\n"),
  ]
    .filter(Boolean)
    .join("\n");
}

async function runAttempt(
  transport: Transport,
  archives: Archives,
  dojo: string,
  task: Task,
  test: Script,
  log: string,
  attempt: Attempt,
  logs: string[],
) {
  const name = test.solve ? "solve" : "test";
  const contents = await readFile(test.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

  if (contents?.toString("utf8", 0, 2) !== "#!") {
    const issue = contents ? "missing shebang" : "missing file";
    logs.push(`NO${name.toUpperCase()}  ${task.key}  (${issue}: ${test.path})`);
    attempt.reason = "script";
    attempt.exitCode = 1;
    return;
  }

  const marker = workspaceMarker();
  const id = await transport.create(containerOptions(task, test));

  function mismatched(result: CommandResult) {
    const failure = profileFailure(result);

    if (!failure) return false;

    attempt.exitCode = result.code;
    attempt.retryable = false;

    logs.push(`BOOTFAIL ${task.key}  (${failure})`);

    return true;
  }

  try {
    const content = await archives.get(dojo, task, test.variant);

    if (content) await transport.upload(id, "/", content);

    await transport.start(id);

    const command = initialize(task, test, content !== null);
    const init = await transport.execute(id, command, "0", marker + "\n");

    if (mismatched(init)) return;

    const diagnostics = timings(init.stderr, attempt);
    const output = [init.stdout.toString(), diagnostics].filter(Boolean).join("\n");

    await writeFile(log.replace(/\.log$/, ".init.log"), output);

    if (init.code) {
      attempt.exitCode = init.code;
      attempt.reason = "init";

      if (init.code === 124 && attempt.ready != null) attempt.reason = "ready-timeout";
      else if (timedOut(init.code, test.initTimeout, attempt.init)) attempt.reason = "init-timeout";

      logs.push(`FAILED   ${task.key}  (${attempt.reason} exit ${init.code})`, output);
      return;
    }

    await transport.upload(id, "/tmp", await scriptArchive(name, contents));

    const result = await transport.execute(id, runScript(test), "1000");

    if (mismatched(result)) return;

    logs.push(verdict(task, test, marker, result, attempt));
  } finally {
    const started = performance.now();

    try {
      await transport.remove(id);
    } catch (error) {
      logs.push(`Cleanup failed for ${task.key}: ${error}`);
    }

    attempt.cleanup = elapsed(started);
  }
}

export function createEngine(transport: Transport, cache: boolean): Engine {
  const archives = cache ? new Archives() : new Archives(0);

  return {
    name: transport.name,

    async run(dojo, task, script, log) {
      const started = performance.now();
      const detail: Attempt = {
        verdict: "failed",
        reason: "infrastructure",
        init: null,
        ready: null,
        script: null,
        cleanup: null,
      };
      const logs: string[] = [];

      try {
        await runAttempt(transport, archives, dojo, task, script, log, detail, logs);
      } catch (error) {
        logs.push(`BOOTFAIL ${task.key}  (${error})`);
        detail.exitCode = 125;
      }

      await writeFile(log, logs.join("\n").trimEnd() + "\n");
      const seconds =
        (detail.init ?? 0) + (detail.ready ?? 0) + (detail.script ?? 0) + (detail.cleanup ?? 0);
      detail.setup = Math.max(0, Math.round((elapsed(started) - seconds) * 1e6) / 1e6);

      return detail;
    },

    discard(dojo, key) {
      archives.discard(dojo, key);
    },

    async close() {
      archives.clear();
      transport.close();
    },
  };
}

export async function openEngine(mode: "auto" | "docker" | "cli", cache = true) {
  if (mode !== "cli") {
    try {
      return createEngine(await connectDocker(), cache);
    } catch (error) {
      if (mode === "docker") throw new Error(`Docker engine unavailable: ${error}`);
    }
  }

  return createEngine(cli, cache);
}
