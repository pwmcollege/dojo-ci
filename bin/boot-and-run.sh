#!/usr/bin/env bash

set -euo pipefail

dojo_dir=$1
module=$2
challenge=$3
image=$4
privileged=$5
solve=$6
public=$7

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
python=${PYTHON:-python3}
container="dojo-ci-$module-$challenge-$$"

init_timeout=${INIT_TIMEOUT:-30}
solve_timeout=${TEST_TIMEOUT:-600}

# Keep the container alive through both timeouts and setup.
lifetime=$((init_timeout + solve_timeout + 300))
if (( lifetime < 3600 )); then
  lifetime=3600
fi

# docker cp preserves symlinks.
deref() {
  if [ -L "$1" ]; then
    "$python" -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"
  else
    printf '%s\n' "$1"
  fi
}

check_script() {
  local kind=$1 path=$2

  [ -f "$path" ] || {
    echo "NO$kind  $module/$challenge  (missing file: $path)" >&2
    return 1
  }

  [ "$(head -c2 "$path")" = '#!' ] || {
    echo "NO$kind  $module/$challenge  (missing shebang: $path)" >&2
    return 1
  }
}

if [ "$solve" != - ]; then
  solve=$(deref "$solve")
  check_script SOLVE "$solve"
fi

if [ "$public" != - ]; then
  public=$(deref "$public")
  check_script TEST "$public"
fi

[ "$solve" != - ] || [ "$public" != - ] || {
  echo "NO TEST  $module/$challenge" >&2
  exit 1
}

flag=$("$python" "$here/flagen.py")

caps=(--cap-add SYS_PTRACE)

if [ "$privileged" = "true" ]; then
  caps+=(--cap-add SYS_ADMIN --cap-add NET_ADMIN
         --security-opt apparmor=unconfined --security-opt seccomp=unconfined)
fi

docker run -d --rm --name "$container" --platform linux/amd64 \
  --user 0 --hostname "$module~$challenge" --workdir /home/hacker \
  --add-host challenge.localhost:127.0.0.1 --add-host hacker.localhost:127.0.0.1 \
  --add-host vm:127.0.0.1 --sysctl net.ipv4.ip_unprivileged_port_start=1024 \
  --pids-limit 1024 --cpus 4 --memory 4g "${caps[@]}" \
  --entrypoint sh "$image" -c 'mkdir -p /challenge && exec sleep "$1"' sh "$lifetime" >/dev/null

trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 100); do
  docker exec "$container" test -d /challenge 2>/dev/null && break
  sleep 0.1
done

docker exec "$container" test -d /challenge || {
  echo "BOOTFAIL $module/$challenge  (missing /challenge)" >&2
  exit 1
}

"$python" "$here/challenge-tar.py" "$dojo_dir/$module/$challenge" "$dojo_dir" |
  docker cp - "$container:/challenge"

# Reserve stdin for the flag. Batched find -exec propagates errors under set -e.
docker exec -i -e INIT_TIMEOUT="$init_timeout" "$container" bash -c '
set -e

find /challenge/ -mindepth 1 -exec chown root:root {} \;
find /challenge/ -mindepth 1 -exec chmod 4755 {} \;

grep -q "^hacker:" /etc/passwd || echo "hacker:x:1000:1000:hacker:/home/hacker:/bin/bash" >>/etc/passwd
grep -q "^hacker:" /etc/group  || echo "hacker:x:1000:" >>/etc/group

mkdir -p /home/hacker/.config
chown 1000:1000 /home/hacker /home/hacker/.config
chmod 755 /home/hacker /home/hacker/.config

mkdir -p /run/challenge
ln -sfT /challenge/bin /run/challenge/bin

read -r -t 5 flag && printf "%s\n" "$flag" | install -m 400 /dev/stdin /flag
test -s /flag

if [ -x /challenge/.init ]; then
  PATH="/run/challenge/bin:$PATH" timeout -k 10 "$INIT_TIMEOUT" /challenge/.init
fi
' <<<"$flag" >"${INIT_LOG:-/dev/stderr}" 2>&1

# Read the full stream to avoid SIGPIPE with grep -q.
leaks=$(docker exec "$container" sh -c 'tr "\0" "\n" </proc/1/environ | grep -ci flag || true')

[ "$leaks" = 0 ] || {
  echo "LEAK     $module/$challenge  (flag in PID 1 environment)" >&2
  exit 3
}

install_script() {
  local src=$1 dest=$2

  docker cp "$src" "$container:$dest"

  docker exec "$container" test -s "$dest" || {
    echo "BOOTFAIL $module/$challenge  (missing or empty $dest)" >&2
    return 1
  }

  docker exec "$container" chmod 0555 "$dest"
}

run_as_student() {
  docker exec -u 1000 -w /home/hacker "$container" timeout "$solve_timeout" "$1" 2>&1
}

leaked() {
  [[ $1 == *"$flag"* ]] && return 0
  local squashed=${1//[[:space:]]/}
  [[ $squashed == *"$flag"* ]]
}

if [ "$public" != - ]; then
  install_script "$public" /tmp/test

  set +e
  out=$(run_as_student /tmp/test)
  rc=$?
  set -e

  # Check before logging failures. Exit 3 disables retries.
  if leaked "$out"; then
    echo "LEAK     $module/$challenge  (flag in public test output)" >&2
    exit 3
  fi

  if [ "$rc" -ne 0 ]; then
    {
      echo "FAILED   $module/$challenge  (public test exit $rc)"
      echo "Public test output (last 40 lines)"
      printf '%s\n' "$out" | tail -40
    } >&2

    exit 1
  fi
fi

if [ "$solve" = - ]; then
  if [ -n "${VERDICT_FILE:-}" ]; then
    echo checked > "$VERDICT_FILE"
  fi

  echo "CHECKED  $module/$challenge"
  exit 0
fi

install_script "$solve" /tmp/solve

set +e
out=$(run_as_student /tmp/solve)
rc=$?
set -e

if [[ $out == *"$flag"* ]]; then
  if [ -n "${VERDICT_FILE:-}" ]; then
    echo solved > "$VERDICT_FILE"
  fi

  echo "SOLVED   $module/$challenge"
  exit 0
fi

{
  echo "FAILED   $module/$challenge  (solve exit $rc)"
  echo "Solve output (last 40 lines)"
  printf '%s\n' "$out" | tail -40
} >&2

exit 1
