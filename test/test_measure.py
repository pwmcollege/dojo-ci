import io
import unittest
from unittest.mock import patch

from bin import measure


class StartupTests(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.clock = self.enterContext(patch.object(measure, "time"))
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance

        self.process = self.enterContext(patch.object(measure.subprocess, "call"))
        self.process.return_value = 0
        self.children = self.enterContext(patch.object(measure, "children"))
        self.children.side_effect = lambda: {"23"} if self.process.called else set()
        self.running = self.enterContext(patch.object(measure, "running"))
        self.running.return_value = True
        self.listeners = self.enterContext(patch.object(measure, "listeners"))
        self.listeners.return_value = set()

    def advance(self, seconds):
        self.now += seconds

    def test_only_a_new_listener_ends_the_wait(self):
        self.listeners.side_effect = [{1}, {1}, {1}, {1, 2}]
        status, duration = measure.initialize(["fixture"], 10)
        self.assertEqual(status, 0)
        self.assertEqual(duration, 2 * measure.POLL_INTERVAL)
        self.process.assert_called_once()

    def test_no_wait_without_a_new_background_process(self):
        self.children.side_effect = [{"1"}, {"1"}]
        self.assertEqual(measure.initialize(["fixture"], 30), (0, 0))
        self.clock.sleep.assert_not_called()

    def test_stops_waiting_when_background_process_exits(self):
        self.running.side_effect = [True, False]
        self.assertEqual(
            measure.initialize(["fixture"], 30), (0, measure.POLL_INTERVAL)
        )

    def test_failed_init_is_reported_immediately(self):
        self.process.return_value = 7
        self.assertEqual(measure.initialize(["fixture"], 30), (7, 0))
        self.clock.sleep.assert_not_called()

    def test_non_network_worker_with_unlimited_init_still_runs_scripts(self):
        self.assertEqual(measure.initialize(["fixture"], 0), (0, measure.STARTUP_GRACE))

    def test_startup_only_uses_remaining_init_time(self):
        def slow_init(*args, **kwargs):
            self.advance(0.99)
            return 0

        self.process.side_effect = slow_init
        self.assertEqual(measure.initialize(["fixture"], 1), (0, 1))
        self.clock.sleep.assert_called_once()


class ProcessTests(unittest.TestCase):
    def test_both_address_families_and_only_listening_sockets(self):
        ipv4 = io.BytesIO(b"sl local remote st\n0: a b 0A - - - - - 12\n")
        ipv6 = io.BytesIO(b"0: a b 01 - - - - - 43\n1: a b 0A - - - - - 56\n")
        with patch("builtins.open", side_effect=[ipv4, ipv6]):
            self.assertEqual(measure.listeners(), {b"12", b"56"})

    def test_missing_proc_files_are_optional(self):
        with patch("builtins.open", side_effect=FileNotFoundError):
            self.assertEqual(measure.children(), set())
            self.assertEqual(measure.listeners(), set())
            self.assertFalse(measure.running("35"))

    def test_zombies_do_not_delay_startup(self):
        live = io.BytesIO(b"35 (child ) worker) S 1 2")
        exited = io.BytesIO(b"36 (child ) worker) Z 1 2")
        with patch("builtins.open", side_effect=[live, exited]):
            self.assertTrue(measure.running("35"))
            self.assertFalse(measure.running("36"))
