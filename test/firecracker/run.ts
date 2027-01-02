import { spawn } from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { join, resolve } from "node:path";

import { verifyGuest } from "./agent.ts";
import { prepareGuest, type Mode } from "./fixture.ts";

async function boot(platform: string, build: string, mode: Mode, signal: AbortSignal) {
  using work = mkdtempDisposableSync("/tmp/dojo-boot-");

  await prepareGuest(work.path, platform, build, mode);

  signal.throwIfAborted();

  const vm = spawn(join(build, "firecracker"), ["--no-api", "--config-file", "vm.json"], {
    cwd: work.path,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let log = "";

  function capture(chunk: Buffer) {
    log = (log + chunk.toString()).slice(-8192);
  }

  vm.stdout.on("data", capture);
  vm.stderr.on("data", capture);

  let failure: Error | undefined;

  vm.once("error", (error) => {
    failure = error;
  });

  const closed = new Promise<void>((done) => vm.once("close", () => done()));
  const stop = () => vm.kill("SIGKILL");
  const running = () => !failure && vm.exitCode === null && vm.signalCode === null;

  signal.addEventListener("abort", stop, { once: true });

  try {
    const result = await verifyGuest(join(work.path, "agent.sock"), mode, running);

    if (!running()) throw new Error("Guest exited during the session check");

    return result;
  } catch (error) {
    console.error(log.replace(/pwn\.college\{[^}]*\}/g, "[synthetic marker]"));
    throw failure ?? error;
  } finally {
    signal.removeEventListener("abort", stop);

    if (running()) vm.kill("SIGTERM");

    const force = setTimeout(stop, 2000);
    await closed;
    clearTimeout(force);
  }
}

async function main() {
  const [source, output, count = "2"] = process.argv.slice(2);
  const pairs = Number(count);

  if (!source || !output || !Number.isSafeInteger(pairs) || pairs < 1) {
    throw new Error("Usage: node run.ts PLATFORM BUILD [PAIRS]");
  }

  const cancellation = new AbortController();

  process.once("SIGTERM", () => cancellation.abort());
  process.once("SIGINT", () => cancellation.abort());

  const seen = new Set<string>();
  const modes: Mode[] = ["native", "legacy"];
  let failed = 0;

  console.log("Boot  Init  Result  Kernel  Root CapEff  Learner CapEff  Seccomp  KVM  TUN");

  for (let index = 0; index < pairs * 2; index++) {
    cancellation.signal.throwIfAborted();

    const mode = modes[index % modes.length];
    const number = index + 1;

    try {
      const info = await boot(resolve(source), resolve(output), mode, cancellation.signal);

      if (seen.has(info.boot)) throw new Error("Repeated Linux boot ID");
      seen.add(info.boot);

      const fields = [
        number,
        mode,
        "PASS",
        info.kernel,
        info.init_CapEff,
        info.learner_CapEff,
        info.init_Seccomp,
        info.kvm,
        info.tun,
      ];

      console.log(fields.join("  "));
    } catch (error) {
      failed++;
      console.error(number, mode, "FAIL", String(error));
    }
  }

  const outcome = `${seen.size}/${pairs * 2} independent boots passed`;

  console.log(outcome);
  if (failed) process.exitCode = 1;
}

if (import.meta.main) await main();
