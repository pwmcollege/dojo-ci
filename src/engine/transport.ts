import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";

import { workspaceEnvironment } from "../platform/workspace.ts";
import type { Script, Task } from "../types.ts";
import type { Archive } from "./archive.ts";
import { dockerProfile } from "./profile.ts";

export const workdir = "/home/hacker";
export const containerResources = {
  cpus: 4,
  memory: 4 * 1024 ** 3,
  pids: 1024,
};

export function containerOptions(task: Task, script: Script) {
  const lifetime =
    script.initTimeout && script.timeout
      ? String(Math.max(3600, script.initTimeout + script.timeout + 300))
      : "infinity";

  return {
    name: `dojo-ci-${task.key.replace("/", "-")}-${randomUUID().slice(0, 12)}`,
    hostname: "workspace",
    env: workspaceEnvironment(task),
    image: task.image,
    platform: "linux/amd64",

    args: ["-c", 'exec sleep "$1"', "sh", lifetime],
    hosts: ["workspace:127.0.0.1", "challenge.localhost:127.0.0.1", "hacker.localhost:127.0.0.1"],

    ...dockerProfile(task.privileged),
    ...containerResources,
  };
}

export type Options = ReturnType<typeof containerOptions>;

export function profileArgs(profile: ReturnType<typeof dockerProfile>) {
  return [
    "--pull",
    "never",
    "--user",
    "0:0",

    ...profile.capabilities.flatMap((capability) => ["--cap-add", capability]),
    ...profile.security.flatMap((setting) => ["--security-opt", setting]),
    ...Object.entries(profile.sysctls).flatMap(([key, value]) => ["--sysctl", `${key}=${value}`]),
  ];
}

export interface CommandResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface Transport {
  name: "docker" | "cli";
  create(options: Options): Promise<string>;
  upload(id: string, path: string, archive: Archive): Promise<void>;
  start(id: string): Promise<void>;
  execute(id: string, args: string[], user: string, input?: string): Promise<CommandResult>;
  remove(id: string): Promise<void>;
  close(): void;
}

export async function command(program: string, args: string[], input?: string | Archive) {
  const child = spawn(program, args);
  const status = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === null) reject(new Error(`${program} stopped by ${signal}`));
      else resolve(code);
    });
  });

  const stdin =
    input && typeof input !== "string" && !Buffer.isBuffer(input) ? input : [input ?? ""];

  const [code, stdout, stderr] = await Promise.all([
    status,
    buffer(child.stdout),
    buffer(child.stderr),
    pipeline(stdin, child.stdin).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
    }),
  ]);

  return { code, stdout, stderr };
}

export class DockerCommandError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export async function docker(args: string[], input?: Archive) {
  const { code, stdout, stderr } = await command("docker", args, input);
  if (code !== 0) {
    throw new DockerCommandError(
      code,
      stderr.toString().trim() || `docker ${args[0]} exited ${code}`,
    );
  }
  return stdout.toString().trim();
}

export const cli: Transport = {
  name: "cli",

  create(options) {
    return docker([
      "create",
      "--rm",
      "--name",
      options.name,
      "--hostname",
      options.hostname,
      "--platform",
      options.platform,
      ...profileArgs(options),
      "--pids-limit",
      String(options.pids),
      "--cpus",
      String(options.cpus),
      "--memory",
      String(options.memory),
      ...options.env.flatMap((value) => ["--env", value]),
      ...options.hosts.flatMap((host) => ["--add-host", host]),
      "--entrypoint",
      "sh",
      options.image,
      ...options.args,
    ]);
  },

  async upload(id, path, archive) {
    await docker(["cp", "-", `${id}:${path}`], archive);
  },

  async start(id) {
    await docker(["start", id]);
  },

  execute(id, args, user, input) {
    return command(
      "docker",
      [
        "exec",
        ...(input ? ["-i"] : []),
        "--user",
        `${user}:${user}`,
        ...(user === "0" ? [] : ["--workdir", workdir]),
        id,
        ...args,
      ],
      input,
    );
  },

  async remove(id) {
    await docker(["rm", "-f", id]);
  },

  close() {},
};
