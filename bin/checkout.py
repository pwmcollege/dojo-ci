import os
import re
import subprocess
from dataclasses import replace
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


def encrypted_paths(root):
    if not (root / ".git").exists():
        return set()

    files = subprocess.check_output(["git", "ls-files", "-z"], cwd=root)
    attributes = subprocess.check_output(
        ["git", "check-attr", "--cached", "-z", "--stdin", "filter"],
        input=files,
        cwd=root,
    )
    records = attributes.split(b"\0")
    return {
        Path(os.fsdecode(name))
        for name, value in zip(records[::3], records[2::3])
        if value == b"git-crypt" or value.startswith(b"git-crypt-")
    }


class Checkout:
    def __init__(self, root, config):
        self.root = root.resolve()
        self.config = config
        self.cache = {}
        self.full = config.checkout.mode == "full"
        self.unknown = False

        try:
            encrypted = encrypted_paths(self.root)
        except (OSError, subprocess.SubprocessError):
            self.full = True
            self.unknown = True
            encrypted = set()

        # Directory dependencies include encrypted descendants. Index them once.
        self.filtered = encrypted.copy()
        for path in encrypted:
            self.filtered.update(path.parents)

        self.unlock_paths = self.paths_for_unlock(encrypted)
        self.common = self.shared_paths()

    def paths_for_unlock(self, encrypted):
        # git-crypt checks out every filtered path, even in sparse mode.
        private = [directory / "private" for directory in self.config.tests_dir]
        paths = set()
        for path in encrypted:
            for folder in private:
                if path.is_relative_to(folder):
                    path = folder
                    break
            paths.add(path)

        return paths

    def resolve(self, path):
        relative = (self.root / path).relative_to(self.root)
        if relative not in self.cache:
            try:
                paths = set(dependencies(self.root, relative))
                if ".." in relative.parts or not all(
                    (self.root / p).exists() for p in paths
                ):
                    paths = None
            except (OSError, RuntimeError, ValueError):
                paths = None

            self.cache[relative] = paths

        return self.cache[relative]

    def shared_paths(self):
        paths = set()
        shared = list(self.config.checkout.include)
        for name in (*MANIFESTS, str(CONFIG_PATH)):
            for path in self.root.glob(name):
                if path.is_symlink() or path.resolve() != path:
                    shared.append(path)

        for path in shared:
            resolved = self.resolve(path)
            if resolved is None:
                self.full = True
                if self.filtered:
                    self.unknown = True
            else:
                paths.update(resolved)

        return paths

    def requires_unlock(self, path):
        paths = self.resolve(path)
        if paths is None:
            # A manifest can declare a challenge with only external tests.
            source = self.root / path
            return source.exists() or source.is_symlink()

        return not self.filtered.isdisjoint(paths)

    def annotate(self, task):
        if not self.filtered and not self.unknown:
            return task

        shared = self.unknown or not self.filtered.isdisjoint(self.common)
        required = shared or self.requires_unlock(task.key)
        tests = tuple(
            replace(test, needs_unlock=True)
            if required or self.requires_unlock(test.path)
            else test
            for test in task.tests
        )
        return replace(task, tests=tests)

    def patterns(self, keys, *, scripts=None, unlock=True):
        if self.full:
            return []

        paths = list(keys)
        if scripts is not None:
            paths.extend(scripts)
        else:
            for directory in self.config.tests_dir:
                for scope in ("public", "private"):
                    for key in keys:
                        folder = directory / scope / key
                        if (self.root / folder).exists():
                            paths.append(folder)

        included = self.common.copy()
        for path in paths:
            resolved = self.resolve(path)
            if resolved is None:
                return []
            included.update(resolved)

        patterns = {"/" + name for name in MANIFESTS}
        patterns.update((".gitattributes", pattern(CONFIG_PATH)))
        if unlock:
            patterns.add("/.git-crypt/")
            included.update(self.unlock_paths)

        try:
            patterns.update(pattern(path) for path in included)
        except ValueError:
            return []

        return sorted(patterns)


def checkout_patterns(root, keys, config):
    return Checkout(root, config).patterns(keys)
