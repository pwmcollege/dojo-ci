import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))

from affected import affected
from checkout import Checkout, checkout_patterns
from config import CONFIG_PATH, Config, load_config, parse_config
from manifest import load_specs


class SelectionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.root = Path(temp.name).resolve()
        self.write("dojo.yml", "modules: [{id: a}, {id: b}]")
        self.write("a/module.yml", "challenges: [{id: one}, {id: two}]")
        self.write("b/module.yml", "resources: [{type: challenge, id: three}]")

        self.keys = ["a/one", "a/two", "b/three"]
        for key in self.keys:
            self.write(f"{key}/file", key)

        self.write("tests/public/a/one/test")
        self.write(".github/tests/private/a/one/solve")
        self.write(".github/tests/private/a/two/test_alt")
        self.write("tests/private/b/three/solve")

        self.git("init", "-q")

    def write(self, name, text=""):
        path = self.root / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(text)
        return path

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def snapshot(self):
        self.git("add", "-f", "-A")
        return self.git("write-tree")

    def select(self, *changes, since=None):
        config = load_config(self.root)
        hits, _ = affected(
            self.root,
            load_specs(self.root).values(),
            changes,
            config.tests_dir,
            since=since,
            config=config,
        )
        return hits

    def test_script_directories_and_deletions(self):
        self.assertEqual(self.select("tests/public/a/one/test"), ["a/one"])
        self.assertEqual(self.select(".github/tests/private/a/two/test_alt"), ["a/two"])

        script = ".github/tests/private/a/one/solve"
        (self.root / script).unlink()
        (self.root / script).parent.rmdir()
        self.assertEqual(self.select(script), ["a/one"])

        self.write(CONFIG_PATH, "tests-dir: [qa, extra]")
        self.assertEqual(self.select("extra/public/a/one/test"), ["a/one"])
        self.assertEqual(self.select("qa/private/b/three/solve"), ["b/three"])
        self.assertEqual(self.select("tests/public/a/one/test"), [])

    def test_linked_directories_intermediate_links_and_deleted_files(self):
        target = self.write("shared/commands/tool")
        (self.root / "a/two/tools").symlink_to("../../shared/commands")
        (self.root / "tool-alias").symlink_to("shared/commands/tool")
        (self.root / "tests/public/a/one/test_extra").symlink_to(
            "../../../../tool-alias"
        )

        self.assertEqual(self.select("tool-alias"), ["a/one"])
        self.assertEqual(self.select("shared/commands/tool"), ["a/one", "a/two"])
        self.assertEqual(self.select("shared/commands/new"), ["a/two"])

        target.unlink()
        self.assertEqual(self.select("shared/commands/tool"), ["a/one", "a/two"])

    def test_shared_includes_and_module_metadata(self):
        self.write(CONFIG_PATH, "checkout: {include: [shared]}")
        self.write("shared/file")

        self.assertEqual(self.select("shared/file"), self.keys)
        self.assertEqual(self.select("a/module.yml"), ["a/one", "a/two"])
        self.assertEqual(self.select("a/two/challenge.yml"), ["a/two"])
        self.assertEqual(self.select("README.md"), [])

    def test_symlinked_module_and_dojo_manifests(self):
        for path in ("a/module.yml", "dojo.yml"):
            target = self.root / Path(path).name
            target = target.with_suffix(".shared")
            (self.root / path).rename(target)
            (self.root / path).symlink_to(target)

        self.assertEqual(self.select("module.shared"), ["a/one", "a/two"])
        self.assertEqual(self.select("dojo.shared"), self.keys)

    def test_presentation_only_change_and_config_deletion(self):
        before = self.snapshot()
        config = self.write(CONFIG_PATH, "summary: {mode: full}")

        self.assertEqual(self.select(CONFIG_PATH, since=before), [])
        self.assertEqual(
            self.select(CONFIG_PATH, "b/three/file", since=before), ["b/three"]
        )

        config.write_text("modules: {a: {attempts: 2}}")
        before = self.snapshot()
        config.unlink()

        self.assertEqual(self.select(CONFIG_PATH, since=before), ["a/one", "a/two"])

    def test_compares_effective_script_config(self):
        source = (
            "modules:\n"
            "  a:\n"
            "    solve-timeout: 1200\n"
            "    challenges:\n"
            "      two:\n"
            "        tests: {test_alt: {timeout: 120}}\n"
        )
        config = self.write(CONFIG_PATH, source)
        before = self.snapshot()

        config.write_text("runtime: {solve-timeout: 900}\n" + source)
        self.assertEqual(self.select(CONFIG_PATH, since=before), ["b/three"])

        config.write_text(source.replace("1200", "1800"))
        self.assertEqual(self.select(CONFIG_PATH, since=before), ["a/one"])

        config.write_text(source.replace("120}", "0}"))
        self.assertEqual(self.select(CONFIG_PATH, since=before), ["a/two"])

        config.write_text(source + "        isolate: true\n")
        self.assertEqual(self.select(CONFIG_PATH, since=before), ["a/two"])

        for change in (
            "tests-dir: extra",
            "runtime: {require-solve: true}",
            "runtime: {engine: cli}",
        ):
            with self.subTest(change=change):
                config.write_text(change + "\n" + source)
                self.assertEqual(self.select(CONFIG_PATH, since=before), self.keys)

    def test_unreadable_baseline_selects_full_suite(self):
        path = self.write(CONFIG_PATH, "modules: [")
        before = self.snapshot()
        path.write_text("summary: {mode: auto}")

        for base in (None, "missing-ref", before):
            with self.subTest(base=base):
                self.assertEqual(self.select(CONFIG_PATH, since=base), self.keys)

    def test_sparse_checkout_preserves_discovery_and_dependencies(self):
        self.write(CONFIG_PATH, "checkout: {include: [common, 'tool[1]*?']}")
        self.write("common/helper", "shared")
        self.write("tool[1]*?", "literal")
        self.write("tool1space")
        self.write("a/two/challenge.yml", "image: fixture:2")
        self.write(".gitattributes")
        self.write(".github/tests/.gitattributes")
        self.write(".git-crypt/keys/fixture")
        self.write("custom/b.yml", "image: fixture:3")
        (self.root / "b/three/challenge.yml").symlink_to("../../custom/b.yml")

        self.write("shared/files/abc", "assigned")
        self.write("shared/skipped", "other")
        (self.root / "a/one/resources").symlink_to("../../shared/files")
        (self.root / "shared/alias").symlink_to("../b/three/file")

        extra = self.root / "tests/public/a/one/test_extra"
        extra.symlink_to("../../../../shared/alias")
        (self.root / "tests/public/a/one/test").chmod(0o755)

        config = load_config(self.root)
        checkout = Checkout(self.root, config)
        patterns = checkout.patterns(["a/one"])

        self.assertTrue(patterns)
        self.assertEqual(patterns, checkout.patterns(["a/one"]))
        self.assertNotIn("/a/one", checkout.patterns(["b/three"]))

        before = load_specs(self.root)
        tree = self.snapshot()

        self.git("config", "core.sparseCheckout", "true")
        self.write(".git/info/sparse-checkout", "\n".join(patterns) + "\n")
        self.git("read-tree", "-mu", tree)

        after = load_specs(self.root)
        self.assertEqual(list(before), list(after))
        for key in self.keys:
            self.assertEqual(before[key]["image"], after[key]["image"])

        self.assertEqual(load_config(self.root), config)
        self.assertEqual(extra.read_text(), "b/three")
        self.assertTrue(extra.is_symlink())
        self.assertTrue((self.root / "tests/public/a/one/test").stat().st_mode & 0o111)
        self.assertEqual((self.root / "a/one/resources/abc").read_text(), "assigned")

        for name in (
            ".gitattributes",
            ".github/tests/.gitattributes",
            ".github/tests/private/a/one/solve",
            ".git-crypt/keys/fixture",
            "common/helper",
            "tool[1]*?",
        ):
            with self.subTest(required=name):
                self.assertTrue((self.root / name).is_file())

        for name in (
            "tests/private/b/three/solve",
            ".github/tests/private/a/two/test_alt",
            "shared/skipped",
            "a/two/file",
            "tool1space",
        ):
            with self.subTest(excluded=name):
                self.assertFalse((self.root / name).exists())

    def test_full_checkout_for_missing_dependencies(self):
        for source in (
            "checkout: {mode: full}",
            "checkout: {include: [missing]}",
        ):
            with self.subTest(source=source):
                config = parse_config(source)
                self.assertEqual(checkout_patterns(self.root, ["a/one"], config), [])

        (self.root / "a/one/broken").symlink_to("missing")
        self.assertEqual(checkout_patterns(self.root, ["a/one"], Config()), [])

    def test_checkout_includes_paths_touched_by_git_crypt(self):
        self.write(
            ".gitattributes",
            "tests/private/** filter=git-crypt\nnotes filter=git-crypt-work\n",
        )
        self.write("notes")
        self.snapshot()

        patterns = checkout_patterns(self.root, ["a/one"], Config())
        self.assertIn("/tests/private", patterns)
        self.assertIn("/notes", patterns)
        self.assertNotIn("/b/three/file", patterns)

    @unittest.skipUnless(shutil.which("git-crypt"), "Requires git-crypt")
    def test_git_crypt_unlock_with_sparse_checkout(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        workspace = Path(temp.name)

        env = {
            **os.environ,
            "HOME": str(workspace),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.org",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.org",
        }

        def git(*args, cwd=self.root):
            subprocess.run(
                ["git", *args], cwd=cwd, env=env, capture_output=True, check=True
            )

        key = workspace / "fixture.key"
        git("crypt", "init")
        git("crypt", "export-key", key)

        self.write(
            ".gitattributes", "tests/private/** filter=git-crypt diff=git-crypt\n"
        )
        self.write("tests/private/a/one/solve_alt", "sample")
        self.write("tests/private/b/three/solve", "second sample")
        git("add", "-A")
        git("commit", "-qm", "Fixture")

        worker = workspace / "worker"
        git("clone", "--no-checkout", "-q", self.root, worker)
        git("config", "core.sparseCheckout", "true", cwd=worker)

        patterns = checkout_patterns(self.root, ["a/one"], Config())
        (worker / ".git/info/sparse-checkout").write_text("\n".join(patterns) + "\n")
        git("checkout", "--force", cwd=worker)

        assigned = worker / "tests/private/a/one/solve_alt"
        self.assertTrue(assigned.read_bytes().startswith(b"\x00GITCRYPT"))
        git("crypt", "unlock", key, cwd=worker)

        self.assertEqual(assigned.read_text(), "sample")
        self.assertFalse((worker / "b/three/file").exists())
        self.assertFalse((worker / ".github/tests/private/a/two/test_alt").exists())
