# Configuration reference

The reusable workflow and local CLI read `.github/dojo-ci/config.yml`
from the dojo repository. All settings are optional. A missing or empty
file uses the defaults.

[Test directories](#test-directories-and-manifests) |
[Runtime](#runtime) |
[Timeouts](#timeouts) |
[Runner allocation](#runner-allocation) |
[Checkout](#checkout) |
[Storage and registries](#storage-and-registries) |
[Caching](#caching) |
[Summary](#summary)

The [JSON Schema](../schema/config.schema.json) lists the accepted
settings and values. Run the following command from a
[local checkout](../README.md#local-use) to validate the configuration
and manifest references.

```bash
./bin/solve.sh /path/to/dojo --validate
```

## Test directories and manifests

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

## Runtime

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

Only failed scripts retry. Two attempts of the same script never overlap.
When the job budget permits, pending scripts run before retries.
Under a tighter budget, each worker completes the retry sequence for its
current script before starting another.

### Initialization

If `.init` fails, the test job log shows its exit code and startup
output. On images with Python, the runner stops capturing startup output
as soon as `.init` exits.

If `.init` leaves a background process running, both engines wait up to
two seconds for a new IPv4 or IPv6 TCP listener. They read the container's
socket tables without opening a connection. The wait counts against
`init-timeout`. The script still runs if no listener appears. Check any
application-specific readiness conditions in the script itself.

For privileged challenges on images with firewall tools, preflight
checks `iptables-legacy` and `ip6tables-legacy` in fresh network
namespaces. Both commands must be able to read the filter table.

### Per-script settings

Module settings override the repository defaults for `attempts`,
`init-timeout`, `test-timeout` and `solve-timeout`. Individual challenges
can override the same settings. Set `isolate: true` at either level to
give each affected challenge its own job.

Under a challenge, use `tests` or `solves` to override a script by
filename. Each entry accepts `timeout`, `init-timeout` and `attempts`.
A `tests` entry applies to both public and private checks with that name.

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

In this example, `basics/plain-server` runs in its own job. Every script
has 45 seconds to initialize on each attempt.

| Script | Timeout per attempt | Maximum attempts |
| --- | ---: | ---: |
| `test` (public and private) | 90 seconds | 5 |
| `solve` | 30 minutes | 5 |
| `solve_slow` | 60 minutes | 2 |

## Timeouts

Script and initialization timeouts use seconds. The job timeout uses
minutes. Set a timeout to `0` to disable that timer.

This configuration leaves checks at 10 minutes and lets solves run until
they finish or GitHub stops the job.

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

With `auto`, the planner allows for all attempts, including initialization.
It divides work among the available workers and adds 10 minutes for setup
and cleanup. The minimum job budget is 60 minutes.

For example, a 60-minute solve with five attempts and 30 seconds of
initialization per attempt needs 302.5 minutes. Rounding up and adding
10 minutes gives a 313-minute job budget. Running another 10-minute test
on the same worker with the same retry policy raises that budget to
365 minutes.

[GitHub-hosted runners](https://docs.github.com/en/actions/reference/limits)
allow six hours per job. The planner can split the scripts across jobs
and combine the results. If a single script's attempts exceed the job
limit, planning reports how many fit. Adjust `attempts` for that script.

## Runner allocation

Each job uses one image. The planner can group challenges from several
modules on one runner or split tests for the same image across runners.
`max-parallel` controls how many jobs can run at once. `workers` controls
how many scripts can run at once inside each job.

The planner estimates setup, image pulls, queue time and script duration.
When prior runs are available, it accounts for retries and variation in
runtime. For a new script, it uses the first group with at least three
measurements and takes the median.

1. Scripts of the same kind in the same module
2. Scripts of the same kind across modules
3. All scripts in the dojo

Public checks, private checks and solves count as separate kinds. With
fewer than three measurements overall, the estimate is 12 seconds.

The planner measures setup time separately for jobs that use git-crypt.
It can group encrypted scripts together and fill spare capacity in those
jobs with public checks. Scripts with longer estimates start first.

| Key under `scheduler` | Default | Behavior |
| --- | --- | --- |
| `mode` | `auto` | Compare allocations or use `classic` for script counts |
| `objective` | `balanced` | `balanced`, `speed` or `economy` |
| `max-parallel` | `8` | Concurrent test jobs |
| `target-jobs` | `auto` | Desired total across images |
| `challenges-per-job` | `auto` | Desired batch size per image |
| `workers` | `auto` | Adaptive worker count or a fixed positive integer |
| `tolerance-percent` | `3` | Time tolerance, in percent |

### Scheduling objectives

| Objective | Schedule selection |
| --- | --- |
| `balanced` | Fewest runner minutes within the configured time tolerance |
| `speed` | Shortest estimated elapsed time |
| `economy` | Fewest runner minutes with at least 15% tolerance |

If the fastest estimate is 10 minutes, `balanced` allows up to 10m 18s
at the default 3% tolerance. Under the same conditions, `economy` allows
up to 11m 30s. A faster classic schedule lowers the upper bound to its
estimated duration.

```yaml
scheduler:
  objective: speed
```

The planner uses branch-and-bound search for small sets of candidate
schedules and local search for larger sets. When runner minutes are equal,
it prefers smaller downloads and fewer jobs.

Preview a schedule locally without running any scripts.

```bash
./bin/solve.sh /path/to/dojo --plan-only --explain --objective speed
```

### Workers and manual sizing

Each worker runs one script at a time. The runner assigns the longest
estimated scripts first. A worker that finishes early can take a pending
script from another worker on the same runner.

With `workers: auto`, the runner starts with up to four workers per CPU,
capped at 16. It adjusts concurrency based on CPU, memory, disk usage,
startup times and throughput. A positive integer sets a fixed limit.
Use `workers: 1` to run one script at a time per job.

Set either `target-jobs` or `challenges-per-job` to size the matrix
manually. Setting both to positive values fails validation. Manual sizing
and `mode: classic` bypass the automatic scheduling objective.

This example requests 20 jobs with up to eight running at once and
four workers per job.

```yaml
scheduler:
  target-jobs: 20
  max-parallel: 8
  workers: 4
```

If all 20 jobs are needed and eight runners are available, 12 jobs
initially wait in the queue. The actual job count depends on the number
of scripts, images, isolation settings and timeouts. Planning fails if
the required jobs exceed the [256-job matrix limit][limits].

[limits]: https://docs.github.com/en/actions/reference/limits

## Checkout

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

## Storage and registries

| Key | Default | Options |
| --- | --- | --- |
| `images.preflight` | `auto` | `auto`, `always`, `off` |
| `images.pull-policy` | `missing` | `missing`, `always` |
| `storage.disk-cleanup` | `auto` | `auto`, `always`, `never` |
| `storage.disk-reserve-gib` | `auto` | `auto` or a nonnegative number of GiB |

With `images.preflight: auto`, the planner checks selected images on
GitHub Actions. Use `always` to include local planning or `off` to defer
checks until the test job. A missing image or incompatible platform
blocks only its assigned challenges. If registry metadata is unavailable,
the runner attempts the pull through Docker.

`missing` reuses local images. `always` requests a pull on each runner.
For private GitHub Container Registry packages, add the following
secrets under `jobs.solve`. The token needs read access to the package.

```yaml
secrets:
  ghcr-username: ${{ secrets.GHCR_USERNAME }}
  ghcr-token: ${{ secrets.GHCR_TOKEN }}
```

Public GHCR packages support anonymous pulls. Local runs use existing
Docker logins. See the [secrets reference](../README.md#secrets) for
Docker Hub.

### Disk space

Image preparation overlaps with checkout and dependency installation.
Tests begin after all three steps finish.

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
[storage measurements](runtime-comparison.md).

## Caching

Each runner can reuse its own pip downloads and Docker layers. The workflow
creates no repository cache entries. Timing data from a previous successful
push informs the estimates. Every selected script still runs.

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

The following setting disables archive reuse for the Docker SDK.

```yaml
cache:
  archives: off
```

Set `cache: off` to disable all four options. Local runs and
`--plan-only` accept a timing file via `--history FILE`. Matrix jobs read
the timing data from the plan. If the plan exceeds the job output limit,
the workflow keeps the assignments and omits the timing data.

## Summary

`summary.mode` defaults to `auto`. Use `compact` for a shorter report
or `full` to include every available attempt. The
[workflow guide](workflow.md#results-and-reruns) lists the fields in
each mode and explains how reruns affect the summary.
