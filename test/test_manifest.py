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
