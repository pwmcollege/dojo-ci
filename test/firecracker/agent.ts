import assert from "node:assert/strict";
import { request } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { connectVsock } from "../../src/engine/firecracker/vsock.ts";
import { lastCapability, processProfile } from "../../src/engine/profile.ts";
import type { Mode } from "./fixture.ts";

async function exchange(path: string, endpoint: string, body?: object) {
  const socket = await connectVsock(path, 8000);
  const payload = body && JSON.stringify(body);

  return new Promise<string>((resolve, reject) => {
    const req = request(
      {
        createConnection: () => socket,
        method: body ? "POST" : "GET",
        path: endpoint,
        headers: {
          Connection: "close",
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload ?? ""),
        },
        signal: AbortSignal.timeout(8000),
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`${endpoint} returned HTTP ${response.statusCode}`));
          return;
        }

        text(response).then(resolve, reject);
      },
    );

    req.on("error", reject);
    req.end(payload);
  });
}

async function waitForGuest(socket: string, deadline: number, running: () => boolean) {
  let last = "No response";

  while (Date.now() < deadline) {
    if (!running()) throw new Error("Firecracker stopped before workspace readiness");

    let response: string;
    try {
      response = await exchange(socket, "/status");
    } catch (error) {
      last = String(error);
      await delay(150);
      continue;
    }

    const state = JSON.parse(response);
    if (state.status === "ready") return;
    if (state.status === "failed") {
      throw new Error("Workspace initialization failed: " + state.message);
    }
    if (state.status !== "initializing") throw new Error("Unknown workspace status");
    last = state.status;
    await delay(150);
  }

  throw new Error("Workspace readiness timed out: " + last);
}

export function checkSession(output: string, mode: Mode) {
  const info = Object.fromEntries(
    output
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );

  assert.equal(info.mode, mode);
  assert.equal(info.session, "ok");
  assert.match(info.boot, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  assert.match(info.kernel, /^6\.18\./);
  assert.equal(info.last, String(lastCapability), "Guest kernel capability range changed");

  for (const phase of ["init", "learner"] as const) {
    for (const [field, expected] of Object.entries(processProfile(phase))) {
      const actual = info[phase + "_" + field];
      assert.equal(actual, expected, `${phase} ${field} expected ${expected}, got ${actual}`);
    }
  }

  for (const device of ["kvm", "tun"]) {
    assert.ok(["present", "absent"].includes(info[device]), "Missing device report: " + device);
  }

  return info;
}

export async function verifyGuest(
  socket: string,
  mode: Mode,
  running: () => boolean,
  timeout = 60_000,
) {
  await waitForGuest(socket, Date.now() + timeout, running);
  await exchange(socket, "/ready");

  const response = await exchange(socket, "/exec/", {
    argv: ["/etc/probe/session"],
    timeout: 5000,
  });
  const result = JSON.parse(response);

  if (
    result.error ||
    result.timeout ||
    result.cancelled ||
    result.truncated ||
    result.exit_code !== 0
  ) {
    throw new Error(`Guest session check failed (exit ${result.exit_code})`);
  }

  return checkSession(result.output, mode);
}
