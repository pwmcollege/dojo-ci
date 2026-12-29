# dojo-ci

Test-solves pwn.college dojos in CI. Each challenge boots as the production
dojo boots it, and its solve runs as the student.

## Usage

```yaml
# .github/workflows/test-solve.yml
name: Test solve

on:
  pull_request:
  push:
    branches: [main, development]

concurrency:
  group: test-solve-${{ github.ref }}
  cancel-in-progress: true

jobs:
  test-solve:
    uses: pwmcollege/dojo-ci/.github/workflows/test-solve.yml@main
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Solves go at `tests_private/<module>/<challenge>/solve`, one executable file
with a shebang. See [docs/consumer-setup.md](docs/consumer-setup.md) for the
git-crypt setup.

## Inputs

| name | default | description |
| --- | --- | --- |
| `dojo-ci-ref` | `main` | ref of dojo-ci to run |
| `runner` | `ubuntu-24.04` | runner label |
| `mode` | `auto` | `auto` tests what the change reaches, `all` tests all |
| `solves-dir` | `tests_private` | solve root, relative to the dojo |
| `attempts` | `2` | attempts before a solve counts as failed |
| `require-solve` | `false` | fail if a selected challenge has no solve |
| `timeout-minutes` | `60` | job timeout |

## Secrets

| name | description |
| --- | --- |
| `git-crypt-key` | base64 of the dojo's git-crypt key |
| `dockerhub-username` | lifts the anonymous pull limit |
| `dockerhub-token` | Docker Hub token |

## Examples

Keep solves under `.github`:

```yaml
jobs:
  test-solve:
    uses: pwmcollege/dojo-ci/.github/workflows/test-solve.yml@main
    with:
      solves-dir: .github/tests_private
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Test every challenge and require a solve for each:

```yaml
jobs:
  test-solve:
    uses: pwmcollege/dojo-ci/.github/workflows/test-solve.yml@main
    with:
      mode: all
      require-solve: true
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

## Actions

For a job you write yourself, the steps are available separately:

| action | description |
| --- | --- |
| `actions/setup-runtime` | Python, netfilter, optional Docker Hub login |
| `actions/unlock-solves` | git-crypt unlock |
| `actions/test-solve` | run the suite and upload logs |

## Requirements

Privileged challenges need `ip_tables` loaded on the host and both apparmor and
seccomp unconfined. The run probes for those once per runner and stops if any
are missing.

Every challenge boots on `linux/amd64` with `--cpus 4 --memory 4g`, the limits
production gives it.

## Local use

```bash
pip install -r requirements.txt
./bin/test-solve.sh /path/to/dojo --since origin/main
```

`./bin/test-solve.sh --help` is the full option list.
