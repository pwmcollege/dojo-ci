import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";

import { parseDocument } from "yaml";
import { z } from "zod";

import { workspaceVariant } from "../platform/workspace.ts";

export const configPath = ".github/dojo-ci/config.yml";

const count = z.int().nonnegative();
const attempts = z.int().positive();
const number = z.number().nonnegative();
const autoCount = z.union([count, z.literal("auto")]);
const name = z.string().regex(/\S/);
const cacheMode = z.enum(["auto", "off"]);

const runtime = z.strictObject({
  engine: z.enum(["auto", "docker", "cli", "firecracker"]).default("auto"),
  attempts: attempts.default(5),
  "init-timeout": count.default(30),
  "test-timeout": count.default(600),
  "solve-timeout": count.nullable().default(null),
  "timeout-minutes": autoCount.default("auto"),
  "require-solve": z.boolean().default(false),
});

function automatic(fallback: number) {
  return autoCount
    .default(fallback)
    .transform((value) => (value === "auto" || value === 0 ? fallback : value));
}

const scheduler = z
  .strictObject({
    objective: z.enum(["balanced", "speed", "economy"]).default("balanced"),
    "max-parallel": automatic(8),
    "target-jobs": automatic(0),
    "challenges-per-job": automatic(0),
    workers: automatic(0),
    "tolerance-percent": number.default(3),
  })
  .refine((settings) => !settings["target-jobs"] || !settings["challenges-per-job"], {
    message: "Conflicting inputs: target-jobs and challenges-per-job",
  });

const storage = z.strictObject({
  "disk-cleanup": z.enum(["auto", "always", "never"]).default("auto"),
  "disk-reserve-gib": z.union([number, z.literal("auto")]).default("auto"),
});

const images = z.strictObject({
  "pull-policy": z.enum(["missing", "always"]).optional(),
  preflight: z.enum(["auto", "always", "off"]).default("auto"),
});

const checkout = z.strictObject({
  mode: z.enum(["auto", "full"]).default("auto"),
  include: z.array(name).default([]),
});

const cache = z.strictObject({
  archives: cacheMode.default("auto"),
  dependencies: cacheMode.default("auto"),
  history: cacheMode.default("auto"),
});

const summary = z.strictObject({
  mode: z.enum(["auto", "compact", "full"]).default("auto"),
});

const script = z.strictObject({
  attempts: attempts.nullish(),
  "init-timeout": count.nullish(),
  timeout: count.nullish(),
  "ready-port": z.int().min(1).max(65535).optional(),
});

const overrides = {
  attempts: attempts.nullish(),
  "init-timeout": count.nullish(),
  "test-timeout": count.nullish(),
  "solve-timeout": count.nullish(),
  isolate: z.boolean().nullish(),
};

const challenge = z.strictObject({
  ...overrides,
  variants: z
    .union([z.literal("workspace"), z.array(z.string().regex(/^_[^/]*$/)).min(1)])
    .optional(),
  tests: z.record(z.string().regex(/^test(_[^/]*)?$/), script).default({}),
  solves: z.record(z.string().regex(/^solve(_[^/]*)?$/), script).default({}),
});

const moduleSettings = z.strictObject({
  ...overrides,
  challenges: z.record(name, challenge).default({}),
});

const testDirectories = z
  .union([name, z.array(name).min(1)])
  .prefault(["tests", ".github/tests"])
  .transform((value) => {
    const paths = typeof value === "string" ? [value] : value;
    return [...new Set(paths.map((path) => normalize(path).replace(/(.)\/$/, "$1")))];
  });

const settingsSchema = z.strictObject({
  "tests-dir": testDirectories,
  runtime: runtime.prefault({}),
  scheduler: scheduler.prefault({}),
  storage: storage.prefault({}),
  images: images.prefault({}),
  checkout: checkout.prefault({}),
  cache: z.union([cache, cacheMode]).prefault({}),
  summary: summary.prefault({}),
  modules: z.record(name, moduleSettings).default({}),
});

export const configSchema = settingsSchema.transform((settings) => {
  const { cache, images } = settings;
  const pullPolicy = images["pull-policy"] ?? (cache === "off" ? "always" : "missing");

  return {
    ...settings,
    images: { ...images, "pull-policy": pullPolicy },
    cache:
      typeof cache === "string" ? { archives: cache, dependencies: cache, history: cache } : cache,
  };
});

