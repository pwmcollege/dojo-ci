import type { History, Script, Task } from "../types.ts";
import { sum } from "./queue.ts";

const DEFAULT_SECONDS = 12;
const MIN_SAMPLES = 3;

function category(scope: string, name: string) {
  return scope === "private" && /^solve(?:_|@_|$)/.test(name) ? "solve" : scope;
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function buildBaselines(scripts: Record<string, number>) {
  const samples = new Map<string, number[]>();

  function add(key: string, seconds: number) {
    const list = samples.get(key);
    if (list) list.push(seconds);
    else samples.set(key, [seconds]);
  }

  for (const [key, seconds] of Object.entries(scripts)) {
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    add("", seconds);
    const [module, , scope, name] = key.split("/");
    if (!name) continue;

    const kind = category(scope, name);
    add(kind, seconds);
    add(`${module}/${kind}`, seconds);
  }

  const medians = new Map<string, number>();
  for (const [key, values] of samples) {
    if (values.length >= MIN_SAMPLES) medians.set(key, median(values));
  }
  return medians;
}

export class Estimates {
  readonly empty: boolean;
  private readonly scripts: Record<string, number>;
  private readonly profiles: History["profiles"];
  private baselines?: Map<string, number>;

  constructor(history: History) {
    this.scripts = history.scripts ?? {};
    this.profiles = history.profiles;
    this.empty = !Object.keys(this.scripts).length && !Object.keys(this.profiles ?? {}).length;
  }

  private baseline(task: Task, script: Script) {
    this.baselines ??= buildBaselines(this.scripts);

    const module = task.key.split("/", 1)[0];
    const kind = category(script.scope, script.name);
    return (
      this.baselines.get(`${module}/${kind}`) ??
      this.baselines.get(kind) ??
      this.baselines.get("") ??
      DEFAULT_SECONDS
    );
  }

  private predict(task: Task, script: Script) {
    const key = `${task.key}/${script.id}`;
    const profile = this.profiles?.[key];
    if (!profile || profile.mean_seconds == null) {
      const seconds = this.scripts[key] || this.baseline(task, script);
      return { mean: Math.max(0.001, seconds), deviation: 0 };
    }

    const mean = profile.mean_seconds;
    const deviation = profile.deviation_seconds ?? 0;
    if (script.attempts === 1) return { mean, deviation };

    const probability = Math.min(1, profile.retry_rate ?? 0);
    const extra = profile.retry_seconds ?? 0;
    const risk = extra * Math.sqrt(probability * (1 - probability));
    return { mean: mean + probability * extra, deviation: Math.hypot(deviation, risk) };
  }

  scriptSeconds(task: Task, script: Script) {
    if (this.empty) return DEFAULT_SECONDS;
    const { mean, deviation } = this.predict(task, script);
    return Math.max(0.001, mean + deviation);
  }

  durations(task: Task) {
    if (this.empty) {
      return {
        total: DEFAULT_SECONDS * task.tests.length,
        times: Array<number>(task.tests.length).fill(DEFAULT_SECONDS),
      };
    }

    if (!this.profiles) {
      const times = task.tests.map((script) => this.scriptSeconds(task, script));
      return { total: sum(times), times };
    }

    const times: number[] = [];
    let expected = 0;
    let variance = 0;
    for (const script of task.tests) {
      const { mean, deviation } = this.predict(task, script);
      expected += mean;
      variance += deviation * deviation;
      times.push(Math.max(0.001, mean + deviation));
    }
    return { total: Math.max(0.001, expected + Math.sqrt(variance)), times };
  }
}
