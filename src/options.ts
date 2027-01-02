import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { parseConfig } from "./selection/config.ts";
import type { Config } from "./types.ts";

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const list = { type: "string", multiple: true } as const;

const switches = {
  help: { ...flag, short: "h" },
  results: text,
  platform: text,
  "tests-dir": list,
  since: text,
  only: list,
  "require-solve": flag,
  explain: flag,
  history: text,

  validate: flag,
  package: flag,
  "plan-only": flag,
  batch: text,
  isolate: list,
  objective: text,
  "max-parallel": text,
  "target-jobs": text,
  "challenges-per-job": text,
  "timeout-minutes": text,

  engine: text,
  attempts: text,
  workers: text,
  "init-timeout": text,
  "test-timeout": text,
  "solve-timeout": text,
  "pull-policy": text,
  "disk-cleanup": text,
  "disk-reserve-gib": text,
  "summary-mode": text,

  "expect-unlock": flag,
  "missing-key": flag,
  workflow: flag,
} as const;

export const help = `Usage: test.sh DOJO [options]

  --validate                    Check settings, definitions and test references
  --package                     Build a local publication and exit
  --platform PATH               Prepared pwncollege/pwncollege checkout
  --plan-only                   Write the matrix without executing scripts
  --batch PLAN ID               Run an assigned batch
  --only MODULE/CHALLENGE       Select a challenge (repeatable)
  --since REF                   Select changes since a Git ref
  --tests-dir PATH              Override a test directory (repeatable)
  --require-solve               Require private solve coverage
  --results PATH                Write local results
  --history FILE                Read measurements from a previous run
  --explain                     Print scheduling costs

Scheduling
  --objective balanced|speed|economy     --isolate MODULE/CHALLENGE
  --max-parallel N                      --workers N
  --target-jobs N                       --challenges-per-job N
  --timeout-minutes N                   --summary-mode auto|compact|full

Execution
  --engine auto|docker|cli|firecracker  --attempts N
  --init-timeout SECONDS                --test-timeout SECONDS
  --solve-timeout SECONDS               --pull-policy missing|always
  --disk-cleanup auto|always|never      --disk-reserve-gib N`;

function keys(entries: string[] = []) {
  return [...new Set(entries.flatMap((entry) => entry.split(/\s+/)).filter(Boolean))];
}

export function options(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values, positionals } = parseArgs({ args, options: switches, allowPositionals: true });

  const modes = [values.validate, values.package, values["plan-only"], values.batch];
  if (modes.filter(Boolean).length > 1) throw new Error("Conflicting execution modes");

  if (positionals.length !== (values.batch ? 2 : 1)) throw new Error(help);
  const [directory, batch] = positionals;

  const dojo = resolve(directory);
  const workflow = values.workflow ?? false;
  const input = workflow ? env : {};
  const platform = values.platform ?? env.DOJO_CI_PLATFORM;
  const only = keys(values.only ?? [input.ONLY ?? ""]);
  const since = values.since ?? input.SINCE;
  const expectUnlock = values["expect-unlock"] || input.HAS_KEY === "true";

  if ((values.package || (workflow && !values.batch)) && !platform) {
    throw new Error("A prepared upstream checkout is required. Specify --platform PATH.");
  }

  return {
    dojo,
    batch,
    planFile: values.batch,
    platform: platform && resolve(platform),
    directory: resolve(values.results ?? resolve(dojo, "..", "dojo-ci-results")),
    only,
    since,
    isolate: keys(values.isolate),
    history: values.history,
    workflow,
    automaticPush: workflow && input.GITHUB_EVENT_NAME === "push" && !input.BASE_REF,
    expectUnlock,
    missingKey:
      values["missing-key"] || (workflow && !expectUnlock && input.ALLOW_LOCKED !== "true"),
    explain: values.explain ?? false,
    planning: values["plan-only"] ?? false,
    validate: values.validate ?? false,
    packageOnly: values.package ?? false,
    values,
  };
}

export type Options = ReturnType<typeof options>;

function numeric(value: string | undefined, fallback: number | null | "auto") {
  if (value === undefined) return fallback;
  if (!value.trim()) throw new Error("Expected a number");
  return Number(value);
}

export function overrides(config: Config, { values }: Options): Config {
  const { runtime, scheduler, images, storage } = config;

  return parseConfig({
    ...config,
    "tests-dir": values["tests-dir"] ?? config["tests-dir"],
    runtime: {
      ...runtime,
      engine: values.engine ?? runtime.engine,
      attempts: numeric(values.attempts, runtime.attempts),
      "init-timeout": numeric(values["init-timeout"], runtime["init-timeout"]),
      "test-timeout": numeric(values["test-timeout"], runtime["test-timeout"]),
      "solve-timeout": numeric(values["solve-timeout"], runtime["solve-timeout"]),
      "timeout-minutes": numeric(values["timeout-minutes"], runtime["timeout-minutes"]),
      "require-solve": values["require-solve"] ?? runtime["require-solve"],
    },
    scheduler: {
      ...scheduler,
      objective: values.objective ?? scheduler.objective,
      workers: numeric(values.workers, scheduler.workers),
      "max-parallel": numeric(values["max-parallel"], scheduler["max-parallel"]),
      "target-jobs": numeric(values["target-jobs"], scheduler["target-jobs"]),
      "challenges-per-job": numeric(values["challenges-per-job"], scheduler["challenges-per-job"]),
    },
    storage: {
      "disk-cleanup": values["disk-cleanup"] ?? storage["disk-cleanup"],
      "disk-reserve-gib": numeric(values["disk-reserve-gib"], storage["disk-reserve-gib"]),
    },
    images: { ...images, "pull-policy": values["pull-policy"] ?? images["pull-policy"] },
    summary: { mode: values["summary-mode"] ?? config.summary.mode },
  });
}
