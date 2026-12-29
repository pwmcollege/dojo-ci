#!/usr/bin/env python3
"""Pivot into a new root the way command-injection-sandbox does.

Seccomp or AppArmor refuses the syscall, so running it is the whole check.
Run it under `unshare -m` so the mount it makes stays in its own namespace.
"""

import ctypes
import ctypes.util
import os
import sys

MS_BIND = 0x1000
MS_REC = 0x4000
MS_PRIVATE = 0x40000
SYS_PIVOT_ROOT = 155

libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)


def check(result, operation):
    if result != 0:
        sys.exit(f"{operation}: {os.strerror(ctypes.get_errno())}")


root = "/tmp/dojo-ci-pivot"
os.makedirs(f"{root}/oldroot", exist_ok=True)

check(libc.mount(None, b"/", None, MS_REC | MS_PRIVATE, None), "mount / private")
check(
    libc.mount(root.encode(), root.encode(), None, MS_BIND, None), "bind the probe root"
)

os.chdir(root)
check(libc.syscall(SYS_PIVOT_ROOT, b".", b"oldroot"), "pivot_root")
