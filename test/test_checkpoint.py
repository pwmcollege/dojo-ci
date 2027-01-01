import contextlib
import io
import json
import sys
import tempfile
import unittest
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))

import exchange
import matrix
from report import Attempt, Result, TestResult


def completed(index):
    attempt = Attempt("checked", setup=1.125, init=None, script=0.25, cleanup=0.125)
    outcome = TestResult("test", "checked", 1.5, 1, "public", (attempt,))
    return Result(f"module/c{index}", "checked", 1.5, 1, (outcome,))


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        self.path = (
            Path(self.enterContext(tempfile.TemporaryDirectory())) / "result.json"
        )
        self.writer = matrix.Checkpoint(self.path, "generation", "1", 10)
        self.metadata = {"image": "fixture:1"}
        self.rows = []

    def append(self, count):
        for _ in range(count):
            self.rows.append(completed(len(self.rows)))
            self.metadata["execution_seconds"] = 1.5 * len(self.rows)
            self.writer.write(self.rows, [], self.metadata)

    def test_every_completed_row_is_valid_json_before_finalization(self):
        self.writer.write([], [], self.metadata)
        self.assertEqual(json.loads(self.path.read_bytes())["results"], [])
        self.metadata["setup_seconds"] = 2

        for index in range(5):
            self.append(1)
            data = json.loads(self.path.read_bytes())
            self.assertFalse(data["complete"])
            self.assertEqual(data["metadata"], self.metadata)
            self.assertEqual(data["results"][-1]["key"], f"module/c{index}")
            self.assertEqual(len(data["results"]), index + 1)

        self.writer.write(self.rows, [], self.metadata, complete=True)
        raw = self.path.read_bytes()
        self.assertEqual(raw.count(b"\n"), 1)
        data = json.loads(raw)
        self.assertTrue(data["complete"])
        self.assertEqual(data["metadata"], self.metadata)
        self.assertEqual(
            data["results"], json.loads(json.dumps(list(map(asdict, self.rows))))
        )

    def test_checkpoint_work_is_linear_and_preserves_previous_rows(self):
        encoded = 0
        encode = matrix.compact

        def count_bytes(data):
            nonlocal encoded
            payload = encode(data)
            encoded += len(payload)
            return payload

        with patch.object(matrix, "compact", side_effect=count_bytes):
            self.append(128)
            first_half = encoded
            initial = self.path.read_bytes()[: self.writer.offset]

            self.append(128)
            self.assertLessEqual(encoded - first_half, 1.1 * first_half)
            self.assertTrue(self.path.read_bytes().startswith(initial))

    def test_finalization_without_observed_completions(self):
        self.writer.write([], [], self.metadata)
        row = Result("module/c0", "missing")
        self.writer.write([row], ["Image pull failed"], self.metadata, complete=True)

        data = json.loads(self.path.read_bytes())
        self.assertTrue(data["complete"])
        self.assertEqual(data["issues"], ["Image pull failed"])
        self.assertEqual(data["results"][0]["verdict"], "missing")

    def test_interrupted_finalization_preserves_prior_checkpoint(self):
        self.append(2)
        with (
            patch.object(Path, "replace", side_effect=OSError("interruption")),
            self.assertRaises(OSError),
        ):
            self.writer.write(self.rows, [], self.metadata, complete=True)

        data = json.loads(self.path.read_bytes())
        self.assertFalse(data["complete"])
        self.assertEqual(len(data["results"]), 2)

    def test_worker_interrupted_during_append(self):
        self.append(3)
        payload = self.path.read_bytes()
        first, second, third, footer = [
            payload.index(marker)
            for marker in (
                b'{"key":"module/c0"',
                b',{"key":"module/c1"',
                b',{"key":"module/c2"',
                b'],"finished":',
            )
        ]
        expected = {row.key: ["public/test"] for row in self.rows}
        plan = {
            "generation": "generation",
            "batches": {"1": list(expected)},
            "details": {"1": {"image": "fixture:1", "tests": expected}},
        }

        for position, count in (
            (first, 0),
            (second + 7, 1),
            (third, 2),
            (footer, 3),
            (footer + 12, 3),
        ):
            with self.subTest(position=position):
                self.path.write_bytes(payload[:position])
                results, data = matrix.read_results(self.path, plan, "1")
                self.assertFalse(data["complete"])
                self.assertEqual(
                    data["issues"], [f"Incomplete job ({3 - count} missing)"]
                )
                self.assertEqual(
                    [r.verdict for r in results],
                    ["checked"] * count + ["missing"] * (3 - count),
                )

                with contextlib.redirect_stdout(io.StringIO()) as log:
                    exchange.record(self.path)

                transferred = exchange.decode(log.getvalue())
                self.assertEqual(transferred["generation"], "generation")
                self.assertEqual(transferred["batch"], "1")
                self.assertEqual(len(transferred["results"]), count)
