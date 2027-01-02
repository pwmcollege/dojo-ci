# dojo-ci

dojo-ci is a reusable GitHub Actions workflow for
[pwn.college](https://github.com/pwncollege/pwncollege) dojos. It selects
the challenges affected by each change, runs their tests in parallel, and
reports the results in a single check.

[Workflow guide](docs/workflow.md) |
[Configuration](docs/configuration.md) |
[Local use](#local-use) |
[Upgrading](docs/workflow.md#upgrading)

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

For branch protection, use **solve / challenges** as the required check.
Individual job names depend on the images and tests selected for each run.

| Event | Selection |
| --- | --- |
| Pull request | Changes since the pull request's base commit |
| Push | Changes since this workflow's last successful push on the branch |
| Manual run | All challenges unless you specify a selection |

This workflow excludes pushes to `main`. Changes from failed or canceled
runs carry over to the next push. If no previous successful push is available,
the workflow tests all challenges.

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

Each script requires a shebang. Every attempt runs in a fresh container.
Scripts for the same challenge can run concurrently. The runner retries
only failed scripts.

Public and private tests can share a filename. A duplicate path across
`tests/` and `.github/tests/` fails planning.

### Encrypted tests

If you use [git-crypt](docs/workflow.md#private-tests), pass the
repository key to the workflow.

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Only jobs that need encrypted files install git-crypt. Plaintext scripts
run without a key. If a push requires an unavailable key, the check fails.
Pull requests from forks skip encrypted private scripts without a key.

## Configuration

The workflow and local CLI read `.github/dojo-ci/config.yml`. All settings
are optional. By default, each script has up to five attempts. Each attempt
allows 30 seconds for initialization and 10 minutes for execution.

The following configuration sets a 30-minute timeout for all solves and
a one-hour timeout for `solve_slow` in `basics/plain-server`. Script
timeouts are in seconds. A value of `0` disables the corresponding timer.
GitHub's job limit still applies.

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

The planner groups tests by image and estimated runtime. Multiple modules
can share a runner, and one image can span several runners. By default,
up to eight jobs run concurrently. Additional jobs wait in the queue.

The default `balanced` objective minimizes runner minutes within 3% of
the fastest estimated schedule. Use `speed` to minimize elapsed time or
`economy` to allow a longer run in exchange for fewer runner minutes.

See the [configuration reference](docs/configuration.md) for
[timeouts](docs/configuration.md#timeouts) and
[runner allocation](docs/configuration.md#runner-allocation).

## Inputs

Set workflow inputs under `jobs.solve.with` to select challenges for a run.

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

See [manual and scheduled runs](docs/workflow.md#manual-and-scheduled-runs).

## Secrets

| Secret | Description |
| --- | --- |
| `git-crypt-key` | Base64-encoded git-crypt key for the dojo repository |
| `dockerhub-username` | Docker Hub username |
| `dockerhub-token` | Docker Hub access token |
| `ghcr-username` | GHCR username. Defaults to `github.actor` |
| `ghcr-token` | Token with read access to the package |

See [private tests](docs/workflow.md#private-tests) and
[registry access](docs/configuration.md#storage-and-registries).

## Job summary

The **challenges** job combines results from all runners. The check fails
if a script fails or a required result is missing.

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

The workflow reads results from job logs without uploading artifacts or
creating repository caches. See [results and reruns][results].

[results]: docs/workflow.md#results-and-reruns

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

Running tests requires Docker with `linux/amd64` support. The runner uses
the Docker SDK for Python when available and falls back to the Docker CLI.
Use `--engine cli` to select the CLI explicitly.

```bash
./bin/solve.sh /path/to/dojo --since origin/main
./bin/solve.sh /path/to/dojo --only basics/plain-server
```

The CLI writes results to `<dojo>/../dojo-ci-results` by default. Use
`--results` to select a directory. Run `./bin/solve.sh --help` for the
full list of options.

### Development

The test suite uses the installed GitHub CLI with a local HTTP server.
The local checks require no GitHub account or external network access.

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

#### Docker fixture

```bash
docker build --pull --platform linux/amd64 -t dojo-ci/fixture:latest test/fixture-image
./bin/solve.sh test/fixture-dojo --attempts 1 --require-solve
./test/startup.sh
TEST_TIMEOUT=15 ./test/negative-controls.sh
```
