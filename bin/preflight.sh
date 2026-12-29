#!/usr/bin/env bash
# Check once, per runner, that this host can run privileged challenges properly.
#
#   preflight.sh <image>
#
# Most .init scripts omit set -e, so a broken runtime still boots and reads as
# a pass. Check the runtime itself once, here.

set -uo pipefail

image=${1:?usage: preflight.sh <image>}
container="dojoci-preflight-$$"
status=0

note() {
  printf '%-22s %s\n' "$1" "$2"
}

# Docker's backend is nf_tables, so ip_tables goes unloaded until something asks.
if [ -r /proc/modules ] && ! grep -q '^ip_tables ' /proc/modules; then

  if sudo -n modprobe ip_tables iptable_filter 2>/dev/null; then
    note "host ip_tables" "loaded by preflight"
  else
    note "host ip_tables" "NOT LOADED, run: sudo modprobe ip_tables iptable_filter"
    status=1
  fi

else
  note "host ip_tables" "present"
fi

docker run -d --rm --name "$container" --platform linux/amd64 \
  --user 0 --cap-add SYS_PTRACE --cap-add SYS_ADMIN --cap-add NET_ADMIN \
  --security-opt apparmor=unconfined --security-opt seccomp=unconfined \
  --entrypoint sh "$image" -c 'exec sleep 300' >/dev/null || {
  note "container" "FAILED to start from $image"
  exit 1
}

trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

probe() {
  local label=$1 missing=$2
  shift 2

  if ! docker exec "$container" sh -c "command -v $missing >/dev/null 2>&1"; then
    note "$label" "skipped ($missing not in image)"
    return
  fi

  if out=$(docker exec "$container" sh -c "$*" 2>&1); then
    note "$label" "ok"
  else
    note "$label" "FAILED: ${out:-no output}"
    status=1
  fi
}

# Needed by every challenge that isolates a victim browser.
probe "netns" ip 'ip netns add probe && ip netns del probe'

# The dojo's .init files use iptables-legacy, not nft.
probe "iptables-legacy" iptables-legacy 'iptables-legacy -S >/dev/null'

# Needed by sandbox-escape challenges. They reach the syscall through ctypes, so
# the image needs no pivot_root binary and neither does this.
if out=$(docker exec -i "$container" unshare -m python3 -I - \
           < "$(dirname "${BASH_SOURCE[0]}")/pivot-root-probe.py" 2>&1); then
  note "pivot_root" "ok"
else
  note "pivot_root" "FAILED: ${out:-no output}"
  status=1
fi

if [ "$status" -ne 0 ]; then
  echo
  echo "preflight FAILED: this runner cannot run privileged challenges" >&2
fi

exit "$status"
