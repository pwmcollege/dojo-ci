# dojo-ci

dojo-ci is a reusable GitHub Actions workflow for
[pwn.college](https://github.com/pwncollege/pwncollege) dojos. It builds
the dojo package with the upstream publisher, runs affected tests in
parallel and reports one result per challenge.

[Workflow guide](docs/workflow.md) | [Configuration](docs/configuration.md) |
[Local use](docs/local.md) | [Platform compatibility](docs/platform.md) |
[Architecture](docs/architecture.md)

## Usage

Create `.github/workflows/test.yml` in your dojo repository.

```yaml
name: Test challenges

on:
  pull_request:
  push:
    branches-ignore: [main]
  workflow_dispatch:

permissions:
  contents: read
  actions: read

concurrency:
  group: test-${{ github.event_name }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  test:
    name: Dojo
    uses: pwmcollege/dojo-ci/.github/workflows/test.yml@v2
```

This example runs on pull requests and pushes to branches other than
`main`. You can also start it from the Actions tab. If you use branch
protection, require **Dojo / Summary**. The matrix job names change
with the selected tests and images.

| Event | Default selection |
| --- | --- |
| Pull request | Changes since the pull request's base commit |
| Branch push | Changes since the last successful push run on this branch |
| Manual or scheduled run | All challenges |

If a run fails or gets canceled, the next push covers those changes too.
When the workflow has no usable history for the branch, it runs the full
suite. The [package check](docs/platform.md#package-validation) runs even
when the selection is empty.

## Add a test

For a challenge with module ID `basics` and challenge ID `plain-server`,
save this script as `tests/public/basics/plain-server/test`. The example
expects an HTTP server on port 80 and `curl` in the challenge image.

```sh
#!/bin/sh
curl --fail --silent --show-error http://127.0.0.1/ > /dev/null
```

The workflow searches `tests/` and `.github/tests/`. Each script runs in
a fresh container after initialization.

| Filename | Directory | Pass condition |
| --- | --- | --- |
| `test`, `test_*` | Public or private | Exit 0 without printing the flag |
| `solve`, `solve_*` | Private | Print this attempt's flag before timeout |

See [test layout](docs/workflow.md#test-layout) for multiple scripts,
[private tests](docs/workflow.md#private-tests) for git-crypt, and
[workspace startup](docs/platform.md#workspace-startup) for the runtime
environment.

## Configuration

By default, each script gets up to five attempts, with 30 seconds for
initialization and 10 minutes for execution per attempt. To override
these defaults or configure an individual test, add
`.github/dojo-ci/config.yml` to your dojo.

To wait for the server in the example above, set `ready-port` on the test.

```yaml
modules:
  basics:
    challenges:
      plain-server:
        tests:
          test:
            ready-port: 80
```

The scheduler groups scripts by image, so modules that use the same
image can share a runner. For larger suites it can split those scripts
across several jobs. Up to eight jobs run at once by default, with any
remaining jobs in the queue. See [runner allocation](docs/configuration.md#runner-allocation)
for concurrency and worker settings.

## Inputs

Set inputs under `jobs.test.with` in the calling workflow.

| Input | Default | Description |
| --- | --- | --- |
| `mode` | `auto` | Affected challenges (`auto`) or the full suite (`all`) |
| `base-ref` | Event default | Branch, tag or commit for `auto` mode |
| `only` | Empty | Select space-separated `module/challenge` IDs |

Setting `only` overrides `mode` and `base-ref`. The [workflow guide](docs/workflow.md#selection)
explains how selection works and shows how to [schedule a full run](docs/workflow.md#manual-and-scheduled-runs)
while allowing individual challenge IDs on manual runs.

## Secrets

Pass the credentials your dojo needs under `jobs.test.secrets`.

| Secret | Purpose |
| --- | --- |
| `git-crypt-key` | Base64-encoded repository key for [encrypted files](docs/workflow.md#private-tests) |
| `dockerhub-username` | Docker Hub username |
| `dockerhub-token` | Docker Hub access token |
| `ghcr-username` | GHCR username. Defaults to `github.actor` |
| `ghcr-token` | Token with read access to the [container package](docs/configuration.md#registry-access) |

## Job summary

Open **Dojo / Summary** on the workflow run to see which tests passed, how
long they took and which ones needed a retry. A failed script, a missing
result or a job error fails the combined check. By default, a challenge
without tests can still pass the coverage check.

| Result | Meaning |
| --- | --- |
| 🟢 Solved | All scripts passed, including at least one solve |
| 🟡 Checked | All checks passed and no solve ran |
| 🔴 Failed | A script failed |
| ⚪ No test | No runnable script |
| 🟠 No result | A required result is missing or invalid |

Only successful `solve` and `solve_*` executions count toward solve time.
See [results and reruns](docs/workflow.md#results-and-reruns) for the
timing columns and how to investigate a failure.

## Outputs

`totals` is a JSON string. A downstream job with `needs: test` can read
the pass count with `${{ fromJSON(needs.test.outputs.totals).passed }}`.

| Fields | Unit |
| --- | --- |
| `selected`, `tested`, `passed`, `failed`, `untested`, `missing` | Challenges |
| `flaky` | Scripts that passed after a retry |
| `images` | Distinct images |
| `jobs` | Planned test jobs |

## Local use

From a dojo-ci checkout with Node.js 26, validate a dojo and preview the
matrix without starting containers.

```bash
npm ci
./bin/test.sh ../my-dojo --validate
./bin/test.sh ../my-dojo --plan-only --explain
```

To run tests, use Docker with `linux/amd64` support. The
[local guide](docs/local.md) covers running a single challenge, building
the package and reproducing a matrix job.
