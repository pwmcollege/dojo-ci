import os
import socket
import struct
import sys
import tarfile
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from importlib.util import find_spec
from io import BytesIO, StringIO
from pathlib import Path
from unittest.mock import Mock, patch

from bin import engine
from bin.engine import Engine
from bin.plan import Task
from bin.plan import Test as Script


class EngineSelectionTests(unittest.TestCase):
    def test_cli_and_auto_work_without_the_sdk(self):
        with patch.dict(sys.modules, {"docker": None}):
            self.assertIsNone(Engine.open("cli"))
            self.assertIsNone(Engine.open("auto"))

            with self.assertRaisesRegex(ValueError, "SDK unavailable"):
                Engine.open("docker")

    def test_unsupported_transport_falls_back_only_in_auto_mode(self):
        sdk = Mock()
        sdk.errors.DockerException = RuntimeError

        with (
            patch.dict(sys.modules, {"docker": sdk}),
            patch.dict(
                os.environ, {"DOCKER_HOST": "tcp://example", "DOCKER_CONTEXT": ""}
            ),
        ):
            self.assertIsNone(Engine.open("auto"))

            with self.assertRaisesRegex(ValueError, "local Unix socket"):
                Engine.open("docker")

        sdk.APIClient.assert_not_called()

    def test_unavailable_socket_falls_back_only_in_auto_mode(self):
        sdk = Mock()
        sdk.errors.DockerException = RuntimeError
        sdk.APIClient.side_effect = OSError("unavailable")

        with (
            patch.dict(sys.modules, {"docker": sdk}),
            patch.object(
                engine, "docker_host", return_value="unix:///unavailable.sock"
            ),
        ):
            self.assertIsNone(Engine.open("auto"))

            with self.assertRaisesRegex(ValueError, "unavailable"):
                Engine.open("docker")

    def test_active_context_takes_precedence_over_host(self):
        options = {"DOCKER_HOST": "unix:///default.sock", "DOCKER_CONTEXT": "desktop"}

        with (
            patch.dict(os.environ, options),
            patch.object(
                engine.subprocess, "check_output", return_value="unix:///desktop.sock\n"
            ),
        ):
            self.assertEqual(engine.docker_host(), "unix:///desktop.sock")

    def test_clients_are_exclusive_reused_and_closed(self):
        sdk = Mock()
        sdk.errors.DockerException = RuntimeError
        clients = [Mock(api_version="1.45") for _ in range(3)]
        sdk.APIClient.side_effect = clients

        with (
            patch.dict(sys.modules, {"docker": sdk}),
            patch.object(engine, "docker_host", return_value="unix:///docker.sock"),
        ):
            pool = Engine.open("auto")
            ready = threading.Barrier(3, timeout=5)

            def use_client():
                with pool.client() as client:
                    ready.wait()
                    return client

            with ThreadPoolExecutor(max_workers=3) as workers:
                for _ in range(2):
                    futures = [workers.submit(use_client) for _ in range(3)]
                    self.assertEqual(
                        {future.result() for future in futures}, set(clients)
                    )

            pool.close()
            self.assertEqual(sdk.APIClient.call_count, 3)
            for client in clients:
                client.close.assert_called_once_with()

            versions = [call.kwargs["version"] for call in sdk.APIClient.call_args_list]
            self.assertEqual(versions, ["auto", "1.45", "1.45"])


class EngineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dojo = Path(tmp.name)
        self.challenge = self.dojo / "module/example"
        self.challenge.mkdir(parents=True)
        (self.challenge / "data").write_text("first")

        script = self.dojo / "test"
        script.write_bytes(b"#!/bin/sh\nexit 0\n")
        self.test = Script(script, private=False)
        self.task = Task("module/example", "fixture:latest", False, (self.test,))

        self.env = {
            "INIT_TIMEOUT": "30",
            "TEST_TIMEOUT": "600",
            "INIT_LOG": self.dojo / "init.log",
            "TIMING_FILE": self.dojo / "timings",
            "FAILURE_FILE": self.dojo / "failure",
            "VERDICT_FILE": self.dojo / "verdict",
        }
        self.log = StringIO()

        self.client = self.mock_client("one")
        self.engine = Engine(self.client, Mock(), (OSError,), cache_archives=True)
        self.addCleanup(self.engine.close)

        stdin = patch.object(
            engine, "start_with_stdin", return_value=(b"ready\n", b"init 0.05\n")
        )
        self.input = stdin.start()
        self.addCleanup(stdin.stop)

        marker = patch.object(engine.flagen, "generate", return_value="sample-value")
        self.marker = marker.start()
        self.addCleanup(marker.stop)

    @staticmethod
    def mock_client(container):
        client = Mock()
        client.create_container.return_value = {"Id": container}
        client.exec_create.return_value = {"Id": "exec"}
        client.exec_inspect.return_value = {"Running": False, "ExitCode": 0}
        client.exec_start.return_value = (b"ok", b"script 0.25\n")
        return client

    def launch(self):
        return self.engine.run(self.dojo, self.task, self.test, self.env, self.log)

    def check_failure(self, reason, expected_code):
        self.assertEqual(self.launch(), expected_code)
        self.assertEqual(self.env["FAILURE_FILE"].read_text().strip(), reason)
        self.assertFalse(self.env["VERDICT_FILE"].exists())

    def test_attempt_lifecycle(self):
        self.assertEqual(self.launch(), 0)

        calls = [call[0] for call in self.client.method_calls]
        self.assertEqual(
            calls,
            [
                "create_host_config",
                "create_container",
                "put_archive",
                "start",
                "exec_create",
                "exec_inspect",
                "put_archive",
                "exec_create",
                "exec_start",
                "exec_inspect",
                "remove_container",
            ],
        )

        self.input.assert_called_once_with(self.client, "exec", b"sample-value\n")
        self.assertNotIn("sample-value", str(self.client.exec_create.call_args_list))
        self.assertEqual(self.client.exec_create.call_args.kwargs["user"], "1000")

        first, second = self.client.put_archive.call_args_list
        self.assertEqual(first.args[:2], ("one", "/"))
        self.assertEqual(second.args[:2], ("one", "/tmp"))

        with tarfile.open(fileobj=BytesIO(first.args[2])) as tar:
            self.assertEqual(tar.getnames(), ["challenge", "challenge/data"])

        with tarfile.open(fileobj=BytesIO(second.args[2])) as tar:
            self.assertEqual(tar.getnames(), ["test"])
            self.assertEqual(tar.getmember("test").mode, 0o555)
            self.assertEqual(
                tar.extractfile("test").read(), self.test.path.read_bytes()
            )

        self.assertEqual(self.env["INIT_LOG"].read_text(), "ready\n")
        self.assertEqual(self.env["VERDICT_FILE"].read_text(), "checked\n")
        self.assertFalse(self.env["FAILURE_FILE"].exists())
        lines = self.env["TIMING_FILE"].read_text().splitlines()
        self.assertEqual(lines[:2], ["init 0.05", "script 0.25"])
        self.assertRegex(lines[2], r"^cleanup \d+\.\d+$")

    def test_archive_reused_but_container_replaced_for_each_attempt(self):
        self.client.create_container.side_effect = [
            {"Id": "first"},
            {"Id": "second"},
            {"Id": "third"},
        ]

        self.assertEqual(self.launch(), 0)
        (self.challenge / "data").write_text("changed")
        self.assertEqual(self.launch(), 0)
        self.engine.discard(self.dojo, self.task.key)
        self.assertEqual(self.launch(), 0)

        uploads = self.client.put_archive.call_args_list[::2]
        self.assertIs(uploads[0].args[2], uploads[1].args[2])
        self.assertNotEqual(uploads[0].args[2], uploads[2].args[2])
        removed = [call.args[0] for call in self.client.remove_container.call_args_list]
        self.assertEqual(removed, ["first", "second", "third"])

    def test_parallel_scripts_share_payload_but_not_attempt_state(self):
        first = Script(self.dojo / "solve_first", private=True)
        second = Script(self.dojo / "solve_second", private=True)
        task = replace(self.task, tests=(first, second))

        for script in task.tests:
            script.path.write_text(f"#!/bin/sh\necho {script.path.name}\n")

        clients = [self.client, self.mock_client("two")]
        self.engine.connect.return_value = clients[1]
        self.marker.side_effect = ["marker-a", "marker-b"]
        running = threading.Barrier(2, timeout=5)

        def initialize(client, command, marker):
            # Neither script can finish until both containers have started.
            running.wait()
            client.exec_start.return_value = (marker, b"script 0.25\n")
            return b"ready\n", b"init 0.05\n"

        self.input.side_effect = initialize

        def launch(script):
            directory = self.dojo / script.identifier
            directory.mkdir(parents=True)
            env = {
                key: directory / value.name if isinstance(value, Path) else value
                for key, value in self.env.items()
            }
            output = StringIO()
            code = self.engine.run(self.dojo, task, script, env, output)

            self.assertEqual(code, 0, output.getvalue())
            self.assertEqual(env["VERDICT_FILE"].read_text(), "solved\n")
            self.assertFalse(env["FAILURE_FILE"].exists())
            self.assertEqual(env["TIMING_FILE"].read_text().count("cleanup "), 1)

        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(launch, task.tests))

        names = {client.create_container.call_args.kwargs["name"] for client in clients}
        self.assertEqual(len(names), 2)

        uploads = [client.put_archive.call_args_list for client in clients]
        self.assertIs(uploads[0][0].args[2], uploads[1][0].args[2])

        scripts = set()
        for container, client, transfers in zip(("one", "two"), clients, uploads):
            client.remove_container.assert_called_once_with(container, force=True)
            with tarfile.open(fileobj=BytesIO(transfers[1].args[2])) as tar:
                scripts.add(tar.extractfile("solve").read())

        self.assertEqual(scripts, {script.path.read_bytes() for script in task.tests})
        self.engine.discard(self.dojo, task.key)
        self.assertEqual(self.engine.archives._size, 0)

    def test_lifetime_includes_both_deadlines_and_unlimited_cases(self):
        for init, timeout, expected in (
            ("30", "600", "3600"),
            ("30", "3600", "3930"),
            ("0", "600", "infinity"),
            ("30", "0", "infinity"),
            ("0", "0", "infinity"),
        ):
            with self.subTest(init=init, timeout=timeout):
                self.env.update(INIT_TIMEOUT=init, TEST_TIMEOUT=timeout)
                self.assertEqual(self.launch(), 0)
                options = self.client.create_container.call_args.kwargs
                self.assertEqual(options["command"][-1], expected)
                self.assertEqual(self.client.exec_create.call_args.args[1][-2], timeout)

    def test_missing_or_invalid_script_does_not_create_a_container(self):
        self.test.path.unlink()
        self.check_failure("script", 1)
        self.test.path.write_text("no interpreter")
        self.check_failure("script", 1)
        self.client.create_container.assert_not_called()

    def test_transport_error_always_cleans_up(self):
        self.client.start.side_effect = OSError("cannot start")
        self.check_failure("infrastructure", 125)
        self.client.remove_container.assert_called_once_with("one", force=True)
        self.assertIn("cannot start", self.log.getvalue())

    def test_init_failure_does_not_execute_script(self):
        for code, reason in ((7, "init"), (124, "init-timeout")):
            with self.subTest(code=code):
                self.client.exec_inspect.return_value = {
                    "Running": False,
                    "ExitCode": code,
                }
                self.check_failure(reason, code)

        self.assertEqual(self.client.remove_container.call_count, 2)
        self.client.exec_start.assert_not_called()

    def test_timeout_is_distinct_from_ordinary_failure(self):
        for code, timeout, reason in (
            (124, "10", "timeout"),
            (124, "0", "script"),
            (1, "10", "script"),
        ):
            with self.subTest(code=code, timeout=timeout):
                self.env["TEST_TIMEOUT"] = timeout
                self.client.exec_inspect.side_effect = [
                    {"Running": False, "ExitCode": 0},
                    {"Running": False, "ExitCode": code},
                ]
                self.check_failure(reason, 1)

    def test_successful_private_check_is_not_a_solve(self):
        self.test = Script(self.test.path, private=True)
        self.assertEqual(self.launch(), 0)
        self.assertEqual(self.env["VERDICT_FILE"].read_text(), "checked\n")

    def test_non_retryable_result_keeps_current_output_contract(self):
        self.client.exec_start.return_value = (b"sample-\nvalue", b"script 0.05\n")
        self.check_failure("script", 3)
        self.assertNotIn("sample-", self.log.getvalue())

    def test_solution_requires_expected_result(self):
        script = self.dojo / "solve_alternate"
        script.symlink_to(self.test.path)
        self.test = Script(script, private=True)

        self.check_failure("script", 1)
        self.client.exec_start.return_value = (b"sample-value", b"script 0.03\n")
        self.assertEqual(self.launch(), 0)
        self.assertEqual(self.env["VERDICT_FILE"].read_text(), "solved\n")

    def test_exit_code_race(self):
        self.client.exec_inspect.side_effect = [
            {"Running": True},
            {"Running": False, "ExitCode": 0},
            {"Running": False, "ExitCode": 0},
        ]
        self.assertEqual(self.launch(), 0)


@unittest.skipUnless(find_spec("docker"), "Docker SDK unavailable")
class SocketTests(unittest.TestCase):
    def test_interleaved_stdout_and_stderr_and_close(self):
        client = Mock()
        local, peer = socket.socketpair()
        self.addCleanup(local.close)
        self.addCleanup(peer.close)
        client.exec_start.return_value = local

        for stream, data in ((1, b"a"), (2, b"b"), (1, b"c")):
            peer.sendall(struct.pack(">BxxxI", stream, len(data)) + data)

        peer.shutdown(socket.SHUT_WR)
        self.assertEqual(engine.start_with_stdin(client, "id", b"input"), (b"ac", b"b"))
        self.assertEqual(peer.recv(128), b"input")
        self.assertEqual(local.fileno(), -1)
