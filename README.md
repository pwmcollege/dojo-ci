# dojo-ci

Run [pwn.college](https://pwn.college) dojo tests on GitHub Actions.
The workflow selects affected challenges, distributes them across runners
by image and estimated runtime, and publishes one summary.

[Setup guide](docs/consumer-setup.md) |
[Local use](#local-use) |
[Upgrading](docs/consumer-setup.md#upgrading)

## Usage

Create `.github/workflows/solve.yml` in the dojo repository.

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

For encrypted files, [set up git-crypt](docs/consumer-setup.md#private-tests)
and pass `secrets.GIT_CRYPT_KEY` as `jobs.solve.secrets.git-crypt-key`.
Only jobs that need encrypted files run the unlock step.

Use **solve / challenges** as the required status check. Matrix job names
vary with the selected images and workload.

Pull requests compare against the PR base. Pushes compare against the last
successful push of the same workflow on the same branch. Changes from failed
or canceled runs stay in scope. A manual run with no comparison ref runs
the full suite.

## Test discovery

The workflow searches both `tests/` and `.github/tests/`. Under either root,
use the module and challenge IDs from the dojo manifests.

| Directory | Scripts | Pass condition |
| --- | --- | --- |
| `public/<module>/<challenge>/` | `test`, `test_*` | Exit 0, no flag |
| `private/<module>/<challenge>/` | `test`, `test_*` | Exit 0, no flag |
| `private/<module>/<challenge>/` | `solve`, `solve_*` | Print the flag |

Scripts for the same challenge can run concurrently. Each attempt uses a
fresh container. Only failed scripts retry. Public and private tests may
share a filename.
Planning fails if both roots define the same script for the same challenge
and scope.

## Configuration

All settings are optional. The workflow and local CLI read
`.github/dojo-ci/config.yml`. An absent or empty file uses the defaults.

For example, give solves 30 minutes per attempt and allow one specific
solution an hour.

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

The defaults are five attempts per script, 30 seconds for initialization
and 600 seconds for execution. A zero timeout disables the corresponding
timer. GitHub's job limit still applies.

The planner allows eight concurrent jobs by default. Additional jobs
queue. One image can use multiple runners, and modules that use the same
image can share a runner. Each runner adjusts the number of concurrent
scripts to its workload.

The default `balanced` objective favors fewer runner minutes within 3%
of the fastest estimated schedule. Set `scheduler.objective` to `speed`
for the shortest estimate or `economy` for a wider time allowance.

See [configuration](docs/consumer-setup.md#configuration),
[runner allocation](docs/consumer-setup.md#runner-allocation) and
[timeouts](docs/consumer-setup.md#timeouts).

## Inputs

Use `jobs.solve.with` to select challenges for a run. Persistent settings
belong in `config.yml`.

| Input | Default | Description |
| --- | --- | --- |
| `mode` | `auto` | Select affected challenges or use `all` for the full suite |
| `base-ref` | Automatic | Compare against a specific Git ref in `auto` mode |
| `only` | Empty | List of `module/challenge` IDs |

Separate IDs in `only` with whitespace. A nonempty `only` overrides `mode`
and `base-ref`. See [manual and scheduled runs](docs/consumer-setup.md#manual-and-scheduled-runs).

## Secrets

| Secret | Description |
| --- | --- |
| `git-crypt-key` | Base64-encoded repository key |
| `dockerhub-username` | Docker Hub username |
| `dockerhub-token` | Docker Hub access token |
| `ghcr-username` | GHCR username. Defaults to `github.actor` |
| `ghcr-token` | Token with read access to the package |

The key is optional for plaintext tests, including private scripts.
Fork pull requests without a key skip encrypted private tests. See
[private tests](docs/consumer-setup.md#private-tests) and
[registry access](docs/consumer-setup.md#storage-and-registries).

## Job summary

| Result | Meaning |
| --- | --- |
| 🟢 Solved | All scripts passed, including at least one solve |
| 🟡 Checked | All tests passed and no solve ran |
| 🔴 Failed | At least one script failed |
| ⚪ No test | No runnable scripts |
| 🟠 No result | A required result is missing or invalid |

**Solve time** measures each successful solve script from start to finish.
It excludes setup, initialization, failed attempts, cleanup and all
`test` and `test_*` scripts. Expand **Tests** for per-script timings
and **Attempt details** for retries and failure causes. Expand
**Runner statistics** for startup, pull times and disk usage.

The final job reads batch results from the run's job logs. The workflow
uploads no artifacts and creates no repository caches. See
[results and reruns](docs/consumer-setup.md#results-and-reruns).

## Outputs

`totals` is a JSON string. A downstream job with `needs: solve` can read
the pass count with `${{ fromJSON(needs.solve.outputs.totals).passed }}`.

| Fields | Count |
| --- | --- |
| `selected`, `tested`, `passed`, `failed`, `untested`, `missing` | Challenges |
| `flaky` | Scripts that passed after a retry |
| `images` | Distinct images |
| `jobs` | Planned test jobs |

## Local use

From a checkout of dojo-ci, install the dependencies and inspect the plan.

```bash
python3 -m pip install --upgrade -r requirements.txt

./bin/solve.sh /path/to/dojo --validate
./bin/solve.sh /path/to/dojo --plan-only --explain
```

For validation and planning alone, use `requirements-plan.txt`.
Running scripts requires Docker with `linux/amd64` support. The default
engine uses the Docker SDK for Python when available and falls back to
the Docker CLI. Use `--engine cli` to select the CLI explicitly.

```bash
./bin/solve.sh /path/to/dojo --since origin/main
./bin/solve.sh /path/to/dojo --only basics/plain-server
```

Local results default to `<dojo>/../dojo-ci-results`. Use `--results` to
choose a directory or `./bin/solve.sh --help` to list the available options.

### Local checks

The test suite runs the installed GitHub CLI against a local HTTP
server. It needs no GitHub account or network access.

```bash
python3 -m unittest discover -s test -v
./test/selection.sh
```

To verify a completed run, authenticate `gh` with read access to its
Actions logs. Replay checks every recorded script against the original
plan, including failed tests. It leaves the GitHub run unchanged.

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
