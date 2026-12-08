import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import types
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

    def test_manual_recovery_requires_matching_journal_and_exclusive_lock(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            workspace = directory / "checkout"
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                with SETUP.setup_lock(directory, workspace) as (_, journal):
                    journal["phase"] = "active"
                    SETUP.write_journal(directory, journal)
                    raise RuntimeError("interrupted")
            first = SETUP.manual_recovery(directory)
            with self.assertRaisesRegex(ValueError, "changed"):
                SETUP.manual_recovery(directory, "wrong-token")
            self.assertTrue((directory / ".setup.pending").exists())
            SETUP.manual_recovery(directory, first["token"])

            with SETUP.setup_lock(directory, workspace) as (_, journal):
                journal["phase"] = "active"
                SETUP.write_journal(directory, journal)
                with self.assertRaisesRegex(ValueError, "running"):
                    SETUP.manual_recovery(directory, first["token"])
                with self.assertRaisesRegex(ValueError, "running"):
                    SETUP.manual_recovery(directory)

            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                with SETUP.setup_lock(directory, workspace) as (_, journal):
                    journal["phase"] = "active"
                    SETUP.write_journal(directory, journal)
                    raise RuntimeError("interrupted")
            second = SETUP.manual_recovery(directory)
            self.assertNotEqual(first["token"], second["token"])
            with self.assertRaisesRegex(ValueError, "changed"):
                SETUP.manual_recovery(directory, first["token"])
            self.assertEqual(SETUP.lock_status(directory), "interrupted")
            SETUP.manual_recovery(directory, second["token"])
            self.assertEqual(SETUP.lock_status(directory), "idle")

    def test_manual_recovery_accepts_legacy_and_malformed_journals(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            journal_path = directory / ".setup.pending"
            for content in (
                b'{"version": 1, "phase": "active", "workspace": null}',
                b'{"version": 1',
            ):
                journal_path.write_bytes(content)
                inspected = SETUP.manual_recovery(directory)
                self.assertEqual(inspected["path"], str(journal_path))
                SETUP.manual_recovery(directory, inspected["token"])
                self.assertFalse(journal_path.exists())
            with self.assertRaisesRegex(ValueError, "no interrupted"):
                SETUP.manual_recovery(directory)

    def test_manual_recovery_cli_inspects_then_clears_the_same_record(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            journal_path = directory / ".setup.pending"
            journal_path.write_text('{"version": 1, "phase": "active", "workspace": null}')
            env = {**os.environ, "COPILOT_INDEXING_HOME": str(directory)}
            command = [sys.executable, "-I", str(ROOT / "setup.py")]
            inspected = subprocess.run(
                [*command, "--recovery-status"], env=env, check=True,
                capture_output=True, text=True,
            )
            token = json.loads(inspected.stdout)["token"]
            rejected = subprocess.run(
                [*command, "--recover", ""], env=env, capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(rejected.returncode, 0)
            self.assertTrue(journal_path.exists())
            subprocess.run([*command, "--recover", token], env=env, check=True,
                           capture_output=True, text=True)
            self.assertFalse(journal_path.exists())

    def test_lock_status_cli_recovers_safe_journals_without_recorded_interpreter(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / ".setup.lock").touch()
            journal_path = directory / ".setup.pending"
            env = {**os.environ, "COPILOT_INDEXING_HOME": str(directory)}
            command = [sys.executable, "-I", str(ROOT / "setup.py"), "--lock-status"]
            for phase in ("created", "completed", "active"):
                SETUP.write_journal(directory, {
                    "version": 1, "phase": phase, "workspace": None,
                })
                result = subprocess.run(command, env=env, check=True, capture_output=True, text=True)
                self.assertEqual(result.stdout.strip(), "interrupted" if phase == "active" else "recovered")
                self.assertEqual(journal_path.exists(), phase == "active")

            SETUP.remove_journal(directory)
            with SETUP.setup_lock(directory, None):
                result = subprocess.run(command, env=env, check=True, capture_output=True, text=True)
                self.assertEqual(result.stdout.strip(), "busy")
                self.assertTrue(journal_path.exists())

    def test_invalid_existing_settings_are_rejected_before_shared_writes(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            directory = base / "state"
            workspace = base / "checkout"
            (workspace / ".git").mkdir(parents=True)
            project = workspace / ".cocoindex_code"
            project.mkdir()
            (project / "settings.yml").write_text("chunkers: [unsafe]\n")
            yaml = types.SimpleNamespace(safe_load=lambda _data: {"chunkers": ["unsafe"]},
                                         YAMLError=ValueError)

            def run_preflight(command, **_kwargs):
                self.assertIn("--check-project", command)
                with patch.dict(sys.modules, {"yaml": yaml}):
                    SETUP.engine.check_project_settings(workspace)

            with (
                patch.object(sys, "argv", ["setup.py", "--workspace", str(workspace)]),
                patch.object(SETUP.engine, "state_dir", return_value=directory),
                patch.object(SETUP.subprocess, "run", side_effect=run_preflight),
                self.assertRaisesRegex(ValueError, "repository-defined"),
            ):
                SETUP.main()
            self.assertFalse(directory.exists())

    def test_preflight_uses_recorded_python_or_reports_missing_yaml(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            directory = base / "state"
            workspace = base / "checkout"
            project = workspace / ".cocoindex_code"
            project.mkdir(parents=True)
            (project / "settings.yml").write_text("{}\n")
            python = directory / "bin" / "python"
            python.parent.mkdir(parents=True)
            python.touch()
            (directory / "config.json").write_text(json.dumps({"python": str(python)}))
            with (
                patch.object(SETUP.subprocess, "run") as run,
                patch.dict(os.environ, {"PATH": "relative:/usr/bin", "PYTHONPATH": "unsafe"}),
            ):
                SETUP.preflight_project(directory, workspace, None)
            self.assertEqual(run.call_args.args[0][0], python)
            self.assertIn("--check-project", run.call_args.args[0])
            self.assertEqual(run.call_args.kwargs["env"]["PATH"], "/usr/bin")
            self.assertNotIn("PYTHONPATH", run.call_args.kwargs["env"])

            with (
                patch.object(sys, "argv", ["setup.py", "--check-project", str(workspace)]),
                patch.dict(sys.modules, {"yaml": None}),
                self.assertRaisesRegex(ValueError, "configuration-only"),
            ):
                SETUP.main()

    def test_ready_check_rejects_unusable_database_mapping(self):
        with (
            patch.object(sys, "argv", ["setup.py", "--check-ready", "/checkout"]),
            patch.object(SETUP.engine, "state_dir", return_value=Path("/state,invalid")),
            self.assertRaisesRegex(ValueError, "commas or equals"),
        ):
            SETUP.main()

    def test_workspace_setup_rejects_unusable_database_mapping_before_writes(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            directory = base / "state=invalid"
            workspace = base / "checkout"
            (workspace / ".git").mkdir(parents=True)
            with (
                patch.object(sys, "argv", ["setup.py", "--workspace", str(workspace)]),
                patch.object(SETUP.engine, "state_dir", return_value=directory),
                self.assertRaisesRegex(ValueError, "commas or equals"),
            ):
                SETUP.main()
            self.assertFalse(directory.exists())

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
