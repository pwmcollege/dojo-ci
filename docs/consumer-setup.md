# Setting up test solves in a dojo

## 1. Where solves live

```text
tests_private/<module>/<challenge>/solve
```

`solves-dir` moves that root, so `solves-dir: .github/tests_private` keeps the
repository root clean. Point the git-crypt filter at the same path.

They mirror the challenge tree instead of living inside it, because the dojo
ships *everything* under a challenge directory to the student's `/challenge`,
dotfiles included. A solve kept beside the challenge it solves would be handed
to the people meant to solve it.

A solve is one executable file named `solve`, with a shebang. It runs as uid
1000 from `/home/hacker`, with the file itself at `/tmp/solve`, and it passes
by printing the flag. Challenges that share an exploit can share a solve by
symlink, the same way they share challenge files.

## 2. Encrypt them

```bash
git-crypt init
```

Then add the filter. Append it with a leading newline: a `.gitattributes`
written without a trailing newline is common, and a bare `>>` would splice the
new rule onto the existing line. In the worst case that attaches
`filter=git-crypt` to a `*` pattern and encrypts the whole repository.

```bash
printf '\n**/tests_private/** filter=git-crypt diff=git-crypt\n' >> .gitattributes
```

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

## 4. Add the workflow

```yaml
name: Test solve

on: pull_request: push: branches: [main, development]

concurrency: group: test-solve-${{ github.ref }} cancel-in-progress: true

jobs:
  test-solve:
    uses: pwmcollege/dojo-ci/.github/workflows/test-solve.yml@main
    with:
      solves-dir: tests_private
    secrets:
      git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}
```

On a pull request it compares against the base branch. On a push it compares
against the previous tip, and falls back to testing everything when there is no
usable base, such as a first push or a force-push past the old tip. Set `mode:
all` to test every challenge regardless.

## 5. Make deployment depend on it

A branch ruleset cannot carry this on its own, since repository admins bypass
rulesets unconditionally. Make the deployment workflow depend on it instead, so
the update only runs once the solves have passed on the same commit.

## Forks

A fork's pull request has no access to repository secrets, so the solves stay
encrypted and nothing can run. Either restrict it to same-repository pull
requests, or run it on `pull_request_target` only after a maintainer has
reviewed the diff. Never run an untrusted fork's solve scripts with the key
available.

## Notes

- Pin the runner. `ubuntu-latest` moved to 26.04 with Docker 29 without notice,
  which is why `ubuntu-24.04` is the default here.
- Anonymous Docker Hub pulls are limited per egress IP, and runners share one.
  Pass `dockerhub-username` and `dockerhub-token` if you hit it.
