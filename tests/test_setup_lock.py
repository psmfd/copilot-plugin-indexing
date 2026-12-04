import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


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


if __name__ == "__main__":
    unittest.main()
