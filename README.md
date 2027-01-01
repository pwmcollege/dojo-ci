# dojo-ci

Reusable GitHub Actions workflow for pwn.college dojos.

## Usage

```yaml
# .github/workflows/solve.yml
name: solve

on:
  pull_request:
  push:
    branches-ignore: [main]

concurrency:
  group: solve-${{ github.ref }}
  cancel-in-progress: true

jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

The required check is `solve / challenges`.

### Test layout

| Path | Pass condition |
| --- | --- |
| `tests/private/<module>/<challenge>/solve` or `solve_*` | Flag in output |
| `tests/public/<module>/<challenge>/test` or `test_*` | Exit 0, no flag in output |

Each test runs in a fresh container as UID 1000 in `/home/hacker`.
Tests require a shebang. Within each challenge, public tests run first,
then private tests. Fork pull requests run public tests only.

[Consumer setup](docs/consumer-setup.md) covers git-crypt and workflow configuration.

## Execution

| Job | Scope | Output |
| --- | --- | --- |
| Plan jobs | Manifest validation and change selection | Matrix and `plan.json` |
| Test | One job per module and image pair | JSON results and logs |
| challenges | All selected jobs | One summary and final status |

Each test job pulls at most one challenge image. An image override creates
a separate job within the module. Automatic concurrency uses four workers
per available CPU, up to 16. The `workers` input overrides this count.

Planning validates module and challenge IDs, duplicate entries, nested
manifest IDs and runtime field types. Inline entries override nested files.
Challenge settings take precedence over module and dojo defaults.

An empty selection skips the matrix. A job failure or missing report fails
the final check. Other jobs continue.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `dojo-ci-ref` | Workflow commit | Actions and scripts revision |
| `runner` | `ubuntu-latest` | Runner label |
| `mode` | `auto` | Affected challenges (`auto`) or full suite (`all`) |
| `tests-dir` | `tests` | Test directory |
| `attempts` | `5` | Max attempts per test |
| `workers` | `0` | Concurrent challenges per runner (0 for auto) |
| `require-solve` | `false` | Require private tests |
| `test-timeout` | `600` | Timeout per test (seconds) |
| `timeout-minutes` | `60` | Job timeout (minutes) |
| `free-disk-space` | `false` | Remove unused SDKs on GitHub-hosted Linux runners |

## Disk usage

Each test job logs filesystem usage before setup and at exit, plus final Docker usage.
The summary job downloads only the plan and JSON results.

`free-disk-space: true` removes the Android, .NET and GHCup directories
on disposable GitHub-hosted Linux test runners. Self-hosted runners and
local runs skip cleanup. Docker images and volumes remain intact.

Before each uncached pull on local Linux engines, the runner compares the
Linux/amd64 registry size with free space on the Docker or containerd
filesystem after setup. An oversized image fails the job before the pull.
The summary includes the image, registry size and available space.

Registry layer sizes usually reflect compressed downloads. Extraction and
container writes need additional space. Shared layers can reduce downloads.
If metadata or local disk usage is unavailable, the runner logs the reason
and proceeds with Docker's normal pull.

## Secrets

| Secret | Description |
| --- | --- |
| `git-crypt-key` | Base64-encoded git-crypt key |
| `dockerhub-username` | Docker Hub username |
| `dockerhub-token` | Docker Hub token |
| `ghcr-username` | GHCR username (default `github.actor`) |
| `ghcr-token` | GHCR token |

## Examples

### Worker, retry and timeout overrides

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    with:
      workers: 4
      attempts: "3"
      test-timeout: "120"
      timeout-minutes: 90
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Only failed tests retry. The job timeout covers setup, all attempts and
artifact uploads.

### GitHub Container Registry

Public images such as `ghcr.io/owner/image:tag` require no login.
For a private image, pass the package account and token to the caller.

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
      ghcr-username: ${{ secrets.GHCR_USERNAME }}
      ghcr-token: ${{ secrets.GHCR_TOKEN }}
```

### Custom test directory

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    with:
      tests-dir: .github/tests
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

### Full suite

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    with:
      mode: all
      require-solve: "true"
      free-disk-space: true
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

## Results

| Status | Meaning |
| --- | --- |
| 🟢 Solved | All tests passed, including a private test |
| 🟡 Checked | All public tests passed, no runnable private test |
| 🔴 Failed | At least one test failed |
| ⚪ No test | No runnable test |
| 🟠 No result | Runtime setup failed or job report missing or invalid |

Module times sum individual challenge durations. Elapsed time spans the
first test start through the last completion. **All challenges** lists
the slowest challenges first. **Tests** includes per-test timing, attempts
and flaky results.

Each `dojo-ci-logs-<job>` artifact includes `summary.tsv`, `tests.tsv`,
the job plan and attempt logs. The standalone action uses `dojo-ci-logs`.
Single-test challenges retain the original log names.

| Attempt | Test log | Startup log |
| --- | --- | --- |
| Final | `basics~one.log` | `basics~one.init.log` |
| First (retried) | `basics~one.attempt-1.log` | `basics~one.attempt-1.init.log` |
| Multiple tests | `basics~one.test_startup.log` | `basics~one.test_startup.init.log` |

## Actions

| Action | Description |
| --- | --- |
| `actions/setup-runtime` | Python, netfilter, optional Docker Hub and GHCR login |
| `actions/unlock-solves` | git-crypt unlock |
| `actions/solve` | Test execution and log upload |

## Requirements

- Docker with `linux/amd64` support
- Container limits of 4 CPUs and 4 GiB RAM per challenge
- Privileged challenges require host `ip_tables` and unconfined AppArmor and seccomp

## Local use

```bash
python -m pip install --upgrade -r requirements.txt
./bin/solve.sh /path/to/dojo --since origin/main
./bin/solve.sh /path/to/dojo --workers 4 --attempts 3 --timeout 120
```

Local runs use one Docker host. The default output path is
`<dojo>/../dojo-ci-results`.

### Local checks

Repository tests and lint run locally only.

```bash
python -m unittest discover -s test -v
./test/selection.sh
ruff check bin test
ruff format --check bin test
shellcheck bin/*.sh test/*.sh
```

### Docker fixture

```bash
docker build --pull --platform linux/amd64 -t dojo-ci/fixture:latest test/fixture-image
./bin/solve.sh test/fixture-dojo --attempts 1 --require-solve
TEST_TIMEOUT=15 ./test/negative-controls.sh
```
