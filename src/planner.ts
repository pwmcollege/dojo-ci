import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { planVersion, validatePlan } from "./plan-file.ts";
import { assignmentDigest, testNames } from "./assignments.ts";
import { fetchHistory, planOutputs } from "./github/index.ts";
import { inspectImages, workerCount } from "./images/index.ts";
import { applyMeasurements, readHistory } from "./report/history.ts";
import { allocate, budgetMinutes } from "./scheduler/index.ts";
import { cases, select, snapshot, type Entry } from "./scope.ts";
import { checkoutPatterns } from "./selection/index.ts";

import type { Options } from "./options.ts";
import type {
  BuildInfo,
  Config,
  History,
  ImageInfo,
  MatrixEntry,
  MatrixPlan,
  Task,
} from "./types.ts";

export async function previousHistory(args: Options, config: Config): Promise<History> {
  if (config.cache.history === "off") return {};
  const run = process.env.PREVIOUS_RUN;
  if (args.history || !args.workflow || !run) return readHistory(args.history);

  const path = join(args.directory, "previous.json");
  await fetchHistory(Number(run), path);
  return readHistory(path);
}

export async function probes(entries: Entry[], config: Config, packaged: boolean) {
  const mode = config.images.preflight;
  if (mode === "off" || (!packaged && mode === "auto")) return {};

  const refs = entries
    .filter((entry) => entry.tests.length && !entry.imported)
    .map(({ image }) => image);

  return inspectImages(refs);
}

function coverage(args: Options, entries: Entry[], plan: MatrixPlan) {
  const runnable: Task[] = [];
  const errors = new Set<string>();
  const missing: string[] = [];
  const aliases = new Map<string, string>();
  const keyUnavailable = args.missingKey || (args.workflow && !args.expectUnlock);

  for (const entry of entries) {
    const { key, privileged, contentPath, variants } = entry;
    const available = entry.tests.filter((test) => {
      if (!test.needsUnlock) return true;

      const lockedPublic = test.encrypted && test.scope === "public";
      if (!lockedPublic && !keyUnavailable && (args.expectUnlock || !test.encrypted)) return true;

      const name = key + "/" + test.id;
      if (lockedPublic) errors.add("Locked public test: " + name);
      else plan.locked.push(name);
      if (args.missingKey) errors.add("Missing GIT_CRYPT_KEY");
      return false;
    });

    if (!available.some((test) => test.solve)) missing.push(key);
    if (!available.length) {
      plan.untested.push(key);
      continue;
    }

    if (entry.imported) {
      plan.blocked[key] = entry.imported;
      errors.add(`Unresolved import: ${key} → ${entry.imported}`);
      continue;
    }

    const info = plan.images[entry.image];
    if (info?.error) {
      plan.blocked[key] = entry.image;
      errors.add(info.error);
      continue;
    }

    const digest = info?.digest ?? entry.image;
    const image = aliases.get(digest) ?? entry.image;
    aliases.set(digest, image);
    const tests = cases(available, variants);
    if (variants.length) (plan.variants ??= {})[key] = variants;
    runnable.push({
      key,
      image,
      privileged,
      tests,
      contentPath: contentPath ?? null,
      workspace: entry.workspace,
    });
  }

  if (missing.length && plan.config.runtime["require-solve"]) {
    errors.add("Missing private solves: " + missing.join(", "));
  }

  plan.locked.sort();
  plan.issues.push(...errors);
  plan.scripts = testNames(runnable);
  return runnable;
}

