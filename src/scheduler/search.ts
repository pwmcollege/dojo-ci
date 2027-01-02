import type { Config, Task } from "../types.ts";
import { MATRIX_LIMIT } from "./baseline.ts";
import { Forecast, Group, needsUnlock } from "./forecast.ts";
import { compareCost, evaluate, peak, type Candidate, type Job } from "./queue.ts";

const EXACT_SEARCH_SIZE = 65_536;
const LOCAL_SEARCH_SIZE = 1_536;

type Settings = Config["scheduler"];
type Profiles = Job[][][];

export interface SearchStats {
  method: "branch-and-bound" | "local" | "single-wave";
  evaluated: number;
  pruned: number;
}

export function tolerance(settings: Settings) {
  if (settings.objective === "speed") return 0;
  const percent = settings["tolerance-percent"];
  return settings.objective === "economy" ? Math.max(15, percent) : percent;
}

function* singlePool(
  pool: Group,
  settings: Settings,
  floor: number,
  limit: number,
  stats: SearchStats,
) {
  const parallel = settings["max-parallel"];
  const maximum = Math.min(MATRIX_LIMIT, pool.maximum);
  let byDuration = 0;
  let byBudget = 0;
  let bound = Infinity;

  for (let count = 1; count <= maximum; count++) {
    byDuration += pool.firstPeak(count - 1);
    byBudget += pool.firstPeak(count - 1, true);
    if (count < Math.max(floor, pool.minimum)) continue;

    // Even a perfect distribution must start each runner and cover the total work.
    const required = count * pool.startup + Math.max(pool.work, Math.min(byDuration, byBudget));
    if (required / parallel > bound + 1e-9) {
      stats.pruned += maximum - count + 1;
      break;
    }

    const jobs = pool.feasible(count, limit);
    if (!jobs.length) continue;
    const result = evaluate(jobs, parallel);
    bound = Math.min(bound, result.elapsed * (1 + tolerance(settings) / 100));
    stats.evaluated++;
    yield result;
  }
}

function* exactSearch(profiles: Profiles, settings: Settings, floor: number, stats: SearchStats) {
  const parallel = settings["max-parallel"];
  const toleranceFactor = 1 + tolerance(settings) / 100;
  const choices = profiles.map((options) => options.map((jobs) => evaluate(jobs, jobs.length)));
  const longest = (items: Candidate[]) => peak(items.map((x) => x.elapsed));
  const shortest = (items: Candidate[]) => Math.min(...items.map((x) => x.elapsed));
  choices.sort((a, b) => Number(a.length > 1) - Number(b.length > 1) || longest(b) - longest(a));

  const critical = peak(choices.map(shortest));
  const lowerBound = (item: Candidate) =>
    Math.max(critical, item.elapsed, item.runnerSeconds / parallel);
  for (const options of choices) {
    options.sort((a, b) => lowerBound(a) - lowerBound(b) || compareCost(a, b));
  }

  // Precompute the best possible completion of each remaining suffix.
  const suffix = Array.from({ length: choices.length + 1 }, () => ({
    low: 0,
    high: 0,
    work: 0,
    longest: 0,
  }));
  for (let i = choices.length - 1; i >= 0; i--) {
    const remaining = suffix[i + 1];
    const sizes = choices[i].map((item) => item.jobs.length);
    suffix[i] = {
      low: remaining.low + Math.min(...sizes),
      high: remaining.high + Math.max(...sizes),
      work: remaining.work + Math.min(...choices[i].map((item) => item.runnerSeconds)),
      longest: Math.max(remaining.longest, shortest(choices[i])),
    };
  }

  let fastest = Infinity;
  let fastestWork = Infinity;
  const selected: Job[] = [];

  function* visit(index: number, work: number, criticalPath: number): Generator<Candidate> {
    const remaining = suffix[index];
    const minimumWork = work + remaining.work;
    const bound = Math.max(criticalPath, remaining.longest, minimumWork / parallel);
    if (
      selected.length + remaining.low > MATRIX_LIMIT ||
      selected.length + remaining.high < floor ||
      bound > fastest * toleranceFactor + 1e-9 ||
      (bound >= fastest && minimumWork > fastestWork + 1e-9)
    ) {
      stats.pruned++;
      return;
    }

    if (index === choices.length) {
      const candidate = evaluate(selected, parallel);
      if (
        candidate.elapsed < fastest ||
        (candidate.elapsed === fastest && candidate.runnerSeconds < fastestWork)
      ) {
        fastest = candidate.elapsed;
        fastestWork = candidate.runnerSeconds;
      }
      stats.evaluated++;
      yield candidate;
      return;
    }

    for (const option of choices[index]) {
      selected.push(...option.jobs);
      yield* visit(index + 1, work + option.runnerSeconds, Math.max(criticalPath, option.elapsed));
      selected.length -= option.jobs.length;
    }
  }

  yield* visit(0, 0, 0);
}

