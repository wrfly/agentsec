"""Tests for agy watch-rescue, pane state classification, stale busy reconciliation, and watchdog
recovery from `Interrupted · What should Antigravity CLI do instead?`.

Covers:
  - agy_screen_state() and screen_empty_prompt_box() across idle, busy (including update_steps
    checklists with custom 2-line statusLine, retry banners, foreground Running tools), dialog,
    interrupted (framed & unframed, with/without user draft, older interrupted in scrollback),
    and unknown screens.
  - Stale `busy` reconciliation in agy_worker_pane_state(), worker_busy(), and cmd_peek() (including
    exact `konka-tv` repro: `Interrupted · What should Antigravity CLI do instead?` + empty `>`).
  - Normal busy agy worker with queued messages (including the 10-second post-send trigger from an
    older `delivered` event in `owed_events`): NEVER interrupted.
  - `WAITING` workers and workers with active background tasks: NEVER killed by `C-c`, while an
    idle `WAITING` worker missing `agentsec watch` is safely nudged via paste.
  - Interrupted worker at empty `>` prompt: clears stale `busy`, skips `escape`, immediately nudges
    into a fresh turn whose PreInvocation requeues orphaned `delivered` events and injects all owed
    messages; respects user drafts and `user_watching`.
  - Full hung-turn state machine (`TURN_HUNG_SECS` -> `escape` -> settle -> `nudged` without a
    10-minute deadlock) and per-action cooldowns (plus legacy `{"at", "what"}` compatibility).
  - Remote agy workers: uses host liveness and remote screen capture instead of local tmux `@0`.
  - Sibling fixes: `check_stuck` alerting on abandoned `Interrupted` agy workers with no messages,
    and `check_watch` recovering an agy secretary stuck at `status == "busy"` on `Interrupted`.

    env -u ANTIGRAVITY_CONVERSATION_ID -u AGENTSEC_WORKER PYTHONPATH=tests python3 -m unittest tests/test_agy_watch_rescue.py
"""
import contextlib
import datetime as dt
import fcntl
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from test_external_sessions import load


INTERRUPTED_FRAMED = (
    "● Read(/tmp/claude-konka-tv/screen_apps.png) (ctrl+o to expand)\n"
    "  ⎿  Interrupted · What should Antigravity CLI do instead?\n"
    "────────────────────────────────────────\n"
    ">\n"
    "────────────────────────────────────────\n"
    "Gemini 4 Neon (High) │ ctx 27% │ ⛁ 88%\n"
    "5h ▰▰▰▰▰▰▰▰ 94% ⟳2h49m │ 7d ▰▰▰▰▰▰▱▱ 78% ⟳4d15h │ ↑147.4k ↓14.5k ⛁1.13M │ $0.83\n"
)

INTERRUPTED_UNFRAMED = (
    "● Read(/tmp/claude-konka-tv/screen_apps.png) (ctrl+o to expand)\n"
    "  ⎿  Interrupted · What should Antigravity CLI do instead?\n"
    ">\n"
)

INTERRUPTED_WITH_DRAFT = (
    "● Read(/tmp/claude-konka-tv/screen_apps.png) (ctrl+o to expand)\n"
    "  ⎿  Interrupted · What should Antigravity CLI do instead?\n"
    "────────────────────────────────────────\n"
    "> 先别读截图，换一个命令\n"
    "────────────────────────────────────────\n"
    "Gemini 4 Neon (High) │ ctx 27% │ ⛁ 88%\n"
)

BUSY_CHECKLIST = (
    "● Explored 2 files (agentsec, host.py) (ctrl+o to expand)\n"
    "⣽  1/5 steps · Investigating watch-rescue and agy state detection... 3s\n"
    "  ⎿  ✓ Sync repo and create worktree\n"
    "     ● Investigate watch-rescue and agy state detection\n"
    "     ○ Design and implement root-cause fixes\n"
    "     ○ Add and run comprehensive unit tests\n"
    "     ○ Push branch and open pull request\n"
    "────────────────────────────────────────\n"
    ">\n"
    "────────────────────────────────────────\n"
    "Gemini 4 Neon (High) │ ctx 27% │ ⛁ 88%\n"
    "5h ▰▰▰▰▰▰▰▰ 94% ⟳2h49m │ 7d ▰▰▰▰▰▰▱▱ 78% ⟳4d15h │ ↑147.4k ↓14.5k ⛁1.13M │ $0.83\n"
)

BUSY_SPINNER = (
    "● Read(src/app.py) (ctrl+o to expand)\n"
    "⣯  Generating...\n"
    "────────────────────────────────────────\n"
    ">\n"
    "────────────────────────────────────────\n"
    "esc to cancel            auto · Gemini 4 Neon · medium\n"
)

BUSY_RUNNING_CMD = (
    "● Bash(pytest -v) (ctrl+o to expand)\n"
    "⡿  Running command...\n"
    "└ Tip: You can switch conversations with /resume.\n"
    "────────────────────────────────────────\n"
    "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n"
    "────────────────────────────────────────\n"
    "auto · Gemini 4 Neon (Medium) │ ctx 6% │ ⛁ 85%\n"
)

IDLE_EMPTY = (
    "● Bash(echo ok) (ctrl+o to expand)\n"
    "└ ok\n"
    "────────────────────────────────────────\n"
    ">\n"
    "────────────────────────────────────────\n"
    "auto · Gemini 4 Neon (Medium) │ ctx 6% │ ⛁ 85%\n"
)

IDLE_WITH_BG_STRIP = (
    "● Bash(gh run watch 123) (ctrl+o to expand)\n"
    "└ Tool is running as a background task\n"
    "────────────────────────────────────────\n"
    ">\n"
    "────────────────────────────────────────\n"
    "  ● [21:25:17] gh run watch 123 running\n"
    "────────────────────────────────────────\n"
    "auto · Gemini 4 Neon (Medium) │ ctx 6% │ ⛁ 85%\n"
)

DIALOG_SCREEN = (
    "Do you trust this folder?\n"
    "────────────────────────────────────────\n"
    ">\n"
    "────────────────────────────────────────\n"
    "Enter to confirm · Esc to cancel\n"
)


class RescueTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "state"
        self.home.mkdir()
        self.saved_env = {k: os.environ.get(k) for k in (
            "AGENTSEC_WORKER", "AGENTSEC_SECRETARY", "AGENTSEC_SECRETARY_AGENT",
            "ANTIGRAVITY_CONVERSATION_ID", "AGY_DATA_DIR", "AGY_CONFIG_DIR",
        )}
        for k in self.saved_env:
            os.environ.pop(k, None)
        os.environ["AGY_DATA_DIR"] = str(self.root / "agy")
        os.environ["AGY_CONFIG_DIR"] = str(self.root / "agy-cfg")
        self.cs = load(self.home)
        (self.home / "config.json").write_text(json.dumps({
            "language": "zh",
            "secretary_agent": "agy",
        }))
        self.cs.lang.cache_clear()
        self.cs.alive_windows = lambda: {"@1"}
        self.cs.tmux = lambda *a, **kw: ""
        self.cs.agent_running = lambda w: True
        self.cs.pane_active_child_command = lambda target: ""
        self.screen = IDLE_EMPTY
        self.cs.pane_text = lambda target, suggestion="mark", timeout=None: self.screen

    def tearDown(self):
        for k, v in self.saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def register_worker(self, name="konka-tv", **overrides):
        w = {
            "status": "PROGRESS",
            "agent": "agy",
            "window": "@1",
            "dir": str(self.root),
            "task": "debug tv",
            "session": "conv-konka",
            "started_at": "2026-12-18T13:00:00+00:00",
        }
        w.update(overrides)
        (self.home / "registry.json").write_text(json.dumps({"focus": None, "workers": {name: w}}))
        d = self.cs.worker_dir(name)
        d.mkdir(parents=True, exist_ok=True)
        (d / "prompt.md").write_text("worker rules with agentsec watch\n")
        return w

    def write_busy(self, name="konka-tv", mtime=None):
        p = self.cs.worker_dir(name) / "busy"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(self.cs.now())
        if mtime is not None:
            os.utime(p, (mtime, mtime))
        return p

    def age_event(self, ev_id, at_ts, who="konka-tv", **extra):
        at_iso = dt.datetime.fromtimestamp(at_ts, tz=dt.timezone.utc).astimezone().isoformat(timespec="seconds")
        path = self.cs.events_root(who) / f"{ev_id:06d}.json"
        rec = json.loads(path.read_text())
        rec["at"] = at_iso
        rec.update(extra)
        path.write_text(json.dumps(rec))
        return rec

    def write_transcript(self, sid, mtime=None, entries=()):
        p = self.cs.agy_dir() / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("\n".join(json.dumps(e) for e in entries) + ("\n" if entries else ""))
        if mtime is not None:
            os.utime(p, (mtime, mtime))
        return p

    def capture_stdout(self, fn):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            fn()
        return buf.getvalue()


