#!/bin/bash
set -euo pipefail

truncate -s "$1" /root.ext4
mkfs.ext4 -q -F -m 0 -d /guest /root.ext4

(
  while [[ ! -S /control/guest.sock ]]; do
    sleep 0.1
  done
  chown --reference=/control /control/guest.sock
) &

exec /assets/firecracker --no-api --config-file /control/vm.json
