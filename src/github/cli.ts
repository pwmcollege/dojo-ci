import { message } from "./api.ts";
import { resolveBase } from "./base.ts";
import { collect } from "./collect.ts";
import { measurementLog, readPayload } from "./payload.ts";
import { restorePlan } from "./transfer.ts";

const [command, path, argument] = process.argv.slice(2);

try {
  switch (command) {
    case "base":
      await resolveBase(path || ".");
      break;

    case "transfer":
      restorePlan(path, argument);
      break;

    case "record":
      console.log(measurementLog(readPayload(path)));
      break;

    case "collect":
      await collect(path);
      break;

    default:
      throw new Error(`Unknown GitHub command: ${command}`);
  }
} catch (error) {
  console.error(message(error));
  process.exitCode = 1;
}