function* neighbors(current: number[], peaks: number[][], step: number) {
  for (let i = 0; i < current.length; i++) {
    for (const delta of [-step, step]) {
      const value = current[i] + delta;
      if (value < 0 || value >= peaks[i].length) continue;
      yield current.with(i, value);
    }
  }

  // At the matrix limit, grow a slow group by shrinking a different one.
  if (step !== 1) return;
  const indices = current.map((_, i) => i);
  const growing = indices
    .filter((i) => current[i] + 1 < peaks[i].length)
    .sort((a, b) => peaks[b][current[b]] - peaks[a][current[a]]);
  const donors = indices
    .filter((i) => current[i] > 0)
    .sort((a, b) => peaks[a][current[a] - 1] - peaks[b][current[b] - 1]);

  for (const slow of growing.slice(0, 8)) {
    for (const donor of donors.slice(0, 8)) {
      if (slow === donor) continue;
      const next = current.slice();
      next[slow]++;
      next[donor]--;
      yield next;
    }
  }
}

function* localSearch(profiles: Profiles, settings: Settings, floor: number, stats: SearchStats) {
  stats.method = "local";
  const parallel = settings["max-parallel"];
  const peaks = profiles.map((options) =>
    options.map((jobs) => peak(jobs.map((job) => job.seconds))),
  );
  const minimumPeak = peaks.map((times) => Math.min(...times));
  const maximumSteps = Math.max(1, Math.floor(peak(profiles.map((group) => group.length)) / 4));

  type Visit = { position: number[]; result: Candidate };
  const seen = new Map<string, Visit>();
  const count = (position: number[]) =>
    position.reduce((total, value, i) => total + profiles[i][value].length, 0);
  const byTime = (a: Visit, b: Visit) =>
    a.result.elapsed - b.result.elapsed || compareCost(a.result, b.result);

  function assess(position: number[]) {
    const jobs: Job[] = [];
    for (let i = 0; i < profiles.length; i++) jobs.push(...profiles[i][position[i]]);
    const visit = { position, result: evaluate(jobs, parallel) };
    seen.set(position.join(","), visit);
    stats.evaluated++;
    return visit;
  }

  // Seed complete waves to escape a plateau of equally slow image groups.
  const seed = profiles.map(() => 0);
  let target = floor;
  let total = count(seed);
  while (total <= MATRIX_LIMIT) {
    if (total >= target) {
      yield assess(seed.slice()).result;
      target = (Math.floor(total / parallel) + 1) * parallel;
    }

    let index = -1;
    let gain = -Infinity;
    let size = Infinity;
    for (let i = 0; i < seed.length; i++) {
      if (seed[i] + 1 >= profiles[i].length) continue;
      const benefit = peaks[i][seed[i]] - minimumPeak[i];
      const jobs = profiles[i][seed[i]].length;
      if (benefit > gain || (benefit === gain && jobs <= size)) {
        gain = benefit;
        size = jobs;
        index = i;
      }
    }
    if (index < 0) break;
    seed[index]++;
    total = count(seed);
  }

  if (!seen.size) return;
  let current = Array.from(seen.values()).reduce((a, b) => (byTime(a, b) <= 0 ? a : b));
  for (const byCost of [false, true]) {
    const bound = current.result.elapsed * (1 + tolerance(settings) / 100);
    if (byCost) {
      for (const visit of seen.values()) {
        if (visit.result.elapsed <= bound && compareCost(visit.result, current.result) < 0)
          current = visit;
      }
    }

    const budget = byCost ? LOCAL_SEARCH_SIZE : Math.floor((2 * LOCAL_SEARCH_SIZE) / 3);
    let step = maximumSteps;
    while (step && seen.size < budget) {
      let best = current;
      for (const position of neighbors(current.position, peaks, step)) {
        const size = count(position);
        if (size < floor || size > MATRIX_LIMIT) continue;

        let candidate = seen.get(position.join(","));
        if (!candidate) {
          candidate = assess(position);
          yield candidate.result;
        }
        if (byCost) {
          if (candidate.result.elapsed <= bound && compareCost(candidate.result, best.result) < 0)
            best = candidate;
        } else if (byTime(candidate, best) < 0) best = candidate;
        if (seen.size >= budget) break;
      }
      if (best === current) step = Math.floor(step / 2);
      current = best;
    }
  }
}

