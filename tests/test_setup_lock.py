import importlib.util
import json
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("copilot_indexing_setup", ROOT / "setup.py")
SETUP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SETUP)


class SetupLockTests(unittest.TestCase):
    def test_blocks_a_second_setup_and_clears_the_lock(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            workspace = directory / "checkout"
            with SETUP.setup_lock(directory, workspace):
                with self.assertRaisesRegex(ValueError, "already running"):
                    with SETUP.setup_lock(directory, workspace):
                        self.fail("A concurrent setup acquired the lock.")
                payload = json.loads((directory / ".setup.lock").read_text())
                self.assertEqual(payload["workspace"], str(workspace))

            self.assertEqual((directory / ".setup.lock").read_text(), "")

    def test_reuses_an_unlocked_lock_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            lock_path = directory / ".setup.lock"
            lock_path.write_text('{"pid": 2147483647, "workspace": "stale"}')

            with SETUP.setup_lock(directory, directory / "checkout"):
                payload = json.loads(lock_path.read_text())
                self.assertEqual(payload["workspace"], str(directory / "checkout"))

    def test_recovers_only_proven_journal_phases(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / ".setup.lock").touch()
            journal_path = directory / ".setup.pending"
            for phase in ("created", "completed"):
                SETUP.write_journal(directory, {
                    "version": 1, "phase": phase, "workspace": None,
                })
                self.assertEqual(SETUP.lock_status(directory), "recovered")
                self.assertFalse(journal_path.exists())

            for payload in (
                '{"version": 1, "phase": "active", "workspace": null}',
                '{"version": 2, "phase": "created", "workspace": null}',
                '{"version": 1',
            ):
                journal_path.write_text(payload)
                self.assertEqual(SETUP.lock_status(directory), "interrupted")
                self.assertTrue(journal_path.exists())
                with self.assertRaisesRegex(ValueError, "previous indexing setup"):
                    with SETUP.setup_lock(directory, None):
                        self.fail("An uncertain setup was allowed to proceed.")

    def test_failure_after_writes_started_requires_recovery(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            with self.assertRaisesRegex(RuntimeError, "simulated failure"):
                with SETUP.setup_lock(directory, None) as (_, journal):
                    journal["phase"] = "active"
                    SETUP.write_journal(directory, journal)
                    raise RuntimeError("simulated failure")
            self.assertEqual(SETUP.lock_status(directory), "interrupted")

    def test_inherited_lock_remains_held_after_launcher_exit(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            script = (
                "import importlib.util, pathlib, subprocess, sys, time\n"
                "spec = importlib.util.spec_from_file_location('setup', sys.argv[1])\n"
                "setup = importlib.util.module_from_spec(spec); spec.loader.exec_module(setup)\n"
                "directory = pathlib.Path(sys.argv[2])\n"
                "with setup.setup_lock(directory, None) as (fd, journal):\n"
                " journal['phase'] = 'active'; setup.write_journal(directory, journal)\n"
                " child = subprocess.Popen([sys.executable, '-c', "
                "'import time; time.sleep(2)'], pass_fds=(fd,), "
                "stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
                " print(child.pid, flush=True)\n"
                " time.sleep(30)\n"
            )
            launcher = subprocess.Popen(
                [sys.executable, "-c", script, str(ROOT / "setup.py"), str(directory)],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            try:
                child_pid = int(launcher.stdout.readline().strip())
                self.assertGreater(child_pid, 0)
                launcher.kill()
                launcher.wait(timeout=5)
                self.assertEqual(SETUP.lock_status(directory), "busy")
                deadline = time.monotonic() + 8
                while SETUP.lock_status(directory) == "busy" and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertEqual(SETUP.lock_status(directory), "interrupted")
            finally:
                if launcher.poll() is None:
                    launcher.kill()
                    launcher.wait(timeout=5)
                launcher.stdout.close()
                launcher.stderr.close()

    def test_configuration_only_setup_holds_the_shared_lock(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)

            def run_configure(*_args, **_kwargs):
                self.assertEqual(SETUP.lock_status(directory), "busy")
                journal = json.loads((directory / ".setup.pending").read_text())
                self.assertEqual(journal["phase"], "active")

            with (
                patch.object(sys, "argv", ["setup.py"]),
                patch.object(SETUP.engine, "state_dir", return_value=directory),
                patch.object(SETUP, "installed_python", return_value=Path("/python")),
                patch.object(SETUP.subprocess, "run", side_effect=run_configure),
            ):
                SETUP.main()
            self.assertEqual(SETUP.lock_status(directory), "idle")

    def test_detached_daemon_work_keeps_recovery_blocked(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            daemon = None
            try:
                with self.assertRaisesRegex(RuntimeError, "client disconnected"):
                    with SETUP.setup_lock(directory, directory / "checkout") as (_, journal):
                        journal["phase"] = "active"
                        SETUP.write_journal(directory, journal)
                        daemon = subprocess.Popen(
                            [sys.executable, "-c", "import time; time.sleep(2)"],
                            start_new_session=True,
                        )
                        raise RuntimeError("client disconnected")
                self.assertIsNone(daemon.poll())
                self.assertEqual(SETUP.lock_status(directory), "interrupted")
                daemon.wait(timeout=5)
                self.assertEqual(SETUP.lock_status(directory), "interrupted")
            finally:
                if daemon is not None and daemon.poll() is None:
                    daemon.kill()
                    daemon.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
