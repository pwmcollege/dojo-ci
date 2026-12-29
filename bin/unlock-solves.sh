#!/usr/bin/env bash
# Decrypt a dojo's git-crypt'd solves. Reads the base64 key from GIT_CRYPT_KEY.

set -euo pipefail

if [ -z "${GIT_CRYPT_KEY:-}" ]; then
  echo "GIT_CRYPT_KEY is empty; solves would stay encrypted" >&2
  exit 1
fi

command -v git-crypt >/dev/null || {
  sudo apt-get update -qq
  sudo apt-get install -y -qq git-crypt
}

keyfile=$(mktemp)
trap 'shred -u "$keyfile" 2>/dev/null || rm -f "$keyfile"' EXIT

printf '%s' "$GIT_CRYPT_KEY" | base64 -d > "$keyfile"
git crypt unlock "$keyfile"

# A file that failed to decrypt keeps git-crypt's header. `git crypt status -e`
# lists what is encrypted in the repo, which stays listed after a good unlock,
# so read the working tree instead.
undecrypted=$(
  git crypt status -e 2>/dev/null | sed 's/^[[:space:]]*encrypted: //' | while IFS= read -r f; do
    if [ -f "$f" ] && [ "$(head -c 9 "$f" | tail -c 8)" = "GITCRYPT" ]; then
      printf '%s\n' "$f"
    fi
  done
)

if [ -n "$undecrypted" ]; then
  echo "still encrypted after unlock:" >&2
  printf '%s\n' "$undecrypted" >&2
  exit 1
fi
