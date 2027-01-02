import { readFileSync } from "node:fs";

import type { MatrixPlan } from "./types.ts";

export const planVersion = 4;

function sameUniqueMembers(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  if (left.length === 1) return left[0] === right[0];

  const remaining = new Set(left);
  return right.every((item) => remaining.delete(item));
}

export function validatePlan(data: MatrixPlan) {
  if (data.version !== planVersion || !data.generation) {
    throw new Error("Unsupported matrix plan");
  }

  const ids = Object.keys(data.batches);
  if (ids.length > 256 || !sameUniqueMembers(ids, Object.keys(data.details))) {
    throw new Error("Invalid job details");
  }

  const assigned = new Map<string, string[]>();
  for (const id of ids) {
    const keys = data.batches[id];
    const { tests, image, digest, content } = data.details[id];

    if (
      !keys.length ||
      !image ||
      !digest ||
      !content ||
      !sameUniqueMembers(keys, Object.keys(tests)) ||
      !sameUniqueMembers(keys, Object.keys(content))
    ) {
      throw new Error("Invalid assignment for job " + id);
    }

    for (const key of keys) {
      if (!tests[key].length) throw new Error("Empty script assignment for " + key);
      const scripts = assigned.get(key) ?? [];
      scripts.push(...tests[key]);
      assigned.set(key, scripts);
    }
  }

  if (!sameUniqueMembers([...assigned.keys()], Object.keys(data.scripts))) {
    throw new Error("Script assignments differ from plan");
  }

  for (const [key, scripts] of assigned) {
    if (!sameUniqueMembers(scripts, data.scripts[key])) {
      throw new Error("Tests differ from plan for " + key);
    }
  }

  const planned = [...data.untested, ...Object.keys(data.blocked), ...assigned.keys()];
  if (planned.length > data.total || !sameUniqueMembers(planned, data.selected)) {
    throw new Error("Challenge assignments differ from selection");
  }
}

export function loadPlan(path: string): MatrixPlan {
  const plan: MatrixPlan = JSON.parse(readFileSync(path, "utf8"));
  validatePlan(plan);
  return plan;
}