export type Config = z.infer<typeof configSchema>;

function messages(issue: z.core.$ZodIssue): string[] {
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => [...issue.path, key].join(".") + ": Unknown setting");
  }

  if (issue.code === "invalid_union" && issue.path[0] === "cache") {
    const nested = issue.errors[0].flatMap(messages);
    if (nested.length) return nested.map((message) => "cache." + message);
  }

  return [(issue.path.join(".") || "config") + ": " + issue.message];
}

export function parseConfig(data: unknown = {}): Config {
  const result = configSchema.safeParse(data ?? {});
  if (result.success) return result.data;

  const errors = result.error.issues.flatMap(messages);
  throw new Error(errors.map((message) => configPath + ": " + message).join("\n"));
}

export function parseYamlConfig(source: string): Config {
  const doc = parseDocument(source);
  if (doc.errors.length) {
    const errors = doc.errors.map((error) => {
      const detail = error.code === "DUPLICATE_KEY" ? "Duplicate setting" : error.message;
      const line = error.linePos?.[0].line;
      return configPath + (line ? ":" + line : "") + ": " + detail;
    });
    throw new Error(errors.join("\n"));
  }

  return parseConfig(doc.toJS());
}

export function loadConfig(dojo: string): Config {
  const path = join(dojo, configPath);
  return existsSync(path) ? parseYamlConfig(readFileSync(path, "utf8")) : parseConfig();
}

function settings(config: Config, key: string) {
  const [moduleId, challengeId] = key.split("/");
  const module = config.modules[moduleId];
  return { module, challenge: module?.challenges?.[challengeId] };
}

export function isolated(config: Config, key: string): boolean {
  const { module, challenge } = settings(config, key);
  return challenge?.isolate ?? module?.isolate ?? false;
}

export function selectedVariants(
  config: Config,
  key: string,
  available: string[],
  owner = "dojo/" + key,
): string[] {
  const requested = settings(config, key).challenge?.variants;
  if (!requested) return available;
  if (requested === "workspace") return workspaceVariant(available, owner);

  const variants = new Set(available);
  for (const variant of requested) {
    if (!variants.has(variant)) {
      throw new Error(configPath + ": Unknown variant: " + key + "/" + variant);
    }
  }
  return [...new Set(requested)];
}

export function scriptPolicy(config: Config, key: string, name: string) {
  const { module, challenge } = settings(config, key);
  const runtime = config.runtime;
  const solve = name === "solve" || name.startsWith("solve_");
  const script = (solve ? challenge?.solves : challenge?.tests)?.[name];

  const testTimeout =
    challenge?.["test-timeout"] ?? module?.["test-timeout"] ?? runtime["test-timeout"];
  const solveTimeout =
    challenge?.["solve-timeout"] ?? module?.["solve-timeout"] ?? runtime["solve-timeout"];

  return {
    attempts: script?.attempts ?? challenge?.attempts ?? module?.attempts ?? runtime.attempts,
    timeout: script?.timeout ?? (solve ? (solveTimeout ?? testTimeout) : testTimeout),
    initTimeout:
      script?.["init-timeout"] ??
      challenge?.["init-timeout"] ??
      module?.["init-timeout"] ??
      runtime["init-timeout"],
    readyPort: script?.["ready-port"],
  };
}

export function validateReferences(
  config: Config,
  keys: string[],
  scripts?: Record<string, string[]>,
): void {
  const challenges = new Set(keys);
  const modules = new Set(keys.map((key) => key.split("/")[0]));
  const errors: string[] = [];

  for (const [moduleId, module] of Object.entries(config.modules)) {
    if (!modules.has(moduleId)) {
      errors.push("Unknown module: " + moduleId);
      continue;
    }

    for (const [id, challenge] of Object.entries(module.challenges)) {
      const key = moduleId + "/" + id;
      if (!challenges.has(key)) {
        errors.push("Unknown challenge: " + key);
        continue;
      }

      if (!scripts?.[key]) continue;
      const names = new Set(
        scripts[key].map((script) => script.replace(/^(public|private)\//, "")),
      );
      for (const name of [...Object.keys(challenge.tests), ...Object.keys(challenge.solves)]) {
        if (!names.has(name)) errors.push("Unknown script: " + key + "/" + name);
      }
    }
  }

  if (errors.length) {
    throw new Error(errors.map((error) => configPath + ": " + error).join("\n"));
  }
}
