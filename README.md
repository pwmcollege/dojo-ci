# dojo-ci

Checks that pwn.college dojos still work in CI. Each challenge boots as the
production dojo boots it, and its tests run as the student.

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

    with:
      dojo-ci-ref: v1

    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Pin both: the `@v1` picks the workflow, `dojo-ci-ref` picks the scripts it
runs. The check is `solve / challenges`, after the two job ids.

Tests live outside the challenge tree, in two parallel trees:

```text
tests/private/<module>/<challenge>/solve   has to print the flag
tests/public/<module>/<challenge>/test     has to exit 0
```

Each is one executable file with a shebang, run as UID 1000 in the booted
challenge. Private solves are git-crypt encrypted; public tests are committed in
the clear, so a public test that prints the flag fails the run. A pull request
from a fork never gets the key, so its solves stay locked and only the public
tests run.

See [docs/consumer-setup.md](docs/consumer-setup.md) for the git-crypt setup.

## Inputs

| name | default | description |
| --- | --- | --- |
| `dojo-ci-ref` | `main` | ref of dojo-ci to run |
| `runner` | `ubuntu-24.04` | runner label |
| `mode` | `auto` | `auto` tests what the change reaches, `all` tests all |
| `tests-dir` | `tests` | test root, relative to the dojo |
| `attempts` | `2` | attempts before a test counts as failed |
| `require-solve` | `false` | fail if a selected challenge has no usable solve |
| `test-timeout` | `60` | seconds one test may run; browsers need more |
| `timeout-minutes` | `60` | job timeout |

## Secrets

| name | description |
| --- | --- |
| `git-crypt-key` | base64 of the dojo's git-crypt key |
| `dockerhub-username` | lifts the anonymous pull limit |
| `dockerhub-token` | Docker Hub token |

## Examples

Keep tests under `.github`:

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
    with:
      tests-dir: .github/tests
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

Test every challenge and require a solve for each:

```yaml
jobs:
  solve:
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@v1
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
| `actions/solve` | run the suite and upload logs |

## Requirements

Privileged challenges need `ip_tables` loaded on the host and both apparmor and
seccomp unconfined. The run probes for those once per runner and stops if any
are missing.

Every challenge boots on `linux/amd64` with `--cpus 4 --memory 4g`, the limits
production gives it.

## Local use

```bash
pip install -r requirements.txt
./bin/solve.sh /path/to/dojo --since origin/main
```

`./bin/solve.sh --help` is the full option list.
