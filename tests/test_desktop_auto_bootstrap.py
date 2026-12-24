"""End-to-end tests verifying bidirectional idempotency and smooth tmux attach between:
1. Desktop no-TTY detached auto-bootstrap (`agentsec daemon start` + `agentsec start -d`) -> Terminal `agentsec`
2. Terminal `agentsec` first -> Desktop auto-bootstrap detection & idempotency
"""

import importlib.machinery
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
AGENTSEC_BIN = REPO_ROOT / "bin" / "agentsec"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _load_agentsec_module(home: Path):
    loader = importlib.machinery.SourceFileLoader("agentsec_boot_mod", str(AGENTSEC_BIN))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    with mock.patch.dict(os.environ, {"AGENTSEC_HOME": str(home)}):
        loader.exec_module(mod)
    mod.HOME = home
    return mod


@unittest.skipUnless(shutil.which("tmux"), "tmux is required for desktop auto-bootstrap integration tests")
class TestDesktopAutoBootstrapIntegration(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="agentsec-desktop-boot-test-"))
        self.home = self.root / "home"
        self.home.mkdir()
        self.cdir = self.root / "claude"
        self.cdir.mkdir()
        self.tmux_tmp = self.root / "tmux"
        self.tmux_tmp.mkdir()
        self.fake_bin = self.root / "fakebin"
        self.fake_bin.mkdir()

        # Lightweight stub for `claude` so the secretary pane stays alive cleanly without API calls
        fake_claude = self.fake_bin / "claude"
        fake_claude.write_text("#!/bin/sh\nsleep 60\n", encoding="utf-8")
        fake_claude.chmod(0o755)

        self.port = _free_port()
        self.tmux_session = f"agentsec-boot-{os.getpid()}-{self.port}"
        (self.home / "config.json").write_text(
            json.dumps(
                {
                    "secretary_agent": "claude",
                    "tmux_session": self.tmux_session,
                    "daemon_host": "127.0.0.1",
                    "daemon_port": self.port,
                    "claude_config_dir": str(self.cdir),
                    "dashboard": False,
                }
            ),
            encoding="utf-8",
        )

        # Clean env mimicking Electron's buildBootstrapEnv (no TMUX / TMUX_PANE / TERM)
        self.env = {
            "HOME": os.environ.get("HOME", str(self.root)),
            "USER": os.environ.get("USER", "dev"),
            "PATH": f"{self.fake_bin}:{os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin')}",
            "AGENTSEC_HOME": str(self.home),
            "TMUX_TMPDIR": str(self.tmux_tmp),
        }

    def tearDown(self) -> None:
        subprocess.run([str(AGENTSEC_BIN), "daemon", "stop"], env=self.env, capture_output=True, timeout=10)
        subprocess.run(["tmux", "kill-server"], env=self.env, capture_output=True, timeout=10)
        shutil.rmtree(self.root, ignore_errors=True)

    def _daemon_state(self) -> dict:
        token = (self.home / "daemon.token").read_text(encoding="utf-8").strip()
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/api/state",
            headers={"Authorization": f"Bearer {token}", "Origin": f"http://127.0.0.1:{self.port}"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=3.0) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _secretary_pane_info(self) -> str:
        res = subprocess.run(
            [
                "tmux",
                "list-panes",
                "-t",
                f"={self.tmux_session}:secretary",
                "-F",
                "#{pane_id}|#{@agentsec-role}|#{pane_dead}|#{pane_pid}",
            ],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        return res.stdout.strip()

    def test_desktop_detached_no_tty_then_terminal_smooth_attach(self) -> None:
        """Desktop launches daemon + secretary with no TTY -> terminal `agentsec` attaches smoothly
        to the exact same tmux pane/PID without respawning or creating a parallel session."""
        # 1. Desktop launches daemon detached with no TTY
        p_daemon = subprocess.run(
            [str(AGENTSEC_BIN), "daemon", "start"],
            env=self.env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            start_new_session=True,
            timeout=15,
        )
        self.assertEqual(p_daemon.returncode, 0, p_daemon.stdout + p_daemon.stderr)
        self.assertTrue((self.home / "daemon.token").is_file())

        st_before = self._daemon_state()
        sec_before = next(s for s in st_before["sessions"] if s["name"] == "secretary")
        self.assertFalse(sec_before.get("has_pty"))

        # 2. Desktop launches secretary detached with no TTY
        p_sec = subprocess.run(
            [str(AGENTSEC_BIN), "start", "-d"],
            env=self.env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            start_new_session=True,
            timeout=15,
        )
        self.assertEqual(p_sec.returncode, 0, p_sec.stdout + p_sec.stderr)

        # Wait briefly for daemon to observe secretary pane and agentsec run to claim run.pid
        deadline = time.monotonic() + 5.0
        sec_ready = False
        while time.monotonic() < deadline:
            st = self._daemon_state()
            sec = next(s for s in st["sessions"] if s["name"] == "secretary")
            if sec.get("has_pty") and (self.home / "run.pid").is_file():
                sec_ready = True
                break
            time.sleep(0.15)
        self.assertTrue(sec_ready, "daemon did not observe desktop-launched secretary session")

        pane_before = self._secretary_pane_info()
        self.assertIn("|secretary|0|", pane_before)

        # 3. User opens a terminal and runs `agentsec` (cmd_start with detach=False)
        cs = _load_agentsec_module(self.home)
        exec_calls = []
        with mock.patch.dict(os.environ, self.env, clear=True), mock.patch.object(
            cs.os, "execvp", side_effect=lambda prog, argv: exec_calls.append((prog, argv))
        ):
            args = SimpleNamespace(
                new=False,
                restart=False,
                detach=False,
                claude_extra=[],
                secretary_agent=None,
                host=None,
            )
            cs.cmd_start(args)

        self.assertEqual(
            exec_calls,
            [("tmux", ["tmux", "attach-session", "-t", f"={self.tmux_session}"])],
        )
        # Exact same tmux pane ID & process PID (no respawn, no duplicate session)
        pane_after = self._secretary_pane_info()
        self.assertEqual(pane_after, pane_before)

        sessions = subprocess.run(
            ["tmux", "list-sessions", "-F", "#{session_name}"],
            env=self.env,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()
        self.assertEqual(sessions, [self.tmux_session])

    def test_terminal_first_then_desktop_bootstrap_is_strictly_idempotent(self) -> None:
        """Terminal starts secretary first -> Desktop starts daemon, detects secretary already
        running via /api/state has_pty=True, and even repeated `start -d` leaves pane untouched."""
        # 1. Terminal starts secretary first
        p_term = subprocess.run(
            [str(AGENTSEC_BIN), "start", "-d"],
            env=self.env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(p_term.returncode, 0, p_term.stdout + p_term.stderr)

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and not (self.home / "run.pid").is_file():
            time.sleep(0.1)
        pane_initial = self._secretary_pane_info()
        self.assertIn("|secretary|0|", pane_initial)

        # 2. Desktop starts daemon (since daemon was not running yet)
        p_daemon = subprocess.run(
            [str(AGENTSEC_BIN), "daemon", "start"],
            env=self.env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            start_new_session=True,
            timeout=15,
        )
        self.assertEqual(p_daemon.returncode, 0, p_daemon.stdout + p_daemon.stderr)

        # 3. Daemon immediately reports secretary has_pty=True -> Desktop skips `start -d`
        st = self._daemon_state()
        sec = next(s for s in st["sessions"] if s["name"] == "secretary")
        self.assertTrue(sec.get("has_pty"))

        # 4. Even if `start -d` is called again, it is strictly idempotent (same pane & PID)
        p_again = subprocess.run(
            [str(AGENTSEC_BIN), "start", "-d"],
            env=self.env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            start_new_session=True,
            timeout=15,
        )
        self.assertEqual(p_again.returncode, 0, p_again.stdout + p_again.stderr)
        self.assertEqual(self._secretary_pane_info(), pane_initial)


if __name__ == "__main__":
    unittest.main()
