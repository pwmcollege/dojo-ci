import re
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, ClassVar, Literal

import yaml
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    ValidationError,
    WrapValidator,
    field_validator,
    model_validator,
)

CONFIG_PATH = Path(".github/dojo-ci/config.yml")
DEFAULT_TESTS = (Path("tests"), Path(".github/tests"))

Count = Annotated[int, Field(strict=True, ge=0)]
Attempts = Annotated[int, Field(strict=True, ge=1)]
Number = Annotated[float, Field(strict=True, ge=0, allow_inf_nan=False)]
Name = Annotated[str, Field(pattern=r"\S")]
TestName = Annotated[str, Field(pattern=r"^test(_[^/]*)?$")]
SolveName = Annotated[str, Field(pattern=r"^solve(_[^/]*)?$")]
CacheMode = Literal["auto", "off"]


def automatic(kind):
    def parse(value, validate):
        try:
            return validate(value)
        except ValidationError as error:
            raise ValueError(f"Expected a nonnegative {kind} or auto") from error

    return WrapValidator(parse)


AutoCount = Annotated[Count | Literal["auto"], automatic("integer")]
AutoNumber = Annotated[Number | Literal["auto"], automatic("number")]


class ConfigLoader(yaml.SafeLoader):
    # PyYAML otherwise interprets the cache setting "off" as False.
    yaml_implicit_resolvers: ClassVar = {
        key: [rule for rule in rules if rule[0] != "tag:yaml.org,2002:bool"]
        for key, rules in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }

    def construct_mapping(self, node, deep=False):
        keys = set()

        for key, _ in node.value:
            if isinstance(key, yaml.ScalarNode):
                if key.value in keys:
                    line = key.start_mark.line + 1
                    raise yaml.YAMLError(
                        f"Duplicate setting {key.value!r} on line {line}"
                    )

                keys.add(key.value)

        return super().construct_mapping(node, deep)


ConfigLoader.add_implicit_resolver(
    "tag:yaml.org,2002:bool", re.compile(r"^(true|false)$", re.IGNORECASE), list("tTfF")
)


class Settings(BaseModel):
    model_config = ConfigDict(
        alias_generator=lambda name: name.replace("_", "-"),
        extra="forbid",
    )


class Runtime(Settings):
    engine: Literal["auto", "docker", "cli"] = "auto"
    attempts: Attempts = 5
    init_timeout: Count = 30
    test_timeout: Count = 600
    solve_timeout: Count | None = None
    timeout_minutes: AutoCount = "auto"
    require_solve: StrictBool = False


class Scheduler(Settings):
    model_config = ConfigDict(
        json_schema_extra={
            "not": {
                "required": ["target-jobs", "challenges-per-job"],
                "properties": {
                    key: {"type": "integer", "minimum": 1}
                    for key in ("target-jobs", "challenges-per-job")
                },
            }
        }
    )

    mode: Literal["auto", "classic"] = "auto"
    objective: Literal["balanced", "speed", "economy"] = "balanced"
    max_parallel: AutoCount = 8
    target_jobs: AutoCount = 0
    challenges_per_job: AutoCount = 0
    workers: AutoCount = 0
    tolerance_percent: Number = 3

    @field_validator("max_parallel")
    @classmethod
    def parallelism(cls, value):
        return 8 if value in ("auto", 0) else value

    @field_validator("target_jobs", "challenges_per_job", "workers")
    @classmethod
    def automatic_count(cls, value):
        return 0 if value == "auto" else value

    @model_validator(mode="after")
    def check_size(self):
        if self.target_jobs and self.challenges_per_job:
            raise ValueError("Conflicting inputs: target-jobs and challenges-per-job")

        return self


class Storage(Settings):
    disk_cleanup: Literal["auto", "always", "never"] = "auto"
    disk_reserve_gib: AutoNumber = "auto"


class Images(Settings):
    pull_policy: Literal["missing", "always"] = "missing"
    preflight: Literal["auto", "always", "off"] = "auto"


class Checkout(Settings):
    mode: Literal["auto", "sparse", "full"] = "auto"
    include: tuple[Name, ...] = ()


class Cache(Settings):
    archives: CacheMode = "auto"
    dependencies: CacheMode = "auto"
    images: CacheMode = "auto"
    history: CacheMode = "auto"


class Summary(Settings):
    mode: Literal["auto", "compact", "full"] = "auto"


class Manifest(Settings):
    mode: Literal["strict", "compat"] = "strict"


class Script(Settings):
    attempts: Attempts | None = None
    init_timeout: Count | None = None
    timeout: Count | None = None


class Overrides(Settings):
    attempts: Attempts | None = None
    init_timeout: Count | None = None
    test_timeout: Count | None = None
    solve_timeout: Count | None = None
    isolate: StrictBool | None = None


def named_entries():
    return Field(
        default_factory=dict, json_schema_extra={"additionalProperties": False}
    )


