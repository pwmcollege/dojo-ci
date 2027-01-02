import { contentHasher, walkContent } from "./platform/content.ts";
import type { StagedFiles } from "./platform/generated.ts";
import { cases, fingerprint } from "./scope.ts";
import { discoverTests } from "./selection/index.ts";
import type { MatrixPlan, Task } from "./types.ts";

export function testNames(tasks: Task[]) {
  return Object.fromEntries(tasks.map(({ key, tests }) => [key, tests.map((test) => test.id)]));
}

type ResolveDigest = (key: string, contentPath: string, variant?: string) => string;

export function assignmentDigest(tasks: Task[], resolve: ResolveDigest) {
  const seen = new Map<string, string>();

  const rows = tasks.map(({ key, contentPath, privileged, image, tests, workspace }) => {
    const trees = new Map<string, string>();
    if (contentPath) {
      for (const test of tests) {
        const variant = test.variant ?? "";
        if (trees.has(variant)) continue;

        const path = contentPath + "/" + variant;
        const digest = seen.get(path) ?? resolve(key, contentPath, test.variant);
        if (!digest) throw new Error("Missing package digest for " + path);
        seen.set(path, digest);
        trees.set(variant, digest);
      }
    }

    const scripts = tests.map(({ id, needsUnlock, digest }) => [id, needsUnlock ? null : digest]);
    return [key, workspace, image, privileged, contentPath, [...trees], scripts];
  });

  return fingerprint(rows);
}

export function assignedTasks(
  dojo: string,
  plan: MatrixPlan,
  batch: string,
  staged?: StagedFiles,
): Task[] {
  const expected = plan.details[batch];
  if (!expected) throw new Error("Unknown job: " + batch);

  const privileged = new Set(expected.privileged);
  const tasks = plan.batches[batch].map((key) => {
    const contentPath = expected.content![key];
    const tests = discoverTests(dojo, key, plan.config, contentPath);
    const available = new Map(
      cases(tests, plan.variants?.[key] ?? []).map((test) => [test.id, test]),
    );

    const assigned = expected.tests[key].map((id) => {
      const script = available.get(id);
      if (!script) throw new Error(`[Job ${batch}] Missing script ${key}/${id}`);
      if (script.encrypted) throw new Error(`[Job ${batch}] Script still encrypted: ${key}/${id}`);
      return script;
    });

    return {
      key,
      image: expected.image,
      workspace: expected.workspaces?.[key],
      contentPath,
      generated: contentPath ? staged?.get(contentPath) : undefined,
      privileged: privileged.has(key),
      tests: assigned,
    };
  });

  const hash = contentHasher();
  const digest = assignmentDigest(tasks, (_, path, variant) =>
    hash(walkContent(dojo, path, variant, staged?.get(path))),
  );

  if (digest !== expected.digest) {
    throw new Error(
      `[Job ${batch}] Staged content differs from the package for ${plan.batches[batch].join(", ")}`,
    );
  }
  return tasks;
}
