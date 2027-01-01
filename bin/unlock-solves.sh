#!/usr/bin/env bash

set -euo pipefail

if [ -z "${GIT_CRYPT_KEY:-}" ]; then
  echo "Missing GIT_CRYPT_KEY" >&2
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

# git crypt status lists tracked ciphertext even after a successful unlock.
undecrypted=$(
  git crypt status -e 2>/dev/null | sed 's/^[[:space:]]*encrypted: //' | while IFS= read -r f; do
    if [ -f "$f" ] && [ "$(head -c 9 "$f" | tail -c 8)" = "GITCRYPT" ]; then
      printf '%s\n' "$f"
    fi
  done
)

if [ -n "$undecrypted" ]; then
  echo "Unlock failed" >&2
  printf '%s\n' "$undecrypted" >&2
  exit 1
fi
