#!/bin/bash
set -euo pipefail

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export HOME=/root

mount -t proc proc /proc
mount -t sysfs sysfs /sys
if [[ ! -c /dev/null ]]; then
  mount -t devtmpfs devtmpfs /dev
fi

exec </dev/console >/dev/console 2>&1
mkdir -p /dev/pts /dev/shm /dev/mqueue /sys/fs/cgroup /run
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /dev/shm
mount -t mqueue mqueue /dev/mqueue
mount -t cgroup2 cgroup2 /sys/fs/cgroup
mount -t tmpfs tmpfs /run
mount --make-rshared /

hostname dojo-runner
echo "127.0.0.1 localhost dojo-runner" > /etc/hosts
ip link set lo up

dockerd >/tmp/docker.log 2>&1 &
daemon=$!

until docker info >/dev/null 2>&1; do
  if ! kill -0 "$daemon"; then
    tail -20 /tmp/docker.log
    exit 1
  fi
  sleep 0.2
done

echo "dojo-ci: loading image"
docker load --quiet < /dev/vdb
image=$(docker image ls --all --quiet --no-trunc | sort -u)
docker tag "$image" dojo-ci.local/batch:current

echo "dojo-ci: docker ready"
exec socat VSOCK-LISTEN:2375,fork UNIX-CONNECT:/run/docker.sock
