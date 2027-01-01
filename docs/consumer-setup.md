# Consumer setup

## Test layout

```text
tests/private/<module>/<challenge>/solve
tests/private/<module>/<challenge>/solve_*
tests/public/<module>/<challenge>/test
tests/public/<module>/<challenge>/test_*
```

Tests run as UID 1000 from `/home/hacker`. Each file requires a shebang.
Symlinks support shared tests. Challenge directories ship to students in full,
including dotfiles. Test files belong outside those directories.

| Test | Pass condition |
| --- | --- |
| Private | Flag in output |
| Public | Exit 0 and no flag in output |

The default test root is `tests`. A custom `tests-dir` requires a matching
git-crypt path in `.gitattributes`.

## Private tests

```bash
git-crypt init
printf '\ntests/private/** filter=git-crypt diff=git-crypt -text\n' >> .gitattributes
```

The leading newline separates existing rules. The `-text` attribute disables
line-ending conversion for encrypted files.

For repositories that ignore dot-directories, include `.git-crypt/` explicitly.

```bash
printf '!.git-crypt/\n' >> .gitignore
```

Only private tests should appear in the encrypted file list.

```bash
git crypt status -e
```

## Repository secret

`GIT_CRYPT_KEY` contains the base64-encoded repository key. It decrypts all
files tracked by git-crypt.

```bash
git-crypt export-key /tmp/dojo.key
base64 < /tmp/dojo.key | tr -d '\n' | gh secret set GIT_CRYPT_KEY --repo OWNER/DOJO
shred -u /tmp/dojo.key
```

For local access through GPG, use `git-crypt add-gpg-user <fingerprint>`.

## Workflow

Create `.github/workflows/solve.yml` in the dojo repository.

```yaml
name: solve

on:
  pull_request:
  push:
    branches-ignore: [main]

permissions:
  actions: read
  contents: read

concurrency:
  group: solve-${{ github.event_name }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

The default revision for actions and scripts is the workflow commit.
`dojo-ci-ref` overrides that revision for all jobs.

## Selection

The planner validates the full manifest before selecting challenges.
The first matching row determines scope.

| Condition | Selection |
| --- | --- |
| Nonempty `only` | Listed challenge IDs, duplicates removed |
| `mode: all` | Full suite |
| Explicit `base-ref` in `auto` mode | Changes since the supplied ref |
| Pull request | Changes since the base commit |
| Branch push | Changes since the last successful push run of this workflow on the same branch |
| No usable base | Full suite |

The planner reads [workflow runs](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow)
in the calling repository. It uses the caller's token permissions. Private
repositories need `actions: read` for run history and `contents: read` for checkout.

Failed or canceled pushes leave the comparison commit unchanged. Manual runs,
scheduled runs and pull requests never advance it. A rerun considers only
earlier run numbers. If the lookup fails, no push has succeeded yet, or the
commit is no longer in the branch history, the planner selects the full suite.

Unknown challenge IDs and an unresolved explicit `base-ref` fail planning.
Shared test files and symlink targets select dependent challenges.
The summary denominator includes every challenge in the manifest.

Fork pull requests without the key skip locked private tests. Challenges
with public tests remain runnable. `require-solve: "true"` requires a usable
private test for each selected challenge, including selections that produce
no test jobs.

## Manual and scheduled runs

Configure triggers in the caller. The reusable workflow accepts
`workflow_call` only. This caller adds **Run workflow** and a daily full
run at 02:00 UTC on the [default branch](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).

```yaml
name: solve

on:
  pull_request:
  push:
    branches-ignore: [main]
  schedule:
    - cron: '0 2 * * *'
  workflow_dispatch:
    inputs:
      only:
        description: Challenge IDs
        type: string
        default: ''
      max-parallel:
        description: Concurrent jobs
        type: number
        default: 0

permissions:
  actions: read
  contents: read

jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    with:
      mode: ${{ github.event_name == 'schedule' && 'all' || 'auto' }}
      only: ${{ inputs.only || '' }}
      max-parallel: ${{ inputs.max-parallel || 0 }}
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

For a manual subset, enter space-separated IDs such as
`basics/plain-server basics/shared-server`. Leave the field empty to run
the full suite on a manual dispatch without a comparison ref.

## Required check

Use `solve / challenges` as the required status check for the caller above.
The final job collects all matrix results. Individual test job names vary
with the effective image and batch assignment.

For pull-request-only branches, deployment can run on push to `main`
after the required check passes. Ruleset bypass permissions determine
whether administrators can skip the check.

## Runner allocation

Each job runs one effective image. A challenge-level image overrides the
module image, which overrides the dojo image. Different tags, digests and
registries stay separate. Multiple modules can share a job.

1. Reserve one job per selected runnable ID in `isolate` and one per remaining
   image. A known ID outside the selection adds no work.
2. When slots permit, split challenges with different runtime checks and
   give each challenge with at least 32 scripts its own job.
3. Size the remaining groups by test count, targeting 32 scripts per job.
   Place larger suites first and balance the script totals across batches.
   Tests and retries for one challenge stay together.

### Manual job count

Use `target-jobs` for a desired total. This example requests 20 jobs and
up to 12 simultaneous runners. The two listed challenges each get a
dedicated runner when selected and runnable.

```yaml
with:
  target-jobs: 20
  max-parallel: 12
  isolate: |
    basics/plain-server
    basics/shared-server
```

The total adapts to the selection. For 20 distinct images, a request for
four jobs still produces at least 20 jobs. Set `max-parallel: 4` to run up
to four at once. An isolated challenge with no eligible tests appears as
⚪ No test and consumes no runner.

