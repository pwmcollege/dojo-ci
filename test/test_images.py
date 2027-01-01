import json
import os
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from bin import images

IMAGE = "ghcr.io/example/fixture:latest"
STORE = Path("/data/docker")
HOSTED = {"RUNNER_ENVIRONMENT": "github-hosted", "RUNNER_OS": "Linux"}


def snapshot(free):
    return {"store": str(STORE), "device": 1, "free_bytes": free}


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

    def test_unavailable_platform_has_no_estimate(self):
        index = {"manifests": [{"platform": {"os": "linux", "architecture": "arm64"}}]}

        with patch.object(images, "manifest", return_value=index):
            self.assertIsNone(images.estimate_size(IMAGE))

    def test_registry_references_keep_the_repository(self):
        index = {
            "manifests": [
                {"platform": {"os": "linux", "architecture": "amd64"}, "digest": "amd"}
            ]
        }
        data = {"config": {"size": 3}, "layers": []}

        for repository in ("ghcr.io/example/fixture", "example/fixture", "ubuntu"):
            with (
                self.subTest(repository=repository),
                patch.object(images, "manifest", side_effect=[index, data]) as read,
            ):
                self.assertEqual(images.download_size(f"{repository}:latest"), 3)
                read.assert_called_with(f"{repository}@amd")


class StorageTests(unittest.TestCase):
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

    def test_shared_mount_measures_the_device_once(self):
        with (
            patch.object(Path, "stat", return_value=SimpleNamespace(st_dev=1)),
            patch.object(
                images.shutil, "disk_usage", return_value=SimpleNamespace(free=80)
            ) as usage,
        ):
            data = images.disk_snapshot(STORE)

        usage.assert_called_once_with(STORE)
        self.assertEqual(data["mnt"], {"device": 1, "free_bytes": 80, "shared": True})

    def test_distinct_mount_does_not_increase_store_capacity(self):
        devices = [SimpleNamespace(st_dev=1), SimpleNamespace(st_dev=2)]
        capacities = [SimpleNamespace(free=80), SimpleNamespace(free=600)]

        with (
            patch.object(Path, "stat", side_effect=devices),
            patch.object(images.shutil, "disk_usage", side_effect=capacities),
        ):
            data = images.disk_snapshot(STORE)

        self.assertEqual(data["free_bytes"], 80)
        self.assertEqual(data["mnt"], {"device": 2, "free_bytes": 600, "shared": False})

    def test_missing_mount_preserves_store_measurement(self):
        devices = [SimpleNamespace(st_dev=1), FileNotFoundError()]

        with (
            patch.object(images, "storage_path", return_value=STORE),
            patch.object(Path, "stat", side_effect=devices),
            patch.object(
                images.shutil, "disk_usage", return_value=SimpleNamespace(free=80)
            ),
        ):
            self.assertEqual(images.exit_snapshot(), snapshot(80))

    def test_snapshot_unavailable_does_not_fail_teardown(self):
        for error in (
            OSError(),
            ValueError(),
            subprocess.CalledProcessError(1, "docker"),
        ):
            with (
                self.subTest(error=error),
                patch.object(images, "storage_path", side_effect=error),
            ):
                self.assertIsNone(images.exit_snapshot())


