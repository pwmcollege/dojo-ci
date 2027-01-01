import contextlib
import io
import tempfile
import unittest
from pathlib import Path

import yaml

from bin.manifest import load_specs


class ManifestTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)

        self.dojo = Path(temp.name)
        self.manifest = self.dojo / "dojo.yml"
        self.module = self.dojo / "demo"
        self.module.mkdir()

    def test_invalid_manifests(self):
        cases = [
            ("modules: [", "dojo.yml"),
            ("modules: missing", "modules"),
            ("modules: [{}]", "modules.0.id"),
            ("modules: [{id: a}, {id: a}]", "Duplicate module ID"),
            ("modules: [{id: a, challenges: [{}]}]", "challenges.0.id"),
            (
                "modules: [{id: a, resources: [{type: challenge}]}]",
                "Missing challenge ID",
            ),
            ("modules: [{id: a, privileged: 'false'}]", "privileged"),
            ("modules: [{id: a, image: ''}]", "image"),
        ]

        for source, message in cases:
            with (
                self.subTest(source=source),
                self.assertRaisesRegex(SystemExit, message),
            ):
                self.manifest.write_text(source)
                load_specs(self.dojo)

    def test_duplicate_in_two_lists(self):
        self.manifest.write_text("modules: [{id: demo, challenges: [{id: one}]}]")
        (self.module / "module.yml").write_text(
            "resources: [{type: challenge, id: one}]"
        )

        with self.assertRaisesRegex(
            SystemExit, "module.yml.*Duplicate challenge ID: one"
        ):
            load_specs(self.dojo)

    def test_mismatched_nested_id(self):
        self.manifest.write_text("modules: [{id: demo}]")
        (self.module / "module.yml").write_text("id: different")

        with self.assertRaisesRegex(SystemExit, "module.yml.*Expected ID 'demo'"):
            load_specs(self.dojo)

    def test_inherited_settings_and_inline_image(self):
        self.manifest.write_text(
            yaml.safe_dump(
                {
                    "privileged": True,
                    "image": "default:latest",
                    "modules": [{"id": "demo", "image": "ghcr.io/example/base:latest"}],
                }
            )
        )

        (self.module / "module.yml").write_text(
            "resources: [{type: header, content: Intro}, {type: challenge, id: one}]\n"
            "challenges: [{id: two, image: 'fixture:2', privileged: false}]\n"
        )

        (self.module / "two").mkdir()
        (self.module / "two/challenge.yml").write_text("image: other\nname: Two")

        specs = load_specs(self.dojo)

        self.assertEqual(specs["demo/one"]["image"], "ghcr.io/example/base:latest")
        self.assertTrue(specs["demo/one"]["privileged"])
        self.assertEqual(specs["demo/two"]["image"], "fixture:2")
        self.assertFalse(specs["demo/two"]["privileged"])
        self.assertEqual(specs["demo/two"]["name"], "Two")

    def test_collects_nested_errors_even_when_parent_invalid(self):
        self.manifest.write_text(
            "privileged: 1\n"
            "modules: [{id: demo}, {id: sibling}, {}, {id: demo}, {id: sibling}]\n"
        )
        (self.module / "module.yml").write_text(
            "image: 'invalid image'\n"
            "challenges: [{id: first}, {id: second}, {id: first}, {}]\n"
        )

        for name, source in (("first", "id: other"), ("second", "interfaces: {}")):
            folder = self.module / name
            folder.mkdir()
            (folder / "challenge.yml").write_text(source)

        sibling = self.dojo / "sibling"
        sibling.mkdir()
        (sibling / "module.yml").write_text("challenges: [")

        with self.assertRaises(SystemExit) as raised:
            load_specs(self.dojo)

        message = str(raised.exception)
        for error in (
            "dojo.yml: privileged",
            "dojo.yml: modules.2.id",
            "Duplicate module ID: demo",
            "Duplicate module ID: sibling",
            "demo/module.yml: image",
            "demo/module.yml: challenges.3.id",
            "Duplicate challenge ID: first",
            "first/challenge.yml: Expected ID 'first', got 'other'",
            "second/challenge.yml: interfaces",
            "sibling/module.yml:",
        ):
            with self.subTest(error=error):
                self.assertIn(error, message)

    def test_invalid_inline_field_reported_once(self):
        self.manifest.write_text(
            "modules: [{id: demo, challenges: [{id: first, image: ''}]}]"
        )

        with self.assertRaises(SystemExit) as raised:
            load_specs(self.dojo)

        self.assertEqual(str(raised.exception).count("image"), 1)
        self.assertIn("dojo.yml: modules.0.challenges.0.image", str(raised.exception))

    def test_directory_validation_collects_every_missing_challenge(self):
        self.manifest.write_text(
            "modules: [{id: demo, challenges: [{id: first}, {id: second}]}]"
        )

        with self.assertRaises(SystemExit) as raised:
            load_specs(self.dojo, validate_dirs=True)

        for name in ("first", "second"):
            self.assertIn(
                f"demo/{name}: Missing challenge directory", str(raised.exception)
            )

    def test_compat_mode_uses_parent_ids_and_reports_mismatches(self):
        self.manifest.write_text("modules: [{id: demo}]")
        (self.module / "module.yml").write_text("id: other\nchallenges: [{id: first}]")
        first = self.module / "first"
        first.mkdir()
        (first / "challenge.yml").write_text("id: old\nimage: fixture:1")

        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            specs = load_specs(self.dojo, mode="compat")

        self.assertEqual(list(specs), ["demo/first"])
        self.assertEqual(specs["demo/first"]["image"], "fixture:1")
        self.assertIn("Expected ID 'demo', got 'other'", stderr.getvalue())
        self.assertIn("Expected ID 'first', got 'old'", stderr.getvalue())

    def test_compat_mode_does_not_hide_unrelated_errors(self):
        self.manifest.write_text("modules: [{id: demo}, {id: sibling}]")
        (self.module / "module.yml").write_text(
            "id: sibling\nchallenges: [{id: one}, {id: one}]\nprivileged: 1"
        )

        with self.assertRaises(SystemExit) as raised:
            load_specs(self.dojo, mode="compat")

        message = str(raised.exception)
        self.assertIn("Expected ID 'demo', got 'sibling'", message)
        self.assertIn("Duplicate challenge ID: one", message)
        self.assertIn("privileged", message)
