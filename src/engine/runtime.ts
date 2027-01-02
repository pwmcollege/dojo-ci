import type { Config, RuntimeProfile, Task } from "../types.ts";
import { connectDocker } from "./api.ts";
import type { BatchImage } from "./firecracker/index.ts";
import { createEngine, openEngine, type Engine } from "./index.ts";
import { checkRuntime, RuntimeMismatch } from "./preflight.ts";
import { docker } from "./transport.ts";

type Mode = Config["runtime"]["engine"];

interface Runtime {
  engine: Engine;
  tasks: Task[];
  guestCapacity?: number;
  fallbackProfile?: RuntimeProfile;
}

const defaults = {
  check: checkRuntime,
  open: openEngine,
  connect: connectDocker,
  async start(batch: BatchImage) {
    const { startFirecracker } = await import("./firecracker/index.ts");
    return startFirecracker(batch);
  },
};

async function guestRuntime(
  tasks: Task[],
  cache: boolean,
  batch: BatchImage,
  tools: typeof defaults,
): Promise<Runtime> {
  const vm = await tools.start(batch);

  try {
    const guestTasks = tasks.map((task) => ({ ...task, image: "dojo-ci.local/batch:current" }));

    await tools.check(guestTasks, {
      docker: (args) => docker(["--host", "unix://" + vm.socket, ...args]),
      prepareModules: false,
    });

    const engine = createEngine(await tools.connect(vm.socket), cache);

    return {
      tasks: guestTasks,
      guestCapacity: vm.capacity,
      engine: {
        ...engine,
        name: "firecracker",
        async close() {
          try {
            await engine.close();
          } finally {
            await vm.close();
          }
        },
      },
    };
  } catch (error) {
    await vm.close();
    throw error;
  }
}

export async function openRuntime(
  tasks: Task[],
  mode: Mode,
  cache: boolean,
  batch: BatchImage,
  tools = defaults,
): Promise<Runtime> {
  let mismatch: RuntimeMismatch | undefined;

  if (mode !== "firecracker") {
    try {
      await tools.check(tasks);
    } catch (error) {
      if (mode !== "auto" || !(error instanceof RuntimeMismatch)) throw error;
      mismatch = error;
      console.log(error.message + "\nSwitching batch to Firecracker");
    }

    if (!mismatch) return { tasks, engine: await tools.open(mode, cache) };
  }

  try {
    const guest = await guestRuntime(tasks, cache, batch, tools);
    return { ...guest, fallbackProfile: mismatch?.profile };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = "Firecracker setup failed: " + message;
    throw new Error(mismatch ? mismatch.message + "\n" + reason : reason, { cause: error });
  }
}
