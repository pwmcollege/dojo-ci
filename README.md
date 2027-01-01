# dojo-ci

Test [pwn.college](https://pwn.college) dojos with a reusable GitHub Actions
workflow. It runs affected challenges in parallel and publishes one summary
across all test jobs.

## Usage

[Set up git-crypt](docs/consumer-setup.md#private-tests) and add the
[`GIT_CRYPT_KEY` repository secret](docs/consumer-setup.md#repository-secret).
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

Use `solve / challenges` as the required status check. Individual test job
names vary by image and batch.

Pushes compare against the last successful push run of the same workflow
on the same branch. Changes from failed or canceled runs stay in scope.
Pull requests compare against the PR base. Without a usable base, the
workflow runs the full suite.

See [challenge selection](docs/consumer-setup.md#selection) and
[manual and scheduled runs](docs/consumer-setup.md#manual-and-scheduled-runs).

### Test discovery

| Directory | Filenames | Pass condition |
| --- | --- | --- |
| `tests/public/<module>/<challenge>/` | `test`, `test_*` | Exit code 0 and no flag in the output |
| `tests/private/<module>/<challenge>/` | `solve`, `solve_*` | Flag in the output |

Each script must start with a shebang. The runner executes public tests
before private tests and retries only failed scripts. Each attempt runs
in a fresh container as UID 1000 in `/home/hacker`.

Pull requests from forks skip encrypted tests when the key is unavailable.

## Examples

Add `with` or update `secrets` under `jobs.solve` in the [workflow above](#usage).

### Run specific challenges

```yaml
with:
  only: |
    basics/plain-server
    basics/shared-server
```

### Run the full suite and require private tests

```yaml
with:
  mode: all
  require-solve: "true"
```

### Limit concurrent jobs

```yaml
with:
  target-jobs: 20
  max-parallel: 8
  workers: 4
```

With 20 test jobs and eight runners available, eight jobs start and 12
queue. Each runner tests up to four challenges at a time.

Each job uses one image. Challenges from different modules can share a job,
and a single image can span several jobs. By default, the planner targets
32 test scripts per job and keeps each challenge on one runner.
See [runner allocation](docs/consumer-setup.md#runner-allocation).

### Pull a private image from GitHub Container Registry

```yaml
secrets:
  git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
  ghcr-username: ${{ secrets.GHCR_USERNAME }}
  ghcr-token: ${{ secrets.GHCR_TOKEN }}
```

Public GHCR images support anonymous pulls.

## Inputs

### Challenge selection

| Input | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | string | `auto` | `auto` selects affected challenges. `all` runs the full suite |
| `base-ref` | string | [Automatic](docs/consumer-setup.md#selection) | Comparison ref for `auto` |
| `only` | string | Empty | Whitespace-separated `module/challenge` IDs. Overrides `mode` and `base-ref` |
| `tests-dir` | string | `tests` | Root directory for public and private tests |
| `require-solve` | string | `"false"` | Require a runnable private test for every selected challenge |

### Parallelism

| Input | Type | Default | Description |
| --- | --- | --- | --- |
| `max-parallel` | number | `0` | Concurrent test jobs. `0` allows up to eight |
| `target-jobs` | number | `0` | Target number of test jobs across all images |
| `challenges-per-job` | number | `0` | Target number of challenges per job |
| `isolate` | string | Empty | Dedicated jobs for selected challenges. Accepts whitespace-separated `module/challenge` IDs |
| `workers` | number | `0` | Concurrent challenges per runner. `0` uses four per CPU, up to 16 |

`target-jobs` and `challenges-per-job` are mutually exclusive. Leave both at
`0` for automatic sizing.

### Runtime

| Input | Type | Default | Description |
| --- | --- | --- | --- |
| `runner` | string | `ubuntu-latest` | Runner label for all jobs |
| `python-version` | string | `3.x` | Python version for all jobs |
| `dojo-ci-ref` | string | Workflow commit | Git ref for dojo-ci actions and scripts |
| `attempts` | string | `"5"` | Maximum attempts per test |
| `init-timeout` | string | `"30"` | Initialization timeout in seconds |
| `test-timeout` | string | `"600"` | Test timeout in seconds per attempt |
| `timeout-minutes` | number | `60` | Job timeout in minutes. `0` enables [per-job estimates](docs/consumer-setup.md#timeout-estimates) |

### Images and disk space

| Input | Type | Default | Description |
| --- | --- | --- | --- |
| `pull-policy` | string | `missing` | `missing` reuses local images. `always` pulls on every job |
| `disk-cleanup` | string | Inherits `free-disk-space` | Remove unused SDKs on GitHub-hosted Linux runners. Accepts `auto`, `always`, `never` |
| `free-disk-space` | boolean | `false` | Remove unused SDKs before each test job when `disk-cleanup` is unset |
| `disk-reserve-gib` | number | `0` | Additional free space required for container writes in GiB |

With `disk-cleanup: auto`, the runner removes unused SDKs only if the estimated
download plus the reserve exceeds available space. If space is still short,
the job fails before the pull. Extraction can require more space than the
download. See [storage and registries](docs/consumer-setup.md#storage-and-registries).

### Reporting

| Input | Type | Default | Description |
| --- | --- | --- | --- |
| `summary-mode` | string | `auto` | `auto` includes as much detail as fits. `compact` shows totals, errors, failures and module timing |
| `retention-days` | number | `7` | Artifact retention in days |

## Secrets

| Secret | Description |
| --- | --- |
| `git-crypt-key` | Base64-encoded git-crypt key. Required when challenges are selected, except on fork pull requests |
| `dockerhub-username` | Docker Hub username |
| `dockerhub-token` | Docker Hub access token |
| `ghcr-username` | GitHub Container Registry username. Defaults to `github.actor` |
| `ghcr-token` | GitHub token with read access to the package |

## Outputs

The `totals` output is a JSON string. A job with `needs: solve` can read the
pass count with `${{ fromJSON(needs.solve.outputs.totals).passed }}`.

| Fields | Count |
| --- | --- |
| `selected`, `tested`, `passed`, `failed`, `untested`, `missing` | Challenges |
| `flaky` | Tests that passed after a retry |
| `images` | Distinct image references with runnable tests |
| `jobs` | Planned test jobs |

## Job summary

| Result | Meaning |
| --- | --- |
| 🟢 Solved | All tests passed, including at least one private test |
| 🟡 Checked | All public tests passed and no private test ran |
| 🔴 Failed | At least one test failed |
| ⚪ No test | No runnable tests |
| 🟠 No result | Setup failed or the job report was missing, incomplete or invalid |

A failed job or a missing result fails the check. Other jobs continue.
[Rerunning failed jobs](docs/consumer-setup.md#results-and-reruns) preserves
successful results from the same plan.

| Artifact | Contents |
| --- | --- |
| `dojo-ci-summary` | Combined `summary.json`, `summary.tsv` and `tests.tsv` |
| `dojo-ci-logs-<job>` | Job plan, test results and logs for each attempt |

## Local use

Run the CLI from a checkout of `dojo-ci`. `--plan-only` writes `plan.json`
without starting Docker. Test execution requires Docker with `linux/amd64`
support.

```bash
python3 -m pip install --upgrade -r requirements.txt

./bin/solve.sh /path/to/dojo --plan-only --since origin/main
./bin/solve.sh /path/to/dojo --only basics/plain-server
```

Each container has a limit of 4 CPUs and 4 GiB of memory. Privileged
challenges require host `ip_tables` and unconfined AppArmor and seccomp.

Results default to `<dojo>/../dojo-ci-results`. Use `--results` to change
the directory or `./bin/solve.sh --help` to list all options.

### Local checks

```bash
python3 -m unittest discover -s test -v
./test/selection.sh
```

### Docker fixture

```bash
docker build --pull --platform linux/amd64 -t dojo-ci/fixture:latest test/fixture-image
./bin/solve.sh test/fixture-dojo --attempts 1 --require-solve
TEST_TIMEOUT=15 ./test/negative-controls.sh
```
