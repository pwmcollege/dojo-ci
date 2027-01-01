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

The default revision for actions and scripts is the workflow commit.
`dojo-ci-ref` overrides that revision for all jobs.

| Event | Selection in `auto` mode |
| --- | --- |
| Pull request | Changes since the base commit |
| Push | Changes since the previous tip |
| Missing base | Full suite |

`mode: all` selects every challenge. Fork pull requests without the key
run public tests only. Private tests remain locked.

## Scheduled runs

Optional daily run at 02:00 UTC in the caller repository.

```yaml
on:
  pull_request:
  push:
    branches-ignore: [main]
  schedule:
    - cron: '0 2 * * *'
```

Scheduled runs use the default branch. With no base commit, `auto` selects the
full suite. The reusable workflow retains `workflow_call` as its only trigger.

## Required check

Use `solve / challenges` as the required status check for the caller above.
The final job collects all matrix results. Individual test job names vary
with the selected modules and images.

For pull-request-only branches, deployment can run on push to `main`
after the required check passes. Ruleset bypass permissions determine
whether administrators can skip the check.

## Runner configuration

| Input | Default | Scope |
| --- | --- | --- |
| `runner` | `ubuntu-latest` | All jobs |
| `workers` | `0` | Concurrent challenges per runner (0 for auto) |
| `attempts` | `"5"` | Attempts per test |
| `test-timeout` | `"600"` | Seconds per test |
| `timeout-minutes` | `60` | Minutes per job |
| `free-disk-space` | `false` | GitHub-hosted Linux test jobs |

Each test job uses one challenge image. Optional cleanup removes the Android SDK,
.NET and GHCup directories before runtime setup. The image size check runs
after cleanup and registry login.

| Registry | Username | Token |
| --- | --- | --- |
| Docker Hub | `dockerhub-username` | `dockerhub-token` |
| GitHub Container Registry | `ghcr-username` or `github.actor` | `ghcr-token` |

Public GHCR images support anonymous pulls. For private packages, the token
account needs package read access. Local runs use existing Docker logins.