export function* candidates(
  groups: Task[][],
  model: Forecast,
  floor: number,
  limit: number,
  stats: SearchStats,
) {
  const settings = model.config.scheduler;
  const pools = groups.map((group) => new Group(group, model, limit));
  const spare = MATRIX_LIMIT - pools.reduce((total, pool) => total + pool.minimum, 0);
  if (spare < 0) return;

  if (pools.reduce((total, pool) => total + pool.maximum, 0) < floor) {
    for (const pool of pools) pool.maximum = Math.min(pool.tasks.length, floor);
  }
  if (pools.length === 1) {
    yield* singlePool(pools[0], settings, floor, limit, stats);
    return;
  }

  const profiles: Profiles = [];
  let combinations = 1;
  for (const pool of pools) {
    const options: Job[][] = [];
    const high = Math.min(pool.minimum + spare, pool.maximum);
    for (let count = pool.minimum; count <= high; count++) {
      const jobs = pool.feasible(count, limit);
      if (jobs.length) options.push(jobs);
    }
    if (!options.length) return;
    profiles.push(options);
    combinations *= options.length;
  }

  const search = combinations <= EXACT_SEARCH_SIZE ? exactSearch : localSearch;
  yield* search(profiles, settings, floor, stats);
}

function unlockJobs(candidate: Candidate) {
  return candidate.jobs.filter((job) => job.tasks.some(needsUnlock)).length;
}

// Tighten the time bound as faster choices appear. Keep the cheapest
// remaining layout at each distinct completion time for the final decision.
export function choose(
  options: Iterable<Candidate>,
  baseline: Candidate | undefined,
  slack: number,
  refine?: (best?: Candidate) => Iterable<Candidate>,
) {
  let bound = baseline?.elapsed ?? Infinity;
  let frontier: Candidate[] = [];

  function* layouts() {
    yield* options;
    if (baseline) yield baseline;
  }

  for (const option of layouts()) {
    if (option.elapsed > bound) continue;
    if (
      frontier.some((other) => other.elapsed <= option.elapsed && compareCost(other, option) <= 0)
    )
      continue;

    bound = Math.min(bound, option.elapsed * (1 + slack / 100));
    frontier = frontier.filter(
      (other) =>
        other.elapsed <= bound &&
        (other.elapsed < option.elapsed || compareCost(other, option) < 0),
    );
    frontier.push(option);
  }

  frontier.sort(compareCost);
  if (!refine) return frontier.at(0);
  for (const option of refine(frontier.at(0))) {
    if (option.elapsed > bound) continue;
    bound = Math.min(bound, option.elapsed * (1 + slack / 100));
    frontier.push(option);
  }

  return frontier
    .filter((item) => item.elapsed <= bound)
    .sort((a, b) => compareCost(a, b) || unlockJobs(a) - unlockJobs(b))
    .at(0);
}
