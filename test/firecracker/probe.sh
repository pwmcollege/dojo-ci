#!/usr/bin/env bash
set -euo pipefail

probe=$(cd "$(dirname "$0")" && pwd)

if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo "Firecracker requires an x86-64 Linux runner for this guest." >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT

if [[ ! -c /dev/kvm ]]; then
  echo "KVM unavailable on this runner. No VM was booted." >&2
  exit 1
fi

cc -Wall -Wextra -Werror "$probe/kvm.c" -o "$work/check-kvm"
"$work/check-kvm"

if [[ "${1:-}" == --preflight ]]; then
  exit 0
fi

platform=$(realpath "${1:?Expected an upstream checkout}")
pairs=${2:-2}

cd "$probe"

revision=$(node --input-type=module -e '
  import { PLATFORM_REVISION } from "../../src/platform/index.ts";
  console.log(PLATFORM_REVISION);
')

if [[ "$(git -C "$platform" rev-parse HEAD)" != "$revision" ]]; then
  echo "Platform checkout differs from the pinned revision." >&2
  exit 1
fi

df -h "$work" /nix

nix-build guest.nix --arg platform "$platform" --out-link "$work/build" --max-jobs 1
"$work/build/firecracker" --version

node run.ts "$platform" "$work/build" "$pairs"
