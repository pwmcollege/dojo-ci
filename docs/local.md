# Local use

Use the CLI to check a configuration, preview the job matrix or reproduce
a failing script. For a quick start, you can validate the
[sample dojo](../test/fixture-dojo) and inspect its test plan without
installing Docker.

## Getting started

Install Node.js 26, then run these commands from the dojo-ci checkout.
The sample has five challenges and nine scripts, so you can check that
discovery works before pointing the CLI at your own dojo.

```bash
npm ci
./bin/test.sh test/fixture-dojo --validate
./bin/test.sh test/fixture-dojo --plan-only --explain
```

You can also validate the sample with
`npm run test:dojo -- test/fixture-dojo --validate`. Use `npm test` to
run dojo-ci's own test suite.

The remaining examples assume your dojo is in `../my-dojo`. Substitute
the path to your checkout and use module and challenge IDs from its
manifests. Run `./bin/test.sh --help` for the complete option list.

| Command option | What runs |
| --- | --- |
| `--validate` | Configuration, local manifests and test references |
| `--package` | Upstream package build and validation |
| `--plan-only` | Selection and matrix planning |
| `--batch PLAN ID` | One assignment from a saved plan |
| No mode option | Selected scripts followed by a combined report |

Choose one mode per invocation. Add `--platform ../pwncollege` to include
the upstream builder when validating, planning or running a dojo.
The [package check](platform.md#local-package-check) explains how to
prepare that checkout. The `--package` mode requires it.

## Preview the matrix

A preview prints the selected challenges, script count and planned jobs.
With `--explain`, the scheduler also reports its estimates and which
sequence of jobs is likely to finish last.

```bash
./bin/test.sh ../my-dojo --plan-only --explain --results ../plan
```

Use the preview when tuning [runner allocation](configuration.md#runner-allocation).
For example, compare the default schedule with one that favors elapsed
time and allows four simultaneous jobs.

```bash
./bin/test.sh ../my-dojo --plan-only --explain \
  --objective speed --max-parallel 4 --results ../speed-plan
```

A normal local run groups the selected scripts by image and runs those
groups in sequence. Workers within a group run concurrently. This keeps
one machine from preparing the same image for several matrix jobs.
The preview shows how GitHub would split the work across runners.

## Run tests

You need Docker with `linux/amd64` support and access to the images in
the dojo. If the repository uses git-crypt, unlock it before running
encrypted tests. For private images, sign in to the registry with Docker.

By default, the runner tries Docker on the host. If preflight detects an
incompatible host, the [Firecracker fallback](platform.md#firecracker-batches)
requires an x86-64 Linux host with KVM. On Windows x64, use WSL 2 with
Docker in the same distribution and check that `/dev/kvm` is available
if you need the fallback.

Run the entire dojo or select a challenge by ID.

```bash
./bin/test.sh ../my-dojo
./bin/test.sh ../my-dojo --only basics/plain-server
```

Repeat `--only` for additional IDs. Each selected challenge runs all
its available checks and solves. To inspect just the first failure,
set `--attempts 1`. A more specific module, challenge or script setting
still takes precedence over a command-line runtime default.

```bash
./bin/test.sh ../my-dojo --only basics/plain-server \
  --workers 1 --attempts 1 --results ../single-run
```

To select changes since a commit, supply a ref that exists in the dojo
checkout. This uses the same file dependency rules as an
[explicit workflow ref](workflow.md#pull-requests-and-explicit-refs).

```bash
./bin/test.sh ../my-dojo --since origin/main
```

### Run one planned batch

Use the plan from [Preview the matrix](#preview-the-matrix) to reproduce
the assignment for job `#001`. The CLI accepts the numeric ID `1`.

```bash
./bin/test.sh ../my-dojo --batch ../plan/plan.json 1 \
  --results ../batch-results
```

Keep the dojo checkout at the revision you planned. If you edit a
challenge or script, create a new plan so the worker can verify its
files against the current digests. A batch run writes a checkpoint for
that assignment. Run without `--batch` to produce a combined report.

## Results

Unless you pass `--results DIR`, the CLI writes results to a
`dojo-ci-results` directory beside the dojo checkout. Choose a different
directory for each run you want to compare.

| Path | Contents |
| --- | --- |
| `plan.json` | Selected challenges, effective settings and assignments |
| `selected.txt` | Selected challenge IDs |
| `locked-tests.txt` | Scripts that need an unavailable key |
| `untested.txt` | Challenges with no runnable scripts |
| `results-N.json` | Checkpoint for batch `N` |
| `logs/` | Script output and initialization logs, including retries |
| `summary.json` | Combined results, timing and job diagnostics |
| `summary.tsv` | One row per challenge |
| `tests.tsv` | One row per script and variant |
| `timings.json` | Estimates for a later run when history is enabled |

To plan with previous measurements, pass `--history` and write the new
plan to a separate directory.

```bash
./bin/test.sh ../my-dojo --plan-only --explain \
  --history ../dojo-ci-results/timings.json --results ../next-plan
```

## Replay a GitHub run

With the GitHub CLI authenticated for read access to the repository's
Actions logs, run the replay command from the dojo-ci checkout.

```bash
node test/replay.ts OWNER/REPO RUN_ID
```

Replay reads the archived plan from the **Read plan** step and checks the
batch reports against the original assignments. It requires those logs
to be available and does not execute any challenge scripts.

## Development

Run the TypeScript checks and test suite from a dojo-ci checkout with
development dependencies installed.

```bash
npm run typecheck
npm test
```

Integration tests use Git, git-crypt, the GitHub CLI and XZ. Build the
[fixture image](../test/fixture-image/Dockerfile) for the Docker and
Firecracker tests. It includes Node.js, `ip` and both legacy firewall
tools. The Docker suite fails if preflight skips a network check.

```bash
docker build --platform linux/amd64 -t dojo-ci/fixture:latest test/fixture-image

DOJO_CI_TEST_IMAGE=dojo-ci/fixture:latest \
  node --test test/engine-docker.test.ts test/engine-preflight.test.ts

DOJO_CI_FIRECRACKER_TEST_IMAGE=dojo-ci/fixture:latest \
  node --test test/engine-firecracker.test.ts
```

To include the publisher tests, prepare the [upstream checkout](platform.md#local-package-check).

```bash
DOJO_CI_PLATFORM=../pwncollege \
  node --test test/platform.test.ts test/generated.test.ts
```

The [Firecracker reference check](platform.md#firecracker-reference-check)
boots the upstream workspace agent separately from the batch runtime.
