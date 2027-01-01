#!/usr/bin/env python3

import sys

from archive import write_archive

if __name__ == "__main__":
    try:
        write_archive(sys.stdout.buffer, sys.argv[1], sys.argv[2])
    except OSError as error:
        sys.exit(str(error))
