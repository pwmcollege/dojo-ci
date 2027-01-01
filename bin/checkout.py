import os
import re
import subprocess
from pathlib import Path

from config import CONFIG_PATH

MANIFESTS = ("dojo.yml", "*/module.yml", "*/*/challenge.yml")


def dependencies(root, path):
    """Yield the checkout paths needed to follow links, including intermediate links."""
    pending = [Path(path)]
    seen = set()

    while pending:
        relative = pending.pop()
        if relative in seen:
            continue

        seen.add(relative)
        yield relative

        source = root / relative

        for part in (*reversed(relative.parents), relative):
            link = root / part
            if not link.is_symlink():
                continue

            if part != relative:
                yield part

            try:
                link.resolve(strict=True)
            except FileNotFoundError:
                # A deleted link target can still affect its former dependents.
                pass

            target = link.parent / link.readlink() / relative.relative_to(part)
            target = Path(os.path.normpath(target))
            if not target.is_relative_to(root):
                raise ValueError(f"escapes the dojo root: {link} -> {target}")

            pending.append(target.relative_to(root))
            break
        else:
            if source.is_dir():
                for child in source.rglob("*"):
                    if child.is_symlink():
                        pending.append(child.relative_to(root))


def pattern(path):
    text = path.as_posix()
    if not path.parts or "\n" in text or "\r" in text or text.endswith(" "):
        raise ValueError(f"Full checkout required for {text!r}")

    return "/" + re.sub(r"([\\*?\[\]])", r"\\\1", text)


def encrypted_patterns(root, directories):
    # git-crypt checks out every filtered path when unlocking, even in sparse mode.
    if not (root / ".git").exists():
        return set()

    files = subprocess.check_output(["git", "ls-files", "-z"], cwd=root)
    attributes = subprocess.check_output(
        ["git", "check-attr", "--cached", "-z", "--stdin", "filter"],
        input=files,
        cwd=root,
    )
    records = attributes.split(b"\0")
    private = [directory / "private" for directory in directories]
    patterns = set()

    for name, value in zip(records[::3], records[2::3]):
        if value != b"git-crypt" and not value.startswith(b"git-crypt-"):
            continue

        path = Path(os.fsdecode(name))
        for folder in private:
            if path.is_relative_to(folder):
                path = folder
                break

        patterns.add(pattern(path))

    return patterns


class Checkout:
    def __init__(self, root, config):
        self.root = root.resolve()
        self.config = config
        self.common = self.common_patterns()

    def patterns_for(self, paths):
        patterns = set()

        for path in paths:
            relative = (self.root / path).relative_to(self.root)
            if ".." in relative.parts:
                raise ValueError(f"Full checkout required for {path}")

            for dependency in dependencies(self.root, relative):
                if not (self.root / dependency).exists():
                    raise ValueError(f"Missing dependency: {dependency}")

                patterns.add(pattern(dependency))

        return patterns

    def common_patterns(self):
        if self.config.checkout.mode == "full":
            return set()

        patterns = {"/" + name for name in MANIFESTS}
        patterns.update(("/.git-crypt/", ".gitattributes", pattern(CONFIG_PATH)))
        shared = list(self.config.checkout.include)

        try:
            for name in (*MANIFESTS, str(CONFIG_PATH)):
                for path in self.root.glob(name):
                    if path.is_symlink() or path.resolve() != path:
                        shared.append(path)

            patterns.update(encrypted_patterns(self.root, self.config.tests_dir))
            return patterns | self.patterns_for(shared)
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            return set()

    def patterns(self, keys):
        if not self.common:
            return []

        paths = []
        for key in keys:
            paths.append(Path(key))

            for directory in self.config.tests_dir:
                for scope in ("public", "private"):
                    folder = directory / scope / key

                    if (self.root / folder).exists():
                        paths.append(folder)

        try:
            return sorted(self.common | self.patterns_for(paths))
        except (OSError, RuntimeError, ValueError):
            return []


def checkout_patterns(root, keys, config):
    return Checkout(root, config).patterns(keys)
