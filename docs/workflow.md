# Workflow guide

Start with the [caller workflow](../README.md#usage) in your dojo
repository. The caller defines when to run and which credentials to
pass. Keep timeouts, runner settings and test overrides in
[`.github/dojo-ci/config.yml`](configuration.md).

| Caller permission | Used for |
| --- | --- |
| `contents: read` | Checking out the dojo and workflow code |
| `actions: read` | Finding the last successful run and reading job logs |

[Test layout](#test-layout) |
[Private tests](#private-tests) |
[Selection](#selection) |
[Manual and scheduled runs](#manual-and-scheduled-runs) |
[Results and reruns](#results-and-reruns) |
[Troubleshooting](#troubleshooting)

## Test layout

Put scripts under `tests/` or `.github/tests/`. The next three directories
identify the visibility, module ID and challenge ID. Use IDs from the dojo
manifests, including the module ID for challenges that share a name.

```text
tests/
  public/
    basics/
      plain-server/
        test
        test_health
  private/
    basics/
      plain-server/
        test
        solve
        solve_slow
```

This challenge has three checks and two solves. The public and private
checks named `test` count separately. Defining `public/basics/plain-server/test`
under both search roots causes a duplicate script error.

| Filename | Where it runs | Success condition |
| --- | --- | --- |
| `test`, `test_*` | Public and private | Exit 0 without printing the flag |
| `solve`, `solve_*` | Private | Print the current flag before timeout |

Start each script with a shebang for an interpreter in the image.
The runner copies the script into a fresh container and runs it as
`hacker` in `/home/hacker`. Since two scripts for one challenge can
run on different runners, each script must set up its own state.

Symlinks can point to a shared script. Keep tests outside the challenge
directory. Its contents, including dotfiles, become part of the dojo package.

For challenges with multiple variants, the runner repeats each script
for every [selected variant](configuration.md#variants).

## Private tests

The `private/` directory enables solves. A private script can be plaintext.
If a script or a file it needs uses git-crypt, pass the repository key to
the workflow. Only matrix jobs that need those files install git-crypt
and unlock the checkout.

### Configure git-crypt

If your repository already uses git-crypt, go to
[Repository secret](#repository-secret). Otherwise, initialize it in
the dojo repository.

```bash
git-crypt init
```

Add the rules for the test roots you use to `.gitattributes`.

```gitattributes
tests/private/** filter=git-crypt diff=git-crypt -text
.github/tests/private/** filter=git-crypt diff=git-crypt -text
```

The `-text` attribute disables line ending conversion for ciphertext.
Keep `.git-crypt/` in the repository and use `git-crypt status -e` to
review which files use encryption.

### Repository secret

From the dojo checkout, use an authenticated GitHub CLI to set the
`GIT_CRYPT_KEY` repository secret.

```bash
git-crypt export-key - | base64 | tr -d '\n' | gh secret set GIT_CRYPT_KEY
```

Pass the secret to the reusable workflow.

```yaml
jobs:
  test:
    name: Dojo
    uses: pwmcollege/dojo-ci/.github/workflows/test.yml@v2
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

### Runs without a key

On a fork pull request without a key, the planner skips encrypted private
scripts and checks that depend on encrypted files. Independent checks
for the same challenge can still run. Open **Locked tests** or **Locked
private tests** in the default summary to see which scripts did not run.

Other events fail the combined check if a selected script needs a missing
key. Public scripts must be plaintext. If `runtime.require-solve` is
`true`, each selected challenge needs a runnable solve, including on forks.

## Selection

The first matching rule determines which challenges to consider.

| Condition | Selection |
| --- | --- |
| `only` contains IDs | The listed challenges, with duplicates removed |
| `mode: all` | Full suite |
| Explicit `base-ref` | Changes since the supplied ref |
| Branch push | Changes since the previous successful push run on this branch |
| Pull request | Changes since the pull request's base commit |
| No usable base | Full suite |

A misspelled challenge ID or an invalid explicit ref fails planning.
The publisher checks the complete dojo even if `only` selects one challenge.

### Automatic pushes

Suppose a push changes `basics/plain-server` and its tests fail. The next
push changes only `basics/shared-server`. Both challenges run because
the last successful push still predates both changes.

The planner looks up earlier successful pushes in the same
[workflow history][runs]. Manual runs, schedules and pull requests do
not advance this baseline. The full suite runs when the earlier commit
is no longer an ancestor, when history is unavailable or disabled, or
when the earlier runtime inventory is incompatible.

With comparable history, the planner compares the current package,
script contents, effective settings and image digests against that run.
A test added and removed between runs contributes no work.

| Change since the last successful push | What runs |
| --- | --- |
| New or edited script | The challenge's current scripts |
| Deleted script | No extra work for unchanged scripts |
| Last script removed | The challenge appears as **No test** |
| Last required solve removed | The coverage check fails |
| One variant changed | Scripts for that variant |
| Shared challenge file changed | Each variant that uses the changed content |
| Image digest changed | Challenges using that image |
| File under `checkout.include` changed | Full suite |
| Page text changed, with no change to runtime files | Package check only |

### Pull requests and explicit refs

For a pull request or an explicit `base-ref`, the planner follows file
dependencies in the Git diff. Editing `dojo.yml` selects the whole dojo.
Editing `module.yml` selects that module. A change to a shared symlink
target selects its consumers. Changing only the scheduling objective or
summary mode requires no test jobs.

### Manual and scheduled runs

This caller runs the full suite daily at 02:00 UTC. For a manual run,
enter space-separated IDs such as `basics/plain-server basics/shared-server`
in **Run workflow**, or leave the field empty for the full suite.

```yaml
name: Test challenges

on:
  schedule:
    - cron: "0 2 * * *"
  workflow_dispatch:
    inputs:
      only:
        description: Challenge IDs
        type: string

permissions:
  contents: read
  actions: read

jobs:
  test:
    name: Dojo
    uses: pwmcollege/dojo-ci/.github/workflows/test.yml@v2
    with:
      mode: all
      only: ${{ inputs.only || '' }}
```

For a dojo with encrypted files, add the [secret mapping](#repository-secret)
under `jobs.test`.

## Results and reruns

Open **Dojo / Summary** on the workflow run. The first line counts
challenges by [result](../README.md#job-summary). A single challenge can
have several scripts, variants and attempts.

| Field | What it measures |
| --- | --- |
| Tested | Challenges with a pass or failure, out of the whole dojo |
| Elapsed | Time from the earliest recorded batch start to the last finish |
| Challenge time | Sum of attempt durations, including concurrent work |
| Solve time | Script time for the successful attempt of each solve |
| Flaky tests | Scripts that passed after a retry |

**Tests** shows initialization, readiness and script time for the final
attempt. **Total** includes setup, cleanup and earlier attempts. Use
**Attempt details** to find the first failure. **Runner statistics**
shows worker counts, image preparation, execution time and disk usage.

Only runs with solves have **Solve time by module** and **Solve time by
challenge** tables. Public and private checks stay in **Tests**.

The matrix continues after a batch fails. **Re-run failed jobs** keeps
successful results from the same plan. **Re-run all jobs** generates a
new plan. The collector reads [job logs][logs] and uploads no artifacts.
See [result collection](architecture.md#result-collection) for the checks
that prevent results from different plans from mixing.

### Troubleshooting

**Planning failed.** Open **Plan jobs** and find the first failed step.
A registry error during packaging can stop planning before any matrix job
exists, even if the image belongs to a challenge outside the selection.

**Initialization or readiness failed.** Start with the numbered job's
**Run tests** step. It includes the initializer's output and exit code.
For a [readiness timeout](configuration.md#initialization), check that the
service listens on the configured port and accepts IPv4 loopback connections.

**No test.** Check that the directory names match the module and challenge
IDs, then check the script name and search roots. If the only script needs
an unavailable key, look for it in the locked tests section.

**No result.** Open **Job errors** to identify the batch. Check **Record
batch results** in that job and **Collect results** in the combined job.
A failed checkout can leave a batch without test results, while a log
retrieval error can leave the collector without access to completed work.

**Missing rows in a large summary.** When a table would exceed GitHub's
[step summary limit][summary-limit], dojo-ci omits complete row groups
and reports how many it left out. The individual job logs remain available.

[runs]: https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow
[logs]: https://docs.github.com/en/rest/actions/workflow-jobs
[summary-limit]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#step-isolation-and-limits