### Manual batch size

Use `challenges-per-job` to size groups by challenge count. A larger batch
can reduce repeated image pulls. This example splits 640 single-test
challenges on one image with identical runtime settings into ten jobs.

```yaml
with:
  challenges-per-job: 64
  workers: 4
  disk-cleanup: auto
  timeout-minutes: 0
```

Setting positive values for both sizing inputs fails planning. Leave
both at zero for automatic sizing. Use `--plan-only` to preview assignments
locally before changing the caller.

### Job and worker limits

The [GitHub matrix limit](https://docs.github.com/en/actions/reference/limits)
is 256 jobs. If the requested batches exceed that limit, the planner gives
remaining slots to the busiest groups. The target batch size can increase.
If distinct images and explicit isolation already require more than 256
jobs, planning fails before dispatch.

`max-parallel: 0` allows up to eight simultaneous test jobs. Available
runner capacity can reduce that number. Higher values allow more jobs to
start at once. Changing `max-parallel` preserves all job assignments.

Each runner uses four workers per available CPU, up to 16, when
`workers: 0`. Set a positive `workers` value to override that count.

## Timeout estimates

The default job timeout is 60 minutes. Each test gets up to five attempts
with separate 30-second initialization and 600-second execution timeouts.
A passing test stays complete when another test retries.

Set `timeout-minutes: 0` for per-batch estimates. The planner uses `workers`
or estimates the worker count from its own CPU allocation. It assigns each
challenge to the earliest available worker, budgets for all attempts, then
adds ten minutes for setup and uploads. Planning and summary jobs retain
their 60-minute timeouts.

For 32 single-test challenges and 16 workers, two rounds of five attempts
at 630 seconds each give a 105-minute execution budget. The resulting job
timeout is 115 minutes. The minimum estimate is 60 minutes.
[GitHub-hosted runners](https://docs.github.com/en/actions/reference/limits)
allow up to six hours per job.

Use a positive `timeout-minutes` for a fixed timeout. To change the test
budgets independently, use the string inputs below.

```yaml
with:
  attempts: "3"
  init-timeout: "45"
  test-timeout: "120"
  timeout-minutes: 90
```

## Storage and registries

Each fresh runner can pull its own copy of the same image. Lowering
`max-parallel` spreads downloads over time. Larger batches reduce repeated
downloads when challenges share an image.

`pull-policy: missing` uses an image already on the runner.
`pull-policy: always` requests a fresh pull. The size check uses the
Linux/amd64 registry metadata after login. Set `disk-reserve-gib` to
request extra free space for container writes, even on cache hits.

| `disk-cleanup` | GitHub-hosted Linux test runner |
| --- | --- |
| Omitted | Inherit `free-disk-space` (default `false`) |
| `never` | Skip cleanup |
| `always` | Remove the Android SDK, .NET and GHCup directories |
| `auto` | Remove those directories only on a measured shortfall |

The runner checks the active Docker or containerd filesystem after cleanup.
Registry size estimates cover the download. Extraction may require more
space. Unknown estimates use Docker's normal pull behavior. Self-hosted
runners and local runs skip SDK cleanup.

Paths on the same device share free space. The disk report lists `/mnt`
separately when present. See the [storage and Nix measurements](runtime-evaluation.md)
for local results.

The combined report records resolved image IDs. If two jobs resolve the
same image reference to different IDs, the summary includes a warning.
The test results still determine the verdict.

| Registry | Username | Token |
| --- | --- | --- |
| Docker Hub | `dockerhub-username` | `dockerhub-token` |
| GitHub Container Registry | `ghcr-username` or `github.actor` | `ghcr-token` |

Public GHCR images support anonymous pulls. For private packages, the token
account needs package read access. Local runs use existing Docker logins.

## Results and reruns

The `challenges` job publishes one summary. The default `summary-mode: auto`
fits complete rows within the [step summary limit](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#step-isolation-and-limits).
`summary-mode: compact` keeps totals, errors, failures and module timing.
Download `dojo-ci-summary` for the full `summary.json`, `summary.tsv`
and `tests.tsv`. The JSON includes per-job metadata, challenge results,
test attempts and errors. `retention-days` defaults to seven days.

Each worker checkpoints completed challenges. If an interrupted worker
uploads a valid partial report, completed results remain visible. Missing
rows receive 🟠 No result. A missing report marks its entire batch 🟠.
Invalid reports also fail the check. Other batches continue running.

Rerunning failed jobs reuses successful reports from the same plan.
Generating a new plan starts a separate set of results.

The `totals` workflow output is a JSON string. In a downstream job with
`needs: solve`, use `${{ fromJSON(needs.solve.outputs.totals).passed }}`
to read the pass count.

| Fields | Unit |
| --- | --- |
| `selected`, `tested`, `passed`, `failed`, `untested`, `missing` | Challenges |
| `flaky` | Tests that passed after retry |
| `images` | Distinct runnable image references |
| `jobs` | Planned test jobs |

### Attempt logs

Download `dojo-ci-logs-<job>` for the job plan, results and attempt logs.
The standalone [solve action](../actions/solve/action.yml) uses `dojo-ci-logs`.

| Attempt | Test log | Startup log |
| --- | --- | --- |
| Final | `basics~one.log` | `basics~one.init.log` |
| First of several | `basics~one.attempt-1.log` | `basics~one.attempt-1.init.log` |
| Final for `test_startup` in a suite | `basics~one.test_startup.log` | `basics~one.test_startup.init.log` |

See the [input reference](../README.md#inputs) and
[local verification commands](../README.md#local-checks).