export function planJobs(
  args: Options,
  config: Config,
  entries: Entry[],
  history: History,
  images: Record<string, ImageInfo>,
  build?: BuildInfo,
) {
  const trackHistory = !args.only.length && config.cache.history !== "off";
  const current = trackHistory
    ? snapshot(args, config, entries, images, build)
    : { profile: "", fingerprints: {} };
  const selection = select(args, config, entries, current, history);
  const placements = new Map(selection.map((entry) => [entry.key, entry]));
  const workers = workerCount(config.scheduler.workers);
  const hosted = process.env.RUNNER_ENVIRONMENT !== "self-hosted";

  const plan: MatrixPlan = {
    version: planVersion,
    generation: randomUUID(),
    total: entries.length,
    config,
    selected: [...placements.keys()].sort(),
    untested: [],
    blocked: {},
    locked: [],
    issues: [],
    batches: {},
    details: {},
    scripts: {},
    images,
    build,
    history: {
      scripts: history.scripts,
      profiles: history.profiles,
      images: history.images,
      firecracker: history.firecracker,
    },
  };

  if (trackHistory) Object.assign(plan, current);

  applyMeasurements(history, images);
  const tasks = coverage(args, selection, plan);
  const jobs = args.planning
    ? allocate(tasks, {
        config,
        workers,
        history,
        images,
        hosted,
        isolate: args.isolate,
        explain: args.explain,
      })
    : [...Map.groupBy(tasks, (task) => task.image).values()];

  const counts = new Map<string, number>();
  const shards = new Map<string, number>();

  for (const [task] of jobs) counts.set(task.image, (counts.get(task.image) ?? 0) + 1);

  const matrix: MatrixEntry[] = jobs.map((job, index) => {
    const id = String(index + 1);
    const image = job[0].image;
    const shard = (shards.get(image) ?? 0) + 1;
    shards.set(image, shard);

    const total = counts.get(image)!;
    const suffix = total > 1 ? ` (${shard}/${total})` : "";
    const name = "#" + id.padStart(3, "0") + " " + image.split("@")[0] + suffix;
    const keys = job.map(({ key }) => key);
    const scripts = job.flatMap((task) => task.tests);
    const unlock = scripts.some((script) => script.needsUnlock);
    const timeout = args.planning ? budgetMinutes(job, config, workers, hosted, history) : 0;
    const content = Object.fromEntries(
      job.map(({ key, contentPath }) => [key, contentPath ?? null]),
    );
    const paths = new Set([...keys, ...job.flatMap((task) => task.contentPath ?? [])]);

    plan.batches[id] = keys;
    plan.details[id] = {
      image,
      workspaces: Object.fromEntries(
        job.flatMap(({ key, workspace }) => (workspace ? [[key, workspace]] : [])),
      ),
      tests: testNames(job),
      privileged: job.filter((task) => task.privileged).map(({ key }) => key),
      timeout,
      needs_unlock: unlock,
      checkout: checkoutPatterns(
        args.dojo,
        [...paths],
        scripts.map((script) => script.path),
        unlock,
        config,
      ),
      content,
      digest: assignmentDigest(
        job,
        (key, _, variant) => placements.get(key)!.digests[variant ?? ""],
      ),
    };

    return { id, name, timeout, needs_unlock: unlock };
  });

  validatePlan(plan);
  return { plan, matrix, jobs };
}

export function savePlan(args: Options, plan: MatrixPlan, matrix: MatrixEntry[]) {
  writeFileSync(join(args.directory, "plan.json"), JSON.stringify(plan, null, 2) + "\n");

  for (const issue of plan.issues) console.error("ERROR  " + issue);
  const count = Object.keys(plan.scripts).length;
  const scripts = Object.values(plan.scripts).reduce((total, ids) => total + ids.length, 0);
  const unlocks = matrix.filter((row) => row.needs_unlock).length;

  console.log(
    `Selected ${plan.selected.length}/${plan.total}  Runnable ${count}  Tests ${scripts}  No test ${plan.untested.length}  Blocked ${Object.keys(plan.blocked).length}`,
  );
  console.log(
    `Jobs ${matrix.length}  Max parallel ${plan.config.scheduler["max-parallel"]}  Unlock required ${unlocks}`,
  );

  if (args.explain) {
    for (const { id, name, timeout } of matrix) {
      console.log(
        `${name}  Challenges ${plan.batches[id].length}  Timeout ${timeout ? timeout + "m" : "GitHub default"}`,
      );
    }
  }

  if (args.planning && process.env.GITHUB_OUTPUT) {
    const outputs = args.workflow ? planOutputs(plan, matrix) : { matrix: JSON.stringify(matrix) };
    for (const [name, value] of Object.entries(outputs)) {
      appendFileSync(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
    }
  }
}
