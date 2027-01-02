import type { Script, Task } from "../types.ts";
import { profileCheck } from "./profile.ts";

export const killGraceSeconds = 10;

export const listenerCheck = `
accepts_loopback() {
  local address=$1 inode=$2 details
  local loopback=0100007F wildcard=00000000 mapped=0000000000000000FFFF0000

  case "$address" in
    "$loopback"|"$wildcard"|"$mapped$loopback"|"$mapped$wildcard")
      return 0
      ;;
    00000000000000000000000000000000)
      if ! command -v ss >/dev/null; then
        missing_ss=1
        return 1
      fi

      while read -r details; do
        if [[ " $details " = *" ino:$inode "* && " $details " = *" v6only:0 "* ]]; then
          return 0
        fi
      done < <(ss -H -6 -lnt -e "sport = :$port" 2>/dev/null)
      ;;
  esac

  return 1
}
`;

const environment = `
profile=/run/workspace/profile
export LANG=C.UTF-8
export MANPATH="$profile/share/man:"
export TERMINFO="$profile/share/terminfo"
export XDG_DATA_DIRS="$profile/share:\${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
export XDG_CONFIG_DIRS="$profile/etc/xdg:\${XDG_CONFIG_DIRS:-/etc/xdg}"
`;

const startup = `
set -eu

${profileCheck("init")}

limit=$1
port=$2
content=$3
shift 3

${environment}

if [ "$content" = yes ]; then
  find /challenge/ -mindepth 1 ! -type l -exec chown root:root {} +
  find /challenge/ -mindepth 1 ! -type l -exec chmod 4755 {} +
fi

if [ ! -e "$profile/bin/bash" ]; then
  mkdir -p "$profile/bin"
  ln -s "$(command -v bash)" "$profile/bin/bash"
fi

sed -i '/^hacker:/d; /^[^:]*:[^:]*:1000:/d' /etc/passwd /etc/group
echo "hacker:x:1000:1000:hacker:/home/hacker:$profile/bin/bash" >>/etc/passwd
echo 'hacker:x:1000:' >>/etc/group

mkdir -p /run/challenge /home/hacker/.config /run/dojo/sys/workspace
chown 1000:1000 /home/hacker /home/hacker/.config
chmod 755 /run/challenge /home/hacker /home/hacker/.config
install -d -m 700 -o 1000 -g 1000 /var/cache/workspace /run/workspace/user /run/workspace/user/services

echo 0 >/run/dojo/sys/workspace/privileged
chmod 444 /run/dojo/sys/workspace/privileged

if [ -d /challenge/bin ]; then
  ln -sfT /challenge/bin /run/challenge/bin
fi

read -r -t 5 marker
printf '%s\\n' "$marker" | install -m 400 /dev/stdin /flag
unset marker
test -s /flag

if [ "$#" = 0 ]; then
  init=/run/challenge/init

  if [ ! -e "$init" ] && [ ! -L "$init" ] && [ -e /challenge/.init ]; then
    ln -s /challenge/.init "$init"
  fi

  if [ -e "$init" ] || [ -L "$init" ]; then
    command=$(readlink -e "$init") || { echo "Invalid initialization path: $init"; exit 1; }
    set -- "$command"
  fi
fi

if [ "$#" = 0 ] && [ "$port" = 0 ]; then
  exit 0
fi

listeners() {
  local table
  local -a fields

  for table in /proc/self/net/tcp /proc/self/net/tcp6; do
    [ -r "$table" ] || continue
    while read -ra fields; do
      if [ "\${fields[3]}" = 0A ]; then
        printf '%s %s\\n' "\${fields[1]}" "\${fields[9]}"
      fi
    done < "$table"
  done
}

list_children() {
  local file stat parent

  children=()
  if [[ -r /proc/1/task/1/children ]]; then
    read -ra children < /proc/1/task/1/children || true
    return
  fi

  for file in /proc/[0-9]*/stat; do
    read -r stat 2>/dev/null < "$file" || continue
    read -r _ parent _ <<< "\${stat##*) }"

    if [[ "$parent" = 1 ]]; then
      children+=("\${stat%% *}")
    fi
  done
}

child_running() {
  local pid state

  list_children
  for pid in "\${children[@]}"; do
    [[ "$previous" = *" $pid "* ]] && continue
    if read -r state 2>/dev/null < "/proc/$pid/stat"; then
      state=\${state##*) }
      [[ "$state" = Z* || "$state" = X* ]] || return 0
    fi
  done

  return 1
}

clock() {
  local uptime
  read -r uptime _ < /proc/uptime
  now=$((10#\${uptime/./}))
}

${listenerCheck}

wait_for_service() {
  local addr inode target end now missing_ss=0
  clock

  if [ "$port" = 0 ]; then
    end=$((now + 200))
    if (( limit > 0 && started + limit * 100 < end )); then
      end=$((started + limit * 100))
    fi
  else
    printf -v target ':%04X' "$port"
    end=$((now + 3000))
  fi

  while (( now < end )); do
    if [ "$port" = 0 ] && ! child_running; then
      return 0
    fi

    while read -r addr inode; do
      if [ "$port" = 0 ]; then
        [[ -v "before[$inode]" ]] || return 0
      elif [[ "$addr" = *"$target" ]] && accepts_loopback "\${addr%:*}" "$inode"; then
        return 0
      fi
    done < <(listeners)

    sleep 0.025
    clock
  done

  if [ "$port" != 0 ]; then
    echo "Readiness timeout waiting for 127.0.0.1:$port after 30s"
    if [ "$missing_ss" = 1 ]; then
      echo "Install ss in the image to check IPv4 support on an IPv6 wildcard socket"
    fi
    return 124
  fi
}

if [ "$port" = 0 ]; then
  list_children
  previous=" \${children[*]} "

  declare -A before=()
  while read -r addr inode; do
    before[$inode]=1
  done < <(listeners)
fi

if [ "$#" != 0 ]; then
  if (( limit > 0 )); then
    set -- timeout -k ${killGraceSeconds} "$limit" "$@"
  fi

  log=$(mktemp)
  TIMEFORMAT='init %6R'
  status=0
  clock
  started=$now
  time "$@" </dev/null >"$log" 2>&1 || status=$?
  head -c "$(wc -c < "$log")" "$log"
  rm -f "$log"
  if [ "$status" != 0 ]; then
    exit "$status"
  fi
fi

TIMEFORMAT='ready %6R'
time wait_for_service
`;

const script = `
set -eu

${profileCheck("learner")}

${environment}
export HOME=/home/hacker USER=hacker LOGNAME=hacker
export SHELL="$profile/bin/bash" XDG_CACHE_HOME=/var/cache/workspace
prefix=/run/challenge/bin:$profile/bin
if [[ "$PATH" != "$prefix" && "$PATH" != "$prefix:"* ]]; then
  export PATH="$prefix\${PATH:+:$PATH}"
fi

if [ "$1" = 0 ]; then
  set -- "$2"
else
  set -- timeout -k ${killGraceSeconds} "$1" "$2"
fi

TIMEFORMAT='script %6R'
time "$@" 2>&1
`;

export function initialize(task: Task, test: Script, hasContent: boolean) {
  return [
    "bash",
    "-c",
    startup,
    "init",
    String(test.initTimeout),
    String(test.readyPort ?? 0),
    hasContent ? "yes" : "no",
    ...(task.entrypoint ?? []),
  ];
}

export function runScript(test: Script) {
  return [
    "bash",
    "-c",
    script,
    "script",
    String(test.timeout),
    test.solve ? "/tmp/solve" : "/tmp/test",
  ];
}
