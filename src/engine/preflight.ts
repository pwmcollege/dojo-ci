import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import type { RuntimeProfile, Task } from "../types.ts";
import { dockerProfile, isProfileMismatch, profileCheck } from "./profile.ts";
import {
  command,
  containerResources,
  docker,
  DockerCommandError,
  profileArgs,
} from "./transport.ts";

export class RuntimeMismatch extends Error {
  readonly profile?: RuntimeProfile;

  constructor(message: string, options?: ErrorOptions & { profile?: RuntimeProfile }) {
    super(message, options);
    this.profile = options?.profile;
  }
}

const system = {
  docker,
  command,
  prepareModules: true,
  moduleLoaded: (name: string) => existsSync(`/sys/module/${name}`),
};

const pivotProbe = `
set -eu

root=$(mktemp -d)
mkdir "$root/oldroot"
mount --bind "$root" "$root"
cd "$root"

if command -v pivot_root >/dev/null; then
  exec pivot_root . oldroot
fi

if ! command -v python3 >/dev/null; then
  echo "Install pivot_root or Python 3 in the image" >&2
  exit 1
fi

exec python3 -I - <<'PY'
import ctypes
import os

libc = ctypes.CDLL(None, use_errno=True)
if libc.pivot_root(b".", b"oldroot") != 0:
    raise SystemExit(os.strerror(ctypes.get_errno()))
PY
`;

const filters = [
  { tool: "iptables-legacy", tables: "ip_tables", filter: "iptable_filter" },
  { tool: "ip6tables-legacy", tables: "ip6_tables", filter: "ip6table_filter" },
];

const firewallTools = ["iptables", "ip6tables", ...filters.map(({ tool }) => tool)];

const discoverTools = `
set -eu

${profileCheck("init")}

for tool in ip ${firewallTools.join(" ")}; do
  if command -v "$tool" >/dev/null; then
    echo "$tool"
  fi
done
`;

async function prepareHostModules(installed: Set<string>, tools: typeof system) {
  const modules: string[] = [];

  for (const { tool, tables, filter } of filters) {
    if (installed.has(tool) && !tools.moduleLoaded(filter)) modules.push(tables, filter);
  }

  if (!modules.length) return;

  const modprobe = await tools.command("sh", ["-c", "command -v modprobe"]);
  if (modprobe.code !== 0) return;

  const result = await tools
    .command("sudo", ["-n", "modprobe", "-a", ...modules])
    .catch(() => null);

  if (result?.code !== 0) console.log("Host module load unavailable, checking the container");
}

function hostCheckFailed(error: unknown) {
  if (!(error instanceof DockerCommandError) || error.code < 1 || error.code > 4) return false;

  const daemonError = /error response from daemon|connect to the docker|daemon socket/i;
  if (daemonError.test(error.message)) return false;

  const kernelError = /operation not permitted|permission denied|not supported|not implemented/i;
  const filterError = /table does not exist|can't initialize ip6?tables table .filter./i;
  return kernelError.test(error.message) || filterError.test(error.message);
}

function incompatibleHost(error: unknown) {
  if (error instanceof RuntimeMismatch) return true;
  if (!(error instanceof DockerCommandError)) return false;
  if (isProfileMismatch(error.code, error.message)) return true;

  return error.code === 125 && /range of cpus is from/i.test(error.message);
}

async function probe(image: string, privileged: boolean, tools: typeof system) {
  const id = await tools.docker([
    "run",
    "-d",
    "--rm",
    "--name",
    `dojo-ci-preflight-${randomUUID()}`,
    "--platform",
    "linux/amd64",
    "--cpus",
    String(containerResources.cpus),
    ...profileArgs(dockerProfile(privileged)),
    "--entrypoint",
    "sh",
    image,
    "-c",
    "exec sleep 300",
  ]);

  const problems: string[] = [];
  let hostMismatch = true;

  async function verify(name: string, args: string[], detail = "") {
    try {
      await tools.docker(["exec", id, ...args]);
      console.log(`${name}  ok`);
    } catch (error) {
      if (!hostCheckFailed(error)) hostMismatch = false;
      problems.push(`${name}  FAILED (${error}) ${detail}`.trim());
    }
  }

  try {
    const output = await tools.docker(["exec", id, "bash", "-c", discoverTools]);
    const installed = new Set(output.split("\n"));

    await tools.docker(["exec", "--user", "1000:1000", id, "bash", "-ec", profileCheck("learner")]);

    if (installed.has("ip")) {
      await verify(
        "netns",
        ["sh", "-c", "ip netns add probe && ip netns del probe"],
        "Check network namespace support on the Docker host",
      );
    } else {
      console.log("netns  skipped (ip not in image)");
    }

    if (firewallTools.some((tool) => installed.has(tool))) {
      if (tools.prepareModules) await prepareHostModules(installed, tools);

      for (const { tool, tables, filter } of filters) {
        if (!installed.has(tool)) {
          hostMismatch = false;
          problems.push(`${tool}  FAILED (install ${tool} in ${image})`);
          continue;
        }

        await verify(
          `${tool} in fresh network namespace`,
          ["unshare", "--net", tool, "-t", "filter", "-S"],
          `Check ${tables} and ${filter} support on the Docker host`,
        );
      }
    } else {
      console.log("legacy netfilter  skipped (no firewall tools in image)");
    }

    if (privileged) {
      await verify("pivot_root", [
        "unshare",
        "-m",
        "--propagation",
        "private",
        "sh",
        "-c",
        pivotProbe,
      ]);
    }
  } finally {
    await tools.docker(["rm", "-f", id]);
  }

  if (problems.length) {
    const Failure = hostMismatch ? RuntimeMismatch : Error;
    throw new Failure(problems.join("\n"));
  }
}

export async function checkRuntime(tasks: Task[], overrides: Partial<typeof system> = {}) {
  const tools = { ...system, ...overrides };
  const checked = { standard: new Set<string>(), legacy: new Set<string>() };

  for (const { image, privileged } of tasks) {
    const profile = privileged ? "legacy" : "standard";
    if (checked[profile].has(image)) continue;

    const label = `${image} (${profile})`;
    console.log(`Runtime check: ${label}`);

    try {
      await probe(image, privileged, tools);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `Runtime checks failed for ${label}\n${detail}`;
      if (incompatibleHost(error)) {
        throw new RuntimeMismatch(message, { cause: error, profile });
      }
      throw new Error(message, { cause: error });
    }

    checked[profile].add(image);
  }
}
