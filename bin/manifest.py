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
    image: Nonempty = DEFAULT_IMAGE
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

    @model_validator(mode="after")
    def check_challenges(self):
        ids = [r.id for r in self.resources if r.type == "challenge"]
        ids.extend(c.id for c in self.challenges)
        check_ids(ids, "challenge")

        return self


class Dojo(Settings):
    id: Nonempty | None = None
    modules: list[Module] = Field(min_length=1)

    @model_validator(mode="after")
    def check_modules(self):
        check_ids((module.id for module in self.modules), "module")

        return self


def check_ids(ids, kind):
    seen = set()

    for key in ids:
        if key in seen:
            raise ValueError(f"Duplicate {kind} ID: {key}")

        seen.add(key)


def load_manifest(path, schema, entry=None):
    data = {}

    if path.exists():
        try:
            data = yaml.safe_load(path.read_text())
        except yaml.YAMLError as error:
            sys.exit(f"{path}: {error}")

        if data is None:
            data = {}

        if not isinstance(data, dict):
            sys.exit(f"{path}: Expected a mapping")

    if entry:
        if "id" in data and data["id"] != entry["id"]:
            sys.exit(f"{path}: Expected ID {entry['id']!r}, got {data['id']!r}")

        # Inline fields override the nested manifest.
        data.update(entry)

    try:
        model = schema.model_validate(data)
    except ValidationError as error:
        messages = []

        for issue in error.errors():
            field = ".".join(map(str, issue["loc"]))
            messages.append(f"{path}: {field or 'manifest'}: {issue['msg']}")

        sys.exit("\n".join(messages))

    # Preserve inheritance when a child omits a setting.
    return model.model_dump(exclude_unset=True)


def resolve(dojo_dir):
    dojo = load_manifest(dojo_dir / "dojo.yml", Dojo)

    for entry in dojo["modules"]:
        module_dir = dojo_dir / entry["id"]
        module = load_manifest(module_dir / "module.yml", Module, entry)

        resources = module.get("resources", [])
        challenges = [r for r in resources if r["type"] == "challenge"]
        challenges.extend(module.get("challenges", []))

        for challenge in challenges:
            directory = module_dir / challenge["id"]
            details = load_manifest(directory / "challenge.yml", Challenge, challenge)
            settings = {**dojo, **module, **details}

            yield {
                "module": module["id"],
                "challenge": details["id"],
                "path": str(directory.relative_to(dojo_dir)),
                "exists": directory.is_dir(),
                "name": details.get("name"),
                "image": settings.get("image", DEFAULT_IMAGE),
                "privileged": settings.get("privileged", False),
                "interfaces": settings.get("interfaces", DEFAULT_INTERFACES),
            }


def load_specs(dojo_dir):
    if not (dojo_dir / "dojo.yml").exists():
        sys.exit(f"Missing manifest: {dojo_dir / 'dojo.yml'}")

    specs = {spec["path"]: spec for spec in resolve(dojo_dir)}

    if not specs:
        sys.exit(f"{dojo_dir / 'dojo.yml'}: No challenges")

    return specs
