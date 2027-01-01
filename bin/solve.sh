#!/usr/bin/env bash

exec "${PYTHON:-python3}" -u "$(dirname "$0")/solve.py" "$@"
