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


class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.descriptor = {
            "digest": "sha256:fixture",
            "platform": {"os": "linux", "architecture": "amd64"},
        }
        self.layers = {
            "config": {"size": 123},
            "layers": [{"digest": "layer", "size": 1000}],
        }

    def test_duplicate_reference_inspected_once_using_requested_platform(self):
        index = {
            "manifests": [
                {"platform": {"os": "linux", "architecture": "arm64"}},
                self.descriptor,
            ]
        }
        image = {"Descriptor": self.descriptor, "OCIManifest": self.layers}

        with patch.object(
            images, "docker_output", side_effect=[json.dumps(index), json.dumps(image)]
        ) as read:
            results = images.inspect_images([IMAGE, IMAGE, IMAGE])

        self.assertEqual(read.call_count, 2)
        self.assertEqual(read.call_args_list[0].args[-1], IMAGE)
        read.assert_called_with(
            "manifest", "inspect", "--verbose", "ghcr.io/example/fixture@sha256:fixture"
        )

        self.assertEqual(list(results), [IMAGE])
        self.assertEqual(results[IMAGE]["status"], "available")
        self.assertEqual(results[IMAGE]["digest"], "sha256:fixture")
        self.assertEqual(results[IMAGE]["estimate_bytes"], 1123)
        self.assertEqual(results[IMAGE]["platform"], "linux/amd64")
        self.assertIsNone(results[IMAGE]["error"])
        self.assertIsNone(results[IMAGE]["warning"])

    def test_buildx_single_platform_descriptor_pins_digest_before_layer_lookup(self):
        descriptor = json.dumps(self.descriptor)
        manifest = json.dumps(
            {"SchemaV2Manifest": self.layers, "Descriptor": self.descriptor}
        )

        with patch.object(
            images, "docker_output", side_effect=[descriptor, manifest]
        ) as read:
            result = images.inspect_registry("registry:5000/demo/image:v1")

        self.assertEqual(result["estimate_bytes"], 1123)
        read.assert_called_with(
            "manifest",
            "inspect",
            "--verbose",
            "registry:5000/demo/image@sha256:fixture",
        )

    def test_cli_without_buildx_uses_verbose_registry_response(self):
        missing_plugin = subprocess.CalledProcessError(1, "buildx")
        verbose = [
            {"Descriptor": {"platform": {"os": "linux", "architecture": "arm64"}}},
            {"Descriptor": self.descriptor, "SchemaV2Manifest": self.layers},
        ]

        with patch.object(
            images, "docker_output", side_effect=[missing_plugin, json.dumps(verbose)]
        ):
            info = images.inspect_registry(IMAGE)

        self.assertEqual(info["status"], "available")
        self.assertEqual(info["digest"], "sha256:fixture")
        self.assertEqual(info["estimate_bytes"], 1123)

    def test_single_platform_mismatch_is_not_runnable(self):
        self.descriptor["platform"]["architecture"] = "arm64"
        verbose = {"Descriptor": self.descriptor, "OCIManifest": self.layers}

        with patch.object(images, "manifest", return_value=verbose):
            info = images.inspect_registry(IMAGE)

        self.assertEqual(info["status"], "unsupported")
        self.assertIn("linux/amd64", info["error"])

    def test_incomplete_metadata_does_not_prevent_pull(self):
        for data in (
            {"manifests": [{"platform": {}}]},
            {"manifests": [{"platform": {"os": "linux", "architecture": "arm64"}}, {}]},
            {"manifests": [{"platform": {"os": "unknown", "architecture": "unknown"}}]},
            {"config": {"size": 1}, "layers": [{"size": -2, "digest": "x"}]},
            {"config": {"size": True}, "layers": []},
            None,
        ):
            with (
                self.subTest(data=data),
                patch.object(images, "manifest", return_value=data),
            ):
                info = images.inspect_registry(IMAGE)
                self.assertIsNone(info["error"])
                self.assertIsNotNone(info["warning"])
                self.assertEqual(info["status"], "unknown")

    def test_ambiguous_registry_errors_defer_to_pull(self):
        for reason in (
            "unauthorized",
            "access denied: no such manifest",
            "403 Forbidden",
            "429 Too Many Requests",
            "503 Service Unavailable",
            "request timeout",
            "auth endpoint 404 Not Found",
        ):
            error = subprocess.CalledProcessError(1, "manifest", stderr=reason)

            with (
                self.subTest(reason=reason),
                patch.object(images, "manifest", side_effect=error),
            ):
                info = images.inspect_registry(IMAGE)
                self.assertEqual(info["status"], "unknown")
                self.assertIsNone(info["error"])
                self.assertIsNotNone(info["warning"])

    def test_registry_timeouts_defer_to_pull(self):
        with patch.object(
            images, "manifest", side_effect=subprocess.TimeoutExpired("docker", 60)
        ):
            info = images.inspect_registry(IMAGE)

        self.assertEqual(info["status"], "unknown")
        self.assertIsNone(info["error"])
        self.assertTrue(info["warning"])

    def test_missing_tag_does_not_block_unrelated_image(self):
        def inspect(image):
            if image == IMAGE:
                raise subprocess.CalledProcessError(
                    1, "manifest", stderr="no such manifest: " + IMAGE
                )
            return self.layers

        with patch.object(images, "manifest", side_effect=inspect):
            results = images.inspect_images([IMAGE, "other"])

        self.assertEqual(results[IMAGE]["status"], "missing")
        self.assertIn(IMAGE, results[IMAGE]["error"])
        self.assertEqual(results["other"]["status"], "available")

        with (
            patch.object(images, "docker_output") as docker,
            self.assertRaises(images.ImageError),
        ):
            images.ensure_image(IMAGE, metadata=results[IMAGE])

        docker.assert_not_called()

    def test_worker_uses_planned_digest_without_second_registry_query(self):
        info = {"digest": "sha256:fixture", "estimate_bytes": 200}
        reference = "ghcr.io/example/fixture@sha256:fixture"

        with (
            patch.object(images, "download_size") as inspect,
            patch.object(images, "inspect_image", return_value="sha256:image") as local,
            patch.object(
                images, "exit_snapshot", side_effect=[snapshot(700), snapshot(200)]
            ),
            patch.object(subprocess, "run") as pull,
        ):
            result = images.ensure_image(IMAGE, pull_policy="always", metadata=info)

        inspect.assert_not_called()
        self.assertEqual(pull.call_args.args[0][-1], reference)
        local.assert_called_once_with(reference)
        self.assertEqual(result["reference"], reference)
        self.assertEqual(result["image"], IMAGE)
        self.assertEqual(result["digest"], "sha256:fixture")
        self.assertEqual(result["estimate_bytes"], 200)
        self.assertEqual(result["disk_bytes"], 500)
        self.assertEqual(result["peak_bytes"], 500)

    def test_unknown_registry_metadata_does_not_trigger_worker_reprobe(self):
        with (
            patch.object(images, "download_size") as inspect,
            patch.object(images, "exit_snapshot", return_value=snapshot(700)),
        ):
            result = images.check_space(IMAGE, metadata={"status": "unknown"})

        inspect.assert_not_called()
        self.assertIsNone(result["estimate_bytes"])
        self.assertEqual(result["reference"], IMAGE)

    def test_warm_digest_needs_no_transfer(self):
        info = {"digest": "sha256:fixture", "estimate_bytes": 650, "disk_bytes": 900}

        with (
            patch.object(images, "inspect_image", return_value="sha256:image") as local,
            patch.object(images, "exit_snapshot", return_value=snapshot(350)),
            patch.object(images, "pull_image") as pull,
        ):
            result = images.ensure_image(IMAGE, metadata=info)

        local.assert_called_once_with("ghcr.io/example/fixture@sha256:fixture")
        pull.assert_not_called()
        self.assertEqual(result["estimate_bytes"], 0)
        self.assertEqual(result["estimated_disk_bytes"], 0)
