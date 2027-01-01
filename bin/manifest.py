import sys
from typing import Annotated

import yaml
from pydantic import BaseModel, Field, StrictBool, ValidationError, model_validator

DEFAULT_IMAGE = "pwncollege/challenge-legacy"

DEFAULT_INTERFACES = [
    {"name": "Terminal", "port": 7681},
    {"name": "Code", "port": 8080},
    {"name": "Desktop", "port": 6080},
    {"name": "SSH"},
]

Nonempty = Annotated[str, Field(pattern=r"\S")]


class Settings(BaseModel):
    image: Annotated[str, Field(pattern=r"^\S+$")] = DEFAULT_IMAGE
    privileged: StrictBool = False
    interfaces: list = DEFAULT_INTERFACES


class Challenge(Settings):
    id: Nonempty
    name: str | None = None


class Resource(Settings):
    type: Nonempty
    id: Nonempty | None = None
    name: str | None = None

    @model_validator(mode="after")
    def check_challenge_id(self):
        if self.type == "challenge" and not self.id:
            raise ValueError("Missing challenge ID")

        return self


class Module(Settings):
    id: Nonempty
    resources: list[Resource] = []
    challenges: list[Challenge] = []


class Dojo(Settings):
    id: Nonempty | None = None
    modules: list[Module] = Field(min_length=1)


def entries(data, field):
    items = data.get(field)

    if isinstance(items, list):
        for item in items:
            if isinstance(item, dict):
                yield item


def challenge_entries(module):
    for resource in entries(module, "resources"):
        if resource.get("type") == "challenge":
            yield resource

    yield from entries(module, "challenges")


class ManifestReader:
    def __init__(self, mode):
        if mode not in ("strict", "compat"):
            raise ValueError(f"Invalid manifest mode: {mode}")

        self.mode = mode
        self.errors = []

    def index(self, path, kind, items):
        by_id = {}

        for item in items:
            key = item.get("id")
            if not isinstance(key, str) or not key.strip():
                continue

            if key in by_id:
                self.errors.append(f"{path}: Duplicate {kind} ID: {key}")
            else:
                by_id[key] = item

        return by_id

    def read(self, path):
        if not path.exists():
            return {}

        try:
            data = yaml.safe_load(path.read_text())
        except (OSError, UnicodeError, yaml.YAMLError) as error:
            self.errors.append(f"{path}: {error}")
            return {}

        if data is None:
            return {}

        if not isinstance(data, dict):
            self.errors.append(f"{path}: Expected a mapping")
            return {}

        return data

    def load(self, path, schema, entry=None, siblings=()):
        data = self.read(path)

        if entry:
            if "id" in data and data["id"] != entry["id"]:
                found = data["id"]
                message = f"{path}: Expected ID {entry['id']!r}, got {found!r}"
                legacy = (
                    isinstance(found, str) and found.strip() and found not in siblings
                )

                if self.mode == "compat" and legacy:
                    print(f"WARNING  {message}. Using {entry['id']!r}", file=sys.stderr)
                else:
                    self.errors.append(message)

            data.update(entry)

        try:
            model = schema.model_validate(data)
        except ValidationError as error:
            for issue in error.errors():
                fields = issue["loc"]

                # The parent already reported invalid inline fields.
                if entry and fields and fields[0] in entry:
                    continue

                field = ".".join(map(str, fields)) or "manifest"
                self.errors.append(f"{path}: {field}: {issue['msg']}")

            # Visit identifiable children even when their siblings are invalid.
            return data

        return model.model_dump(exclude_unset=True)

    def resolve(self, dojo_dir, validate_dirs):
        path = dojo_dir / "dojo.yml"
        dojo = self.load(path, Dojo)
        modules = self.index(path, "module", entries(dojo, "modules"))

        for module_id, entry in modules.items():
            module_dir = dojo_dir / module_id
            path = module_dir / "module.yml"
            module = self.load(path, Module, entry, modules)
            challenges = self.index(path, "challenge", challenge_entries(module))

            for challenge_id, challenge in challenges.items():
                directory = module_dir / challenge_id
                if validate_dirs and not directory.is_dir():
                    self.errors.append(f"{directory}: Missing challenge directory")

                details = self.load(
                    directory / "challenge.yml", Challenge, challenge, challenges
                )
                settings = {**dojo, **module, **details}

                yield {
                    "module": module_id,
                    "challenge": challenge_id,
                    "path": str(directory.relative_to(dojo_dir)),
                    "exists": directory.is_dir(),
                    "name": details.get("name"),
                    "image": settings.get("image", DEFAULT_IMAGE),
                    "privileged": settings.get("privileged", False),
                    "interfaces": settings.get("interfaces", DEFAULT_INTERFACES),
                }


def load_specs(dojo_dir, mode="strict", *, validate_dirs=False):
    if not (dojo_dir / "dojo.yml").exists():
        sys.exit(f"Missing manifest: {dojo_dir / 'dojo.yml'}")

    reader = ManifestReader(mode)
    specs = {spec["path"]: spec for spec in reader.resolve(dojo_dir, validate_dirs)}

    if reader.errors:
        sys.exit("\n".join(reader.errors))

    if not specs:
        sys.exit(f"{dojo_dir / 'dojo.yml'}: No challenges")

    return specs
