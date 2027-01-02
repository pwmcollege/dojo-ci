# dojo-ci

Test [pwn.college](https://pwn.college) dojos with a reusable GitHub Actions
workflow. dojo-ci selects the challenges affected by each change, runs
their tests in parallel, and reports the results in one check.

[Setup guide](docs/consumer-setup.md) |
[Configuration](#configuration) |
[Local use](#local-use) |
[Upgrading](docs/consumer-setup.md#upgrading)

## Usage

Add `.github/workflows/solve.yml` to your dojo repository.

```yaml
name: solve

on:
  pull_request:
  push:
    branches-ignore: [main]
  workflow_dispatch:

permissions:
  actions: read
  contents: read

concurrency:
  group: solve-${{ github.event_name }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
```

For branch protection, require **solve / challenges**. The individual
job names change with the images and tests selected for each run.

| Event | Selection |
| --- | --- |
| Pull request | Changes since the pull request's base commit |
| Push | Changes since this workflow's last successful push on the branch |
| Manual run | All challenges unless you specify a selection |

The example skips pushes to `main`. On other branches, changes from failed
or canceled runs carry over to the next push. If there's no previous
successful push, the workflow runs the full suite.

## Test discovery

The workflow searches both `tests/` and `.github/tests/`. Use the module
and challenge IDs from your dojo as directory names.

```text
tests/public/basics/plain-server/test
tests/private/basics/plain-server/test
tests/private/basics/plain-server/solve
tests/private/basics/plain-server/solve_slow
```

| Script | Location | Pass condition |
| --- | --- | --- |
| `test`, `test_*` | Public or private | Exit 0 without printing the flag |
| `solve`, `solve_*` | Private | Print the flag |

Start each script with a shebang. Every attempt runs in a fresh container,
so scripts for the same challenge can run concurrently. Only failed
scripts retry.

Public and private tests can share a filename. A duplicate path across
`tests/` and `.github/tests/` fails planning.

### Encrypted tests

If you use [git-crypt](docs/consumer-setup.md#private-tests), pass the
repository key to the workflow.

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Only jobs that need encrypted files install and run git-crypt. Plaintext
private scripts run without a key. If the key is missing, pushes that
require it fail and pull requests from forks skip encrypted private scripts.

## Configuration

The workflow and local CLI read `.github/dojo-ci/config.yml`. You can
omit this file to use the defaults.

By default, each script gets up to five attempts. Each attempt allows
30 seconds for initialization and 10 minutes for the script. Set a
timeout to `0` to disable that timer. GitHub's job limit still applies.

This configuration gives each solve 30 minutes, except `solve_slow` in
`basics/plain-server`, which gets an hour. Specify timeouts in seconds.

```yaml
runtime:
  solve-timeout: 1800

modules:
  basics:
    challenges:
      plain-server:
        solves:
          solve_slow:
            timeout: 3600
```

The planner groups tests by image and estimated runtime. A single image
can span multiple runners, and modules that share an image can run on
the same runner. Up to eight jobs run at once by default. Additional
jobs wait for a slot.

`scheduler.objective` defaults to `balanced`. It picks the schedule with
the fewest runner minutes among those within 3% of the fastest estimate.
Use `speed` for the shortest run or `economy` to allow more time in
exchange for fewer runner minutes.

See the [configuration reference](docs/consumer-setup.md#configuration),
[timeouts](docs/consumer-setup.md#timeouts) and
[runner allocation](docs/consumer-setup.md#runner-allocation).

## Inputs

Set these under `jobs.solve.with` to override selection for a single run.

| Input | Default | Description |
| --- | --- | --- |
| `mode` | `auto` | Run affected challenges (`auto`) or the full suite (`all`) |
| `base-ref` | Event default | Git ref to compare against in `auto` mode |
| `only` | Empty | Whitespace-separated list of `module/challenge` IDs |

`only` takes precedence over `mode` and `base-ref`.

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    with:
      only: basics/plain-server basics/shared-server
```

See [manual and scheduled runs](docs/consumer-setup.md#manual-and-scheduled-runs).

## Secrets

| Secret | Description |
| --- | --- |
| `git-crypt-key` | Base64-encoded git-crypt key for the dojo repository |
| `dockerhub-username` | Docker Hub username |
| `dockerhub-token` | Docker Hub access token |
| `ghcr-username` | GHCR username. Defaults to `github.actor` |
| `ghcr-token` | Token with read access to the package |

See [private tests](docs/consumer-setup.md#private-tests) and
[registry access](docs/consumer-setup.md#storage-and-registries).

## Job summary

The **challenges** job combines the results from all runners. Failed
scripts and missing results fail the check.

| Result | Meaning |
| --- | --- |
| 🟢 Solved | All scripts passed, including at least one solve |
| 🟡 Checked | All tests passed and no solve ran |
| 🔴 Failed | At least one script failed |
| ⚪ No test | The challenge had no runnable scripts |
| 🟠 No result | A required result is missing or invalid |

**Solve time** counts only the successful attempt of each solve, from
script start to exit. Setup, initialization, cleanup, failed attempts
and public or private tests are excluded.

Expand **Tests** for individual timings, **Attempt details** for retries
and failures, or **Runner statistics** for image pulls and disk usage.
Rerunning failed jobs reuses successful results from the same plan.

Results stay in the job logs. The workflow uploads no artifacts and creates
no repository caches.
See [results and reruns](docs/consumer-setup.md#results-and-reruns).

## Outputs

The workflow returns `totals` as a JSON string. A job with `needs: solve`
can read the pass count with `${{ fromJSON(needs.solve.outputs.totals).passed }}`.

| Fields | Count |
| --- | --- |
| `selected`, `tested`, `passed`, `failed`, `untested`, `missing` | Challenges |
| `flaky` | Scripts that passed after a retry |
| `images` | Distinct images |
| `jobs` | Planned test jobs |

## Local use

From a dojo-ci checkout, install the dependencies and preview the test plan.

```bash
python3 -m pip install --upgrade -r requirements.txt

./bin/solve.sh /path/to/dojo --validate
./bin/solve.sh /path/to/dojo --plan-only --explain
```

For validation and planning only, install `requirements-plan.txt`.
Running tests requires Docker with `linux/amd64` support. The runner uses
the Docker SDK for Python when available and falls back to the Docker CLI.
Use `--engine cli` to select the CLI explicitly.

```bash
./bin/solve.sh /path/to/dojo --since origin/main
./bin/solve.sh /path/to/dojo --only basics/plain-server
```

Results go to `<dojo>/../dojo-ci-results` by default. Use `--results` to
choose a directory or `./bin/solve.sh --help` to list all options.

### Local checks

The test suite uses the installed GitHub CLI with a local HTTP server.
It runs without a GitHub account or network access.

```bash
python3 -m unittest discover -s test -v
./test/selection.sh
```

To verify a completed run, authenticate `gh` with read access to its
Actions logs. Replay checks each recorded script against the original
plan, including failures. It leaves the run unchanged.

```bash
./test/replay.py OWNER/REPO RUN_ID
```

### Docker fixture

```bash
docker build --pull --platform linux/amd64 -t dojo-ci/fixture:latest test/fixture-image
./bin/solve.sh test/fixture-dojo --attempts 1 --require-solve
./test/startup.sh
TEST_TIMEOUT=15 ./test/negative-controls.sh
```
