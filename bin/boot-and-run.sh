#!/usr/bin/env bash
# Boot one challenge the way the production dojo does, then run its tests as the
# student. The public test has to exit 0; the solve has to print the flag.
#
#   boot-and-run.sh <dojo-dir> <module> <challenge> <image> <privileged> <solve> <public>
#
# Pass - for a solve or public test the challenge does not have.
#
# INIT_LOG captures the boot output; it defaults to stderr. TEST_TIMEOUT is the
# seconds a solve or public test may take; tests that drive a browser on an
# emulated host need more than the default.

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

# 30 seconds for .init is production's own limit.
init_timeout=30
solve_timeout=${TEST_TIMEOUT:-60}

# docker cp would copy a symlink as a symlink, leaving a dangling path inside.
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
    echo "NO$kind  $module/$challenge  (nothing at $path)" >&2
    return 1
  }

  [ "$(head -c2 "$path")" = '#!' ] || {
    echo "NO$kind  $module/$challenge  ($kind has no shebang: $path)" >&2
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
  echo "NOTHING  $module/$challenge  (no solve and no public test)" >&2
  exit 1
}

flag=$("$python" "$here/flagen.py")

# runc's default apparmor and seccomp profiles block the namespace and netfilter
# work privileged challenges do. Without both unconfined they boot broken and
# almost all of them still report success.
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
  --entrypoint sh "$image" -c 'mkdir -p /challenge && exec sleep 1h' >/dev/null

trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

# Wait for the entrypoint's mkdir.
for _ in $(seq 1 100); do
  docker exec "$container" test -d /challenge 2>/dev/null && break
  sleep 0.1
done

docker exec "$container" test -d /challenge || {
  echo "BOOTFAIL $module/$challenge  (container never created /challenge)" >&2
  exit 1
}

"$python" "$here/challenge-tar.py" "$dojo_dir/$module/$challenge" "$dojo_dir" |
  docker cp - "$container:/challenge"

# The whole dojo-init contract in one exec. Script in argv, so stdin carries only
# the flag. `-exec \;` not `+`: `+` fails if any one invocation did, which under
# `set -e` turns a passing challenge into a FAIL.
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

# Assign first: grep -q ending a pipeline can win the race and report success.
leaks=$(docker exec "$container" sh -c 'tr "\0" "\n" </proc/1/environ | grep -ci flag || true')

[ "$leaks" = 0 ] || {
  echo "LEAK     $module/$challenge  (flag reached PID 1's environment)" >&2
  exit 3
}

# Outside /challenge, so the tar step can never ship either one to students.
install_script() {
  local src=$1 dest=$2

  docker cp "$src" "$container:$dest"

  docker exec "$container" test -s "$dest" || {
    echo "BOOTFAIL $module/$challenge  (${dest##*/} did not land in the container)" >&2
    return 1
  }

  docker exec "$container" chmod 0555 "$dest"
}

run_as_student() {
  docker exec -u 1000 -w /home/hacker "$container" timeout "$solve_timeout" "$1" 2>&1
}

# Output wrapped or chunked across lines still carries the flag, so compare with
# the whitespace taken out as well.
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

  # Before anything prints $out. The public tests are committed in the clear and
  # this output lands in a public CI log, so one that reaches the flag is
  # handing out the answer whether it exited 0 or not. Exit 3: not a flake, so
  # the caller must not retry it.
  if leaked "$out"; then
    echo "LEAK     $module/$challenge  (public test reached the flag)" >&2
    exit 3
  fi

  if [ "$rc" -ne 0 ]; then
    {
      echo "FAILED   $module/$challenge  (public test exit $rc)"
      echo "public test output, last 40 lines:"
      printf '%s\n' "$out" | tail -40
    } >&2

    exit 1
  fi
fi

if [ "$solve" = - ]; then
  echo "CHECKED  $module/$challenge"
  exit 0
fi

install_script "$solve" /tmp/solve

set +e
out=$(run_as_student /tmp/solve)
rc=$?
set -e

if [[ $out == *"$flag"* ]]; then
  echo "SOLVED   $module/$challenge"
  exit 0
fi

{
  echo "FAILED   $module/$challenge  (solve exit $rc)"
  echo "solve output, last 40 lines:"
  printf '%s\n' "$out" | tail -40
} >&2

exit 1