class Challenge(Overrides):
    tests: dict[TestName, Script] = named_entries()
    solves: dict[SolveName, Script] = named_entries()


class Module(Overrides):
    challenges: dict[Name, Challenge] = named_entries()


@dataclass(frozen=True)
class ScriptPolicy:
    attempts: int
    timeout: int
    init_timeout: int


def inherited(*values):
    return next(value for value in values if value is not None)


class Config(Settings):
    tests_dir: tuple[Path, ...] = DEFAULT_TESTS
    runtime: Runtime = Field(default_factory=Runtime)
    scheduler: Scheduler = Field(default_factory=Scheduler)
    storage: Storage = Field(default_factory=Storage)
    images: Images = Field(default_factory=Images)
    checkout: Checkout = Field(default_factory=Checkout)
    cache: Cache | CacheMode = Field(default_factory=Cache)
    summary: Summary = Field(default_factory=Summary)
    manifest: Manifest = Field(default_factory=Manifest)
    modules: dict[Name, Module] = named_entries()

    @field_validator("cache", mode="before")
    @classmethod
    def cache_mode(cls, value):
        if value in ("auto", "off"):
            return Cache.model_validate(dict.fromkeys(Cache.model_fields, value))

        if isinstance(value, (dict, Cache)):
            return Cache.model_validate(value)

        raise ValueError("Expected auto, off or cache settings")

    @field_validator(
        "tests_dir",
        mode="before",
        json_schema_input_type=Name | Annotated[list[Name], Field(min_length=1)],
    )
    @classmethod
    def test_directories(cls, value):
        if isinstance(value, (str, Path)):
            value = [value]

        if not isinstance(value, (list, tuple)) or not value:
            raise ValueError("Expected a test directory or a nonempty list")

        if any(isinstance(path, str) and not path.strip() for path in value):
            raise ValueError("Empty test directory")

        return value

    @field_validator("tests_dir")
    @classmethod
    def unique_paths(cls, paths):
        return tuple(dict.fromkeys(paths))

    def overrides(self, key):
        module_id, challenge_id = key.split("/", 1)
        module = self.modules.get(module_id) or Module()
        challenge = module.challenges.get(challenge_id) or Challenge()

        return module, challenge

    def isolated(self, key):
        module, challenge = self.overrides(key)

        return inherited(challenge.isolate, module.isolate, False)

    def for_script(self, key, name):
        module, challenge = self.overrides(key)
        runtime = self.runtime
        solve = name == "solve" or name.startswith("solve_")
        scripts = challenge.solves if solve else challenge.tests
        script = scripts.get(name) or Script()

        timeout = inherited(
            challenge.test_timeout, module.test_timeout, runtime.test_timeout
        )

        if solve:
            timeout = inherited(
                challenge.solve_timeout,
                module.solve_timeout,
                runtime.solve_timeout,
                timeout,
            )

        return ScriptPolicy(
            attempts=inherited(
                script.attempts, challenge.attempts, module.attempts, runtime.attempts
            ),
            timeout=inherited(script.timeout, timeout),
            init_timeout=inherited(
                script.init_timeout,
                challenge.init_timeout,
                module.init_timeout,
                runtime.init_timeout,
            ),
        )

    def validate_references(self, keys, scripts=None):
        keys = set(keys)
        modules = {key.split("/", 1)[0] for key in keys}
        errors = []

        for module_id, module in self.modules.items():
            if module_id not in modules:
                errors.append(f"Unknown module: {module_id}")
                continue

            for challenge_id, challenge in module.challenges.items():
                key = f"{module_id}/{challenge_id}"

                if key not in keys:
                    errors.append(f"Unknown challenge: {key}")
                    continue

                if scripts is not None and key in scripts:
                    names = set(scripts[key])
                    for name in (*challenge.tests, *challenge.solves):
                        if name not in names:
                            errors.append(f"Unknown script: {key}/{name}")

        if errors:
            raise ValueError("\n".join(f"{CONFIG_PATH}: {error}" for error in errors))


def parse_config(text, path=CONFIG_PATH):
    try:
        data = yaml.load(text, Loader=ConfigLoader)
    except yaml.YAMLError as error:
        raise ValueError(f"{path}: {error}") from error

    try:
        return Config.model_validate({} if data is None else data)
    except ValidationError as error:
        messages = []

        for issue in error.errors():
            location = issue["loc"]
            message = issue["msg"].removeprefix("Value error, ")

            if issue["type"] == "extra_forbidden":
                message = "Unknown setting"
            elif issue["type"] == "model_type":
                message = "Expected a mapping"
            elif location and location[-1] == "[key]":
                location = location[:-1]

            field = ".".join(map(str, location))
            messages.append(f"{path}: {field or 'config'}: {message}")

        raise ValueError("\n".join(messages)) from error


def load_config(root):
    path = Path(root) / CONFIG_PATH

    if not path.exists():
        return Config()

    return parse_config(path.read_text(), path)
