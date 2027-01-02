import { Agent, request, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import type { Archive } from "./archive.ts";
import { docker, workdir, type Options, type Transport } from "./transport.ts";

async function socketPath() {
  let endpoint = process.env.DOCKER_HOST;
  if (!endpoint || process.env.DOCKER_CONTEXT) {
    endpoint = await docker([
      "context",
      "inspect",
      "--format",
      '{{(index .Endpoints "docker").Host}}',
    ]);
  }

  if (!endpoint.startsWith("unix://"))
    throw new Error("Docker engine requires a local Unix socket");
  return endpoint.slice("unix://".length);
}

export function splitFrames(data: Buffer) {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];

  for (let offset = 0; offset < data.length;) {
    if (offset + 8 > data.length) throw new Error("Truncated Docker output header");
    const channel = data[offset];
    const end = offset + 8 + data.readUInt32BE(offset + 4);
    if (end > data.length) throw new Error("Truncated Docker output frame");

    if (channel !== 1 && channel !== 2) throw new Error(`Invalid Docker stream: ${channel}`);
    const chunks = channel === 1 ? stdout : stderr;
    chunks.push(data.subarray(offset + 8, end));
    offset = end;
  }

  return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

async function responseBody(response: IncomingMessage, method: string) {
  const data = await buffer(response);
  const status = response.statusCode ?? 0;
  if (status >= 200 && status < 300) return data;
  if (method === "DELETE" && status === 404) return Buffer.alloc(0);

  const message = data.toString().trim();
  throw new Error(`Docker HTTP ${status}: ${message || response.statusMessage}`);
}

async function execOutput(socket: Duplex, head: Buffer, input?: string) {
  try {
    if (input !== undefined) socket.end(input);
    const body = await buffer(socket);
    return head.length ? Buffer.concat([head, body]) : body;
  } finally {
    socket.destroy();
  }
}

interface RequestBody {
  json?: object;
  archive?: Archive;
  attach?: boolean;
  input?: string;
}

export async function connectDocker(path?: string): Promise<Transport> {
  const socket = path ?? (await socketPath());
  const agent = new Agent({ keepAlive: true });
  let prefix = "";

  function send(method: string, endpoint: string, body: RequestBody = {}) {
    const payload =
      body.archive ?? (body.json ? Buffer.from(JSON.stringify(body.json)) : undefined);

    return new Promise<Buffer>((resolve, reject) => {
      const req = request({
        method,
        agent,
        socketPath: socket,
        path: prefix + endpoint,
        headers: {
          "Content-Type": body.archive ? "application/x-tar" : "application/json",
          ...(Buffer.isBuffer(payload) && { "Content-Length": payload.length }),
          ...(body.attach && { Connection: "Upgrade", Upgrade: "tcp" }),
        },
      });

      req.once("error", reject);
      req.once("response", (response) => resolve(responseBody(response, method)));

      if (body.attach) {
        req.once("upgrade", (_, stream, head) => resolve(execOutput(stream, head, body.input)));
      }

      if (payload && !Buffer.isBuffer(payload)) {
        void pipeline(payload, req).catch(reject);
      } else {
        req.end(payload);
      }
    });
  }

  async function json<T>(endpoint: string, body?: object): Promise<T> {
    const data = await send(body ? "POST" : "GET", endpoint, { json: body });
    return JSON.parse(data.toString());
  }

  try {
    const { ApiVersion } = await json<{ ApiVersion: string }>("/version");
    if (!ApiVersion) throw new Error("Missing Docker API version");
    prefix = `/v${ApiVersion}`;
  } catch (error) {
    agent.destroy();
    throw error;
  }

  async function create(options: Options) {
    const params = new URLSearchParams({ name: options.name, platform: options.platform });
    const { Id } = await json<{ Id: string }>(`/containers/create?${params}`, {
      Image: options.image,
      Hostname: options.hostname,
      Env: options.env,
      User: "0:0",
      Entrypoint: ["sh"],
      Cmd: options.args,
      HostConfig: {
        AutoRemove: true,
        ExtraHosts: options.hosts,
        Sysctls: options.sysctls,
        PidsLimit: options.pids,
        NanoCpus: options.cpus * 1e9,
        Memory: options.memory,
        CapAdd: options.capabilities,
        SecurityOpt: options.security,
      },
    });

    return Id;
  }

  return {
    name: "docker",
    create,

    async start(id) {
      await send("POST", `/containers/${id}/start`);
    },

    async upload(id, directory, archive) {
      const params = new URLSearchParams({ path: directory });
      await send("PUT", `/containers/${id}/archive?${params}`, { archive });
    },

    async execute(id, args, user, input) {
      const { Id } = await json<{ Id: string }>(`/containers/${id}/exec`, {
        Cmd: args,
        AttachStdin: input !== undefined,
        AttachStderr: true,
        AttachStdout: true,
        User: `${user}:${user}`,
        WorkingDir: user === "0" ? undefined : workdir,
      });

      const data = await send("POST", `/exec/${Id}/start`, { json: {}, attach: true, input });

      for (;;) {
        const status = await json<{ Running: boolean; ExitCode: number | null }>(
          `/exec/${Id}/json`,
        );
        if (!status.Running) {
          if (status.ExitCode == null) throw new Error("Docker did not report an exit code");
          return { code: status.ExitCode, ...splitFrames(data) };
        }
        await sleep(10);
      }
    },

    async remove(id) {
      await send("DELETE", `/containers/${id}?force=true`);
    },

    close() {
      agent.destroy();
    },
  };
}