class PullTests(unittest.TestCase):
    def setUp(self):
        self.command = self.enterContext(patch.object(subprocess, "run"))
        self.inspect = self.enterContext(patch.object(images, "inspect_image"))
        self.inspect.side_effect = [
            subprocess.CalledProcessError(1, "inspect"),
            "sha256:fresh",
        ]

        self.measure = self.enterContext(patch.object(images, "exit_snapshot"))
        self.measure.return_value = snapshot(500)

        self.size = self.enterContext(patch.object(images, "download_size"))
        self.size.return_value = 200

    def assert_pull(self, image=IMAGE):
        self.assertEqual(
            self.command.call_args.args[0],
            ["docker", "pull", "--platform", "linux/amd64", "-q", image],
        )
        self.assertTrue(self.command.call_args.kwargs["check"])

    def test_cached_image_skips_registry_and_pull(self):
        self.inspect.side_effect = ["sha256:cached"]

        result = images.ensure_image(IMAGE)

        self.size.assert_not_called()
        self.command.assert_not_called()
        self.assertEqual(result["image_id"], "sha256:cached")
        self.assertEqual(result["pull_seconds"], 0)
        self.assertFalse(result["pulled"])

    def test_always_refreshes_the_reference(self):
        self.inspect.side_effect = ["sha256:fresh"]
        self.measure.side_effect = [snapshot(500), snapshot(230)]

        with patch.object(images, "monotonic", side_effect=[10, 12.75]):
            result = images.ensure_image("example/fixture:latest", pull_policy="always")

        self.assert_pull("example/fixture:latest")
        self.assertEqual(result["image"], "example/fixture:latest")
        self.assertEqual(result["image_id"], "sha256:fresh")
        self.assertEqual(result["pull_seconds"], 2.75)
        self.assertTrue(result["pulled"])
        self.assertEqual(result["storage"]["after_pull"], snapshot(230))
        self.assertEqual(json.loads(json.dumps(result)), result)

    def test_oversized_image_fails_before_pull(self):
        self.size.return_value = 501

        with self.assertRaisesRegex(images.ImageTooLarge, "501 bytes.*500 bytes free"):
            images.ensure_image(IMAGE)

        self.command.assert_not_called()

    def test_reserve_includes_cached_images(self):
        self.inspect.side_effect = ["sha256:cached"]

        with self.assertRaisesRegex(images.ImageTooLarge, "1.50 GiB reserved"):
            images.ensure_image(IMAGE, disk_reserve_gib=1.5)

        self.size.assert_not_called()
        self.command.assert_not_called()

    def test_each_pull_uses_current_free_space(self):
        self.measure.side_effect = [snapshot(500), snapshot(100)]
        images.check_space(IMAGE)

        with self.assertRaises(images.ImageTooLarge):
            images.check_space("other:latest")

    def test_unknown_size_preserves_pull_without_automatic_cleanup(self):
        self.size.side_effect = subprocess.CalledProcessError(1, "manifest")

        with patch.dict(os.environ, HOSTED):
            result = images.ensure_image(IMAGE, disk_cleanup="auto")

        self.assertEqual(self.command.call_count, 1)
        self.assert_pull()
        self.assertIsNone(result["estimate_bytes"])

    def test_unknown_disk_preserves_pull_without_automatic_cleanup(self):
        self.measure.return_value = None

        with patch.dict(os.environ, HOSTED):
            result = images.ensure_image(IMAGE, disk_cleanup="auto")

        self.size.assert_not_called()
        self.assertEqual(self.command.call_count, 1)
        self.assert_pull()
        self.assertIsNone(result["storage"]["after_pull"])

    def test_pull_failure_keeps_measurements_and_docker_error(self):
        self.command.side_effect = subprocess.CalledProcessError(
            1, "docker", stderr="Pulling layer\nNo space left on device\n"
        )

        with self.assertRaisesRegex(images.ImageError, "exit 1.*No space") as caught:
            images.ensure_image(IMAGE)

        self.assertEqual(caught.exception.metadata["storage"]["before"], snapshot(500))
        self.assertFalse(caught.exception.metadata["pulled"])

    def test_missing_image_after_pull_marks_setup_failure(self):
        self.inspect.side_effect = subprocess.CalledProcessError(1, "inspect")

        with self.assertRaisesRegex(images.ImageError, "inspection failed") as caught:
            images.ensure_image(IMAGE)

        self.assertTrue(caught.exception.metadata["pulled"])
        self.assertIsNone(caught.exception.metadata["image_id"])

    def test_cleanup_failure_reports_measurements_before_pull(self):
        self.command.side_effect = subprocess.CalledProcessError(1, "cleanup")

        with (
            patch.dict(os.environ, HOSTED),
            self.assertRaisesRegex(images.ImageError, "SDK cleanup failed") as caught,
        ):
            images.ensure_image(IMAGE, disk_cleanup="always")

        self.assertEqual(caught.exception.metadata["storage"]["before"], snapshot(500))
        self.assertFalse(caught.exception.metadata["pulled"])

    def test_lost_measurement_after_cleanup_preserves_docker_pull(self):
        self.measure.side_effect = [snapshot(10), None, None]

        with patch.dict(os.environ, HOSTED):
            result = images.ensure_image(IMAGE, disk_cleanup="auto")

        self.assert_pull()
        self.assertTrue(result["cleanup"])
        self.assertIsNone(result["storage"]["after_cleanup"])

    def test_auto_runs_cleanup_only_under_measured_pressure(self):
        self.measure.side_effect = [
            snapshot(500),
            snapshot(images.GIB + 200),
            snapshot(images.GIB),
        ]

        with patch.dict(os.environ, HOSTED):
            result = images.ensure_image(IMAGE, disk_cleanup="auto", disk_reserve_gib=1)

        self.assertEqual(self.command.call_count, 2)
        self.assertEqual(
            self.command.call_args_list[0].args[0][:3], ["sudo", "rm", "-rf"]
        )
        self.assert_pull()
        self.assertTrue(result["cleanup"])
        self.assertEqual(result["reserve_bytes"], images.GIB)
        self.assertEqual(result["storage"]["after_cleanup"], snapshot(images.GIB + 200))

    def test_auto_skips_cleanup_when_reserve_fits_exactly(self):
        self.measure.return_value = snapshot(images.GIB + 200)

        with patch.dict(os.environ, HOSTED):
            result = images.ensure_image(IMAGE, disk_cleanup="auto", disk_reserve_gib=1)

        self.assertFalse(result["cleanup"])
        self.assertEqual(self.command.call_count, 1)
        self.assert_pull()

    def test_auto_rechecks_free_bytes_and_rejects_before_pull(self):
        self.measure.side_effect = [snapshot(50), snapshot(99)]

        with (
            patch.dict(os.environ, HOSTED),
            self.assertRaisesRegex(images.ImageTooLarge, "99 bytes free") as caught,
        ):
            images.ensure_image(IMAGE, disk_cleanup="auto")

        self.assertEqual(self.command.call_count, 1)
        self.assertEqual(self.command.call_args.args[0][0], "sudo")
        self.assertEqual(
            caught.exception.metadata["storage"]["after_cleanup"], snapshot(99)
        )

    def test_explicit_cleanup_even_with_cached_image(self):
        self.inspect.side_effect = ["sha256:cached"]

        with patch.dict(os.environ, HOSTED):
            result = images.ensure_image(IMAGE, disk_cleanup="always")

        self.assertEqual(self.command.call_count, 1)
        self.assertTrue(result["cleanup"])
        self.assertEqual(self.measure.call_count, 2)

    def test_cleanup_skipped_outside_hosted_linux(self):
        for environment, os_name in (
            ("self-hosted", "Linux"),
            ("github-hosted", "macOS"),
            ("", ""),
        ):
            with (
                self.subTest(environment=environment, os_name=os_name),
                patch.dict(
                    os.environ, RUNNER_ENVIRONMENT=environment, RUNNER_OS=os_name
                ),
            ):
                data = images.check_space(IMAGE, disk_cleanup="always")
                self.assertFalse(data["cleanup"])

        self.command.assert_not_called()
