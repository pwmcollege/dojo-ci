import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { once } from "node:events";

import { resolveBase } from "../src/github/base.ts";

const branch = "feature/tests+docs@v2";

function checkout(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "dojo-base-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = join(directory, "output");

  function git(...args: string[]) {
    return execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: directory, encoding: "utf8" },
    ).trim();
  }

  function commit() {
    git("commit", "-q", "--allow-empty", "-m", "Fixture");
    return git("rev-parse", "HEAD");
  }

  async function resolve(env: NodeJS.ProcessEnv = {}) {
    writeFileSync(output, "");
    await resolveBase(directory, { GITHUB_OUTPUT: output, ...env });
    return Object.fromEntries(
      readFileSync(output, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => line.split("=")),
    );
  }

  git("init", "-q");
  return { git, commit, resolve };
}

function push(number: number, sha: string, fields: Record<string, unknown> = {}) {
  return {
    id: 100 + number,
    event: "push",
    conclusion: "success",
    head_branch: branch,
    head_sha: sha,
    run_number: number,
    ...fields,
  };
}

async function history(t: TestContext, pages: unknown[], status = 200) {
  const requests: { url: URL; authorization?: string }[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push({ url, authorization: req.headers.authorization });
    const page = Number(url.searchParams.get("page"));
    if (page < pages.length)
      res.setHeader("Link", `<${url.pathname}?page=${page + 1}>; rel="next"`);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ workflow_runs: pages[page - 1] }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = {
    GITHUB_API_URL: `http://127.0.0.1:${address.port}/api/v3`,
    GITHUB_REPOSITORY: "example/dojo",
    GITHUB_WORKFLOW_REF: `example/dojo/.github/workflows/check.yml@refs/heads/${branch}`,
    GITHUB_REF_TYPE: "branch",
    GITHUB_REF_NAME: branch,
    GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_NUMBER: "10",
    GH_TOKEN: "fixture",
  };
  return { env, requests };
}

test("push selection uses the last successful push for this workflow and branch", async (t) => {
  const { commit, resolve } = checkout(t);
  const base = commit();
  const failed = commit();
  const head = commit();
  const { env, requests } = await history(t, [
    [
      push(11, head),
      push(10, head),
      push(9, failed, { conclusion: "failure" }),
      push(8, failed, { conclusion: "cancelled" }),
      push(7, head, { event: "workflow_dispatch" }),
      push(6, head, { head_branch: "other" }),
    ],
    [push(5, base), push(4, "1".repeat(40))],
  ]);

  assert.deepEqual(await resolve({ ...env, BASE_SHA: failed }), { since: base, previous: "105" });
  assert.deepEqual(
    requests.map(({ url }) => url.searchParams.get("page")),
    ["1", "2"],
  );
  const { url, authorization } = requests[0];
  assert.equal(url.pathname, "/api/v3/repos/example/dojo/actions/workflows/check.yml/runs");
  assert.equal(url.searchParams.get("branch"), branch);
  assert.equal(url.searchParams.get("event"), "push");
  assert.equal(url.searchParams.get("status"), "success");
  assert.equal(authorization, "Bearer fixture");
});

test("missing, unreadable, and non-ancestor histories select the full suite", async (t) => {
  const { git, commit, resolve } = checkout(t);
  const base = commit();
  const other = commit();
  git("checkout", "-q", "--detach", base);

  for (const [page, status] of [
    [[], 200],
    [null, 200],
    [[push(9, "1".repeat(40))], 200],
    [[push(9, other)], 200],
    [[], 403],
    [[], 503],
  ] as const) {
    const { env } = await history(t, [page], status);
    assert.deepEqual(await resolve({ ...env, BASE_SHA: base }), { since: "" });
  }
});

test("explicit selections, base overrides, manual runs and PRs avoid branch history", async (t) => {
  const { commit, resolve } = checkout(t);
  const base = commit();
  commit();
  const { env, requests } = await history(t, [[push(9, base)]]);
  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ ONLY: "m/c", BASE_REF: "missing" }, ""],
    [{ MODE: "all", BASE_REF: "missing" }, ""],
    [{ BASE_REF: "HEAD~1", BASE_SHA: "missing" }, base],
    [{ GITHUB_REF_TYPE: "tag" }, ""],
    [{ GITHUB_EVENT_NAME: "workflow_dispatch" }, ""],
    [{ GITHUB_EVENT_NAME: "pull_request", BASE_SHA: base }, base],
    [{ GITHUB_EVENT_NAME: "pull_request", BASE_SHA: "missing" }, ""],
  ];
  for (const [settings, since] of cases)
    assert.deepEqual(await resolve({ ...env, ...settings }), { since });

  await assert.rejects(resolve({ ...env, BASE_REF: "missing" }), /Unknown base ref/);
  await assert.rejects(resolve({ ...env, MODE: "full" }), /Invalid selection mode/);
  assert.deepEqual(requests, []);
});
