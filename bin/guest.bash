measure() {
  local phase=$1 limit=$2 program=$3
  local -a command=("$program")

  if (( limit > 0 )); then
    if [ "$phase" = init ]; then
      command=(timeout -k 10 "$limit" "$program")
    else
      command=(timeout "$limit" "$program")
    fi
  fi

  if command -v python3 >/dev/null; then
    python3 -I -S -c '
import subprocess
import sys
import time

phase = sys.argv[1]
log = None
if phase == "init":
    import os
    import tempfile

    # A service started by .init can outlive the Docker exec stream.
    log = tempfile.TemporaryFile()

start = time.monotonic()
status = subprocess.call(sys.argv[2:], stdout=log, stderr=subprocess.STDOUT)
elapsed = time.monotonic() - start

if log is not None:
    with log:
        fd = log.fileno()
        size = os.fstat(fd).st_size
        offset = 0
        while offset < size:
            chunk = os.pread(fd, min(size - offset, 65536), offset)
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            offset += len(chunk)

print(phase, elapsed, file=sys.stderr)
sys.exit(status)
' "$phase" "${command[@]}"
  else
    # Minimal images may only provide Bash.
    local TIMEFORMAT="$phase %R"
    time "${command[@]}" 2>&1
  fi
}

initialize() {
  set -e
  exec 3>&2 2>&1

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
    PATH="/run/challenge/bin:$PATH" measure init "$INIT_TIMEOUT" /challenge/.init 2>&3
  fi
}