class AgyScreenStateTests(RescueTestBase):
    def test_classifies_interrupted_framed_and_unframed_and_draft(self):
        self.assertEqual(self.cs.agy_screen_state(INTERRUPTED_FRAMED), "interrupted")
        self.assertTrue(self.cs.screen_empty_prompt_box(INTERRUPTED_FRAMED))

        self.assertEqual(self.cs.agy_screen_state(INTERRUPTED_UNFRAMED), "interrupted")
        self.assertTrue(self.cs.screen_empty_prompt_box(INTERRUPTED_UNFRAMED))

        self.assertEqual(self.cs.agy_screen_state(INTERRUPTED_WITH_DRAFT), "interrupted")
        self.assertFalse(self.cs.screen_empty_prompt_box(INTERRUPTED_WITH_DRAFT))

    def test_older_interrupted_in_scrollback_is_idle_after_new_turn_completes(self):
        screen = (
            "● Read(foo.png)\n"
            "  ⎿  Interrupted · What should Antigravity CLI do instead?\n"
            "> continue please\n"
            "  Done, all checks passed.\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 10%\n"
        )
        self.assertEqual(self.cs.agy_screen_state(screen), "idle")
        self.assertTrue(self.cs.screen_empty_prompt_box(screen))

    def test_busy_update_steps_checklist_with_custom_statusline_is_not_empty_prompt(self):
        self.assertEqual(self.cs.agy_screen_state(BUSY_CHECKLIST), "busy")
        self.assertFalse(self.cs.screen_empty_prompt_box(BUSY_CHECKLIST))

    def test_static_checklist_without_spinner_is_idle(self):
        screen = (
            "● Explored 2 files\n"
            "  ⎿  ✓ Sync repo and create worktree\n"
            "     ● Investigate watch-rescue\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 10%\n"
        )
        self.assertEqual(self.cs.agy_screen_state(screen), "idle")
        self.assertTrue(self.cs.screen_empty_prompt_box(screen))

    def test_classifies_busy_retry_and_foreground_running_and_dialog_and_idle_bg(self):
        retry_screen = (
            "API Error: 429 rate_limit_error · retrying… · attempt 2/10 (in 5s)\n"
            "└ Tip: press /status\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 10%\n"
        )
        running_sub = (
            "● Bash(pytest)\n"
            "  ⎿  Running… (2m 10s)\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 10%\n"
        )
        self.assertEqual(self.cs.agy_screen_state(retry_screen), "busy")
        self.assertFalse(self.cs.screen_empty_prompt_box(retry_screen))
        self.assertEqual(self.cs.agy_screen_state(running_sub), "busy")
        self.assertFalse(self.cs.screen_empty_prompt_box(running_sub))
        self.assertEqual(self.cs.agy_screen_state(BUSY_SPINNER), "busy")
        self.assertIsNone(self.cs.screen_dialog(BUSY_SPINNER))
        self.assertEqual(self.cs.agy_screen_state(BUSY_RUNNING_CMD), "busy")
        self.assertEqual(self.cs.agy_screen_state(DIALOG_SCREEN), "dialog")
        self.assertIsNotNone(self.cs.screen_dialog(DIALOG_SCREEN))
        self.assertIsNotNone(self.cs.screen_dialog("Allow Bash?\nEsc to cancel · Tab to amend\n"))
        self.assertEqual(self.cs.agy_screen_state(IDLE_WITH_BG_STRIP), "idle")
        self.assertTrue(self.cs.screen_empty_prompt_box(IDLE_WITH_BG_STRIP))
        self.assertEqual(self.cs.agy_screen_state(""), "unknown")
        self.assertEqual(self.cs.agy_screen_state("plain text without prompt"), "unknown")

    def test_agy_trust_dialog_ignores_scrollback_above_live_prompt(self):
        # 1) Tool output mentioning "Do you trust" right above an idle prompt box
        idle_with_trust_quote = (
            '● Read(agents/agy.py) (ctrl+o to expand)\n'
            '  ⎿  AGY_TRUST = re.compile(r"Do you trust|Trust this (?:folder|workspace|directory)", re.I)\n'
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 10%\n"
        )
        # 2) Tool output mentioning "Do you trust" right above a busy spinner with `esc to cancel` footer
        busy_with_trust_quote = (
            '● Bash(grep "Do you trust this folder?" agents/agy.py)\n'
            "⣯  Generating...\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "esc to cancel            auto · Gemini 4 Neon · medium\n"
        )
        # 3) Unframed Interrupted prompt whose tool line mentions "Do you trust"
        interrupted_with_trust_quote = (
            '● Bash(grep "Do you trust" agents/agy.py)\n'
            "  ⎿  Interrupted · What should Antigravity CLI do instead?\n"
            ">\n"
        )
        # 4) Old scrollback >12 lines above bottom without prompt box
        old_scrollback = "Do you trust this folder?\n" + "".join(f"log line {i}\n" for i in range(15))

        for scr, expected_state in (
            (idle_with_trust_quote, "idle"),
            (busy_with_trust_quote, "busy"),
            (interrupted_with_trust_quote, "interrupted"),
            (old_scrollback, "unknown"),
        ):
            self.assertFalse(self.cs.agy_trust_dialog(scr), scr)
            self.assertEqual(self.cs.agy_screen_state(scr), expected_state, scr)
            keys = []
            fake_host = SimpleNamespace(send_key=lambda t, k: keys.append((t, k)))
            self.assertFalse(self.cs.AGENTS["agy"].answer_dialog("w", "%1", scr, host=fake_host))
            self.assertEqual(keys, [])

        self.assertTrue(self.cs.agy_screen_up(idle_with_trust_quote))
        self.assertTrue(self.cs.agy_screen_up(busy_with_trust_quote))

        # Bare "Do you trust this folder?" without interactive options/nav footer MUST NOT match
        self.assertFalse(self.cs.agy_trust_dialog("Do you trust this folder?"))
        self.assertIsNone(self.cs.screen_dialog("Do you trust this folder?", agent="agy"))
        self.assertIsNone(self.cs.screen_dialog("Do you trust this folder?"))

        # Real trust prompts still match (including newer `Accessing workspace:` style and rule-framed boxes)
        new_agy_trust = (
            "Accessing workspace:\n"
            "/home/dev/github/claudesec-wt-electron-app\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
        )
        framed_agy_trust = (
            "────────────────────────────────────────\n"
            + new_agy_trust
            + "────────────────────────────────────────\n"
        )
        trailing_footer_trust = (
            new_agy_trust
            + "  Yes, trust parent folder\n"
            + "Use ↑/↓ to navigate\n"
            + "Enter to select\n"
        )
        nav_confirm_trust = (
            new_agy_trust
            + "↑/↓ Navigate · Enter Confirm\n"
        )
        signin_spinner_above_trust = (
            " Welcome to the Antigravity CLI. You are currently not signed in.\n"
            "\n"
            " ⣷  Signing in...\n"
            "\n"
            + new_agy_trust
            + "  ↑/↓ Navigate · enter Confirm\n"
        )
        narrow_wrapped_trust = (
            "Accessing workspace: /home/dev/.agentsec/work/gnome-topbar-mon\n"
            "Do you trust the contents of this\n"
            "project?\n"
            "Antigravity CLI requires permission\n"
            "to read, edit, and execute files\n"
            "here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        for trust_scr in (
            DIALOG_SCREEN, new_agy_trust, framed_agy_trust, trailing_footer_trust,
            nav_confirm_trust, signin_spinner_above_trust, narrow_wrapped_trust,
        ):
            self.assertTrue(self.cs.agy_trust_dialog(trust_scr), trust_scr)
            self.assertIsNotNone(self.cs.screen_dialog(trust_scr, agent="agy"), trust_scr)
            self.assertEqual(self.cs.agy_screen_state(trust_scr), "dialog", trust_scr)
            self.assertFalse(self.cs.agy_screen_up(trust_scr), trust_scr)

        # answer_dialog sends Enter when Yes is selected, refuses when cursor is on No,
        # and returns False (without sleeping) if send_key raises SubprocessError or OSError.
        keys = []
        fake_host = SimpleNamespace(send_key=lambda t, k: keys.append((t, k)))
        with mock.patch.object(self.cs.time, "sleep", lambda s: None):
            self.assertTrue(self.cs.AGENTS["agy"].answer_dialog("w", "@1", new_agy_trust, host=fake_host))
            self.assertEqual(keys, [("@1", "Enter")])
            keys.clear()
            no_selected = new_agy_trust.replace("> Yes, I trust this folder", "  Yes, I trust this folder").replace("  No, exit", "> No, exit")
            self.assertTrue(self.cs.agy_trust_dialog(no_selected))
            self.assertFalse(self.cs.AGENTS["agy"].answer_dialog("w", "@1", no_selected, host=fake_host))
            self.assertEqual(keys, [])

        sleeps = []
        with mock.patch.object(self.cs.time, "sleep", lambda s: sleeps.append(s)):
            for exc in (
                self.cs.subprocess.TimeoutExpired(["ssh"], 8),
                self.cs.subprocess.CalledProcessError(255, ["ssh"]),
                OSError("broken pipe"),
            ):
                bad_host = SimpleNamespace(send_key=mock.Mock(side_effect=exc))
                self.assertFalse(self.cs.AGENTS["agy"].answer_dialog("w", "@1", new_agy_trust, host=bad_host))
        self.assertEqual(sleeps, [])

    def test_agy_trust_dialog_rejects_quoted_4line_block_drafts_and_other_engines(self):
        quoted_block = (
            "Accessing workspace:\n"
            "/home/dev/github/claudesec\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "Use ↑/↓ to navigate · Enter to select\n"
        )
        # 1a) Busy state streaming/task brief quoting full 4-line trust block above spinner + esc to cancel
        busy_quoted_framed = (
            "● Read(initial.md) (ctrl+o to expand)\n"
            + quoted_block
            + "⣯  Generating...\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "esc to cancel            auto · Gemini 4 Neon · medium\n"
        )
        # 1b) Busy streaming output without bottom rule box (spinner + esc to cancel directly below)
        busy_quoted_unframed = (
            quoted_block
            + "⣯  Thinking...\n"
            "esc to cancel            auto · Gemini 4 Neon · medium\n"
        )
        busy_streaming_inline_trust = (
            "⣯  Running...\n"
            "Do you trust the contents of this project?\n"
            "esc to cancel            auto · Gemini 4 Neon · medium\n"
        )
        # 1c) Idle conversation state quoting full 4-line trust block above normal agy prompt box
        idle_quoted_conv = (
            "● Assistant:\n"
            + quoted_block
            + "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 10%\n"
        )
        # 2a) User pasted multi-line draft containing Do you trust / full block inside `>` input box
        draft_with_footer = (
            "────────────────────────────────────────\n"
            "> 请修复这个信任弹窗误判：\n"
            + quoted_block
            + "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 10%\n"
        )
        # 2b) User pasted multi-line draft starting with `> Do you trust...` even without footer
        draft_no_footer = (
            "────────────────────────────────────────\n"
            "> Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "────────────────────────────────────────\n"
        )
        for scr in (
            busy_quoted_framed, busy_quoted_unframed, busy_streaming_inline_trust,
            idle_quoted_conv, draft_with_footer, draft_no_footer,
        ):
            self.assertFalse(self.cs.agy_trust_dialog(scr), scr)
            self.assertIsNone(self.cs.screen_dialog(scr, agent="agy"), scr)
            keys = []
            fake_host = SimpleNamespace(send_key=lambda t, k: keys.append((t, k)))
            self.assertFalse(self.cs.AGENTS["agy"].answer_dialog("w", "@1", scr, host=fake_host))
            self.assertEqual(keys, [])

        # 3) Codex and Claude terminal screens containing `Do you trust` (and even full agy trust block):
        #    screen_dialog must NEVER call agy_trust_dialog for non-agy engines, and must return None.
        codex_with_trust = (
            "• Reviewing agy_trust_dialog:\n"
            + quoted_block
            + "› \n"
            "  gpt-5.4 default · ~/github/claudesec\n"
        )
        codex_plain_trust = (
            "• Checking text: Do you trust the contents of this project?\n"
            "› \n"
            "  gpt-5.4 default · ~/github/claudesec\n"
        )
        claude_with_trust = (
            "● Read(agents/agy.py)\n"
            "  ⎿  Do you trust the contents of this project?\n"
            "     > Yes, I trust this folder\n"
            "       No, exit\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
            "  ⏵⏵ auto mode on (shift+tab to cycle)\n"
        )
        claude_raw_trust = "Output: Do you trust the contents of this project?\n"
        with mock.patch.object(self.cs, "agy_trust_dialog", side_effect=AssertionError("must not call agy_trust_dialog")):
            for scr in (codex_with_trust, codex_plain_trust):
                self.assertIsNone(self.cs.screen_dialog(scr, agent="codex"), scr)
                self.assertIsNone(self.cs.screen_dialog(scr, agent=self.cs.AGENTS["codex"]), scr)
            for scr in (claude_with_trust, claude_raw_trust):
                self.assertIsNone(self.cs.screen_dialog(scr, agent="claude"), scr)
                self.assertIsNone(self.cs.screen_dialog(scr, agent=self.cs.AGENTS["claude"]), scr)

        # End-to-end check_stuck verification: none of these trigger Enter or WAITING_PERMISSION.
        now_t = time.time()
        self.cs.user_watching = lambda win: False
        alerts, keys = [], []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)
        self.cs.tmux = lambda *a, **k: keys.append(a) or ""
        for idx, (agent_name, scr) in enumerate((
            ("agy", busy_quoted_framed),
            ("agy", idle_quoted_conv),
            ("agy", draft_with_footer),
            ("codex", codex_with_trust),
            ("claude", claude_with_trust),
        )):
            wname = f"neg-{idx}"
            self.register_worker(wname, agent=agent_name, status="PROGRESS", window="@1")
            self.screen = scr
            self.assertEqual(self.cs.check_stuck(now_t=now_t), [], (agent_name, scr))
            self.assertEqual(self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 10), [], (agent_name, scr))
            self.assertEqual(self.cs.read_registry()[1][wname]["status"], "PROGRESS", (agent_name, scr))
        self.assertEqual(alerts, [])
        self.assertEqual([k for k in keys if k and k[0] == "send-keys"], [])

    def test_agy_trust_dialog_with_custom_statusline_variants_and_anti_false_positives(self):
        """Reproduces the gvfs-gdrive-eval / vultr-phase0 incident: `agentsec` launches agy with
        `--settings ~/.agentsec/agy-secretary-settings.json`, so agy renders the 1-2 line
        `agentsec-agy-statusline` at the bottom of the pane even while the pre-session
        workspace-trust modal is open."""
        trust_modal = (
            "Accessing workspace:\n"
            "/home/mr/.agentsec/work/gvfs-gdrive-eval\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        gvfs_exact = (
            trust_modal
            + "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        gvfs_tick_later = (
            trust_modal
            + "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▱▱ 79% ⟳59m │ 7d ▰▰▰▰▰▰▰▱ 88% ⟳6d21h\n"
        )
        vultr_ansi = (
            trust_modal.replace("gvfs-gdrive-eval", "vultr-phase0")
            + "\x1b[2mGemini Carbon (High)\x1b[0m\n"
            "\x1b[2m5h \x1b[0m\x1b[32m▰▰▰▰▰▰▰\x1b[0m\x1b[2m▱ \x1b[0m\x1b[32m92%\x1b[0m\x1b[2m ⟳4h08m\x1b[0m"
            "\x1b[2m │ \x1b[0m\x1b[2m7d \x1b[0m\x1b[32m▰▰▰▰▰▰▰▰\x1b[0m \x1b[32m95%\x1b[0m\x1b[2m ⟳6d22h\x1b[0m\n"
        )
        resume_2line = (
            trust_modal
            + "auto · Gemini 4 Neon (High) │ ctx 20% │ ⛁ 90% │ ⚠320k /compact\n"
            "5h ▰▰▰▰▰▱▱▱ 62% ⟳3h10m │ 7d ▰▰▰▰▰▰▱▱ 80% ⟳5d12h │ ↑133.9k ↓31.9k ⛁1.17M │ $0.19\n"
        )
        model_only_1line = trust_modal + "Claude Opus 5.5 (High)\n"
        orch_1line = trust_modal + "Orchestrator (Neon)\n"
        slug_tasks_1line = trust_modal + "auto · gemini-4-neon-high · 1 sub · 2 tasks\n"
        degraded_unknown_model = (
            trust_modal
            + "Project Astra (High)\n"
            "5h 92% ⟳4h08m │ $0.19\n"
        )
        framed_with_statusline = (
            "────────────────────────────────────────\n"
            + trust_modal
            + "────────────────────────────────────────\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        signin_with_statusline = (
            " Welcome to the Antigravity CLI. You are currently not signed in.\n\n"
            " ⣷  Signing in...\n\n"
            + gvfs_exact
        )

        for scr in (
            gvfs_exact, vultr_ansi, resume_2line, model_only_1line, orch_1line,
            slug_tasks_1line, degraded_unknown_model, framed_with_statusline, signin_with_statusline,
        ):
            self.assertTrue(self.cs.agy_trust_dialog(scr), scr)
            dlg = self.cs.screen_dialog(scr, agent="agy")
            self.assertIsNotNone(dlg, scr)
            self.assertNotIn("5h ", dlg)
            self.assertEqual(self.cs.agy_screen_state(scr), "dialog", scr)
            self.assertFalse(self.cs.agy_screen_up(scr), scr)
            keys = []
            fake_host = SimpleNamespace(send_key=lambda t, k: keys.append((t, k)))
            with mock.patch.object(self.cs.time, "sleep", lambda s: None):
                self.assertTrue(self.cs.AGENTS["agy"].answer_dialog("w", "%1", scr, host=fake_host), scr)
            self.assertEqual(keys, [("%1", "Enter")], scr)

        # Dialog signature stays stable even when statusline quota bars or countdown units tick.
        sig_a = self.cs._screen_dialog_sig(self.cs.screen_dialog(gvfs_exact, agent="agy"))
        sig_b = self.cs._screen_dialog_sig(self.cs.screen_dialog(gvfs_tick_later, agent="agy"))
        self.assertEqual(sig_a, sig_b)

        # Cursor on `> No, exit` with 2-line statusline is recognized as dialog, never auto-confirmed.
        no_selected_with_sl = (
            gvfs_exact
            .replace("> Yes, I trust this folder", "  Yes, I trust this folder")
            .replace("  No, exit", "> No, exit")
        )
        self.assertTrue(self.cs.agy_trust_dialog(no_selected_with_sl))
        self.assertTrue(self.cs._agy_trust_no_selected(no_selected_with_sl))
        keys = []
        with mock.patch.object(self.cs.time, "sleep", lambda s: None):
            self.assertFalse(
                self.cs.AGENTS["agy"].answer_dialog(
                    "w", "%1", no_selected_with_sl,
                    host=SimpleNamespace(send_key=lambda t, k: keys.append((t, k))),
                )
            )
        self.assertEqual(keys, [])

        # Anti-false-positives WITH the exact 2-line `Gemini Carbon (High)\n5h ...` statusline appended:
        statusline_2l = (
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        idle_empty_box_with_sl = (
            "● Assistant:\n"
            + trust_modal
            + "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            + statusline_2l
        )
        idle_placeholder_with_sl = (
            "● Assistant:\n"
            + trust_modal
            + "────────────────────────────────────────\n"
            "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n"
            "────────────────────────────────────────\n"
            + statusline_2l
        )
        busy_framed_with_sl = (
            "● Read(initial.md)\n"
            + trust_modal
            + "⣯  Generating...\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            + statusline_2l
        )
        busy_unframed_with_sl = (
            trust_modal
            + "⣯  Thinking...\n"
            + statusline_2l
        )
        interrupted_framed_with_sl = (
            trust_modal
            + "Interrupted · What should Antigravity CLI do instead?\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            + statusline_2l
        )
        interrupted_unframed_with_sl = (
            trust_modal
            + "Interrupted · What should Antigravity CLI do instead?\n"
            ">\n"
            + statusline_2l
        )
        draft_framed_with_sl = (
            "────────────────────────────────────────\n"
            "> 请排查以下弹窗输出：\n"
            + trust_modal
            + "────────────────────────────────────────\n"
            + statusline_2l
        )
        draft_scrolled_top_rule_with_sl = (
            "> 请排查以下超长草稿（顶部分隔线已滚出屏幕）：\n"
            + trust_modal
            + "────────────────────────────────────────\n"
            + statusline_2l
        )
        for neg_scr in (
            idle_empty_box_with_sl,
            idle_placeholder_with_sl,
            busy_framed_with_sl,
            busy_unframed_with_sl,
            interrupted_framed_with_sl,
            interrupted_unframed_with_sl,
            draft_framed_with_sl,
            draft_scrolled_top_rule_with_sl,
        ):
            self.assertFalse(self.cs.agy_trust_dialog(neg_scr), neg_scr)
            self.assertIsNone(self.cs.screen_dialog(neg_scr, agent="agy"), neg_scr)
            keys = []
            self.assertFalse(
                self.cs.AGENTS["agy"].answer_dialog(
                    "w", "%1", neg_scr,
                    host=SimpleNamespace(send_key=lambda t, k: keys.append((t, k))),
                ),
                neg_scr,
            )
            self.assertEqual(keys, [], neg_scr)

    def test_check_stuck_scoped_tmux_socket_auto_answers_agy_trust_with_statusline(self):
        trust_with_sl = (
            "Accessing workspace:\n"
            "/home/mr/.agentsec/work/gvfs-gdrive-eval\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        ready_with_sl = (
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        self.register_worker(
            "scoped-agy", agent="agy", status="STARTING", window="@9",
            tmux_socket="agentsec-desktop-test",
        )
        state = {"screen": trust_with_sl}
        scoped_keys = []
        fake_scoped_host = SimpleNamespace(
            tmux_session="agentsec",
            alive_windows=lambda: {"@9"},
            capture_screen=lambda target, lines=0, suggestion="drop": state["screen"],
            send_key=lambda target, key: (
                scoped_keys.append((target, key)),
                state.update(screen=ready_with_sl if key == "Enter" else state["screen"]),
            ),
        )
        self.cs.host_for = lambda w: fake_scoped_host
        self.cs.pane_text = lambda *a, **kw: (_ for _ in ()).throw(
            AssertionError("default-socket pane_text must not be called for scoped-socket worker")
        )
        self.cs.user_watching = lambda win: False
        with mock.patch.object(self.cs.time, "sleep", lambda s: None):
            self.assertEqual(self.cs.check_stuck(now_t=time.time()), [])
        self.assertEqual(scoped_keys, [("@9", "Enter")])
        self.assertEqual(self.cs.read_registry()[1]["scoped-agy"]["status"], "STARTING")


class StaleBusyAndPeekTests(RescueTestBase):
    def test_konka_tv_interrupted_stale_busy_reconciles_worker_busy_and_peek(self):
        w = self.register_worker("konka-tv", status="WAITING")
        now_t = time.time()
        busy_path = self.write_busy("konka-tv", mtime=now_t - 60)
        self.screen = INTERRUPTED_FRAMED

        # worker_busy must NOT report busy on Interrupted, and cleans stale busy marker
        self.assertFalse(self.cs.worker_busy("konka-tv", w))
        self.assertFalse(busy_path.exists())

        # Re-create stale busy and verify cmd_peek reports "interrupted" (not "busy") and cleans it
        busy_path = self.write_busy("konka-tv", mtime=now_t - 60)
        out = self.capture_stdout(lambda: self.cs.cmd_peek(SimpleNamespace(name="konka-tv", n=10)))
        self.assertIn("konka-tv: interrupted", out)
        self.assertNotIn("konka-tv: busy", out)
        self.assertFalse(busy_path.exists())

    def test_interrupted_grace_window_protects_brand_new_turn_unless_interrupt_marker_newer(self):
        w = self.register_worker("konka-tv")
        now_t = time.time()
        busy_path = self.write_busy("konka-tv", mtime=now_t - 1)
        self.screen = INTERRUPTED_FRAMED

        # Freshly written busy (< 3s) with no interrupt marker: allow TUI redraw grace
        self.assertEqual(
            self.cs.agy_worker_pane_state("konka-tv", w, screen=self.screen, now_t=now_t, clean_stale=True),
            "busy",
        )
        self.assertTrue(busy_path.exists())

        # Once `agentsec interrupt` ran at/after busy was written: recognized immediately
        int_path = self.cs.worker_dir("konka-tv") / "interrupted"
        int_path.write_text(self.cs.now())
        os.utime(int_path, (now_t - 0.5, now_t - 0.5))
        self.assertEqual(
            self.cs.agy_worker_pane_state("konka-tv", w, screen=self.screen, now_t=now_t, clean_stale=True),
            "interrupted",
        )
        self.assertFalse(busy_path.exists())

    def test_stale_busy_on_plain_idle_screen_requires_quiet_period(self):
        w = self.register_worker("konka-tv")
        now_t = time.time()
        busy_path = self.write_busy("konka-tv", mtime=now_t - 5)
        self.write_transcript("conv-konka", mtime=now_t - 5)
        self.screen = IDLE_EMPTY

        # Still within 15s grace -> conservative busy
        self.assertEqual(
            self.cs.agy_worker_pane_state("konka-tv", w, screen=self.screen, now_t=now_t, clean_stale=True),
            "busy",
        )
        self.assertTrue(busy_path.exists())

        # Old busy + quiet transcript >= 15s -> stale busy cleaned, idle reported
        os.utime(busy_path, (now_t - 30, now_t - 30))
        self.write_transcript("conv-konka", mtime=now_t - 30)
        self.assertEqual(
            self.cs.agy_worker_pane_state("konka-tv", w, screen=self.screen, now_t=now_t, clean_stale=True),
            "idle",
        )
        self.assertFalse(busy_path.exists())

    def test_active_busy_checklist_reports_busy_in_worker_busy_and_peek(self):
        w = self.register_worker("konka-tv")
        now_t = time.time()
        self.write_busy("konka-tv", mtime=now_t - 120)
        self.screen = BUSY_CHECKLIST
        self.assertTrue(self.cs.worker_busy("konka-tv", w))
        out = self.capture_stdout(lambda: self.cs.cmd_peek(SimpleNamespace(name="konka-tv", n=10)))
        self.assertIn("konka-tv: busy", out)

    def test_cmd_peek_dialog_checks_busy_file_directly_without_recapture(self):
        self.register_worker("konka-tv", status="PROGRESS")
        captures = []
        fake_host = SimpleNamespace(
            capture_screen=lambda win, lines=0, **kw: captures.append(win) or DIALOG_SCREEN,
        )
        self.cs.host_for = lambda w: fake_host
        self.cs.worker_busy = lambda *a, **kw: (_ for _ in ()).throw(AssertionError("worker_busy should not be called"))

        # Without busy file -> idle, single capture
        out_idle = self.capture_stdout(lambda: self.cs.cmd_peek(SimpleNamespace(name="konka-tv", n=10)))
        self.assertIn("konka-tv: idle", out_idle)
        self.assertEqual(len(captures), 1)

        # With busy file -> busy, still single capture (no second capture / SSH)
        self.write_busy("konka-tv")
        out_busy = self.capture_stdout(lambda: self.cs.cmd_peek(SimpleNamespace(name="konka-tv", n=10)))
        self.assertIn("konka-tv: busy", out_busy)
        self.assertEqual(len(captures), 2)


class WatchRescueBehaviorTests(RescueTestBase):
    def test_konka_tv_10s_post_send_while_busy_is_never_interrupted(self):
        """Reproduces the exact 21:25:17 -> 21:27:20 -> 21:27:30 incident:
        Worker is mid-turn with an older `delivered` event from the current turn plus a fresh
        message sent 10s ago; no `agentsec watch` is armed. watch-rescue must NOT send C-c."""
        self.register_worker("konka-tv", status="PROGRESS")
        now_t = time.time()
        self.write_busy("konka-tv", mtime=now_t - 90)
        self.write_transcript("conv-konka", mtime=now_t - 15)
        self.screen = BUSY_CHECKLIST

        # Older event already claimed by the active turn (5 min ago) + brand new message (10s ago)
        self.cs.record_event("earlier task", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(1, now_t - 300, status="delivered", delivered_via="watch", flushed=True, turn_claimed=True)
        self.cs.record_event("follow-up 10s ago", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(2, now_t - 10, status="new")

        interrupts, pastes = [], []
        self.cs.AGENTS["agy"].interrupt = lambda name, w: interrupts.append(name) or "C-c"
        self.cs.send_text = lambda *a, **kw: pastes.append(a) or "pasted"

        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))
        self.assertEqual(interrupts, [])
        self.assertEqual(pastes, [])
        self.assertFalse((self.home / "workers" / "konka-tv" / "watch-rescue").exists())

    def test_busy_worker_below_hung_threshold_or_with_active_transcript_or_tool_is_left_alone(self):
        self.register_worker("konka-tv", status="PROGRESS")
        now_t = time.time()
        self.cs.record_event("queued msg", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(1, now_t - 600)

        interrupts = []
        self.cs.AGENTS["agy"].interrupt = lambda name, w: interrupts.append(name) or "C-c"

        # 1) Busy for 15 min (< TURN_HUNG_SECS = 30m)
        self.write_busy("konka-tv", mtime=now_t - 15 * 60)
        self.write_transcript("conv-konka", mtime=now_t - 15 * 60)
        self.screen = BUSY_SPINNER
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))

        # 2) Busy file 40 min old, but transcript moved 2 min ago
        self.write_busy("konka-tv", mtime=now_t - 40 * 60)
        self.write_transcript("conv-konka", mtime=now_t - 120)
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))

        # 3) Busy + transcript quiet 40 min, but pane explicitly shows Running command...
        self.write_transcript("conv-konka", mtime=now_t - 40 * 60)
        self.screen = BUSY_RUNNING_CMD
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))

        # 4) Busy + transcript quiet 40 min, spinner on screen, but active child command in /proc
        self.screen = BUSY_SPINNER
        self.cs.pane_active_child_command = lambda target: "pytest"
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))

        self.assertEqual(interrupts, [])

    def test_waiting_worker_with_bg_task_is_never_interrupted_but_idle_waiting_is_nudged(self):
        self.register_worker("konka-tv", status="WAITING")
        now_t = time.time()
        self.cs.record_event("ping while waiting", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(1, now_t - 300)

        interrupts, pastes = [], []
        self.cs.AGENTS["agy"].interrupt = lambda name, w: interrupts.append(name) or "C-c"
        self.cs.send_text = lambda n, w, text, by=None, force_paste=False: pastes.append((n, by, force_paste)) or "pasted"

        # Case A: WAITING worker still actively busy (even with old busy file) -> NEVER C-c
        self.write_busy("konka-tv", mtime=now_t - 3600)
        self.write_transcript("conv-konka", mtime=now_t - 3600)
        self.screen = BUSY_SPINNER
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))
        self.assertEqual(interrupts, [])
        self.assertEqual(pastes, [])

        # Case B: PROGRESS worker with active agy_background_tasks -> NEVER C-c
        self.register_worker("konka-tv", status="PROGRESS")
        self.write_transcript("conv-konka", mtime=now_t - 3600, entries=[{
            "step_index": 1, "type": "GENERIC", "status": "RUNNING",
            "created_at": "2026-12-18T13:05:00Z",
            "content": "Tool is running as a background task with task id: conv-konka/task-1\nTask Description: gh run watch 999\n",
        }])
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))
        self.assertEqual(interrupts, [])

        # Case C: WAITING worker finished its turn (idle at empty > with bg strip), no watch -> nudged safely
        self.register_worker("konka-tv", status="WAITING")
        (self.cs.worker_dir("konka-tv") / "busy").unlink(missing_ok=True)
        self.screen = IDLE_WITH_BG_STRIP
        self.assertEqual(self.cs.check_agy_worker_watches(now_t), "nudged")
        self.assertEqual(interrupts, [])
        self.assertEqual(pastes, [("konka-tv", "agentsec", True)])

    def test_interrupted_empty_prompt_clears_stale_busy_and_nudges_and_reinjects_events(self):
        self.register_worker("konka-tv", status="WAITING")
        now_t = time.time()
        busy_path = self.write_busy("konka-tv", mtime=now_t - 120)
        self.screen = INTERRUPTED_FRAMED

        # Orphaned delivered event from the interrupted turn + new unread message
        self.cs.record_event("orphaned delivered msg", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(
            1, now_t - 240, status="delivered", conv="conv-konka",
            delivered_via="watch", flushed=True, turn_claimed=True,
        )
        self.cs.record_event("fresh follow-up", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(2, now_t - 10, status="new")

        interrupts, pastes = [], []
        self.cs.AGENTS["agy"].interrupt = lambda name, w: interrupts.append(name) or "C-c"
        self.cs.send_text = lambda n, w, text, by=None, force_paste=False: pastes.append((n, text, by, force_paste)) or "pasted"

        # Must NOT send another C-c; must clean stale busy and nudge immediately!
        self.assertEqual(self.cs.check_agy_worker_watches(now_t), "nudged")
        self.assertEqual(interrupts, [])
        self.assertEqual(len(pastes), 1)
        self.assertIn("中断", pastes[0][1])
        self.assertTrue(pastes[0][3])
        self.assertFalse(busy_path.exists())

        # When the nudged turn's PreInvocation runs, was_busy is False -> first_turn=True ->
        # both the orphaned delivered event and the new event are injected!
        saved_stdin, saved_worker = sys.stdin, os.environ.get("AGENTSEC_WORKER")
        sys.stdin = io.StringIO(json.dumps({
            "conversationId": "conv-konka", "invocationNum": 1, "lastUserInput": pastes[0][1],
        }))
        os.environ["AGENTSEC_WORKER"] = "konka-tv"
        try:
            hook_out = self.capture_stdout(lambda: self.cs.hook_agent_prompt("agy"))
        finally:
            sys.stdin = saved_stdin
            if saved_worker is None:
                os.environ.pop("AGENTSEC_WORKER", None)
            else:
                os.environ["AGENTSEC_WORKER"] = saved_worker
        injected = json.loads(hook_out)["injectSteps"][0]["systemMessage"]["systemMessage"]
        self.assertIn("orphaned delivered msg", injected)
        self.assertIn("fresh follow-up", injected)

    def test_interrupted_skips_when_user_has_draft_or_is_watching(self):
        self.register_worker("konka-tv", status="PROGRESS")
        now_t = time.time()
        self.write_busy("konka-tv", mtime=now_t - 120)
        self.cs.record_event("msg", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(1, now_t - 300)

        pastes = []
        self.cs.send_text = lambda *a, **kw: pastes.append(a) or "pasted"

        # Draft in input box
        self.screen = INTERRUPTED_WITH_DRAFT
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))
        self.assertEqual(pastes, [])

        # Empty input box, but user is actively looking at the window
        self.screen = INTERRUPTED_FRAMED
        self.cs.user_watching = lambda win: True
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))
        self.assertEqual(pastes, [])
        self.assertFalse((self.home / "workers" / "konka-tv" / "watch-rescue").exists())

    def test_hung_turn_state_machine_escape_then_nudge_and_per_action_cooldowns(self):
        """A genuinely hung turn (>= 30m quiet) gets `escape`, settles briefly, then transitions
        cleanly to `nudged` on the next tick without waiting 10 minutes; repeating the same action
        still respects RESCUE_RETRY_SECS."""
        self.register_worker("konka-tv", status="PROGRESS")
        now_t = time.time()
        self.write_busy("konka-tv", mtime=now_t - 40 * 60)
        self.write_transcript("conv-konka", mtime=now_t - 40 * 60)
        self.cs.record_event("waiting behind hung turn", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(1, now_t - 35 * 60)
        self.screen = BUSY_SPINNER

        interrupts, pastes = [], []
        def fake_interrupt(name, w):
            interrupts.append(name)
            (self.cs.worker_dir(name) / "interrupted").write_text(self.cs.now())
            return "C-c"
        self.cs.AGENTS["agy"].interrupt = fake_interrupt
        self.cs.send_text = lambda n, w, text, by=None, force_paste=False: pastes.append(n) or "pasted"

        # T+0: genuinely hung >= 30m -> escape
        self.assertEqual(self.cs.check_agy_worker_watches(now_t), "escape")
        self.assertEqual(interrupts, ["konka-tv"])

        # T+3s: still busy -> escape cooldown blocks repeated C-c
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t + 3))
        self.assertEqual(len(interrupts), 1)

        # T+3s: now at Interrupted prompt, but within AGY_ESCAPE_SETTLE_SECS (5s) -> wait
        self.screen = INTERRUPTED_FRAMED
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t + 3))
        self.assertEqual(pastes, [])

        # T+30s (next checker tick): transitions immediately to `nudged` (NOT blocked by escape's 10m cooldown!)
        self.assertEqual(self.cs.check_agy_worker_watches(now_t + 30), "nudged")
        self.assertEqual(pastes, ["konka-tv"])
        self.assertFalse((self.cs.worker_dir("konka-tv") / "busy").exists())

        # T+60s: nudge cooldown blocks immediate repeat
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t + 60))
        self.assertEqual(len(pastes), 1)

        # T+30+RESCUE_RETRY_SECS+1: nudge cooldown expired -> nudged again
        self.assertEqual(self.cs.check_agy_worker_watches(now_t + 30 + self.cs.RESCUE_RETRY_SECS + 1), "nudged")
        self.assertEqual(len(pastes), 2)

    def test_legacy_watch_rescue_record_escape_does_not_block_nudge(self):
        self.register_worker("konka-tv", status="PROGRESS")
        now_t = time.time()
        self.write_busy("konka-tv", mtime=now_t - 600)
        self.cs.record_event("stuck", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(1, now_t - 600)
        # Legacy watch-rescue file left by an older agentsec version 60s ago after a bad escape
        (self.cs.worker_dir("konka-tv") / "watch-rescue").write_text(
            json.dumps({"at": now_t - 60, "what": "escape"})
        )
        self.screen = INTERRUPTED_FRAMED
        self.cs.send_text = lambda *a, **kw: "pasted"
        self.assertEqual(self.cs.check_agy_worker_watches(now_t), "nudged")

    def test_dialog_and_armed_watch_are_never_rescued(self):
        self.register_worker("konka-tv", status="PROGRESS")
        now_t = time.time()
        self.cs.record_event("msg", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.age_event(1, now_t - 300)

        interrupts, pastes = [], []
        self.cs.AGENTS["agy"].interrupt = lambda *a: interrupts.append(a) or "C-c"
        self.cs.send_text = lambda *a, **kw: pastes.append(a) or "pasted"

        # Dialog open -> skip both escape and nudge
        self.screen = DIALOG_SCREEN
        self.write_busy("konka-tv", mtime=now_t - 3600)
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))

        # Armed watch -> skip even when idle
        self.screen = IDLE_EMPTY
        (self.cs.worker_dir("konka-tv") / "busy").unlink(missing_ok=True)
        lock = open(self.cs.event_home("konka-tv") / self.cs.EVENT_WATCH, "a")
        self.addCleanup(lock.close)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))

        self.assertEqual(interrupts, [])
        self.assertEqual(pastes, [])

    def test_remote_agy_worker_uses_remote_host_not_local_window_id(self):
        """A remote worker whose remote window happens to be `@0` (same as local secretary) must
        check remote liveness and capture the remote pane, never local `@0`."""
        self.register_worker("remote-agy", status="PROGRESS", host="devbox", window="@0")
        now_t = time.time()
        self.cs.record_event("for remote", kind=self.cs.MESSAGE_KIND, who="remote-agy")
        self.age_event(1, now_t - 300, who="remote-agy")

        # Local tmux has @0 (idle secretary), while remote host has @0 busy with spinner!
        self.cs.alive_windows = lambda: {"@0"}
        self.screen = IDLE_EMPTY  # local pane_text would falsely say idle!
        remote_captures = []
        fake_remote = SimpleNamespace(
            ssh_target="dev@box",
            remote_session="agentsec-remote",
            alive_windows=lambda: {"@0"},
            is_alive=lambda win: win == "@0",
            worker_pane=lambda w: "@0",
            capture_screen=lambda target, lines=0, suggestion="drop": remote_captures.append(target) or BUSY_SPINNER,
        )
        self.cs.host_for = lambda w: fake_remote
        self.write_busy("remote-agy", mtime=now_t - 60)

        pastes, interrupts = [], []
        self.cs.send_text = lambda *a, **kw: pastes.append(a) or "pasted"
        self.cs.AGENTS["agy"].interrupt = lambda *a: interrupts.append(a) or "C-c"

        # Remote pane is actively busy -> must inspect remote screen and NOT paste or interrupt
        self.assertIsNone(self.cs.check_agy_worker_watches(now_t))
        self.assertEqual(remote_captures, ["@0"])
        self.assertEqual(pastes, [])
        self.assertEqual(interrupts, [])

        # If remote pane is Interrupted -> clears stale busy and nudges remote worker
        fake_remote.capture_screen = lambda target, lines=0, suggestion="drop": INTERRUPTED_FRAMED
        self.assertEqual(self.cs.check_agy_worker_watches(now_t), "nudged")
        self.assertEqual(len(pastes), 1)
        self.assertFalse((self.cs.worker_dir("remote-agy") / "busy").exists())

    def test_agy_worker_events_waiting_skips_worker_alive_when_no_owed_events(self):
        w = self.register_worker("remote-agy", status="PROGRESS", host="devbox", window="@0")
        now_t = time.time()
        alive_calls = []
        self.cs._worker_alive = lambda *a, **kw: alive_calls.append(a) or True

        # No owed events -> must return False without calling _worker_alive (no SSH)
        self.assertFalse(self.cs.agy_worker_events_waiting("remote-agy", w, now_t))
        self.assertEqual(alive_calls, [])

        # Fresh event (< WATCH_LOST_SECS) -> still skips _worker_alive
        self.cs.record_event("fresh", kind=self.cs.MESSAGE_KIND, who="remote-agy")
        self.age_event(1, now_t - 5, who="remote-agy")
        self.assertFalse(self.cs.agy_worker_events_waiting("remote-agy", w, now_t))
        self.assertEqual(alive_calls, [])

        # Aged event (>= WATCH_LOST_SECS) with no watch armed -> now checks _worker_alive
        self.age_event(1, now_t - self.cs.WATCH_LOST_SECS - 5, who="remote-agy")
        self.assertTrue(self.cs.agy_worker_events_waiting("remote-agy", w, now_t))
        self.assertEqual(len(alive_calls), 1)


