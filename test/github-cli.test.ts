import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";

import { api, type Job } from "../src/github/api.ts";
import {
  BATCH_STEP,
  COLLECTION_ERRORS,
  HISTORY_STEP,
  collect,
  fetchHistory,
} from "../src/github/collect.ts";
import { measurementLog } from "../src/github/payload.ts";

const requiresGh = { skip: spawnSync("gh", ["--version"]).error ? "gh unavailable" : false };

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "dojo-gh-"));
  const env = { ...process.env };
  const settings = {
    PATH: env.PATH,
    ARGS_FILE: join(directory, "arguments"),
    GITHUB_API_URL: "http://127.0.0.1:1",
    HOME: directory,
    GH_CONFIG_DIR: join(directory, "gh-config"),
    GH_TOKEN: "fixture",
    GH_ENTERPRISE_TOKEN: "fixture",
    GH_NO_UPDATE_NOTIFIER: "1",
    GITHUB_REPOSITORY: "owner/dojo",
    GITHUB_RUN_ID: "42",
  };
  Object.assign(process.env, settings);
  t.after(() => {
    for (const key of Object.keys(settings)) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    rmSync(directory, { recursive: true, force: true });
  });

  const log = t.mock.method(console, "log", () => {});
  return {
    directory,
    output: () => log.mock.calls.map((call) => call.arguments[0]).join("\n"),
    read: (file: string) => JSON.parse(readFileSync(join(directory, file), "utf8")),
  };
}

async function serverFixture(t: TestContext) {
  const state = fixture(t);
  const requests: string[] = [];
  const responses = new Map<string, string>();
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname.replace(
      "/repos/owner/dojo/actions/",
      "",
    );
    requests.push(path);
    const data = responses.get(path);
    if (!data) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    if (path === "page/1") {
      response.setHeader(
        "Link",
        `<http://${request.headers.host}/repos/owner/dojo/actions/page/2>; rel="next"`,
      );
    }
    const contentType = path.endsWith("/logs") ? "text/plain" : "application/json";
    response.writeHead(200, { "Content-Type": contentType });
    response.end(data);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env.GITHUB_API_URL = `http://127.0.0.1:${address.port}`;
  return { ...state, requests, responses, client: { api, wait: async () => {} } };
}

function job(id: number, step: string): Job {
  return {
    id,
    name: step === BATCH_STEP ? `Dojo / #00${id} sample:latest` : "Dojo / Summary",
    status: "completed",
    run_attempt: 1,
    conclusion: id === 2 ? "failure" : "success",
    steps: [{ number: 9, name: step, conclusion: "success" }],
  };
}

function log(payload: object) {
  const header = "\uFEFF2027-01-01T00:00:00Z \x1b[36;1mRun\x1b[0m\r\n";
  return header + measurementLog(Buffer.from(JSON.stringify(payload)));
}

test(
  "real gh collects ANSI step logs, whole job fallback and timing history",
  requiresGh,
  async (t) => {
    const { directory, client, responses, requests, output, read } = await serverFixture(t);
    const plan = { generation: "run", batches: { 1: ["m/a"], 2: ["m/b"] } };
    writeFileSync(join(directory, "plan.json"), JSON.stringify(plan));

    const first = { generation: "run", batch: "1", complete: true };
    const second = { generation: "run", batch: "2", complete: false };
    const history = {
      scripts: { "m/a/private/solve": 4.5 },
      samples: Array.from({ length: 15000 }, (_, i) => i),
    };
    responses.set(
      "runs/42/jobs",
      JSON.stringify({ jobs: [job(1, BATCH_STEP), job(2, BATCH_STEP)] }),
    );
    responses.set("jobs/1/steps/9/logs", log(first));
    responses.set("jobs/2/logs", "unrelated log line\n".repeat(60_000) + log(second));
    responses.set("runs/41/jobs", JSON.stringify({ jobs: [job(3, HISTORY_STEP)] }));
    responses.set("jobs/3/steps/9/logs", log(history));

    await collect(directory, client);
    await fetchHistory(41, join(directory, "previous.json"), client);

    assert.deepEqual(read("results-1.json"), first);
    assert.deepEqual(read("results-2.json"), second);
    assert.deepEqual(read("previous.json"), history);
    assert.equal(requests.filter((path) => path === "jobs/1/steps/9/logs").length, 1);
    assert.equal(requests.filter((path) => path === "jobs/2/steps/9/logs").length, 2);
    assert.equal(requests.filter((path) => path === "jobs/2/logs").length, 1);
    assert.ok(!requests.includes("jobs/1/logs"));
    assert.match(output(), /Batch results 2\/2/);
    assert.doesNotMatch(output(), /\x1b/);
  },
);

test("real gh collects complete pages of nested job objects", requiresGh, async (t) => {
  const { requests, responses } = await serverFixture(t);
  const page1 = { jobs: [job(1, BATCH_STEP)] };
  const page2 = { jobs: [job(2, BATCH_STEP), job(3, HISTORY_STEP)] };
  responses.set("page/1", JSON.stringify(page1, null, 2));
  responses.set("page/2", JSON.stringify(page2, null, 2));

  assert.deepEqual(JSON.parse(await api("page/1", true)), [page1, page2]);
  assert.deepEqual(requests, ["page/1", "page/2"]);
});

test("real gh exposes listing errors in the missing batch diagnosis", requiresGh, async (t) => {
  const { directory, client, requests, output, read } = await serverFixture(t);
  writeFileSync(
    join(directory, "plan.json"),
    JSON.stringify({ generation: "run", batches: { 1: ["m/a"] } }),
  );

  await collect(directory, client);
  assert.deepEqual(requests, ["runs/42/jobs", "runs/42/jobs", "runs/42/jobs"]);
  assert.match(read(COLLECTION_ERRORS)["1"], /Job listing failed.*404/);
  assert.match(output(), /404/);
});

test("only log requests use --allow-escape-sequences, with a fallback for older gh", async (t) => {
  const { directory } = fixture(t);
  process.env.PATH = directory + delimiter + process.env.PATH;
  const output = join(directory, "arguments");
  const script = [
    "#!/usr/bin/env node",
    "const args=process.argv.slice(2);",
    'require("node:fs").appendFileSync(process.env.ARGS_FILE,JSON.stringify(args)+"\\n");',
    'if (args.includes("--allow-escape-sequences")) {',
    '  console.error("unknown flag: --allow-escape-sequences");',
    "  process.exitCode=1;",
    '} else console.log("ok");',
  ].join("\n");
  writeFileSync(join(directory, "gh"), script, { mode: 0o755 });

  assert.equal(await api("runs/42/jobs", true), "ok\n");
  assert.equal(await api("jobs/1/steps/9/logs"), "ok\n");
  const calls = readFileSync(output, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const logPath = "http://127.0.0.1:1/repos/owner/dojo/actions/jobs/1/steps/9/logs";

  assert.deepEqual(calls, [
    ["api", "http://127.0.0.1:1/repos/owner/dojo/actions/runs/42/jobs", "--paginate", "--slurp"],
    ["api", logPath, "--allow-escape-sequences"],
    ["api", logPath],
  ]);
});
