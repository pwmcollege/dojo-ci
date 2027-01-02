# Consumer setup

Start with [the reusable workflow](../README.md#usage) in
`.github/workflows/solve.yml`. The caller controls when the workflow runs.
Use `.github/dojo-ci/config.yml` for repository settings.

## Upgrading

For local runs, install the Docker SDK with
`python3 -m pip install --upgrade -r requirements.txt`.

### From v1.3

The workflow accepts three selection inputs. Keep `mode`, `base-ref`
and `only` under `jobs.solve.with` if you use them. Move persistent options
to the config file and give the caller `actions: read` and `contents: read`.

| Previous input | Configuration |
| --- | --- |
| `tests-dir` | `tests-dir`. Omit it for both default locations |
| `attempts`, `init-timeout`, `test-timeout` | Same keys under `runtime` |
| `require-solve` | `runtime.require-solve` |
| `timeout-minutes: 0` | Remove for automatic estimates |
| `max-parallel`, `workers` | Same keys under `scheduler` |
| `target-jobs`, `challenges-per-job` | Same keys under `scheduler` |
| `isolate` | Set `isolate: true` on each module or challenge |
| `pull-policy` | `images.pull-policy` |
| `disk-cleanup`, `disk-reserve-gib` | Same keys under `storage` |
| `free-disk-space: true` | `storage.disk-cleanup: always` |
| `summary-mode` | `summary.mode` |
| `retention-days` | Remove. The workflow uploads no artifacts |
| `runner`, `python-version`, `dojo-ci-ref` | Remove |

Use numbers and booleans in `config.yml` instead of quoted strings.
A numeric `timeout-minutes: 0` now leaves the job deadline to GitHub.
The workflow uses `ubuntu-latest`, Python `3.x` and scripts from the
reusable workflow revision.

Check which revision `@v1` resolves to before migrating an existing caller.

## Test layout

Both `tests/` and `.github/tests/` are searched by default. Public and
private scripts can live in separate roots. For example, a challenge can
have a public check, a private check and two solutions.

```text
tests/public/basics/plain-server/test
.github/tests/private/basics/plain-server/test
.github/tests/private/basics/plain-server/solve
.github/tests/private/basics/plain-server/solve_slow
```

Each script needs a shebang. Scripts run as UID 1000 in `/home/hacker`.
The summary lists public tests, private tests and private solves in that
order, then sorts each group by filename. Scripts run independently in
fresh containers. Scripts for the same challenge can overlap or run in
separate jobs. Each script must set up its own test state.

Shared scripts can use symlinks. Keep tests outside challenge directories,
which ship to students in full, including dotfiles.

### Private tests

For a new git-crypt setup, initialize it in the dojo repository. Add rules
for the private directories you use.

```bash
git-crypt init
```

```gitattributes
tests/private/** filter=git-crypt diff=git-crypt -text
.github/tests/private/** filter=git-crypt diff=git-crypt -text
```

Put those rules in `.gitattributes`. The `-text` attribute disables line
ending conversion for encrypted files. If the repository ignores hidden
directories, include `.git-crypt/` explicitly. Check the encrypted file
list with `git crypt status -e`.

### Repository secret

Set `GIT_CRYPT_KEY` to the base64-encoded git-crypt key. Run this command
from the dojo repository with the GitHub CLI authenticated.

```bash
git-crypt export-key - | base64 | tr -d '\n' | gh secret set GIT_CRYPT_KEY
```

Add this block under `jobs.solve` in the caller.

```yaml
secrets:
  git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Only jobs assigned encrypted scripts or dependencies install and run
git-crypt. Plaintext private tests and solves run without a key.
On pushes, a missing key fails the combined check if selected work
requires it. Fork pull requests without a key skip locked private scripts.
With `runtime.require-solve: true`, a selected challenge without a runnable
solve fails coverage, even when every check passes.

## Selection

The first matching row determines which challenges run.

| Condition | Selection |
| --- | --- |
| `only` | Listed `module/challenge` IDs, duplicates removed |
| `mode: all` | Full suite |
| Explicit `base-ref` | Changes since the supplied ref |
| Pull request | Changes since the base commit |
| Branch push | Last successful push for this workflow and branch |
| No usable base | Full suite |

The planner reads the caller's
[workflow runs](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow).
Failed or canceled pushes leave the comparison commit unchanged. Manual
runs, scheduled runs and pull requests never advance it. A rerun considers
only earlier run numbers. If there is no usable successful push in the
branch history, the planner selects the full suite.

An unknown challenge ID or an unresolved explicit `base-ref` fails planning.
Changing `dojo.yml` selects the full suite. Changing `module.yml` selects
that module. Changes to shared files and symlink targets select dependent
challenges. Script timeout changes select only affected challenges.
Changing `runtime.engine` selects the full suite. Adjusting the scheduler
objective or summary mode alone requires no test jobs.

### Manual and scheduled runs

The reusable workflow supports `workflow_call`. This caller adds a daily
full run at 02:00 UTC and a manual selection field.

```yaml
name: solve

on:
  schedule:
    - cron: "0 2 * * *"

  workflow_dispatch:
    inputs:
      only:
        description: Challenge IDs
        type: string

permissions:
  actions: read
  contents: read

jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    with:
      mode: all
      only: ${{ inputs.only || '' }}
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Enter space-separated IDs such as `basics/plain-server basics/shared-server`
for a subset. Leave the field empty for the full suite.

## Configuration

The [JSON Schema](../schema/config.schema.json) describes the settings in
`.github/dojo-ci/config.yml`. Use `./bin/solve.sh /path/to/dojo --validate`
from a dojo-ci checkout to check configuration and manifest references.

### Test directories and manifests

`tests-dir` accepts a path or a list. A custom value replaces the default
search roots. Include both defaults explicitly to add a third location.

```yaml
tests-dir:
  - tests
  - .github/tests
  - additional-tests
```

By default, `manifest.mode` is `strict`. IDs in `module.yml` and
`challenge.yml` must match their parent entries. In `compat` mode, a legacy
ID that conflicts with no sibling produces a warning and the parent ID
wins. Invalid fields and ambiguous IDs still fail validation.

### Runtime

| Key under `runtime` | Default | Unit or behavior |
| --- | --- | --- |
| `engine` | `auto` | Docker client for running scripts |
| `attempts` | `5` | Maximum attempts per script |
| `init-timeout` | `30` | Seconds per initialization |
| `test-timeout` | `600` | Seconds per test attempt |
| `solve-timeout` | Inherit `test-timeout` | Seconds per solve attempt |
| `timeout-minutes` | `auto` | Job budget in minutes |
| `require-solve` | `false` | Require one runnable solve per challenge |

`runtime.engine: auto` uses the Docker SDK for Python when it can reach
Docker through a local Unix socket. If the SDK or socket is unavailable,
the runner falls back to the Docker CLI. Use `docker` to require the SDK
or `cli` to use the CLI directly. Each attempt runs in a fresh container.

Only failed scripts retry. Attempts for the same script never overlap.
The runner queues retries behind pending scripts when the job budget
allows. Tight deadlines preserve the planned challenge order and keep
each retry sequence on its worker.

On images with Python, the runner captures output through the exit of
`.init`. Failed initialization attempts include the exit code and startup
output in the test job log.

If `.init` leaves a background process running, both engines allow up to
two seconds for a new IPv4 or IPv6 TCP listener to appear. The runner
checks the container's socket tables without opening a connection. The
wait counts toward initialization and respects the remaining
`init-timeout`. Scripts still run if no listener appears. Tests that
require application-specific readiness should check it themselves.

For privileged challenges on images with firewall tools, preflight
checks `iptables-legacy` and `ip6tables-legacy` in fresh network
namespaces. Both commands must be able to read the filter table.

Module and challenge settings override the corresponding repository
defaults. Both accept `attempts`, `init-timeout`, `test-timeout`,
`solve-timeout` and `isolate`. A challenge can also override individual
scripts in `tests` and `solves` by filename. Each script accepts `timeout`,
`init-timeout` and `attempts`. A `tests` entry applies to both public and
private checks with that name.

```yaml
runtime:
  solve-timeout: 1800

modules:
  basics:
    init-timeout: 45

    challenges:
      plain-server:
        isolate: true

        tests:
          test:
            timeout: 90

        solves:
          solve_slow:
            timeout: 3600
            attempts: 2
```

Here `basics/plain-server` gets a dedicated job. Its `solve` script
inherits 1,800 seconds, while `solve_slow` gets 3,600 seconds and two
attempts. Both scripts get 45 seconds for initialization per attempt.

### Timeouts

Set an initialization or script timeout to `0` to remove that timer. For
example, this leaves ordinary tests at ten minutes and lets solves run
until they finish or GitHub stops the job.

```yaml
runtime:
  solve-timeout: 0
  timeout-minutes: 0
```

| `runtime.timeout-minutes` | Behavior |
| --- | --- |
| `auto` | Estimate each job's budget. Defer to GitHub for an uncapped stage |
| `0` | Use GitHub's job limit |
| Positive integer | Use that many minutes for each test job |

Automatic budgeting counts every permitted initialization and script
attempt, distributes the work among available workers, then adds ten
minutes for overhead. The minimum estimate is 60 minutes.

A 60-minute solve with five attempts and 30 seconds of initialization
per attempt has a 313-minute budget. One additional ten-minute test with
the same retry policy would bring the total to 365 minutes. The planner
can place the scripts in separate jobs and combine their results.

[GitHub-hosted runners](https://docs.github.com/en/actions/reference/limits)
allow six hours per job. If a single bounded script's attempts cannot fit,
planning reports the script and how many attempts would fit. Set the
desired retry count explicitly.

### Runner allocation

Each job uses one image. Challenges from different modules can share a
job, and one image can span several jobs. The scheduler estimates
setup, image pulls, script runtime and queueing. When historical data is
available, it also accounts for variation in runtime and the likelihood
and cost of retries. For new scripts, it uses the median for the same
kind of test in the module, then across modules. Each median needs three
samples. The fallback is the overall median or 12 seconds without enough
samples.

When a suite uses git-crypt, the planner also compares schedules that
group encrypted scripts together. Public checks can fill unused slots
in those jobs. The planner tracks setup times separately for jobs that
unlock files and jobs that skip that step. Script durations determine
launch order regardless of visibility.

| Key under `scheduler` | Default | Behavior |
| --- | --- | --- |
| `mode` | `auto` | Compare allocations or use `classic` for script counts |
| `objective` | `balanced` | `balanced`, `speed` or `economy` |
| `max-parallel` | `8` | Concurrent test jobs |
| `target-jobs` | `auto` | Desired total across images |
| `challenges-per-job` | `auto` | Desired batch size per image |
| `workers` | `auto` | Adaptive worker count or a fixed positive integer |
| `tolerance-percent` | `3` | Time tolerance, in percent |

#### Scheduling objectives

| Objective | Schedule selection |
| --- | --- |
| `balanced` | Fewest runner minutes within the configured time tolerance |
| `speed` | Shortest estimated elapsed time |
| `economy` | Fewest runner minutes with at least 15% tolerance |

If the fastest schedule takes ten minutes, `balanced` considers schedules
up to 10m 18s at the default 3% tolerance. `economy` allows up to 11m 30s.
A feasible classic schedule still caps the estimated elapsed time.

```yaml
scheduler:
  objective: speed
```

The planner uses branch-and-bound search for small sets of possible
allocations and local search for larger ones. When runner time is equal, it
prefers smaller downloads and fewer jobs. Preview an objective locally with
`./bin/solve.sh /path/to/dojo --plan-only --explain --objective speed`.

#### Workers and manual sizing

Each worker runs one script at a time. The runner assigns the longest
estimated scripts first. A worker that finishes early can take a pending
script from another worker on the same runner.

With `workers: auto`, the runner starts with up to four workers per CPU,
capped at 16. It adjusts concurrency based on CPU, memory, disk usage,
startup times and throughput. A positive integer sets a fixed limit.
Use `workers: 1` to run one script at a time per job.

Use `target-jobs` or `challenges-per-job` for manual sizing. Both bypass
the automatic objective, as does `mode: classic`. This example requests
20 jobs with up to eight active at once.

```yaml
scheduler:
  target-jobs: 20
  max-parallel: 8
  workers: 4
```

With 20 eligible jobs and eight runners available, 12 jobs queue at the
start. The total can differ from the target when the selection is small,
images differ, or timeouts require more jobs. The
[GitHub matrix limit](https://docs.github.com/en/actions/reference/limits)
is 256 jobs. If mandatory assignments exceed it, planning fails before
dispatch.

### Checkout

The planning job reads the complete repository. By default, test runners
check out assigned challenge directories, assigned scripts, manifests
and referenced symlink targets. Jobs that unlock files also check out
git-crypt metadata and all paths managed by git-crypt, including private
test roots that contain encrypted files. Use `checkout.include` for
shared files accessed indirectly. An encrypted include requires an
unlock in every test job.

```yaml
checkout:
  mode: auto
  include:
    - shared/
    - scripts/
```

`checkout.mode` accepts `auto`, `sparse` and `full`. If the planner
cannot resolve the paths needed for sparse checkout, it falls back to a
full checkout.

### Storage and registries

| Key | Default | Options |
| --- | --- | --- |
| `images.preflight` | `auto` | `auto`, `always`, `off` |
| `images.pull-policy` | `missing` | `missing`, `always` |
| `storage.disk-cleanup` | `auto` | `auto`, `always`, `never` |
| `storage.disk-reserve-gib` | `auto` | `auto` or a nonnegative number of GiB |

Automatic preflight checks selected images during hosted planning. Use
`always` to include local planning, or `off` to defer checks until the job.
A confirmed missing image or incompatible platform affects its own
challenges. Other images can still run. Unknown metadata leaves the pull
to Docker.

`missing` reuses local images. `always` requests a pull on each runner.
For private GitHub Container Registry packages, pass a token with package
read access in the caller.

```yaml
secrets:
  git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
  ghcr-username: ${{ secrets.GHCR_USERNAME }}
  ghcr-token: ${{ secrets.GHCR_TOKEN }}
```

Public GHCR packages support anonymous pulls. Local runs use existing
Docker logins. See the [secrets reference](../README.md#secrets) for
Docker Hub.

Each job can prepare its image while checkout and dependency installation
are still running. Tests start once all three steps finish.

The runner measures free space on the filesystem backing the active image
store. Paths on the same device share capacity, including `/mnt` on some
hosts. When the registry provides a `linux/amd64` digest, jobs use that
revision for the run.

Cleanup estimates use prior disk measurements when available. Without
them, the runner allows twice the compressed download size on containerd
and reserves 128 MiB per active worker for writes. Use `disk-reserve-gib`
to set a fixed reserve for the job. Estimated extraction and write costs
can trigger cleanup. The pre-pull check fails only when the download and
any explicit reserve exceed the available space.

GitHub-hosted Linux runners can remove unused SDKs when space is short
and measure free space again. Use `always` for cleanup before every job
or `never` to skip it. Local runs skip SDK cleanup. See the
[storage measurements](runtime-evaluation.md).

### Caching

The workflow creates no repository cache entries. Each runner can reuse
its own pip downloads and Docker layers. When available, timing data from
the previous successful branch push helps estimate the next run. Missing
history changes only the estimates. Every selected script still runs.

| Key under `cache` | `auto` (default) | `off` |
| --- | --- | --- |
| `archives` | Reuse challenge files in memory | Rebuild each archive |
| `dependencies` | Use the local pip cache | Bypass the pip cache |
| `images` | Reuse local images per pull policy | Request a fresh pull |
| `history` | Read previous job timings | Skip timing history |

The SDK reuses challenge archives across scripts and retries in a job.
The runner keeps up to 128 MiB of archives in memory and drops each
entry when its challenge finishes. It processes larger archives without
caching them. The Docker CLI rebuilds archives for each attempt.

To disable archive reuse, set `cache.archives` to `off`.

```yaml
cache:
  archives: off
```

Set `cache: off` to disable all four options. Local runs and
`--plan-only` accept a timing file via `--history FILE`. Matrix jobs read
the timing data from the plan. If the plan exceeds the job output limit,
the workflow keeps the assignments and omits the timing data.

## Results and reruns

The final `challenges` job publishes one GitHub summary. Callers need
`contents: read` for checkout and `actions: read` to retrieve batch
results from the run's [job logs](https://docs.github.com/en/rest/actions/workflow-jobs).
The workflow transfers its plan through job outputs. Job results stay in
the normal Actions logs. There are no downloadable workflow artifacts.

A failed script or missing result fails the combined check. A failed job
does not cancel the other jobs. A rerun of failed jobs reuses successful
results from the same plan. A new plan gets a new set of results.

If a step log is unavailable, the collector retries it and then reads the
job log. **Job errors** lists affected batches and distinguishes missing
reports from GitHub CLI errors. Other batches keep their results.

| `summary.mode` | Contents |
| --- | --- |
| `auto` | Results, timing, tests, retries, failures and runner statistics |
| `compact` | Totals, errors, failures, flaky scripts and module timing |
| `full` | All available attempt details, including first-attempt passes |

The summary fits complete groups of rows within the
[GitHub step summary limit](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#step-isolation-and-limits).
Use the job log to investigate a failure.

The **Tests** table lists public checks, private checks and solutions.
**Init** and **Script** show the final attempt. **Total** includes every
attempt, setup and cleanup. The two solve timing tables include only
successful solve execution in their totals. Multiple solutions appear
under one challenge, with a separate row for each solution.

**Attempt details** identifies initialization errors, infrastructure
failures, script failures and timeouts during initialization or execution.
**Runner statistics** lists job sizes, worker counts, image pull times,
setup and execution times, and disk usage.

See [workflow outputs](../README.md#outputs) for downstream jobs.
