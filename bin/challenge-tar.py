#!/usr/bin/env python3
"""Tar a challenge directory with symlinks resolved, as pwncollege/dojo does.

A symlink resolving outside the dojo root is an error, as it is in production.
"""

import pathlib
import sys
import tarfile

challenge_dir = pathlib.Path(sys.argv[1]).resolve()
root_dir = pathlib.Path(sys.argv[2]).resolve()

if not challenge_dir.is_dir():
    sys.exit(f"not a directory: {challenge_dir}")

with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as tar:
    for path in sorted(challenge_dir.rglob("*")):
        arcname = str(path.relative_to(challenge_dir))

        if path.is_symlink():
            resolved = path.resolve()
            if not resolved.is_relative_to(root_dir):
                sys.exit(f"symlink escapes the dojo root: {path} -> {resolved}")
            tar.add(resolved, arcname=arcname)
        else:
            tar.add(path, arcname=arcname, recursive=False)
