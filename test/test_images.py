import os
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from bin import images

IMAGE = "ghcr.io/example/fixture:latest"


class ImageTests(unittest.TestCase):
    def test_linux_amd64_size_excludes_other_platforms_and_duplicate_layers(self):
        index = {
            "manifests": [
                {"platform": {"os": "linux", "architecture": "arm64"}, "digest": "arm"},
                {"platform": {"os": "unknown", "architecture": "unknown"}},
                {"platform": {"os": "linux", "architecture": "amd64"}, "digest": "amd"},
            ]
        }

        data = {
            "config": {"size": 3},
            "layers": [
                {"digest": "a", "size": 100},
                {"digest": "a", "size": 100},
                {"digest": "b", "size": 200},
            ],
        }

        for ref in ("fixture:latest", "fixture@sha256:123", "fixture"):
            with (
                self.subTest(ref=ref),
                patch.object(images, "manifest", side_effect=[index, data]) as read,
            ):
                self.assertEqual(images.download_size(f"registry:5000/{ref}"), 303)
                read.assert_called_with("registry:5000/fixture@amd")

    def test_local_docker_storage(self):
        with (
            patch.object(images.sys, "platform", "linux"),
            patch.dict(os.environ, DOCKER_HOST="unix:///run/docker.sock"),
            patch.object(images, "docker_output", return_value="/data/docker\n[]"),
        ):
            self.assertEqual(images.storage_path(), Path("/data/docker"))

    def test_containerd_storage(self):
        with (
            patch.object(images.sys, "platform", "linux"),
            patch.dict(os.environ, DOCKER_HOST="unix:///run/docker.sock"),
            patch.object(
                images,
                "docker_output",
                return_value="/var/lib/docker\nio.containerd.snapshotter.v1",
            ),
            patch.object(Path, "is_dir", return_value=True),
        ):
            self.assertEqual(images.storage_path(), Path("/var/lib/containerd"))

    def test_remote_daemon_skips_local_disk_check(self):
        with (
            patch.object(images.sys, "platform", "linux"),
            patch.dict(os.environ, DOCKER_HOST="ssh://example"),
        ):
            self.assertIsNone(images.storage_path())

    def test_cached_image_skips_registry_and_pull(self):
        with (
            patch.object(images, "docker_output", return_value="sha256:cached"),
            patch.object(images, "download_size") as read,
            patch.object(subprocess, "run") as pull,
        ):
            images.ensure_image(IMAGE)
            read.assert_not_called()
            pull.assert_not_called()

    def test_oversized_image_fails_before_pull(self):
        with (
            patch.object(
                images,
                "docker_output",
                side_effect=subprocess.CalledProcessError(1, "inspect"),
            ),
            patch.object(images, "storage_path", return_value=Path("/data")),
            patch.object(images, "download_size", return_value=201),
            patch.object(
                images.shutil, "disk_usage", return_value=SimpleNamespace(free=200)
            ),
            patch.object(subprocess, "run") as pull,
        ):
            with self.assertRaisesRegex(
                images.ImageTooLarge, "201 bytes.*200 bytes free"
            ):
                images.ensure_image(IMAGE)

            pull.assert_not_called()

    def test_each_pull_uses_current_free_space(self):
        sizes = [SimpleNamespace(free=500), SimpleNamespace(free=100)]

        with (
            patch.object(images, "storage_path", return_value=Path("/data")),
            patch.object(images, "download_size", return_value=200),
            patch.object(images.shutil, "disk_usage", side_effect=sizes),
        ):
            images.check_space(IMAGE)

            with self.assertRaises(images.ImageTooLarge):
                images.check_space("other:latest")

    def test_registry_metadata_unavailable_preserves_docker_pull(self):
        missing = subprocess.CalledProcessError(1, "inspect")

        with (
            patch.object(
                images, "docker_output", side_effect=[missing, "sha256:loaded"]
            ),
            patch.object(images, "storage_path", return_value=Path("/data")),
            patch.object(images, "download_size", side_effect=missing),
            patch.object(subprocess, "run") as pull,
        ):
            images.ensure_image(IMAGE)
            pull.assert_called_once_with(
                ["docker", "pull", "--platform", "linux/amd64", "-q", IMAGE],
                check=True,
            )