class SiblingWatchdogTests(RescueTestBase):
    def test_check_stuck_alerts_once_on_abandoned_interrupted_agy_worker_with_no_messages(self):
        self.register_worker("konka-tv", status="WAITING")
        now_t = time.time()
        busy_path = self.write_busy("konka-tv", mtime=now_t - 120)
        self.screen = INTERRUPTED_FRAMED
        self.cs.user_watching = lambda win: False

        alerts = []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)

        # First sighting records since=now_t and cleans stale busy, does not alert yet
        self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
        self.assertFalse(busy_path.exists())
        self.assertEqual(alerts, [])

        # After STUCK_SECS (60s) -> raises one alert
        raised = self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 1)
        self.assertEqual(len(raised), 1)
        self.assertIn("konka-tv", raised[0])
        self.assertIn("Interrupted", raised[0])

        # Subsequent tick -> deduplicated
        self.assertEqual(self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 30), [])

        # Ticking custom statusLine countdown / percentages (including 2h49m -> 59m) must NOT re-alert
        self.screen = (
            "● Read(/tmp/claude-konka-tv/screen_apps.png) (ctrl+o to expand)\n"
            "  ⎿  Interrupted · What should Antigravity CLI do instead?\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "Gemini 4 Neon (High) │ ctx 28% │ ⛁ 87% │ ⟳59m\n"
            "5h ▰▰▰▰▰▰▰▰ 95% ⟳59m │ 7d ▰▰▰▰▰▰▱▱ 79% ⟳4d14h │ ↑147.4k ↓14.5k ⛁1.13M │ $0.83\n"
        )
        self.assertEqual(self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 120), [])
        self.assertEqual(len(alerts), 1)

    def test_check_stuck_uses_remote_host_not_local_window_id(self):
        self.register_worker("remote-agy", status="PROGRESS", host="devbox", window="@0")
        now_t = time.time()
        busy_path = self.write_busy("remote-agy", mtime=now_t - 120)
        self.cs.alive_windows = lambda: {"@0"}
        self.screen = INTERRUPTED_FRAMED  # local @0 is interrupted, remote @0 is busy
        self.cs.user_watching = lambda win: False

        remote_captures = []
        fake_remote = SimpleNamespace(
            ssh_target="dev@box",
            remote_session="agentsec-remote",
            alive_windows=lambda: {"@0"},
            is_alive=lambda win: win == "@0",
            capture_screen=lambda target, lines=0, suggestion="drop": remote_captures.append(target) or BUSY_SPINNER,
            send_key=lambda target, key: None,
        )
        self.cs.host_for = lambda w: fake_remote

        alerts, keys = [], []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)
        self.cs.tmux = lambda *a, **k: keys.append(a) or ""

        self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
        self.assertEqual(self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 10), [])
        self.assertEqual(remote_captures, ["@0", "@0"])
        self.assertTrue(busy_path.exists())
        self.assertEqual(alerts, [])
        self.assertEqual([k for k in keys if k and k[0] == "send-keys"], [])

    def test_check_stuck_remote_no_wait_starting_agy_trust_dialog_auto_answer_and_alert(self):
        trust_screen = (
            "Accessing workspace:\n"
            "/home/dev/github/claudesec-wt-electron-app\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
        )
        self.register_worker(
            "remote-wt", status="STARTING", host="dev@syd", host_alias="syd",
            window="@0", local_window="@12",
        )
        now_t = time.time()
        self.cs.alive_windows = lambda: {"@0", "@12"}
        self.screen = IDLE_EMPTY  # local @0 is secretary (must never be read)
        local_keys = []
        self.cs.tmux = lambda *a, **k: local_keys.append(a) or ""
        watching_windows = []
        self.cs.user_watching = lambda win: watching_windows.append(win) or False

        alerts = []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)

        remote_state = {"screen": trust_screen, "dismiss_on_enter": True}
        remote_keys = []

        def fake_send_key(target, key):
            remote_keys.append((target, key))
            if remote_state["dismiss_on_enter"] and key == "Enter":
                remote_state["screen"] = BUSY_SPINNER

        fake_remote = SimpleNamespace(
            ssh_target="dev@syd",
            remote_session="agentsec-remote",
            alive_windows=lambda: {"@0"},
            is_alive=lambda win: win == "@0",
            capture_screen=lambda target, lines=0, suggestion="drop": remote_state["screen"],
            send_key=fake_send_key,
        )
        self.cs.host_for = lambda w: fake_remote

        with mock.patch.object(self.cs.time, "sleep", lambda s: None):
            # Case 1: Enter successfully dismisses the trust dialog -> unblocks silently via remote host
            self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
            self.assertEqual(remote_keys, [("@0", "Enter")])
            self.assertEqual(local_keys, [])
            self.assertEqual(alerts, [])

            # Case 2: Enter fails to dismiss -> immediately marks WAITING_PERMISSION and pushes error alert
            remote_keys.clear()
            remote_state["screen"] = trust_screen
            remote_state["dismiss_on_enter"] = False
            raised = self.cs.check_stuck(now_t=now_t + 30)
            self.assertEqual(remote_keys, [("@0", "Enter")])
            self.assertEqual(local_keys, [])
            self.assertEqual(len(raised), 1)
            self.assertEqual(self.cs.alert_kind(raised[0]), "error")
            self.assertIn("remote-wt", raised[0])
            self.assertIn("Do you trust the contents of this project?", raised[0])
            self.assertEqual(watching_windows[-1], "@12")  # checked local mirror tab, not remote @0
            reg = self.cs.read_registry()[1]["remote-wt"]
            self.assertEqual(reg["status"], "WAITING_PERMISSION")
            self.assertEqual(reg["permission_source"], "screen")
            self.assertEqual(reg["status_before"], "STARTING")

            # Subsequent tick does not spam Enter or double-alert
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 60), [])
            self.assertEqual(remote_keys, [("@0", "Enter")])
            self.assertEqual(len(alerts), 1)

            # Once the user approves the dialog in the window, watchdog restores status cleanly
            remote_state["screen"] = BUSY_SPINNER
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 90), [])
            reg = self.cs.read_registry()[1]["remote-wt"]
            self.assertEqual(reg["status"], "STARTING")
            self.assertNotIn("permission_source", reg)

    def test_check_stuck_remote_permission_dialog_respects_local_mirror_watching(self):
        perm_screen = (
            "Do you want to run rm -rf build?\n"
            "> Yes\n"
            "  No\n"
            "Enter to confirm · Esc to cancel\n"
        )
        self.register_worker(
            "remote-perm", status="STARTING", host="dev@syd", host_alias="syd",
            window="@0", local_window="@15",
        )
        now_t = time.time()
        fake_remote = SimpleNamespace(
            ssh_target="dev@syd",
            remote_session="agentsec-remote",
            alive_windows=lambda: {"@0"},
            is_alive=lambda win: win == "@0",
            capture_screen=lambda target, lines=0, suggestion="drop": perm_screen,
            send_key=lambda target, key: None,
        )
        self.cs.host_for = lambda w: fake_remote
        alerts = []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)

        # User watching local mirror tab @15 -> suppresses alert
        self.cs.user_watching = lambda win: win == "@15"
        self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
        self.assertEqual(self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 10), [])
        self.assertEqual(alerts, [])

        # User switches away -> updates status and alerts as error
        self.cs.user_watching = lambda win: False
        raised = self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 20)
        self.assertEqual(len(raised), 1)
        self.assertEqual(self.cs.alert_kind(raised[0]), "error")
        self.assertIn("remote-perm@syd", raised[0])
        self.assertEqual(self.cs.read_registry()[1]["remote-perm"]["status"], "WAITING_PERMISSION")

    def test_check_stuck_remote_timeout_short_circuits_host_and_preserves_state(self):
        """SSH timeout / rc=255 in check_stuck passes bounded timeout=8, immediately short-circuits
        remaining workers on the failed host while still checking other hosts, and never misinterprets
        SSH failure as dialog dismissal or wipes stuck.json auto_answered state."""
        trust_screen = (
            "Accessing workspace:\n"
            "/home/dev/github/claudesec\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "Use ↑/↓ to navigate · Enter to select\n"
        )
        (self.home / "registry.json").write_text(json.dumps({"focus": None, "workers": {
            "syd-1": {
                "status": "STARTING", "agent": "agy", "host": "dev@syd", "host_alias": "syd",
                "window": "@1", "local_window": "@11", "dir": "/srv/a", "task": "t",
                "session": None, "started_at": "2026-12-22T10:00:00+00:00",
            },
            "syd-2": {
                "status": "STARTING", "agent": "agy", "host": "dev@syd", "host_alias": "syd",
                "window": "@2", "local_window": "@12", "dir": "/srv/b", "task": "t",
                "session": None, "started_at": "2026-12-22T10:00:00+00:00",
            },
            "tok-1": {
                "status": "PROGRESS", "agent": "agy", "host": "dev@tok", "host_alias": "tok",
                "window": "@3", "local_window": "@13", "dir": "/srv/c", "task": "t",
                "session": "s-tok", "started_at": "2026-12-22T10:00:00+00:00",
            },
        }}))
        for wname in ("syd-1", "syd-2", "tok-1"):
            d = self.cs.worker_dir(wname)
            d.mkdir(parents=True, exist_ok=True)
            (d / "prompt.md").write_text("rules\n")

        self.cs.user_watching = lambda win: False
        alerts = []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)
        now_t = time.time()

        syd_calls = []
        tok_calls = []
        syd_mode = {"alive": "ok", "capture": "trust", "send": "ok"}

        class FakeHost:
            def __init__(self, target, log, mode):
                self.ssh_target = target
                self.remote_session = "agentsec-remote"
                self._log = log
                self._mode = mode

            def alive_windows(self, *, timeout=None):
                self._log.append(("alive_windows", timeout))
                if self._mode["alive"] == "timeout":
                    raise self.cs_timeout()
                if self._mode["alive"] == "rc255":
                    raise self.cs_rc255()
                return {"@1", "@2", "@3"}

            def capture_screen(self, target, lines=0, suggestion="drop", *, timeout=None):
                self._log.append(("capture_screen", target, timeout))
                m = self._mode["capture"]
                if m == "timeout":
                    raise self.cs_timeout()
                if m == "rc255":
                    raise self.cs_rc255()
                if m == "trust":
                    return trust_screen
                return BUSY_SPINNER

            def send_key(self, target, key, *, timeout=None):
                self._log.append(("send_key", target, key, timeout))
                if self._mode["send"] == "timeout":
                    raise self.cs_timeout()
                if self._mode["send"] == "rc255":
                    raise self.cs_rc255()

            def cs_timeout(self):
                return self.cs_mod.subprocess.TimeoutExpired(["ssh"], 8)

            def cs_rc255(self):
                return self.cs_mod.subprocess.CalledProcessError(255, ["ssh"], "", "Connection closed")

        syd_host = FakeHost("dev@syd", syd_calls, syd_mode)
        syd_host.cs_mod = self.cs
        tok_host = FakeHost("dev@tok", tok_calls, {"alive": "ok", "capture": "busy", "send": "ok"})
        tok_host.cs_mod = self.cs
        self.cs.host_for = lambda w: syd_host if w.get("host") == "dev@syd" else tok_host

        with mock.patch.object(self.cs.time, "sleep", lambda s: None):
            # 1) Normal tick: syd-1 and syd-2 auto-enter fails to dismiss -> both marked WAITING_PERMISSION
            #    with auto_answered=True, and timeout=REMOTE_WATCHDOG_TIMEOUT passed everywhere.
            raised = self.cs.check_stuck(now_t=now_t)
            self.assertEqual(len(raised), 2)
            self.assertIn(("alive_windows", self.cs.REMOTE_WATCHDOG_TIMEOUT), syd_calls)
            self.assertIn(("capture_screen", "@1", self.cs.REMOTE_WATCHDOG_TIMEOUT), syd_calls)
            self.assertIn(("send_key", "@1", "Enter", self.cs.REMOTE_WATCHDOG_TIMEOUT), syd_calls)
            self.assertEqual(self.cs.read_registry()[1]["syd-1"]["status"], "WAITING_PERMISSION")
            self.assertEqual(self.cs.read_registry()[1]["syd-2"]["status"], "WAITING_PERMISSION")
            stuck = json.loads((self.home / "stuck.json").read_text())
            self.assertTrue(stuck["syd-1"]["auto_answered"])
            self.assertTrue(stuck["syd-2"]["auto_answered"])

            # 2) Next tick: syd capture_screen fails with SSH rc=255 on syd-1 ->
            #    - syd-2 is short-circuited (no capture_screen for @2!)
            #    - tok-1 on different host is STILL checked
            #    - WAITING_PERMISSION is NOT cleared, stuck.json auto_answered=True is preserved
            syd_calls.clear()
            tok_calls.clear()
            syd_mode["capture"] = "rc255"
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 30), [])
            syd_captures = [c for c in syd_calls if c[0] == "capture_screen"]
            self.assertEqual(syd_captures, [("capture_screen", "@1", self.cs.REMOTE_WATCHDOG_TIMEOUT)])
            self.assertEqual([c[0] for c in tok_calls], ["alive_windows", "capture_screen"])
            self.assertEqual(self.cs.read_registry()[1]["syd-1"]["status"], "WAITING_PERMISSION")
            self.assertEqual(self.cs.read_registry()[1]["syd-2"]["status"], "WAITING_PERMISSION")
            stuck = json.loads((self.home / "stuck.json").read_text())
            self.assertTrue(stuck["syd-1"]["auto_answered"])
            self.assertTrue(stuck["syd-2"]["auto_answered"])

            # 3) Next tick: syd alive_windows times out -> short-circuits syd-2, preserves state
            syd_calls.clear()
            tok_calls.clear()
            syd_mode["alive"] = "timeout"
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 60), [])
            self.assertEqual(syd_calls, [("alive_windows", self.cs.REMOTE_WATCHDOG_TIMEOUT)])
            self.assertEqual([c[0] for c in tok_calls], ["alive_windows", "capture_screen"])
            self.assertEqual(self.cs.read_registry()[1]["syd-1"]["status"], "WAITING_PERMISSION")
            self.assertEqual(self.cs.read_registry()[1]["syd-2"]["status"], "WAITING_PERMISSION")
            stuck = json.loads((self.home / "stuck.json").read_text())
            self.assertTrue(stuck["syd-1"]["auto_answered"])
            self.assertTrue(stuck["syd-2"]["auto_answered"])

            # 4) Network recovers, trust dialog still up -> NO repeat Enter, NO repeat alert
            syd_calls.clear()
            syd_mode["alive"] = "ok"
            syd_mode["capture"] = "trust"
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 90), [])
            self.assertEqual([c for c in syd_calls if c[0] == "send_key"], [])
            self.assertEqual(len(alerts), 2)

            # 5) User genuinely dismisses dialog -> status restores to STARTING
            syd_mode["capture"] = "busy"
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 120), [])
            self.assertEqual(self.cs.read_registry()[1]["syd-1"]["status"], "STARTING")
            self.assertEqual(self.cs.read_registry()[1]["syd-2"]["status"], "STARTING")

            # 6) send_key timeout on syd-1 -> answer_dialog returns False, syd-2 is short-circuited,
            #    auto_answered is NOT set, tok-1 is still inspected
            syd_calls.clear()
            tok_calls.clear()
            syd_mode["capture"] = "trust"
            syd_mode["send"] = "timeout"
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 150), [])
            self.assertEqual([c for c in syd_calls if c[0] == "send_key"], [
                ("send_key", "@1", "Enter", self.cs.REMOTE_WATCHDOG_TIMEOUT),
            ])
            self.assertEqual([c for c in syd_calls if c[0] == "capture_screen"], [
                ("capture_screen", "@1", self.cs.REMOTE_WATCHDOG_TIMEOUT),
            ])
            self.assertEqual([c[0] for c in tok_calls], ["alive_windows", "capture_screen"])
            self.assertEqual(self.cs.read_registry()[1]["syd-1"]["status"], "STARTING")
            self.assertEqual(self.cs.read_registry()[1]["syd-2"]["status"], "STARTING")

    def test_check_stuck_remote_post_enter_capture_failure_records_auto_answered(self):
        """If send_key(Enter) succeeds on a remote trust dialog and the immediate post-Enter
        capture_screen fails with SSH timeout/rc=255, watchdog records auto_answered=True,
        short-circuits the host, does not clear WAITING_PERMISSION, and won't press Enter again."""
        trust_screen = (
            "Accessing workspace:\n"
            "/home/dev/github/claudesec\n"
            "Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
        )
        self.register_worker(
            "r-blip", status="STARTING", host="dev@syd", host_alias="syd",
            window="@1", local_window="@11",
        )
        self.cs.user_watching = lambda win: False
        self.cs.raise_alert = lambda text, key=None: None
        calls = []
        cap_n = {"n": 0}

        def fake_capture(target, lines=0, suggestion="drop", *, timeout=None):
            cap_n["n"] += 1
            calls.append(("capture", cap_n["n"], timeout))
            if cap_n["n"] == 2:
                raise self.cs.subprocess.CalledProcessError(255, ["ssh"], "", "reset by peer")
            return trust_screen

        fake_remote = SimpleNamespace(
            ssh_target="dev@syd",
            remote_session="agentsec-remote",
            alive_windows=lambda *, timeout=None: {"@1"},
            capture_screen=fake_capture,
            send_key=lambda target, key, *, timeout=None: calls.append(("send_key", target, key, timeout)),
        )
        self.cs.host_for = lambda w: fake_remote
        now_t = time.time()

        with mock.patch.object(self.cs.time, "sleep", lambda s: None):
            self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
            stuck = json.loads((self.home / "stuck.json").read_text())
            self.assertTrue(stuck["r-blip"]["auto_answered"])
            # Recovery tick: dialog is still up, must NOT press Enter a second time
            self.assertEqual(self.cs.check_stuck(now_t=now_t + 30), [])
            send_calls = [c for c in calls if c[0] == "send_key"]
            self.assertEqual(len(send_calls), 1)

    def test_check_stuck_skips_terminal_done_failed_and_waits_stuck_secs_for_normal_dialog(self):
        perm_screen = (
            "Do you want to run pytest?\n"
            "> Yes\n"
            "  No\n"
            "Enter to confirm · Esc to cancel\n"
        )
        (self.home / "registry.json").write_text(json.dumps({"focus": None, "workers": {
            "w-done": {"status": "DONE", "agent": "agy", "window": "@1", "dir": str(self.root), "task": "t", "session": "s1"},
            "w-fail": {"status": "FAILED", "agent": "agy", "window": "@2", "dir": str(self.root), "task": "t", "session": "s2"},
            "w-run": {"status": "PROGRESS", "agent": "claude", "window": "@3", "dir": str(self.root), "task": "t", "session": "s3"},
        }}))
        for wname in ("w-done", "w-fail", "w-run"):
            self.cs.worker_dir(wname).mkdir(parents=True, exist_ok=True)
        self.cs.alive_windows = lambda: {"@1", "@2", "@3"}
        captured_targets = []
        self.cs.pane_text = lambda target, suggestion="mark", timeout=None: captured_targets.append(target) or perm_screen
        self.cs.user_watching = lambda win: False
        alerts = []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)
        now_t = time.time()

        # Tick 1 (t=0): DONE/FAILED skipped completely; w-run NOT yet WAITING_PERMISSION before STUCK_SECS
        self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
        self.assertEqual(captured_targets, ["@3"])
        self.assertEqual(self.cs.read_registry()[1]["w-done"]["status"], "DONE")
        self.assertEqual(self.cs.read_registry()[1]["w-fail"]["status"], "FAILED")
        self.assertEqual(self.cs.read_registry()[1]["w-run"]["status"], "PROGRESS")

        # Tick 2 (t=STUCK_SECS - 1): still PROGRESS
        self.assertEqual(self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS - 1), [])
        self.assertEqual(self.cs.read_registry()[1]["w-run"]["status"], "PROGRESS")

        # Tick 3 (t=STUCK_SECS + 1): transitions to WAITING_PERMISSION and alerts once
        raised = self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 1)
        self.assertEqual(len(raised), 1)
        self.assertEqual(self.cs.read_registry()[1]["w-run"]["status"], "WAITING_PERMISSION")
        self.assertEqual(self.cs.read_registry()[1]["w-run"]["permission_source"], "screen")
        self.assertEqual(self.cs.read_registry()[1]["w-done"]["status"], "DONE")
        self.assertEqual(self.cs.read_registry()[1]["w-fail"]["status"], "FAILED")

    def test_check_stuck_does_not_duplicate_permission_request_hook_alert(self):
        perm_screen = (
            "Do you want to overwrite app.py?\n"
            "❯ 1. Yes\n"
            "  2. No\n"
            "Esc to cancel · Tab to amend\n"
        )
        self.register_worker("claude-perm", agent="claude", status="PROGRESS", window="@1")
        self.screen = perm_screen
        self.cs.user_watching = lambda win: False
        alerts = []
        self.cs.raise_alert = lambda text, key=None: alerts.append(text)
        now_t = time.time()

        # t=0: check_stuck sees dialog, records stuck.json, does NOT flip status to WAITING_PERMISSION yet
        self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
        self.assertEqual(self.cs.read_registry()[1]["claude-perm"]["status"], "PROGRESS")

        # t=4s: PermissionRequest hook fires and owns WAITING_PERMISSION + raises 1 alert
        marker = self.cs.worker_dir("claude-perm") / "waiting-permission"
        marker.write_text(json.dumps({"token": "tok-1", "detail": "Write app.py"}))
        with mock.patch.dict(os.environ, {"AGENTSEC_TOKEN": "tok-1", "AGENTSEC_DELAY": "0"}):
            self.cs.hook_worker_permission_alert("claude-perm")
        self.assertEqual(len(alerts), 1)
        reg = self.cs.read_registry()[1]["claude-perm"]
        self.assertEqual(reg["status"], "WAITING_PERMISSION")
        self.assertNotIn("permission_source", reg)

        # t=STUCK_SECS+10: check_stuck must NOT raise a second alert for the same prompt
        self.assertEqual(self.cs.check_stuck(now_t=now_t + self.cs.STUCK_SECS + 10), [])
        self.assertEqual(len(alerts), 1)

    def test_check_stuck_skips_interrupted_worker_when_messages_owed_or_user_watching(self):
        self.register_worker("konka-tv", status="PROGRESS")
        now_t = time.time()
        self.screen = INTERRUPTED_FRAMED
        self.cs.raise_alert = lambda text, key=None: None

        # User watching -> no alert
        self.cs.user_watching = lambda win: True
        self.assertEqual(self.cs.check_stuck(now_t=now_t), [])
        self.assertEqual(self.cs.check_stuck(now_t=now_t + 120), [])

        # User not watching, but owed events exist (watch-rescue handles it) -> no alert
        self.cs.user_watching = lambda win: False
        self.cs.record_event("pending msg", kind=self.cs.MESSAGE_KIND, who="konka-tv")
        self.assertEqual(self.cs.check_stuck(now_t=now_t + 200), [])
        self.assertEqual(self.cs.check_stuck(now_t=now_t + 300), [])

    def test_check_watch_recovers_agy_secretary_stuck_busy_on_interrupted_prompt(self):
        self.cs.raise_alert("report waiting while secretary interrupted")
        now_t = time.time()
        self.age_event(1, now_t - 300, who=None)
        self.cs.secretary_session = lambda: {
            "agent": "agy",
            "status": "busy",
            "sessionId": "sec-s1",
            "statusUpdatedAt": (now_t - 300) * 1000,
        }
        self.cs.transcript_tail = lambda sid: (now_t - 300, False)
        self.cs.session_pane = lambda s: "%0"
        self.cs.watcher_armed = lambda: False
        self.screen = INTERRUPTED_FRAMED

        keys = []
        self.cs.tmux = lambda *a, **k: keys.append(a) or ""
        self.assertEqual(self.cs.check_watch(now_t), "typed")
        self.assertEqual(self.cs.read_agy_secretary_state().get("status"), "idle")
        typed = [k for k in keys if k[:1] == ("send-keys",) and "-l" in k]
        self.assertEqual(len(typed), 1)
        self.assertEqual(keys[-1], ("send-keys", "-t", "%0", "Enter"))


if __name__ == "__main__":
    unittest.main()
