import { execFile } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  steps?: { name: string; number: number; conclusion: string | null }[];
}

export interface Client {
  api(path: string, paginate?: boolean): Promise<string>;
  wait(milliseconds: number): Promise<void>;
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function gh(args: string[]): Promise<string> {
  try {
    const result = await run("gh", args, {
      timeout: 30_000,
      maxBuffer: Infinity,
      encoding: "utf8",
    });
    return result.stdout.replace(/^\uFEFF/, "");
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string };
    if (failure.killed) throw new Error("gh api timed out after 30s");

    const reason = failure.stderr?.trim().split(/\r?\n/, 1)[0] || failure.code || message(error);
    throw new Error(`gh api failed (${reason})`);
  }
}

export async function api(path: string, paginate = false): Promise<string> {
  const base = process.env.GITHUB_API_URL?.replace(/\/+$/, "");
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("Missing GITHUB_REPOSITORY");

  const endpoint = `repos/${repo}/actions/${path}`;
  const args = ["api", base ? `${base}/${endpoint}` : endpoint];

  if (paginate) {
    try {
      return await gh([...args, "--paginate", "--slurp"]);
    } catch (error) {
      if (!message(error).includes("unknown flag: --slurp")) throw error;
      const pages = await gh([...args, "--paginate", "--jq", "."]);
      return "[" + pages.trim().split(/\r?\n/).join(",") + "]";
    }
  }

  if (!path.endsWith("/logs")) return gh(args);

  try {
    return await gh([...args, "--allow-escape-sequences"]);
  } catch (error) {
    if (!message(error).includes("unknown flag: --allow-escape-sequences")) throw error;
    return gh(args);
  }
}

export const github: Client = { api, wait };

export async function latestJobs(run: number, client = github): Promise<Job[]> {
  const raw = await client.api(`runs/${run}/jobs?filter=all&per_page=100`, true);
  const pages: { jobs: Job[] }[] = JSON.parse(raw);
  if (!Array.isArray(pages)) throw new Error("Invalid job listing");
  const jobs = new Map<number, Job>();
  const attempts = new Map<string, number>();

  for (const page of pages) {
    if (!Array.isArray(page?.jobs)) throw new Error("Invalid job listing");
    for (const job of page.jobs) {
      jobs.set(job.id, job);
      attempts.set(job.name, Math.max(attempts.get(job.name) ?? 0, job.run_attempt));
    }
  }

  return [...jobs.values()].filter((job) => job.run_attempt === attempts.get(job.name));
}

export function stepNumber(job: Job, name: string): number | undefined {
  return job.steps?.find((step) => step.name === name && step.conclusion !== "skipped")?.number;
}
