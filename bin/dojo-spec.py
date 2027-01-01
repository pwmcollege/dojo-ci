#!/usr/bin/env python3

import argparse
import json
from pathlib import Path

from manifest import load_specs


def main():
    parser = argparse.ArgumentParser(description="Challenge specifications (JSONL)")
    parser.add_argument("dojo", type=Path, nargs="?", default=Path("."))
    parser.add_argument("--keys", action="store_true", help="Challenge IDs only")
    args = parser.parse_args()

    for key, spec in load_specs(args.dojo.resolve()).items():
        print(key if args.keys else json.dumps(spec))


if __name__ == "__main__":
    main()
