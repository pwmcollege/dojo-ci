measure() {
  local timer=$1 phase=$2 limit=$3 program=$4
  local -a command=("$program")

  if (( limit > 0 )); then
    if [ "$phase" = init ]; then
      command=(timeout -k 10 "$limit" "$program")
    else
      command=(timeout "$limit" "$program")
    fi
  fi

  if command -v python3 >/dev/null; then
    python3 -I -S -c "$timer" "$phase" "$limit" "${command[@]}"
  else
    # Minimal images may only provide Bash.
    local TIMEFORMAT="$phase %R"
    time "${command[@]}" 2>&1
  fi
}

initialize() {
  set -e
  exec 3>&2 2>&1
  local timer=$1

  find /challenge/ -mindepth 1 -exec chown root:root {} +
  find /challenge/ -mindepth 1 -exec chmod 4755 {} +

  grep -q "^hacker:" /etc/passwd || echo "hacker:x:1000:1000:hacker:/home/hacker:/bin/bash" >>/etc/passwd
  grep -q "^hacker:" /etc/group  || echo "hacker:x:1000:" >>/etc/group

  mkdir -p /home/hacker/.config /run/challenge
  chown 1000:1000 /home/hacker /home/hacker/.config
  chmod 755 /home/hacker /home/hacker/.config

  ln -sfT /challenge/bin /run/challenge/bin

  read -r -t 5 flag && printf "%s\n" "$flag" | install -m 400 /dev/stdin /flag
  test -s /flag

  if [ -x /challenge/.init ]; then
    PATH="/run/challenge/bin:$PATH" measure "$timer" init "$INIT_TIMEOUT" /challenge/.init 2>&3
  fi
}
