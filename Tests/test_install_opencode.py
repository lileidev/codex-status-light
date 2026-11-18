import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INSTALLER = ROOT / "scripts" / "install_opencode.py"


class InstallOpenCodeTests(unittest.TestCase):
    def test_installer_keeps_codex_state_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            state = home / ".codex" / "status-light"
            state.mkdir(parents=True)
            log = state / "hook.log"
            log.write_text("keep\n", encoding="utf-8")

            env = dict(os.environ)
            env["HOME"] = str(home)
            result = subprocess.run(
                [sys.executable, str(INSTALLER)],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            # The installer reports a missing shared CLI under a temp HOME, but
            # it must never delete the live Codex hook state directory.
            self.assertTrue(state.is_dir(), result.stdout + result.stderr)
            self.assertTrue(log.exists(), result.stdout + result.stderr)
            self.assertIn("Legacy Codex", result.stdout)


if __name__ == "__main__":
    unittest.main()
