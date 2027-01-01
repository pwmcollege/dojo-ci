import contextlib
import io
import json
import os
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.parse import urlsplit

from bin import exchange


class ActionsHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path.removeprefix("/repos/owner/dojo/actions/")
        self.server.requests.append(path)
        body = self.server.responses.get(path)
        if body is None:
            self.send_error(404)
            return

        self.send_response(200)
        kind = "text/plain" if path.endswith("/logs") else "application/json"
        self.send_header("Content-Type", kind)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class GitHubCliTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        server = self.enterContext(
            ThreadingHTTPServer(("127.0.0.1", 0), ActionsHandler)
        )
        server.requests = self.requests = []
        server.responses = self.responses = {}
        thread = Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.root),
            "GH_CONFIG_DIR": str(self.root / "gh"),
            "GH_TOKEN": "fixture",
            "GH_ENTERPRISE_TOKEN": "fixture",
            "GH_NO_UPDATE_NOTIFIER": "1",
            "GITHUB_API_URL": f"http://127.0.0.1:{server.server_port}",
            "GITHUB_REPOSITORY": "owner/dojo",
            "GITHUB_RUN_ID": "42",
        }
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.enterContext(patch.object(exchange, "sleep"))
        self.logs = self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def log(self, data):
        source = self.root / "payload.json"
        source.write_text(json.dumps(data))
        with contextlib.redirect_stdout(io.StringIO()) as output:
            exchange.record(source)

        # Actions includes ANSI formatting even when gh writes to a pipe.
        header = b"\xef\xbb\xbf2027-01-01T00:00:00Z \x1b[36;1mRun\x1b[0m\r\n"
        return header + output.getvalue().encode()

    def test_real_cli_reports_listing_error(self):
        plan = {"generation": "run", "batches": {"1": ["m/a"]}}
        (self.root / "plan.json").write_text(json.dumps(plan))

        exchange.collect(self.root)

        self.assertEqual(self.requests, ["runs/42/jobs"] * 3)
        errors = json.loads((self.root / exchange.COLLECTION_ERRORS).read_bytes())
        self.assertIn("Job listing failed", errors["1"])
        self.assertIn("404", errors["1"])
        self.assertIn("404", self.logs.getvalue())

    def test_real_cli_collects_step_job_and_history_logs(self):
        plan = {"generation": "run", "batches": {"1": ["m/a"], "2": ["m/b"]}}
        (self.root / "plan.json").write_text(json.dumps(plan))

        jobs = []
        for batch, conclusion in enumerate(("success", "failure"), 1):
            jobs.append(
                {
                    "id": batch,
                    "name": f"Test dojo / #{batch:03} sample:latest",
                    "run_attempt": 1,
                    "status": "completed",
                    "conclusion": conclusion,
                    "steps": [
                        {
                            "number": 9,
                            "name": exchange.BATCH_STEP,
                            "conclusion": "success",
                        }
                    ],
                }
            )

        summary = {
            "id": 3,
            "name": "Test dojo / challenges",
            "run_attempt": 1,
            "conclusion": "success",
            "steps": [
                {"number": 7, "name": exchange.HISTORY_STEP, "conclusion": "success"}
            ],
        }
        first = {"generation": "run", "batch": "1", "complete": True}
        second = {"generation": "run", "batch": "2", "complete": False}
        history = {"scripts": {"m/a/private/solve": 4.5}, "samples": list(range(15000))}

        self.responses["runs/42/jobs"] = json.dumps({"jobs": jobs}).encode()
        self.responses["jobs/1/steps/9/logs"] = self.log(first)
        self.responses["jobs/2/logs"] = self.log(second)
        self.responses["runs/41/jobs"] = json.dumps({"jobs": [summary]}).encode()
        self.responses["jobs/3/steps/7/logs"] = self.log(history)

        exchange.collect(self.root)
        output = self.root / "previous.json"
        exchange.history(41, output)

        self.assertIn("Batch results 2/2", self.logs.getvalue())
        self.assertEqual(self.requests.count("jobs/1/steps/9/logs"), 1)
        self.assertEqual(self.requests.count("jobs/2/logs"), 1)
        self.assertNotIn("jobs/1/logs", self.requests)
        for i, expected in enumerate((first, second), 1):
            report = self.root / f"results-{i}.json"
            self.assertEqual(json.loads(report.read_bytes()), expected)

        self.assertEqual(json.loads(output.read_bytes()), history)
        self.assertNotIn("\x1b", self.logs.getvalue())
