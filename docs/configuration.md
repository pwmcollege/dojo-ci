# Configuration reference

Both the [reusable workflow](../.github/workflows/test.yml) and the
[CLI](local.md) read `.github/dojo-ci/config.yml` from the dojo repository.
You can omit the file entirely. If you need one setting, specify just
that setting and leave the rest at their defaults.

For example, if most checks finish in a few seconds but the solves need
up to 30 minutes, set a separate deadline for solves.

```yaml
runtime:
  solve-timeout: 1800
```

Use the [JSON Schema](../schema/config.schema.json) for editor completion.
To check the configuration against the modules, challenges and scripts
in your checkout, run `./bin/test.sh ../my-dojo --validate` from dojo-ci.

[Test directories](#test-directories) |
[Runtime](#runtime) |
[Overrides](#per-script-settings) |
[Variants](#variants) |
[Timeouts](#timeouts) |
[Runner allocation](#runner-allocation) |
[Checkout](#checkout) |
[Storage and registries](#storage-and-registries) |
[Caching](#caching) |
[Summary](#summary)

## Test directories

By default, dojo-ci searches `tests/` and `.github/tests/` for the
[public and private test directories](workflow.md#test-layout).
`tests-dir` accepts a single path or a list of paths relative to the
repository root. A custom list replaces the defaults, so include both
default paths if you want to add a third location.

```yaml
tests-dir:
  - tests
  - .github/tests
  - additional-tests
```

## Runtime

| Key under `runtime` | Default | Meaning |
| --- | --- | --- |
| `engine` | `auto` | Execution engine for the batch |
| `attempts` | `5` | Maximum attempts per script |
| `init-timeout` | `30` | Seconds per initialization |
| `test-timeout` | `600` | Seconds per public or private check |
| `solve-timeout` | Inherited | Seconds per solve, defaults to `test-timeout` |
| `timeout-minutes` | `auto` | Job timeout in minutes |
| `require-solve` | `false` | Require a solve for each selected challenge |

In `auto` mode, the runner checks the host and uses the Docker API when
it can connect to a local socket. It can also use the Docker CLI. If
the host cannot provide the required [workspace profile](platform.md#linux-capabilities),
the whole batch moves to [Firecracker](platform.md#firecracker-batches)
before any script runs.

| `runtime.engine` | Execution path |
| --- | --- |
| `auto` | Check the host and choose the runtime for this batch |
| `docker` | Require the host Docker API over a local Unix socket |
| `cli` | Require the host Docker CLI |
| `firecracker` | Start a VM for the batch and use Docker inside it |

Use `--engine` to select a runtime for a [local run](local.md#run-tests).
An explicit choice makes a failed preflight easier to reproduce because
the runner cannot switch engines.

### Runtime preflight

Each batch checks the initializer and learner profiles for its image.
When the image includes `ip`, the runner also checks that it can create
and delete a network namespace. Images with firewall tools must support
both `iptables-legacy` and `ip6tables-legacy` in fresh namespaces.

On hosts with `modprobe`, the runner tries to load missing filter modules
before testing those operations. A profile mismatch, a rejected CPU quota
or an unsupported kernel operation can trigger the automatic VM fallback.
The guest repeats preflight. If that fails, the job log includes both
the host and guest errors.

A registry error, a missing tool in the image or an unreachable Docker
daemon stops setup. The `images.preflight` setting covers registry
checks during planning and has no effect on these runtime checks.

### Initialization

If the initializer leaves a background process running, the runner
allows up to two seconds of the remaining initialization budget for a
new TCP listener to appear. This wait is advisory. A challenge that
starts no server can proceed to its script.

For a test that depends on a particular service, set `ready-port` to its
TCP port. After initialization the runner waits up to 30 seconds for a
listener that accepts IPv4 connections on `127.0.0.1`. A timeout fails
the attempt before the script starts.

The runner reads the socket tables, which leaves the first connection
available to the test. For an IPv6 wildcard listener, the image needs
`ss` so the runner can check whether that socket also accepts IPv4.

## Per-script settings

Put shared defaults under `runtime`, then override them by module,
challenge or filename. The most specific value for each setting wins.
A script inherits any settings you leave out.

| Scope | Available fields |
| --- | --- |
| Module | `attempts`, `isolate` and the three stage timeouts |
| Challenge | Module settings plus `variants`, `tests` and `solves` |
| Script | `timeout`, `init-timeout`, `ready-port` and `attempts` |

The stage timeouts are `init-timeout`, `test-timeout` and `solve-timeout`.
Use the IDs from the dojo manifests and the full script filename.
A `tests` entry applies to both public and private checks with that
name. Each `solves` entry applies to one private solve.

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
            ready-port: 80
            timeout: 90

        solves:
          solve_slow:
            timeout: 3600
            attempts: 2
```

Here, every script in `basics` has 45 seconds to initialize. The
`plain-server` challenge runs apart from other challenges, and both
checks named `test` wait for port 80. The ordinary `solve` script inherits
the repository default, while `solve_slow` gets an hour per attempt.

| Script | Time per attempt | Maximum attempts |
| --- | ---: | ---: |
| `test` (public or private) | 90 seconds | 5 |
| `solve` | 30 minutes | 5 |
| `solve_slow` | 60 minutes | 2 |

A solve inherits the effective `test-timeout` only when no scope specifies
a `solve-timeout`. In this example, changing the module's `test-timeout`
would leave the 30-minute solve default in place.

## Variants

Each top-level variant directory has a name beginning with an underscore.
The runner combines its files with the common challenge files and runs
each script against that tree. The default covers all variants. A
challenge without variants runs each script once, subject to retries.

To choose a subset, list the directory names under the challenge.

```yaml
modules:
  basics:
    challenges:
      plain-server:
        variants: [_alpha, _beta]
```

Set `variants: workspace` to choose one variant using the platform's
selection algorithm. The synthetic user and challenge IDs stay constant
across attempts, and local aliases share the owner's challenge ID.
The runner ignores `__pycache__` directories when it discovers variants,
packages files and checks for changes.

## Timeouts

Initialization and script timeouts use seconds. A value of `0` disables
that stage's timer. For a finite timeout the runner sends `SIGTERM` at
the deadline, followed by `SIGKILL` ten seconds later if the process
is still running.

The job timeout applies to the entire matrix job, including setup and
retries. To keep the default ten-minute limit on checks while letting
solves run until they finish or GitHub stops the job, use the following
settings.

```yaml
runtime:
  solve-timeout: 0
  timeout-minutes: 0
```

| `runtime.timeout-minutes` | Job timeout |
| --- | --- |
| `auto` | Estimate a budget for each batch |
| `0` | Use the GitHub-hosted job limit |
| Positive integer | Request that many minutes for each job |

In `auto` mode, the planner budgets for every allowed attempt, including
initialization and any explicit readiness wait. It distributes that work
across the planned workers, rounds up to whole minutes and adds 10 minutes
for setup and cleanup, or 15 minutes for a planned Firecracker batch.
The minimum calculated timeout is 60 minutes. An uncapped stage defers
to the hosted job limit.

For example, a one-hour solve with five attempts and 30 seconds of
initialization per attempt needs 302.5 minutes before job overhead.
That gives a Docker batch a 313-minute budget. A second script with
five ten-minute attempts on the same worker would push the budget to
365 minutes, beyond the [six-hour limit][limits].

The planner can split the scripts across jobs and merge the results.
If a single script exceeds the limit on its own, the planning error
reports how many full attempts fit. Reduce `attempts` for that script
or adjust its timeout.

## Runner allocation

A **job** runs one batch on a GitHub runner. A **worker** runs one
script at a time inside that job. To reduce the number of runners in
use, lower `max-parallel`. If a single runner runs short of memory,
lower `workers` instead.

| Key under `scheduler` | Default | Meaning |
| --- | --- | --- |
| `objective` | `balanced` | How to compare candidate schedules |
| `max-parallel` | `8` | Concurrent matrix jobs |
| `target-jobs` | `auto` | Desired job count across all images |
| `challenges-per-job` | `auto` | Desired number of challenges per job |
| `workers` | `auto` | Maximum simultaneous scripts per job |
| `tolerance-percent` | `3` | Extra elapsed time allowed, in percent |

### Scheduling objectives

| Objective | Preferred schedule |
| --- | --- |
| `balanced` | Fewest runner minutes within the configured tolerance |
| `speed` | Shortest estimated elapsed time |
| `economy` | Fewest runner minutes with a tolerance of at least 15% |

For a fastest estimate of 10 minutes, `balanced` considers schedules
up to 10m 18s at the default tolerance. A schedule that saves a runner
and finishes in 10m 12s can win. The planner also compares against a
baseline balanced by script count and uses the tighter time bound.

```yaml
scheduler:
  objective: speed
```

The [scheduler](architecture.md#scheduling) accounts for image pulls,
worker capacity, retries and the cost of unlocking encrypted files.
It learns separate setup costs for Docker and Firecracker, so a slow VM
boot does not inflate the estimate for a later Docker batch.

### Workers and manual sizing

With `workers: auto`, the runner starts with a ceiling of four workers
per CPU, up to 16. It adjusts concurrency using CPU, memory, disk usage,
startup cost and throughput. A positive integer sets a fixed ceiling.
In a VM, guest CPU and memory also limit concurrency.

You can request a job count with `target-jobs` or a batch size with
`challenges-per-job`. Choose one. A positive value for both fails
validation. Use `auto` or `0` to restore automatic sizing.

```yaml
scheduler:
  target-jobs: 20
  max-parallel: 8
  workers: 4
```

If the plan has 20 jobs and eight runners are available, 12 jobs
initially wait in the queue. The final job count depends on how many
scripts and images the selection contains, which challenges need their
own jobs, and whether each batch fits its timeout. GitHub allows up to
[256 jobs in a matrix][limits].

Set `isolate: true` on a challenge to keep other challenges out of its
jobs. On a module, it applies to each challenge separately. Preview
the result with `./bin/test.sh ../my-dojo --plan-only --explain`.

## Checkout

The planner checks out the full repository. Matrix jobs default to
`checkout.mode: auto`, which uses sparse checkout for the assigned
challenge directories, scripts, manifests and symlink targets. If the
planner cannot resolve the required paths, or the dojo uses submodules,
the job checks out the full repository with its direct submodules.

Use `checkout.include` for dependencies that scripts access indirectly.
To request a full checkout for every job, set `checkout.mode: full`.

```yaml
checkout:
  include:
    - shared/
    - scripts/
```

Jobs that unlock files also need git-crypt metadata and the paths managed
by git-crypt. An encrypted path in `checkout.include` makes every test
job require the [repository key](workflow.md#repository-secret).

## Storage and registries

| Key | Default | Values |
| --- | --- | --- |
| `images.preflight` | `auto` | `auto`, `always`, `off` |
| `images.pull-policy` | `missing` | `missing`, `always` |
| `storage.disk-cleanup` | `auto` | `auto`, `always`, `never` |
| `storage.disk-reserve-gib` | `auto` | `auto` or a nonnegative number of GiB |

The publisher resolves image tags across the dojo during packaging.
An error at that stage stops the build. The planner then checks the
Linux amd64 manifests of images with tests. A confirmed missing image
or unsupported platform at this stage blocks its dependent challenges
while other jobs can still run.

With `images.preflight: auto`, this second check runs for packaged
plans. Use `always` to include plans made without the publisher or
`off` to defer the check to the runner. When registry metadata is
incomplete, the runner tries the pull.

The default pull policy reuses an available Linux amd64 image. Set
`images.pull-policy: always` to request a pull in each job. All attempts
in a batch use the same prepared image.

### Registry access

Public images can use anonymous pulls. For private packages on GitHub
Container Registry, add the following mapping under `jobs.test` in
the caller. The token needs read access to the package. Omit
`ghcr-username` to use `github.actor`.

```yaml
secrets:
  ghcr-username: ${{ secrets.GHCR_USERNAME }}
  ghcr-token: ${{ secrets.GHCR_TOKEN }}
```

For Docker Hub, pass `dockerhub-username` and `dockerhub-token`.
See [workflow secrets](../README.md#secrets) for all supported names.

### Disk space

The runner measures free space on the filesystem that holds the active
image store. Two paths on the same device share capacity, so a separate
`/mnt` path contributes extra space only if it uses a different device.

When prior measurements are unavailable, the estimate for containerd
allows twice the compressed download size and 128 MiB per worker for
writes. Set `storage.disk-reserve-gib` to replace the automatic write
reserve with a fixed amount for the job.

With `storage.disk-cleanup: auto`, a GitHub-hosted Linux runner removes
unused SDKs if the estimated footprint exceeds available space. It then
measures again. If the download and any explicit reserve still cannot
fit, the job fails before pulling. Set `always` to request cleanup for
each job or `never` to skip it. Local runs skip SDK cleanup.

## Caching

The workflow uses runner-local files and the previous run's measurements.
It creates no repository cache entries.

| Key under `cache` | `auto` (default) | `off` |
| --- | --- | --- |
| `archives` | Reuse challenge archives in memory | Rebuild per attempt |
| `dependencies` | Use the runner's npm cache | Use a job-specific cache |
| `history` | Read and record timing history | Skip history |

The runner keeps up to 128 MiB of challenge archives in memory and
streams larger trees to Docker. To disable archive reuse alone, set
`cache.archives` to `off`.

```yaml
cache:
  archives: off
```

Setting `cache: off` disables all three options and requests fresh images.
An explicit `images.pull-policy` takes precedence. Disabling history
also removes the baseline for [automatic pushes](workflow.md#automatic-pushes),
so those pushes run the full suite.

## Summary

| `summary.mode` | Contents |
| --- | --- |
| `auto` (default) | Results, tests, retries, failures and runner statistics |
| `compact` | Totals, errors, failures, flaky scripts and module solve times |
| `full` | All available attempt details, including first-attempt passes |

See [results and reruns](workflow.md#results-and-reruns) for the timing
columns and how to interpret missing results.

[limits]: https://docs.github.com/en/actions/reference/limits
