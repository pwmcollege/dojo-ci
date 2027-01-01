import json
import os
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import monotonic, sleep
from types import SimpleNamespace
from unittest.mock import patch

from bin import images, warm_image

IMAGE = "ghcr.io/example/test:latest"
DIGEST = "sha256:fixture"
PINNED = "ghcr.io/example/test@" + DIGEST
BATCH = "2"

DOCKER = """#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/calls"

case "$1" in
  image)
    test -f "$FIXTURE/local" || exit 1
    echo sha256:test
    ;;
  pull)
    echo "$RUNNER_TRACKING_ID" > "$FIXTURE/started"
    if [ -f "$FIXTURE/fail" ]; then
      echo "Fixture pull failure" >&2
      exit 125
    fi

    for _ in $(seq 1 300); do
      if [ -f "$FIXTURE/release" ]; then
        touch "$FIXTURE/local"
        exit 0
      fi
      sleep 0.02
    done
    exit 124
    ;;
  *) exit 90 ;;
esac
"""


class WarmImageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="setup fixture ")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = self.root / "github_env"
        self.checkpoint = SimpleNamespace(generation="run-one", batch=BATCH)
        self.plan = {
            "generation": "run-one",
            "config": {
                "cache": {"images": "auto"},
                "scheduler": {"workers": 16},
                "images": {"pull-policy": "missing"},
                "storage": {"disk-cleanup": "never", "disk-reserve-gib": "auto"},
            },
            "batches": {BATCH: ["one/a", "one/b"]},
            "details": {
                BATCH: {
                    "image": IMAGE,
                    "tests": {
                        "one/a": ["public/test", "private/test"],
                        "one/b": ["public/test"],
                    },
                }
            },
            "images": {IMAGE: {"digest": DIGEST, "estimate_bytes": 499}},
        }
        self.path = self.root / "plan.json"
        docker = self.root / "docker"
        docker.write_text(DOCKER)
        docker.chmod(0o755)
        self.enterContext(patch.dict(os.environ, DOJO_CI_IMAGE=""))
        self.snapshot = self.enterContext(
            patch.object(images, "exit_snapshot", return_value=None)
        )

    def start(self):
        self.path.write_text(json.dumps(self.plan))

        subprocess.run(
            [sys.executable, "-S", warm_image.__file__, self.path, BATCH],
            check=True,
            capture_output=True,
            timeout=5,
            env={
                **os.environ,
                "RUNNER_TRACKING_ID": "fixture",
                "GITHUB_ENV": str(self.env),
                "DOCKER_HOST": "ssh://fixture",
                "PATH": f"{self.root}:{os.environ['PATH']}",
                "FIXTURE": str(self.root),
            },
        )

        key, value = self.env.read_text().strip().split("=", 1)
        self.assertEqual(key, "DOJO_CI_IMAGE")
        os.environ[key] = value

    def wait(self):
        return warm_image.prepared_image(self.checkpoint, IMAGE)

    def commands(self):
        return (self.root / "calls").read_text().splitlines()

    def test_checkout_can_proceed_while_pull_runs(self):
        self.start()
        started = self.root / "started"
        deadline = monotonic() + 4
        while monotonic() < deadline:
            if started.exists() and started.stat().st_size:
                break
            sleep(0.01)

        self.assertEqual(started.read_text().strip(), "fixture")
        with ThreadPoolExecutor(max_workers=1) as pool:
            ready = pool.submit(self.wait)
            try:
                with self.assertRaises(TimeoutError):
                    ready.result(timeout=0.1)
            finally:
                (self.root / "release").touch()

            result = ready.result(timeout=5)

        self.assertEqual(result["workers"], 3)
        self.assertEqual(result["reference"], PINNED)
        self.assertEqual(result["image"], IMAGE)
        self.assertEqual(result["image_id"], "sha256:test")
        self.assertEqual(result["estimate_bytes"], 499)
        self.assertTrue(result["pulled"])
        self.assertGreater(result["pull_seconds"], 0)
        self.assertGreater(result["image_wait_seconds"], 0)

        self.assertEqual(
            self.commands(),
            [
                "image inspect --format {{.Id}} " + PINNED,
                "pull --platform linux/amd64 -q " + PINNED,
                "image inspect --format {{.Id}} " + PINNED,
            ],
        )

    def test_local_image_skips_pull(self):
        (self.root / "local").touch()
        self.start()
        self.assertFalse(self.wait()["pulled"])
        self.assertEqual(len(self.commands()), 1)

    def test_disabled_cache_forces_exactly_one_refresh(self):
        self.plan["config"]["cache"]["images"] = "off"
        (self.root / "local").touch()
        (self.root / "release").touch()

        self.start()
        self.assertTrue(self.wait()["pulled"])
        self.assertEqual(len(self.commands()), 2)
        self.assertTrue(self.commands()[0].startswith("pull "))

    def test_pull_failure_preserves_message_and_metadata(self):
        (self.root / "fail").touch()
        self.start()

        with self.assertRaisesRegex(
            images.ImageError, "Fixture pull failure"
        ) as caught:
            self.wait()

        self.assertEqual(caught.exception.metadata["image"], IMAGE)
        self.assertEqual(caught.exception.metadata["reference"], PINNED)
        self.assertFalse(caught.exception.metadata["pulled"])

    def test_incomplete_worker_is_not_retried_silently(self):
        partial = self.root / "image.json"
        partial.touch()
        partial.with_suffix(".log").touch()
        os.environ["DOJO_CI_IMAGE"] = str(partial)
        with self.assertRaisesRegex(images.ImageError, "interrupted"):
            self.wait()

    def test_other_batch_or_revision_is_not_reused(self):
        (self.root / "local").touch()
        self.start()
        for generation, batch, image in (
            ("rerun", BATCH, IMAGE),
            ("run-one", "3", IMAGE),
            ("run-one", BATCH, "different"),
        ):
            with self.subTest(generation=generation, batch=batch, image=image):
                checkpoint = SimpleNamespace(generation=generation, batch=batch)
                with self.assertRaisesRegex(images.ImageError, "assignment"):
                    warm_image.prepared_image(checkpoint, image)

    def test_checkout_may_have_consumed_reserved_space(self):
        self.plan["config"]["storage"]["disk-reserve-gib"] = 1
        (self.root / "local").touch()
        self.start()
        self.snapshot.return_value = {"free_bytes": 1000}

        with self.assertRaisesRegex(images.ImageTooLarge, "during setup"):
            self.wait()

    def test_no_worker_for_local_cli(self):
        self.assertIsNone(self.wait())
        self.snapshot.assert_not_called()
