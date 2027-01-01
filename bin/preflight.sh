#!/usr/bin/env bash

set -uo pipefail

image=${1:?usage: preflight.sh <image>}
container="dojoci-preflight-$$"
status=0

note() {
  printf '%-22s %s\n' "$1" "$2"
}

docker run -d --rm --name "$container" --platform linux/amd64 \
  --user 0 --cap-add SYS_PTRACE --cap-add SYS_ADMIN --cap-add NET_ADMIN \
  --security-opt apparmor=unconfined --security-opt seccomp=unconfined \
  --entrypoint sh "$image" -c 'exec sleep 300' >/dev/null || {
  note "container" "FAILED ($image)"
  exit 1
}

trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

has_command() {
  docker exec "$container" sh -c 'command -v "$1" >/dev/null' sh "$1"
}

probe_filter() {
  local tool=$1 tables=$2 filter=$3 out

  if ! has_command "$tool"; then
    note "$tool" "FAILED (install $tool in $image)"
    status=1
    return
  fi

  # The Docker host may have built-in filters or run in a separate VM.
  if [ ! -d "/sys/module/$filter" ] && command -v modprobe >/dev/null; then
    if ! sudo -n modprobe -a "$tables" "$filter"; then
      note "host $filter" "module load unavailable, checking the container"
    fi
  fi

  if out=$(docker exec "$container" unshare --net "$tool" -t filter -S 2>&1); then
    note "$tool" "ok (filter table in fresh network namespace)"
  else
    note "$tool" "FAILED (${out:-no output})"
    note "Docker host" "Check $tables and $filter support for the running kernel"
    status=1
  fi
}

if has_command ip; then
  if out=$(docker exec "$container" sh -c 'ip netns add probe && ip netns del probe' 2>&1); then
    note "netns" "ok"
  else
    note "netns" "FAILED (${out:-no output})"
    status=1
  fi
else
  note "netns" "skipped (ip not in image)"
fi

if has_command iptables-legacy || has_command ip6tables-legacy ||
   has_command iptables || has_command ip6tables; then
  probe_filter iptables-legacy ip_tables iptable_filter
  probe_filter ip6tables-legacy ip6_tables ip6table_filter
else
  note "legacy netfilter" "skipped (no firewall tools in image)"
fi

if out=$(docker exec -i "$container" unshare -m python3 -I - \
           < "$(dirname "${BASH_SOURCE[0]}")/pivot-root-probe.py" 2>&1); then
  note "pivot_root" "ok"
else
  note "pivot_root" "FAILED: ${out:-no output}"
  status=1
fi

if [ "$status" -ne 0 ]; then
  echo
  echo "Runtime checks failed" >&2
fi

exit "$status"
