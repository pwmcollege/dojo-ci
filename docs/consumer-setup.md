# Setting up dojo-ci in a dojo

## 1. Where tests live

```text
tests/private/<module>/<challenge>/solve
tests/public/<module>/<challenge>/test
```

`tests-dir` moves that root, so `tests-dir: .github/tests` keeps the repository
root clean. Point the git-crypt filter at the `private` tree under the same path.

They mirror the challenge tree instead of living inside it, because the dojo
ships *everything* under a challenge directory to the student's `/challenge`,
dotfiles included. A solve kept beside the challenge it solves would be handed
to the people meant to solve it.

Each is one executable file with a shebang, run as uid 1000 from `/home/hacker`
in the booted challenge. A solve passes by printing the flag; a public test
passes by exiting 0. Challenges that share an exploit can share either file by
symlink, the same way they share challenge files.

Public tests are committed in the clear, so a public test that prints the flag
fails the run: its output lands in a public CI log. Keep them to things that say
the challenge still works, such as the service listening, the files having the
modes `.init` gave them, or the firewall rules being installed.

## 2. Encrypt the private tree

```bash
git-crypt init
```

Then add the filter. Append it with a leading newline: a `.gitattributes`
written without a trailing newline is common, and a bare `>>` would splice the
new rule onto the existing line. In the worst case that attaches
`filter=git-crypt` to a `*` pattern and encrypts the whole repository.

```bash
printf '\ntests/private/** filter=git-crypt diff=git-crypt -text\n' >> .gitattributes
```

`-text` matters if any earlier rule sets `text` or `eol`, as `* text eol=lf`
does. Git applies the clean filter first and then normalizes line endings, so a
`text` attribute on an encrypted path rewrites CR bytes inside the ciphertext.

If `.gitignore` ignores dot-directories, which a rule like `.*/` is enough to
do, git-crypt cannot commit its own key material. Allow it back:

```bash
printf '!.git-crypt/\n' >> .gitignore
```

Check the result before trusting it. `git crypt status -e` must list the solves
and nothing else:

```bash
git crypt status -e
```

## 3. Give CI the key

```bash
git-crypt export-key /tmp/dojo.key
base64 < /tmp/dojo.key | tr -d '\n' | pbcopy
shred -u /tmp/dojo.key
```

Store it as the repository secret `GIT_CRYPT_KEY`. It is a symmetric key, so it
decrypts every encrypted file in the repository. Treat it the way you treat the
flag signing secret.

```bash
gh secret set GIT_CRYPT_KEY --repo <owner>/<dojo>
```

Add yourself with `git-crypt add-gpg-user <fingerprint>` so you can unlock a
fresh clone without handling the symmetric key.

## 4. Add the workflow

```yaml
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
    uses: pwmcollege/dojo-ci/.github/workflows/solve.yml@main
    with:
      tests-dir: .github/tests
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

On a pull request it compares against the base branch. On a push it compares
against the previous tip, and falls back to testing everything when there is no
usable base, such as a first push or a force-push past the old tip. Set `mode:
all` to test every challenge regardless.

## 5. Make deployment depend on it

If `main` only ever receives pull requests, the pull request check is the real
check and the merge commit needs no second run. Require it:

```bash
gh api -X PUT repos/<owner>/<dojo>/rulesets ...
```

The check is named for the two job ids, not the workflow. This workflow's job
is `challenges`, so a caller whose own job is `solve` reports the check as
`solve / challenges`.

A ruleset takes an explicit bypass list, so leaving that list empty holds for
admins too. Classic branch protection is the one with an "include
administrators" toggle that is off by default.

Then let the deployment workflow trigger on the push to `main` directly, since
nothing reaches `main` without having passed.

## Forks

A fork's pull request gets no repository secrets. The workflow detects that and
leaves the solves encrypted instead of failing, so the public tests still run
and the solves report as locked. Never run an untrusted fork's solve scripts
with the key available.

## Notes

- Pin the runner. `ubuntu-latest` moved to 26.04 with Docker 29 without notice,
  which is why `ubuntu-24.04` is the default here.
- Anonymous Docker Hub pulls are limited per egress IP, and runners share one.
  Pass `dockerhub-username` and `dockerhub-token` if you hit it.
