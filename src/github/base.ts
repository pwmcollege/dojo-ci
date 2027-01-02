import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

import { message } from "./api.ts";

interface WorkflowRun {
  event: string;
  conclusion: string;
  head_branch: string;
  head_sha: string;
  run_number: number;
  id?: number;
}

async function lastSuccessfulPush(env: NodeJS.ProcessEnv): Promise<WorkflowRun | undefined> {
  const workflow = env.GITHUB_WORKFLOW_REF?.split("@refs/")[0].split("/").at(-1);
  const branch = env.GITHUB_REF_NAME;
  const current = Number(env.GITHUB_RUN_NUMBER);
  if (!workflow || !branch || !Number.isInteger(current))
    throw new Error("Missing workflow context");

  const api = env.GITHUB_API_URL?.replace(/\/+$/, "") ?? "https://api.github.com";
  const filename = encodeURIComponent(workflow);
  const url = new URL(`${api}/repos/${env.GITHUB_REPOSITORY}/actions/workflows/${filename}/runs`);
  const query = new URLSearchParams({
    branch,
    event: "push",
    status: "success",
    exclude_pull_requests: "true",
    per_page: "100",
  });

  const headers = new Headers({ Accept: "application/vnd.github+json" });
  if (env.GH_TOKEN) headers.set("Authorization", `Bearer ${env.GH_TOKEN}`);

  for (let page = 1; ; page++) {
    query.set("page", String(page));
    url.search = query.toString();
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { workflow_runs }: { workflow_runs: WorkflowRun[] } = await response.json();
    if (!Array.isArray(workflow_runs)) throw new Error("Invalid workflow history");
    const previous = workflow_runs.find(
      (run) =>
        run.run_number < current &&
        run.head_branch === branch &&
        run.event === "push" &&
        run.conclusion === "success",
    );

    if (previous || !response.headers.get("link")?.includes('rel="next"')) return previous;
  }
}

function git(cwd: string, ...args: string[]) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

export async function resolveBase(cwd: string, env = process.env) {
  const mode = env.MODE || "auto";
  const ref = env.BASE_REF;
  const base = env.BASE_SHA;

  function emit(scope: string, since = "", previous?: number) {
    const output = `since=${since}\n` + (previous ? `previous=${previous}\n` : "");
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, output);
    else process.stdout.write(output);
    console.log(scope);
  }

  if (env.ONLY?.trim()) return emit("Scope: explicit selection");
  if (mode === "all") return emit("Scope: all");
  if (mode !== "auto") throw new Error(`Invalid selection mode: ${mode}`);

  if (ref) {
    const commit = git(
      cwd,
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    );
    if (commit.status !== 0) throw new Error(`Unknown base ref: ${ref}`);

    const sha = commit.stdout.trim();
    return emit(`Base: ${sha}`, sha);
  }

  if (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF_TYPE === "branch") {
    let previous: WorkflowRun | undefined;
    try {
      previous = await lastSuccessfulPush(env);
    } catch (error) {
      console.warn(`::warning::Push history unavailable: ${message(error)}`);
    }

    if (!previous?.head_sha) return emit("Scope: all (no usable push history)");
    const sha = previous.head_sha;
    if (git(cwd, "merge-base", "--is-ancestor", sha, "HEAD").status !== 0) {
      return emit("Scope: all (last successful push outside branch history)");
    }

    return emit(`Last successful push: ${sha}`, sha, previous.id);
  }

  if (base && git(cwd, "cat-file", "-e", `${base}^{commit}`).status === 0) {
    return emit(`Base: ${base}`, base);
  }

  return emit("Scope: all (no base commit)");
}
