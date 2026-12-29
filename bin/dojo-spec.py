#!/usr/bin/env python3
"""Resolve every challenge in a dojo repo the way pwncollege/dojo does.

dojo.yml, then each module.yml, then each challenge.yml, with the same
precedence production applies. One JSON object per challenge on stdout.
"""

import json
import pathlib
import sys

import yaml

DEFAULT_IMAGE = "pwncollege/challenge-legacy"

DEFAULT_INTERFACES = [
    {"name": "Terminal", "port": 7681},
    {"name": "Code", "port": 8080},
    {"name": "Desktop", "port": 6080},
    {"name": "SSH"},
]


def load_yaml(path):
    return yaml.safe_load(path.read_text()) or {} if path.exists() else {}


def setdefault_subyaml(entry, subyaml_path):
    """Parent-entry keys win over the sub-YAML file (dojo's setdefault_subyaml)."""
    merged = dict(load_yaml(subyaml_path))
    merged.update(entry)
    return merged


def shadow(key, *levels, default=None):
    """Most specific level wins outright; no merging (dojo's shadow)."""
    for level in reversed(levels):
        if key in level:
            return level[key]
    return default


def resolve(dojo_dir):
    dojo_data = load_yaml(dojo_dir / "dojo.yml")

    for module_entry in dojo_data.get("modules", []):
        module_id = module_entry.get("id")
        if not module_id:
            continue

        module_dir = dojo_dir / module_id
        module_data = setdefault_subyaml(module_entry, module_dir / "module.yml")

        resources = list(module_data.get("resources") or [])
        resources.extend(
            {**entry, "type": "challenge"}
            for entry in module_data.get("challenges") or []
        )

        for resource in resources:
            if resource.get("type") != "challenge" or "id" not in resource:
                continue

            challenge_id = resource["id"]
            challenge_dir = module_dir / challenge_id
            challenge_data = setdefault_subyaml(
                resource, challenge_dir / "challenge.yml"
            )

            yield {
                "module": module_id,
                "challenge": challenge_id,
                "path": str(challenge_dir.relative_to(dojo_dir)),
                "exists": challenge_dir.is_dir(),
                "name": challenge_data.get("name"),
                "image": shadow(
                    "image",
                    dojo_data,
                    module_data,
                    challenge_data,
                    default=DEFAULT_IMAGE,
                ),
                "privileged": bool(
                    shadow(
                        "privileged",
                        dojo_data,
                        module_data,
                        challenge_data,
                        default=False,
                    )
                ),
                "interfaces": shadow(
                    "interfaces",
                    dojo_data,
                    module_data,
                    challenge_data,
                    default=DEFAULT_INTERFACES,
                ),
            }


def main():
    args = [arg for arg in sys.argv[1:] if not arg.startswith("--")]
    keys_only = "--keys" in sys.argv[1:]

    dojo_dir = pathlib.Path(args[0] if args else ".").resolve()

    if not (dojo_dir / "dojo.yml").exists():
        sys.exit(f"no dojo.yml in {dojo_dir}")

    count = 0
    for challenge in resolve(dojo_dir):
        if keys_only:
            print(challenge["module"] + "/" + challenge["challenge"])
        else:
            print(json.dumps(challenge))
        count += 1

    if not count:
        sys.exit(f"dojo.yml in {dojo_dir} resolved to zero challenges")


if __name__ == "__main__":
    main()
