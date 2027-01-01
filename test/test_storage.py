import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from bin import images, storage


def snapshot(free, device=1):
    return {"store": "/var/lib/containerd", "free_bytes": free, "device": device}


class EstimateTests(unittest.TestCase):
    def test_cold_containerd_allows_room_for_extraction_and_worker_writes(self):
        plan = storage.estimate_space(snapshot(500), 250, "auto", 8, {})

        self.assertEqual(plan.reserve, 8 * storage.DEFAULT_WORKER_BYTES)
        self.assertEqual(plan.image, 500)
        self.assertTrue(plan.needs_cleanup(499))
        self.assertFalse(plan.insufficient(499))
        self.assertTrue(plan.insufficient(249))

    def test_history_replaces_cold_estimate_and_scales_with_concurrency(self):
        history = {"write_bytes_per_worker": 55, "disk_bytes": 900}
        plan = storage.estimate_space(snapshot(500), 200, "auto", 4, history)

        self.assertEqual(plan.reserve, 220)
        self.assertEqual(plan.image, 900)
        self.assertTrue(plan.needs_cleanup(1119))
        self.assertFalse(plan.needs_cleanup(1120))

    def test_fixed_reserve_overrides_per_worker_estimate(self):
        history = {"write_bytes_per_worker": 55}
        plan = storage.estimate_space(snapshot(500), 200, 1.5, 4, history)

        self.assertEqual(plan.reserve, round(1.5 * storage.GIB))
        self.assertTrue(plan.insufficient(plan.reserve + 199))
        self.assertFalse(plan.insufficient(plan.reserve + 200))

    def test_unavailable_estimates_dont_override_explicit_storage_requirements(self):
        plan = storage.estimate_space(snapshot(500), None, 1, 1, {})
        self.assertIsNone(plan.image)
        self.assertTrue(plan.insufficient(500))

    def test_extraction_estimate_triggers_cleanup_and_is_not_a_hard_limit(self):
        with (
            patch.object(images, "cleanup_sdks", return_value=True) as cleanup,
            patch.object(
                images, "exit_snapshot", side_effect=[snapshot(200), snapshot(250)]
            ),
        ):
            result = images.check_space(
                "example",
                disk_cleanup="auto",
                metadata={"estimate_bytes": 180, "disk_bytes": 500},
            )

        cleanup.assert_called_once()
        self.assertTrue(result["cleanup"])
        self.assertEqual(result["estimated_disk_bytes"], 500)
        self.assertEqual(result["storage"]["after_cleanup"]["free_bytes"], 250)

    def test_after_pull_explicit_reserve_still_required(self):
        with (
            patch.object(
                images,
                "exit_snapshot",
                side_effect=[snapshot(4 * storage.GIB), snapshot(200)],
            ),
            patch.object(images.subprocess, "run"),
            self.assertRaisesRegex(images.ImageTooLarge, "after pulling") as error,
        ):
            images.ensure_image(
                "example",
                metadata={"estimate_bytes": 100},
                pull_policy="always",
                disk_reserve_gib=1,
            )

        self.assertTrue(error.exception.metadata["pulled"])


class SamplingTests(unittest.TestCase):
    def test_measurement_changes_are_isolated_by_device(self):
        self.assertIsNone(storage.used_bytes(snapshot(500), snapshot(10, device=2)))
        self.assertIsNone(storage.used_bytes(None, snapshot(500)))
        self.assertEqual(storage.used_bytes(snapshot(500), snapshot(600)), 0)

    def test_sampling_separates_pull_delta_and_temporary_writes_after_cleanup(self):
        data = {
            "storage": {
                "before": snapshot(100),
                "after_cleanup": snapshot(1000),
                "after_pull": snapshot(500),
            },
            "workers": 3,
        }

        with (
            patch.object(Path, "stat", return_value=SimpleNamespace(st_dev=1)),
            patch.object(
                storage.shutil, "disk_usage", return_value=SimpleNamespace(free=300)
            ),
            storage.track_storage(data),
        ):
            pass

        self.assertEqual(data["peak_bytes"], 700)
        self.assertEqual(data["write_bytes_per_worker"], 67)

    def test_parallel_setup_writes_are_excluded_from_worker_history(self):
        data = {
            "storage": {
                "before": snapshot(1000),
                "after_pull": snapshot(700),
                "ready": snapshot(500),
            },
            "workers": 2,
        }

        with (
            patch.object(Path, "stat", return_value=SimpleNamespace(st_dev=1)),
            patch.object(
                storage.shutil, "disk_usage", return_value=SimpleNamespace(free=350)
            ),
            storage.track_storage(data),
        ):
            pass

        self.assertEqual(data["peak_bytes"], 650)
        self.assertEqual(data["write_bytes_per_worker"], 75)

    def test_missing_snapshot_preserves_test_failure(self):
        data = {"storage": {"before": None}}
        with (
            self.assertRaisesRegex(RuntimeError, "test failed"),
            storage.track_storage(data),
        ):
            raise RuntimeError("test failed")

        self.assertNotIn("peak_bytes", data)

    def test_sampling_failure_preserves_existing_peak(self):
        data = {
            "storage": {"before": snapshot(500), "after_pull": snapshot(200)},
            "peak_bytes": 450,
        }

        with (
            patch.object(Path, "stat", side_effect=OSError()),
            storage.track_storage(data),
        ):
            pass

        self.assertEqual(data["peak_bytes"], 450)
        self.assertEqual(data["write_bytes_per_worker"], 0)
