# Workflow guide

The [reusable workflow](../README.md#usage) runs tests for a
[pwn.college](https://github.com/pwncollege/pwncollege) dojo.
The calling workflow defines triggers, permissions, inputs and secrets.
Repository settings belong in [`.github/dojo-ci/config.yml`](configuration.md).

| Permission | Purpose |
| --- | --- |
| `contents: read` | Check out the dojo and the workflow implementation |
| `actions: read` | Resolve previous runs and collect results from job logs |

[Test layout](#test-layout) |
[Private tests](#private-tests) |
[Selection](#selection) |
[Manual and scheduled runs](#manual-and-scheduled-runs) |
[Results and reruns](#results-and-reruns) |
[Upgrading](#upgrading)

## Test layout

The runner searches `tests/` and `.github/tests/` by default. Under
either root, organize scripts by visibility, module ID and challenge ID.

In this example, `basics/plain-server` has two checks and two solutions.

```text
tests/public/basics/plain-server/test
.github/tests/private/basics/plain-server/test
.github/tests/private/basics/plain-server/solve
.github/tests/private/basics/plain-server/solve_slow
```

| Filename | Directory | Pass condition |
| --- | --- | --- |
| `test`, `test_*` | Public or private | Exit 0 without printing the flag |
| `solve`, `solve_*` | Private | Print the flag |

Each script requires a shebang and runs as UID 1000 in `/home/hacker`.
The runner creates a fresh container for every attempt. Scripts for the
same challenge can run on different runners, so each script must set up
its own state.

Public and private scripts can share a filename. Duplicate script paths
across the two search roots fail planning. Symlinks can reference shared
scripts. Keep test files outside challenge directories because the dojo
distributes those directories in full, including dotfiles.

### Private tests

Private scripts can be plaintext or encrypted. Plaintext scripts require
no key. Repositories that already use git-crypt need only configure the
[repository secret](#repository-secret).

To encrypt private scripts, initialize git-crypt in the dojo repository.

```bash
git-crypt init
```

Add the rules for the directories you use to `.gitattributes`.

```gitattributes
tests/private/** filter=git-crypt diff=git-crypt -text
.github/tests/private/** filter=git-crypt diff=git-crypt -text
```

The `-text` attribute disables line ending conversion for encrypted
files. If the repository ignores hidden directories, include `.git-crypt/`
explicitly. Run `git crypt status -e` to check which files are encrypted.

### Repository secret

Set `GIT_CRYPT_KEY` to the base64-encoded git-crypt key. Run this command
from the dojo repository with the GitHub CLI authenticated.

```bash
git-crypt export-key - | base64 | tr -d '\n' | gh secret set GIT_CRYPT_KEY
```

Pass the secret under `jobs.solve` in the calling workflow.

```yaml
secrets:
  git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Only jobs that need encrypted files install and run git-crypt. This
includes jobs that use an encrypted dependency, even if every assigned
script is plaintext.

- On a push, a missing key fails the check if a selected script needs it.
- Fork pull requests without a key skip encrypted private scripts.
- With `runtime.require-solve: true`, every selected challenge needs a
  runnable solve. Passing checks alone cannot satisfy this requirement.

## Selection

The planner evaluates [workflow inputs](../README.md#inputs) and events
in the following order. The first matching condition determines the selection.

| Condition | Selection |
| --- | --- |
| `only` | Listed `module/challenge` IDs, duplicates removed |
| `mode: all` | Full suite |
| Explicit `base-ref` | Changes since the supplied ref |
| Pull request | Changes since the base commit |
| Push | Changes since this workflow's last successful push on the branch |
| No usable base | Full suite |

For a branch push, the planner looks up the last successful push in
the caller's [workflow history][runs]. If that commit is no longer an
ancestor of the current one, the full suite runs. A rerun considers only
earlier run numbers.

For example, a push that changes `basics` fails. The next push changes
`advanced`. Both modules run because the comparison still starts at the
last successful push. Canceled runs, manual runs, scheduled runs and pull
requests leave that comparison point unchanged.

[runs]: https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow

An unknown ID in `only` or an invalid `base-ref` fails planning.

| Change | Selection |
| --- | --- |
| `dojo.yml` | All challenges |
| `module.yml` | All challenges in that module |
| A challenge file, script or symlink target | Challenges that use it |
| A path in `checkout.include` | All challenges |
| Script timeouts, attempts or isolation | Challenges whose settings changed |
| Test roots, manifest mode or Docker engine | All challenges |
| `runtime.require-solve` or `runtime.timeout-minutes` | All challenges |
| Scheduling objective or summary mode alone | No test jobs |

### Manual and scheduled runs

This workflow runs the full suite daily at 02:00 UTC. It also adds an
optional `only` field to the **Run workflow** form.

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

Enter space-separated IDs such as `basics/plain-server basics/shared-server`.
Leave `only` empty to run the full suite. Omit the `secrets` block if your
dojo has no encrypted files.

## Results and reruns

The **challenges** job reads batch results from the [Actions job logs][logs]
and writes one summary. The workflow passes the plan through job outputs.
It uploads no artifacts.

The combined check fails if a script fails or a required result is
missing. Other jobs continue to completion. Selecting **Re-run failed
jobs** reuses successful batches from the same plan. A full rerun
generates a new plan and collects a new set of results.

If a step log is unavailable, the collector retries it, then checks the
full job log. **Job errors** identifies the affected batches and reports
whether a result was missing or a GitHub CLI command failed.

[logs]: https://docs.github.com/en/rest/actions/workflow-jobs

Set `summary.mode` in the [configuration file](configuration.md#summary)
to control the detail in the job summary.

| `summary.mode` | Contents |
| --- | --- |
| `auto` | Results, timing, tests, retries, failures and runner statistics |
| `compact` | Totals, errors, failures, flaky scripts and module timing |
| `full` | All available attempt details, including first-attempt passes |

### Reading the summary

- **Tests** lists public checks, private checks and solves. **Init** and
  **Script** show the final attempt. **Total** includes all attempts,
  setup and cleanup.
- **Solve time by module** and **Solve time by challenge** count only
  successful solve script execution. Each solution has its own row.
- **Attempt details** shows retries, initialization failures, script
  failures, timeouts and infrastructure errors.
- **Runner statistics** shows job sizes, worker counts, image pull
  times, setup, execution and disk usage.

When the [GitHub step summary limit][summary-limit] would truncate a
row group, the summary omits that group. The job log retains the details.

[summary-limit]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#step-isolation-and-limits

See [workflow outputs](../README.md#outputs) for downstream jobs.

## Upgrading

### Migrating from v1.3

Keep `mode`, `base-ref` and `only` under `jobs.solve.with`. Move
persistent settings to `.github/dojo-ci/config.yml` as listed below.
Use YAML numbers and booleans without quotes.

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

Omit `runtime.timeout-minutes` to let the planner estimate each job's
budget. Setting it to `0` leaves the deadline to GitHub.

The workflow runs on `ubuntu-latest` with Python `3.x` and checks out
the same revision of dojo-ci that the caller references. For local runs,
install the [Python dependencies](../README.md#local-use).
