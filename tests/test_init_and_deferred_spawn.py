"""Unit tests for:
1. `agentsec init` (alias `setup`) & `agentsec doctor`:
   - creates `<state_home>/work` & `config.json`
   - interactive mode guides one-time parent workspace trust via official CLI UI
   - non-interactive / non-TTY / `--json` / `--skip-trust` modes never block
   - never mutates third-party CLI trust files (e.g. `~/.gemini/trustedFolders.json`, `~/.claude.json`)
   - `agentsec doctor` checks `<state_home>/work` existence/writability and onboarding status (read-only)
2. `agentsec spawn` deferred exposure:
   - default wait mode hides worker from `registry.json` while startup / workspace-trust dialog runs
   - early worker hooks (`SessionStart`, `PreInvocation`, `report`, `watch`) still work during staging
     and merge atomically into `registry.json` upon readiness
   - startup failure / crash / interrupt rolls back cleanly (kills orphan window, cleans remote bridge
     & staging files, leaves zero dirty `registry.json` records)
   - per-worker concurrent spawn lock prevents same-name spawn races (in-process and cross-process flock)
"""
import contextlib
import fcntl
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from core.host import RemoteSessionHost, SessionHandle
from test_external_sessions import load


class InitAndDoctorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "agentsec-home"
        self.cs = load(self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def _run_main(self, *argv):
        saved_argv = sys.argv
        sys.argv = ["agentsec", *argv]
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                self.cs.main()
        finally:
            sys.argv = saved_argv
        return out.getvalue()

    def test_init_non_interactive_creates_work_dir_and_never_touches_third_party_trust_files(self):
        # Create fake third-party trust files under a fake user home to verify strict compliance.
        fake_user_home = self.root / "fake-home"
        gemini_trust = fake_user_home / ".gemini" / "trustedFolders.json"
        gemini_trust.parent.mkdir(parents=True)
        gemini_orig = json.dumps({"/unrelated": "TRUST_FOLDER"}) + "\n"
        gemini_trust.write_text(gemini_orig, encoding="utf-8")
        claude_cfg = fake_user_home / ".claude.json"
        claude_orig = json.dumps({"projects": {}}) + "\n"
        claude_cfg.write_text(claude_orig, encoding="utf-8")

        launched = []
        prompted = []
        self.cs._is_interactive_tty = lambda: True  # even on a TTY, --non-interactive must not prompt
        self.cs._prompt_yes_no = lambda *a, **k: prompted.append(a) or True
        self.cs._run_interactive_cli_trust = lambda *a, **k: launched.append(a) or 0
        self.cs._detect_workspace_trust_clis = lambda only=None: [
            {"name": "agy", "label": "Antigravity CLI (agy)", "installed": True, "path": "/usr/bin/agy"},
            {"name": "claude", "label": "Claude Code (claude)", "installed": True, "path": "/usr/bin/claude"},
        ]

        with mock.patch.dict(os.environ, {"HOME": str(fake_user_home)}):
            out = self._run_main("init", "--non-interactive")

        work_dir = (self.home / "work").resolve()
        self.assertTrue(work_dir.is_dir())
        self.assertTrue((self.home / "config.json").is_file())
        self.assertTrue((self.home / "init-state.json").is_file())
        self.assertEqual(launched, [])
        self.assertEqual(prompted, [])
        self.assertIn(f"cd {work_dir} && agy", out)
        self.assertIn(f"cd {work_dir} && claude", out)
        # Third-party CLI trust files must be 100% untouched.
        self.assertEqual(gemini_trust.read_text(encoding="utf-8"), gemini_orig)
        self.assertEqual(claude_cfg.read_text(encoding="utf-8"), claude_orig)

    def test_init_non_tty_and_setup_alias_and_json_never_block(self):
        self.cs._is_interactive_tty = lambda: False
        self.cs._prompt_yes_no = lambda *a, **k: self.fail("must not prompt when non-TTY")
        self.cs._run_interactive_cli_trust = lambda *a, **k: self.fail("must not launch CLI when non-TTY")
        self.cs._detect_workspace_trust_clis = lambda only=None: [
            {"name": "agy", "label": "Antigravity CLI (agy)", "installed": True, "path": "/usr/bin/agy"},
            {"name": "claude", "label": "Claude Code (claude)", "installed": False, "path": ""},
        ]

        raw = self._run_main("setup", "--json")
        data = json.loads(raw)
        work_dir = str((self.home / "work").resolve())
        self.assertTrue(data["ok"])
        self.assertEqual(data["work_dir"], work_dir)
        self.assertTrue(data["work_dir_created"])
        self.assertFalse(data["interactive"])
        self.assertEqual(data["installed_clis"], ["agy"])
        self.assertEqual(data["launched_clis"], [])
        self.assertIn("agy", data["manual_commands"])
        self.assertIn(work_dir, data["manual_commands"]["agy"])

    def test_init_interactive_launches_official_cli_in_work_dir_and_records_confirmation(self):
        self.home.mkdir(parents=True, exist_ok=True)
        (self.home / "config.json").write_text(json.dumps({"language": "en"}))
        self.cs.lang.cache_clear()
        self.cs._is_interactive_tty = lambda: True
        self.cs._detect_workspace_trust_clis = lambda only=None: [
            {"name": "agy", "label": "Antigravity CLI (agy)", "installed": True, "path": "/usr/local/bin/agy"},
            {"name": "claude", "label": "Claude Code (claude)", "installed": True, "path": "/usr/local/bin/claude"},
        ]

        # Prompt sequence:
        # 1) launch agy? -> True
        # 2) completed agy trust? -> True
        # 3) launch claude? -> False
        answers = iter([True, True, False])
        prompts_seen = []
        launched = []

        def fake_prompt(msg, *, default=True):
            prompts_seen.append((msg, default))
            return next(answers)

        def fake_launch(cli_name, cli_path, work_dir):
            launched.append((cli_name, cli_path, Path(work_dir)))
            return 0

        self.cs._prompt_yes_no = fake_prompt
        self.cs._run_interactive_cli_trust = fake_launch

        out = self._run_main("init")
        work_dir = (self.home / "work").resolve()
        self.assertEqual(launched, [("agy", "/usr/local/bin/agy", work_dir)])
        self.assertEqual(len(prompts_seen), 3)
        self.assertIn("Skipped claude", out)

        init_state = json.loads((self.home / "init-state.json").read_text(encoding="utf-8"))
        self.assertEqual(init_state["work_dir"], str(work_dir))
        self.assertIn("agy", init_state["trusted_clis"])
        self.assertEqual(init_state["trusted_clis"]["agy"]["work_dir"], str(work_dir))
        self.assertNotIn("claude", init_state["trusted_clis"])

        # Second interactive run: agy defaults to False (already recorded), claude defaults to True
        answers2 = iter([False, False])
        defaults2 = []
        self.cs._prompt_yes_no = lambda msg, *, default=True: defaults2.append(default) or next(answers2)
        launched.clear()
        self._run_main("init")
        self.assertEqual(defaults2, [False, True])
        self.assertEqual(launched, [])

    def test_init_skip_trust_creates_dirs_without_prompting(self):
        self.cs._is_interactive_tty = lambda: True
        self.cs._prompt_yes_no = lambda *a, **k: self.fail("must not prompt with --skip-trust")
        self.cs._run_interactive_cli_trust = lambda *a, **k: self.fail("must not launch CLI with --skip-trust")
        self.cs._detect_workspace_trust_clis = lambda only=None: [
            {"name": "agy", "label": "Antigravity CLI (agy)", "installed": True, "path": "/usr/bin/agy"},
        ]

        out = self._run_main("init", "--skip-trust")
        self.assertTrue((self.home / "work").is_dir())
        self.assertIn("--skip-trust", out)

    def test_doctor_read_only_reports_missing_ready_and_error_work_dir(self):
        self.cs._detect_workspace_trust_clis = lambda only=None: [
            {"name": "agy", "label": "Antigravity CLI (agy)", "installed": True, "path": "/usr/bin/agy"},
            {"name": "claude", "label": "Claude Code (claude)", "installed": False, "path": ""},
        ]

        # 1) Before init: strictly read-only, reports missing work_dir and ready=False
        raw_before = self._run_main("doctor", "--json")
        rep_before = json.loads(raw_before)
        self.assertTrue(rep_before["ok"])
        self.assertFalse(rep_before["ready"])
        self.assertEqual(rep_before["work_dir"]["status"], "missing")
        self.assertFalse(rep_before["workspace_trust"]["clis"]["agy"]["trusted_via_init"])
        self.assertFalse(self.home.exists(), "doctor must be strictly read-only and never create HOME")

        # 2) After init + confirmed agy trust: doctor reports ready=True and trusted_via_init=True
        self.cs._is_interactive_tty = lambda: True
        self.cs._prompt_yes_no = lambda msg, *, default=True: True
        self.cs._run_interactive_cli_trust = lambda cli_name, cli_path, work_dir: 0
        self._run_main("init")

        raw_after = self._run_main("doctor", "--json")
        rep_after = json.loads(raw_after)
        self.assertTrue(rep_after["ok"])
        self.assertTrue(rep_after["ready"])
        self.assertEqual(rep_after["work_dir"]["status"], "ok")
        self.assertTrue(rep_after["work_dir"]["writable"])
        self.assertTrue(rep_after["workspace_trust"]["clis"]["agy"]["trusted_via_init"])

        # 3) Hard error: work path occupied by a regular file -> exit 1 & ok=False
        (self.home / "work").rmdir()
        (self.home / "work").write_text("not a dir", encoding="utf-8")
        out_err = io.StringIO()
        saved_argv = sys.argv
        sys.argv = ["agentsec", "doctor", "--json"]
        try:
            with contextlib.redirect_stdout(out_err), self.assertRaises(SystemExit) as ctx:
                self.cs.main()
        finally:
            sys.argv = saved_argv
        self.assertEqual(ctx.exception.code, 1)
        rep_err = json.loads(out_err.getvalue())
        self.assertFalse(rep_err["ok"])
        self.assertFalse(rep_err["ready"])
        self.assertEqual(rep_err["work_dir"]["status"], "error")


class DeferredSpawnExposureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "state"
        self.home.mkdir()
        (self.home / "config.json").write_text(json.dumps({"language": "en", "secretary_agent": "agy"}))
        (self.home / "registry.json").write_text(json.dumps({"focus": None, "workers": {}}))
        self.cs = load(self.home)
        for obj in [*self.cs.AGENTS.values(), *self.cs.TTADK_RUNTIMES.values()]:
            obj.require = obj.room = lambda *a, **k: None
            obj.preflight = lambda *a, **k: None
            obj.install = lambda *a, **k: None
            obj.available = lambda *a, **k: (True, "test")
        self.cs.arrange_worker_sidebar = lambda *a, **k: None
        self.cs.open_remote_view_tab = lambda *a, **k: None
        self.cs.secretary_alive = lambda: False

    def tearDown(self):
        self.tmp.cleanup()

    def _spawn_args(self, name, *, dir=None, host=None, agent="agy", model="gemini-4-neon-high",
                    no_wait=False, discuss=False, budget=None, task="do the thing"):
        return SimpleNamespace(
            name=name, dir=dir, host=host, model=model, discuss=discuss, agent=agent,
            for_worker=None, budget=budget, effort=None, profile=None, task=task, no_wait=no_wait,
        )

    def test_spawn_hides_worker_from_registry_during_trust_dialog_until_ready(self):
        expected_dir = self.home / "work" / "defer-w"
        trust_screen = (
            "Accessing workspace:\n"
            f"{expected_dir}\n"
            "Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        ready_screen = "Antigravity CLI\n> \n? for shortcuts"
        screens = [trust_screen, ready_screen]
        observed_in_registry_during_trust = []
        sent = []

        def fake_pane_text(target, suggestion="drop"):
            scr = screens.pop(0) if screens else ready_screen
            if "Accessing workspace" in scr:
                reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
                observed_in_registry_during_trust.append("defer-w" in reg["workers"])
            return scr

        home = self.home

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@61", name=name, backend="tmux")

            def send_key(self, target, key):
                reg = json.loads((home / "registry.json").read_text(encoding="utf-8"))
                observed_in_registry_during_trust.append("defer-w" in reg["workers"])
                sent.append((target, key))

            def kill(self, handle):
                pass

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.resolve_worker_pane = lambda t: "%61" if t == "@61" else t
        self.cs.pane_text = fake_pane_text
        self.cs.alive_windows = lambda: {"@61"}

        out = io.StringIO()
        with mock.patch.object(self.cs.time, "sleep", lambda _: None), contextlib.redirect_stdout(out):
            self.cs.cmd_spawn(self._spawn_args("defer-w"))

        # At NO point during the trust dialog capture or Enter auto-answer was the worker exposed in registry.json.
        self.assertTrue(observed_in_registry_during_trust)
        self.assertEqual(observed_in_registry_during_trust, [False, False])
        self.assertEqual(sent, [("%61", "Enter")])
        self.assertIn("spawned defer-w", out.getvalue())

        # Once ready, the worker IS atomically published in registry.json and spawning.json is cleaned up.
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertIn("defer-w", reg["workers"])
        self.assertEqual(reg["workers"]["defer-w"]["window"], "@61")
        self.assertEqual(reg["focus"], "defer-w")
        self.assertFalse((self.home / "workers" / "defer-w" / "spawning.json").exists())

    def test_early_hooks_report_and_watch_work_during_staging_and_merge_atomically(self):
        project = self.root / "proj"
        project.mkdir()
        hook_outputs = []
        watch_seen = []
        report_seen = []

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@62", name=name, backend="tmux")

            def kill(self, handle):
                pass

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.resolve_worker_pane = lambda t: "%62" if t == "@62" else t
        self.cs.alive_windows = lambda: {"@62"}

        poll_n = [0]

        def fake_pane_text(target, suggestion="drop"):
            poll_n[0] += 1
            if poll_n[0] == 1:
                # Worker is NOT in registry.json yet
                reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
                self.assertNotIn("early-w", reg["workers"])
                self.assertTrue((self.home / "workers" / "early-w" / "spawning.json").is_file())

                # 1) SessionStart hook fires while still staged: injects prompt.md and stores session ID
                with mock.patch.dict(os.environ, {"AGENTSEC_WORKER": "early-w"}), \
                        mock.patch.object(self.cs, "hook_input", lambda: {"conversationId": "conv-early-1"}):
                    buf = io.StringIO()
                    with contextlib.redirect_stdout(buf):
                        self.cs.hook_agent_start("agy")
                    hook_outputs.append(buf.getvalue())

                # 2) watch_owner() recognizes the staged agy worker (does not mistake it for secretary)
                with mock.patch.dict(os.environ, {"AGENTSEC_WORKER": "early-w"}):
                    watch_seen.append(self.cs.watch_owner())

                # 3) Early PROGRESS report succeeds while still staged (with matching conversation ID)
                saved_stdin = sys.stdin
                sys.stdin = io.StringIO("TYPE: PROGRESS\nDID: started early\nNEXT: keep going\n")
                try:
                    rbuf = io.StringIO()
                    with mock.patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": "conv-early-1"}), \
                            contextlib.redirect_stdout(rbuf):
                        self.cs.cmd_report(SimpleNamespace(name="early-w"))
                    report_seen.append(rbuf.getvalue())
                finally:
                    sys.stdin = saved_stdin

                # Still NOT exposed in registry.json during staging!
                reg_still = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
                self.assertNotIn("early-w", reg_still["workers"])
            return "loading..."

        self.cs.pane_text = fake_pane_text

        out = io.StringIO()
        with mock.patch.object(self.cs.time, "sleep", lambda _: None), contextlib.redirect_stdout(out):
            self.cs.cmd_spawn(self._spawn_args("early-w", dir=str(project)))

        # SessionStart injected worker rules
        self.assertEqual(len(hook_outputs), 1)
        self.assertIn("early-w", hook_outputs[0])
        # watch_owner recognized worker
        self.assertEqual(watch_seen, [("early-w", None)])
        # Early report was accepted
        self.assertEqual(len(report_seen), 1)
        self.assertIn("recorded:", report_seen[0])
        # stuck_on_dialog exited early on poll 1 once session/status updated
        self.assertEqual(poll_n[0], 1)

        # Final committed registry.json merged session + PROGRESS cleanly without internal keys
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        w = reg["workers"]["early-w"]
        self.assertEqual(w["session"], "conv-early-1")
        self.assertEqual(w["status"], "PROGRESS")
        self.assertEqual(w["last_summary"], "started early")
        for internal_k in ("_spawn_pid", "_spawn_proc_start", "_staged_at"):
            self.assertNotIn(internal_k, w)
        self.assertFalse((self.home / "workers" / "early-w" / "spawning.json").exists())

    def test_spawn_startup_crash_and_interrupt_roll_back_cleanly(self):
        project = self.root / "proj"
        project.mkdir()
        killed = []

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@63", name=name, backend="tmux")

            def kill(self, handle):
                killed.append(handle)

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.resolve_worker_pane = lambda t: "%63"
        self.cs.pane_text = lambda t, suggestion="drop": ""
        self.cs.alive_windows = lambda: set()  # exited immediately

        # Case A: worker exits immediately during startup -> SystemExit, zero registry entry, no spawning.json
        with mock.patch.object(self.cs.time, "sleep", lambda _: None), self.assertRaises(SystemExit) as ctx:
            self.cs.cmd_spawn(self._spawn_args("dead-w", dir=str(project)))
        self.assertIn("exited right away", str(ctx.exception))
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertNotIn("dead-w", reg["workers"])
        self.assertFalse((self.home / "workers" / "dead-w" / "spawning.json").exists())
        self.assertEqual(killed, ["@63"])

        # Case B: KeyboardInterrupt while waiting -> kills live window, clears budget marker & staging, zero registry
        killed.clear()

        def boom(*a, **kw):
            raise KeyboardInterrupt("user cancelled")

        self.cs.stuck_on_dialog = boom
        with self.assertRaises(KeyboardInterrupt):
            self.cs.cmd_spawn(self._spawn_args("int-w", dir=str(project), agent="claude", model="claude-sonnet-5-5", budget=5.0))
        self.assertEqual(killed, ["@63"])
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertNotIn("int-w", reg["workers"])
        self.assertFalse((self.home / "workers" / "int-w" / "spawning.json").exists())
        self.assertFalse((self.home / "workers" / "int-w" / "budget_usd").exists())

    def test_spawn_remote_startup_failure_rolls_back_window_bridge_and_files(self):
        rolled = []

        class RemoteCrashHost(RemoteSessionHost):
            def remote_home(self):
                return "/home/ubuntu"

            def remote_dir_exists(self, path):
                return True

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@81", name=name, backend="ssh-tmux")

            def kill(self, handle):
                rolled.append(("kill", handle))

        fake_host = RemoteCrashHost("ubuntu@51.161.160.169", control_dir=self.home / "ssh")
        self.cs.host_for = lambda w, cfg=None: fake_host if (isinstance(w, dict) and w.get("host")) else self.cs.session_host(cfg)
        self.cs.deploy_remote_worker_files = lambda h, name, initial, tok, **kw: {
            "agentsec_bin": "/home/ubuntu/.agentsec-remote/bin/agentsec",
            "statusline_bin": "/home/ubuntu/.agentsec-remote/bin/agentsec-agy-statusline",
            "bridge_sock": f"/home/ubuntu/.agentsec-remote/{name}/bridge.sock",
            "initial_md": f"/home/ubuntu/.agentsec-remote/{name}/initial.md",
            "agy_settings": f"/home/ubuntu/.agentsec-remote/{name}/agy-settings.json",
        }
        self.cs.start_remote_bridge = lambda home, bin_p, h, name, rsock, tok: self.home / "remote-bridge" / f"{name}.sock"
        self.cs.stop_remote_bridge = lambda home, name: rolled.append(("stop_bridge", name))
        self.cs.cleanup_remote_worker_files = lambda h, name: rolled.append(("cleanup_remote", name))

        def fail_wait(*a, **kw):
            sys.exit("worker rem-crash: @81 exited right away")

        self.cs.stuck_on_dialog = fail_wait

        with self.assertRaises(SystemExit) as ctx:
            self.cs.cmd_spawn(self._spawn_args("rem-crash", dir="/srv/app", host="ubuntu@51.161.160.169"))
        self.assertIn("exited right away", str(ctx.exception))
        self.assertEqual(rolled, [("kill", "@81"), ("stop_bridge", "rem-crash"), ("cleanup_remote", "rem-crash")])
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertNotIn("rem-crash", reg["workers"])
        self.assertFalse((self.home / "workers" / "rem-crash" / "spawning.json").exists())

    def test_spawn_concurrent_same_name_rejected_in_process_and_via_flock(self):
        project = self.root / "proj"
        project.mkdir()
        entered = threading.Event()
        release = threading.Event()
        spawned_count = [0]

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                spawned_count[0] += 1
                return SessionHandle(id=f"@7{spawned_count[0]}", name=name, backend="tmux")

            def kill(self, handle):
                pass

        self.cs.session_host = lambda cfg=None: FakeHost()

        def blocking_wait(name, win, agent, wait=8, host=None):
            entered.set()
            release.wait(timeout=5.0)
            return False

        self.cs.stuck_on_dialog = blocking_wait

        t1_err = []

        def run_t1():
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    self.cs.cmd_spawn(self._spawn_args("race-w", dir=str(project)))
            except BaseException as exc:
                t1_err.append(exc)

        t1 = threading.Thread(target=run_t1)
        t1.start()
        self.assertTrue(entered.wait(timeout=5.0))

        # Concurrent in-process spawn with same name must fail fast without spawning a second window
        with self.assertRaises(SystemExit) as ctx:
            self.cs.cmd_spawn(self._spawn_args("race-w", dir=str(project)))
        self.assertIn("already starting", str(ctx.exception))
        self.assertEqual(spawned_count[0], 1)

        release.set()
        t1.join(timeout=5.0)
        self.assertEqual(t1_err, [])
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertIn("race-w", reg["workers"])

        # Cross-process flock conflict simulation: holding LOCK_EX on spawn-locks/flock-w.lock rejects spawn
        locks_dir = self.home / "spawn-locks"
        locks_dir.mkdir(parents=True, exist_ok=True)
        with open(locks_dir / "flock-w.lock", "a+", encoding="utf-8") as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                with self.assertRaises(SystemExit) as ctx2:
                    self.cs.cmd_spawn(self._spawn_args("flock-w", dir=str(project)))
                self.assertIn("already starting", str(ctx2.exception))
            finally:
                fcntl.flock(held.fileno(), fcntl.LOCK_UN)

    def test_spawn_real_unhandled_dialog_commits_so_user_can_answer(self):
        project = self.root / "proj"
        project.mkdir()
        no_selected = (
            "Accessing workspace:\n"
            f"{project}\n"
            "Do you trust the contents of this project?\n"
            "  Yes, I trust this folder\n"
            "> No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@64", name=name, backend="tmux")

            def kill(self, handle):
                pass

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.resolve_worker_pane = lambda t: "%64"
        self.cs.pane_text = lambda t, suggestion="drop": no_selected
        self.cs.alive_windows = lambda: {"@64"}

        out = io.StringIO()
        with mock.patch.object(self.cs.time, "sleep", lambda _: None), contextlib.redirect_stdout(out):
            self.cs.cmd_spawn(self._spawn_args("real-dlg", dir=str(project)))

        self.assertIn("STUCK ON A DIALOG", out.getvalue())
        self.assertNotIn("spawned real-dlg", out.getvalue())
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertIn("real-dlg", reg["workers"])
        self.assertEqual(reg["workers"]["real-dlg"]["window"], "@64")
        self.assertFalse((self.home / "workers" / "real-dlg" / "spawning.json").exists())

    def test_spawn_no_wait_publishes_immediately_without_staging_file(self):
        project = self.root / "proj"
        project.mkdir()

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@65", name=name, backend="tmux")

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.stuck_on_dialog = lambda *a, **k: self.fail("stuck_on_dialog must not run with --no-wait")

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.cs.cmd_spawn(self._spawn_args("nowait-w", dir=str(project), no_wait=True))

        self.assertIn("spawned nowait-w", out.getvalue())
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertIn("nowait-w", reg["workers"])
        self.assertFalse((self.home / "workers" / "nowait-w" / "spawning.json").exists())

    def test_daemon_never_sees_transient_trust_dialog_during_deferred_spawn(self):
        from core.daemon import AgentSecDaemon

        expected_dir = self.home / "work" / "daemon-clean"
        trust_screen = (
            "Accessing workspace:\n"
            f"{expected_dir}\n"
            "Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        ready_screen = "Antigravity CLI\n> \n? for shortcuts"
        current_screen = [trust_screen]
        broadcasts = []

        daemon = AgentSecDaemon(home=self.home, host="127.0.0.1", port=0, enable_event_poller=False)
        daemon._capture_session_screen = lambda sname: current_screen[0] if sname == "daemon-clean" else ""
        orig_broadcast = daemon.broadcast_event
        daemon.broadcast_event = lambda ev_type, payload, session=None: (
            broadcasts.append((ev_type, session, payload)) or orig_broadcast(ev_type, payload, session=session)
        )
        poll_sigs = {}

        def fake_pane_text(target, suggestion="drop"):
            scr = current_screen[0]
            # Simulate daemon polling right in the middle of the transient workspace trust modal!
            daemon._poll_once(poll_sigs)
            session_names = [s["name"] for s in daemon.list_sessions()]
            if "Accessing workspace" in scr:
                self.assertNotIn("daemon-clean", session_names)
            return scr

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@66", name=name, backend="tmux")

            def send_key(self, target, key):
                # Trust dialog answered -> transitions to ready screen
                current_screen[0] = ready_screen

            def kill(self, handle):
                pass

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.resolve_worker_pane = lambda t: "%66"
        self.cs.pane_text = fake_pane_text
        self.cs.alive_windows = lambda: {"@66"}

        with mock.patch.object(self.cs.time, "sleep", lambda _: None), contextlib.redirect_stdout(io.StringIO()):
            self.cs.cmd_spawn(self._spawn_args("daemon-clean"))

        # Zero tui.dialog broadcasts occurred for daemon-clean during startup!
        dlg_events = [b for b in broadcasts if b[0] == "tui.dialog" and b[1] == "daemon-clean"]
        self.assertEqual(dlg_events, [])

        # After commit, daemon sees the ready worker cleanly with no pending dialog.
        daemon._poll_once(poll_sigs)
        sessions = {s["name"]: s for s in daemon.list_sessions()}
        self.assertIn("daemon-clean", sessions)
        self.assertFalse(sessions["daemon-clean"]["pending_dialog"])

    def test_respawn_over_dead_registry_entry_prefers_spawning_and_rolls_back_crash(self):
        project = self.root / "proj"
        project.mkdir()
        old_entry = {
            "window": "@10", "dir": str(project), "model": "claude-sonnet-5-5",
            "task": "old finished task", "agent": "claude", "delegated_by": None,
            "memory": None, "mode": "task", "status": "DONE",
            "started_at": "2026-01-01T00:00:00+00:00", "last_report_at": "2026-01-01T00:05:00+00:00",
            "last_summary": "old done", "pending_ask": None, "session": "old-claude-sid",
            "archived": None,
        }
        (self.home / "registry.json").write_text(json.dumps({"focus": "reuse-w", "workers": {"reuse-w": old_entry}}))

        killed = []

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@90", name=name, backend="tmux")

            def kill(self, handle):
                killed.append(handle)

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.resolve_worker_pane = lambda t: "%90"
        self.cs.alive_windows = lambda: set()  # new worker exits immediately

        # Part 1: Immediate exit on re-spawn must NOT see old DONE status and commit a dead window.
        self.cs.pane_text = lambda t, suggestion="drop": ""
        with mock.patch.object(self.cs.time, "sleep", lambda _: None), self.assertRaises(SystemExit) as ctx:
            self.cs.cmd_spawn(self._spawn_args("reuse-w", dir=str(project), agent="agy"))
        self.assertIn("exited right away", str(ctx.exception))
        self.assertEqual(killed, ["@90"])
        self.assertFalse((self.home / "workers" / "reuse-w" / "spawning.json").exists())
        reg_after_crash = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertEqual(reg_after_crash["workers"]["reuse-w"]["window"], "@10")
        self.assertEqual(reg_after_crash["workers"]["reuse-w"]["session"], "old-claude-sid")

        # Part 2: Successful re-spawn over dead claude entry with new agy agent:
        # SessionStart, watch_owner, and early PROGRESS must all bind to spawning.json, not old entry.
        self.cs.alive_windows = lambda: {"@90"}
        watch_seen = []
        report_seen = []
        old_reg_untouched = []

        def fake_pane_text(target, suggestion="drop"):
            with mock.patch.dict(os.environ, {"AGENTSEC_WORKER": "reuse-w"}), \
                    mock.patch.object(self.cs, "hook_input", lambda: {"conversationId": "new-agy-conv"}):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.cs.hook_agent_start("agy")
            with mock.patch.dict(os.environ, {"AGENTSEC_WORKER": "reuse-w"}):
                watch_seen.append(self.cs.watch_owner())
            saved_stdin = sys.stdin
            sys.stdin = io.StringIO("TYPE: PROGRESS\nDID: new incarnation working\nNEXT: finish\n")
            try:
                rbuf = io.StringIO()
                with mock.patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": "new-agy-conv"}), \
                        contextlib.redirect_stdout(rbuf):
                    self.cs.cmd_report(SimpleNamespace(name="reuse-w"))
                report_seen.append(rbuf.getvalue())
            finally:
                sys.stdin = saved_stdin
            # Old registry entry must stay untouched until atomic commit
            reg_mid = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
            old_reg_untouched.append(reg_mid["workers"]["reuse-w"]["session"])
            return "loading..."

        self.cs.pane_text = fake_pane_text
        with mock.patch.object(self.cs.time, "sleep", lambda _: None), contextlib.redirect_stdout(io.StringIO()):
            self.cs.cmd_spawn(self._spawn_args("reuse-w", dir=str(project), agent="agy"))

        self.assertEqual(watch_seen, [("reuse-w", None)])
        self.assertEqual(len(report_seen), 1)
        self.assertIn("recorded:", report_seen[0])
        self.assertEqual(old_reg_untouched, ["old-claude-sid"])
        reg_final = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        w = reg_final["workers"]["reuse-w"]
        self.assertEqual(w["window"], "@90")
        self.assertEqual(w["agent"], "agy")
        self.assertEqual(w["session"], "new-agy-conv")
        self.assertEqual(w["status"], "PROGRESS")
        self.assertEqual(w["last_summary"], "new incarnation working")
        self.assertFalse((self.home / "workers" / "reuse-w" / "spawning.json").exists())

    def test_commit_clears_spawning_only_after_registry_json_is_replaced(self):
        entry = {
            "window": "@91", "dir": str(self.root), "model": "gemini-4-neon-high",
            "task": "check ordering", "agent": "agy", "delegated_by": None, "memory": None,
            "mode": "task", "status": "STARTING", "started_at": "2026-01-01T00:00:00+00:00",
            "last_report_at": None, "last_summary": "", "pending_ask": None,
            "session": None, "archived": None,
        }
        self.cs._stage_spawning_worker("ord-w", entry)
        seen_in_registry_at_unlink = []
        orig_clear = self.cs._clear_spawning_worker_locked

        def spy_clear(name):
            reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
            seen_in_registry_at_unlink.append(name in reg["workers"])
            return orig_clear(name)

        self.cs._clear_spawning_worker_locked = spy_clear
        committed, conflict = self.cs._commit_spawning_worker("ord-w", entry)
        self.assertIsNone(conflict)
        self.assertIsNotNone(committed)
        # registry.json MUST already contain the worker when spawning.json is unlinked (zero gap).
        self.assertEqual(seen_in_registry_at_unlink, [True])
        self.assertFalse((self.home / "workers" / "ord-w" / "spawning.json").exists())

    def test_early_hook_agent_stop_error_during_staging_records_without_keyerror(self):
        project = self.root / "proj"
        project.mkdir()

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SessionHandle(id="@92", name=name, backend="tmux")

            def kill(self, handle):
                pass

        self.cs.session_host = lambda cfg=None: FakeHost()
        self.cs.resolve_worker_pane = lambda t: "%92"
        self.cs.alive_windows = lambda: {"@92"}

        def fake_pane_text(target, suggestion="drop"):
            with mock.patch.dict(os.environ, {"AGENTSEC_WORKER": "err-w"}), \
                    mock.patch.object(self.cs, "hook_input", lambda: {
                        "conversationId": "conv-err-1",
                        "terminationReason": "ERROR",
                        "model": "gemini-4-neon-high",
                    }):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.cs.hook_agent_stop("agy")
            return "Antigravity CLI\n> \n? for shortcuts"

        self.cs.pane_text = fake_pane_text
        with mock.patch.object(self.cs.time, "sleep", lambda _: None), contextlib.redirect_stdout(io.StringIO()):
            self.cs.cmd_spawn(self._spawn_args("err-w", dir=str(project), agent="agy"))

        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        w = reg["workers"]["err-w"]
        self.assertEqual(w["status"], "API_ERROR")
        self.assertEqual(w["status_before"], "STARTING")
        self.assertIn("turn ended with status error", w["pending_ask"])
        self.assertFalse((self.home / "workers" / "err-w" / "spawning.json").exists())

    def test_spawn_remote_bridge_start_failure_still_cleans_deployed_files(self):
        rolled = []

        class RemoteBridgeFailHost(RemoteSessionHost):
            def remote_home(self):
                return "/home/ubuntu"

            def remote_dir_exists(self, path):
                return True

        fake_host = RemoteBridgeFailHost("ubuntu@51.161.160.169", control_dir=self.home / "ssh")
        self.cs.host_for = lambda w, cfg=None: fake_host if (isinstance(w, dict) and w.get("host")) else self.cs.session_host(cfg)
        self.cs.deploy_remote_worker_files = lambda h, name, initial, tok, **kw: {
            "agentsec_bin": "/home/ubuntu/.agentsec-remote/bin/agentsec",
            "statusline_bin": "/home/ubuntu/.agentsec-remote/bin/agentsec-agy-statusline",
            "bridge_sock": f"/home/ubuntu/.agentsec-remote/{name}/bridge.sock",
            "initial_md": f"/home/ubuntu/.agentsec-remote/{name}/initial.md",
            "agy_settings": f"/home/ubuntu/.agentsec-remote/{name}/agy-settings.json",
        }

        def fail_bridge(*a, **kw):
            raise RuntimeError("bridge bind failed")

        self.cs.start_remote_bridge = fail_bridge
        self.cs.stop_remote_bridge = lambda home, name: rolled.append(("stop_bridge", name))
        self.cs.cleanup_remote_worker_files = lambda h, name: rolled.append(("cleanup_remote", name))

        with self.assertRaisesRegex(RuntimeError, "bridge bind failed"):
            self.cs.cmd_spawn(self._spawn_args("rem-bfail", dir="/srv/app", host="ubuntu@51.161.160.169"))
        self.assertEqual(rolled, [("cleanup_remote", "rem-bfail")])
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertNotIn("rem-bfail", reg["workers"])


if __name__ == "__main__":
    unittest.main()
