import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { formatSize, GiB } from "../../images/storage.ts";
import { PLATFORM_REVISION } from "../../platform/index.ts";
import { containerResources, docker } from "../transport.ts";
import { exportImage } from "./image.ts";
import { serveDocker } from "./vsock.ts";

const MiB = 1024 ** 2;
const guest = join(import.meta.dirname, "guest");

export interface BatchImage {
  image: string;
  imageId?: string | null;
  workers: number;
  reserve: number;
  store?: string;
}

export function machine(workers: number, cores = availableParallelism(), memory = totalmem()) {
  const perWorker = containerResources.cpus;
  const cpus = Math.max(perWorker, Math.min(cores, workers * perWorker, 32));
  const available = Math.floor((memory - GiB) / MiB);
  const requested = (GiB + containerResources.memory * Math.max(1, workers)) / MiB;

  if (available < containerResources.memory / MiB) {
    throw new Error("Firecracker requires 4 GiB of guest memory plus host memory");
  }

  return { vcpu_count: cpus, mem_size_mib: Math.min(available, requested) };
}

export function guestCapacity(config: ReturnType<typeof machine>) {
  const cpuSlots = Math.floor(config.vcpu_count / containerResources.cpus);
  const memorySlots = Math.floor((config.mem_size_mib * MiB - GiB) / containerResources.memory);

  return Math.max(1, Math.min(cpuSlots, memorySlots));
}

function vmConfig(workers: number) {
  return {
    "boot-source": {
      kernel_image_path: "/assets/vmlinux",
      boot_args:
        "console=ttyS0 reboot=k panic=1 pci=off rootfstype=ext4 rw init=/sbin/dojo-init cgroup_no_v1=all loglevel=3",
    },
    "machine-config": machine(workers),
    drives: [
      { drive_id: "root", path_on_host: "/root.ext4", is_root_device: true, is_read_only: false },
      {
        drive_id: "image",
        path_on_host: "/control/image.tar",
        is_root_device: false,
        is_read_only: true,
      },
    ],
    vsock: { guest_cid: 3, uds_path: "/control/guest.sock" },
    entropy: {},
  };
}

function assets(directory?: string) {
  if (!directory) return [];
  return ["firecracker", "vmlinux"].flatMap((file) => {
    const path = resolve(directory, file);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("Missing Firecracker runtime file: " + path);
    }
    return ["--mount", "type=bind,source=" + path + ",target=/assets/" + file + ",readonly"];
  });
}

async function buildRunner(tag: string, prebuilt: boolean) {
  const target = prebuilt ? "runner" : "bundled";

  console.log(
    prebuilt ? "Firecracker  Local kernel" : "Firecracker  Platform " + PLATFORM_REVISION,
  );

  await docker([
    "build",
    "--quiet",
    "--tag",
    tag,
    "--target",
    target,
    "--build-arg",
    "PLATFORM_REVISION=" + PLATFORM_REVISION,
    guest,
  ]);
}

function checkSpace(directory: string, required: number) {
  const { bavail, bsize } = statfsSync(directory);
  const free = bavail * bsize;
  if (free < required) {
    throw new Error(
      `Insufficient space for Firecracker on ${directory} (${formatSize(required)} required, ${formatSize(free)} free)`,
    );
  }
}

async function stageImage(directory: string, batch: BatchImage) {
  const { id, size } = await exportImage(batch.image, batch.imageId);

  checkSpace(directory, size + batch.reserve);

  const path = join(directory, "image.tar");
  await docker(["image", "save", "--output", path, id]);

  const archive = statSync(path).size;
  if (batch.store) checkSpace(batch.store, GiB + size + archive + batch.reserve);

  const working = Math.max(batch.reserve, batch.workers * GiB);
  const disk = 2 * GiB + 2 * Math.max(size, archive) + working;
  return Math.ceil(disk / GiB) + "G";
}

function cleanupOnSignal(cleanup: AsyncDisposableStack) {
  function cancel(signal: NodeJS.Signals) {
    void cleanup.disposeAsync().finally(() => process.kill(process.pid, signal));
  }

  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  cleanup.defer(() => {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  });
}

function boot(args: string[]) {
  const vm = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });

  return new Promise<void>((resolve, reject) => {
    let log = "";

    const timer = setTimeout(
      () => reject(new Error("Firecracker boot timed out\n" + log)),
      120_000,
    );

    function capture(chunk: Buffer) {
      log = (log + chunk.toString()).slice(-4096);

      if (log.includes("dojo-ci: loading image")) clearTimeout(timer);
      if (log.includes("dojo-ci: docker ready")) {
        clearTimeout(timer);
        resolve();
      }
    }

    vm.stdout.on("data", capture);
    vm.stderr.on("data", capture);
    vm.once("error", reject);
    vm.once("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`Firecracker stopped during startup (exit ${code})\n${log.trim()}`));
    });
  });
}

async function waitForDocker(socket: string) {
  let error: unknown;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await docker(["--host", "unix://" + socket, "version", "--format", "{{.Server.Version}}"]);
      return;
    } catch (cause) {
      error = cause;
      await sleep(100);
    }
  }
  throw new Error("Guest Docker unavailable: " + error);
}

export async function startFirecracker(batch: BatchImage) {
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    !statSync("/dev/kvm", { throwIfNoEntry: false })?.isCharacterDevice()
  ) {
    throw new Error("Firecracker requires Linux x86-64 with /dev/kvm");
  }

  const name = "dojo-ci-vm-" + randomUUID();
  const runner = "dojo-ci.local/firecracker:" + name;
  const runtime = assets(process.env.DOJO_CI_FIRECRACKER_DIR);
  const config = vmConfig(batch.workers);
  const capacity = guestCapacity(config["machine-config"]);
  const cleanup = new AsyncDisposableStack();
  cleanupOnSignal(cleanup);

  try {
    const { path } = cleanup.use(mkdtempDisposableSync("/var/tmp/dojo-vm-"));
    const socket = join(path, "docker.sock");
    writeFileSync(join(path, "vm.json"), JSON.stringify(config));

    await buildRunner(runner, runtime.length > 0);
    cleanup.defer(async () => {
      await docker(["image", "rm", runner]);
    });

    const size = await stageImage(path, { ...batch, workers: Math.min(batch.workers, capacity) });

    cleanup.defer(async () => {
      try {
        await docker(["rm", "-f", name]);
      } catch (error) {
        if (!String(error).includes("No such container")) throw error;
      }
    });

    await boot([
      "run",
      "--rm",
      "--name",
      name,
      "--network",
      "none",
      "--device",
      "/dev/kvm",
      "--mount",
      "type=bind,source=" + path + ",target=/control",
      ...runtime,
      runner,
      size,
    ]);

    cleanup.defer(await serveDocker(socket, join(path, "guest.sock")));
    await waitForDocker(socket);
    return { socket, capacity, close: () => cleanup.disposeAsync() };
  } catch (error) {
    await cleanup.disposeAsync();
    throw error;
  }
}
