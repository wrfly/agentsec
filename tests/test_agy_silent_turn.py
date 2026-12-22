"""Tests for agy secretary silent-turn termination (`agentsec silent` + PostInvocation hook),
watch_stop_heal auto-silent finish, `stuck_on_dialog` early exit, and `spawn --no-wait`."""
import contextlib
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_agy import AgyBase  # noqa: E402


class AgySilentTurnTests(AgyBase):
    def setUp(self):
        super().setUp()
        self.cs.in_secretary_pane = lambda sess: True
        self.orig_env = {
            k: os.environ.get(k)
            for k in (
                "AGENTSEC_SECRETARY",
                "AGENTSEC_WORKER",
                "ANTIGRAVITY_CONVERSATION_ID",
                "ANTIGRAVITY_ROOT_CONVERSATION_ID",
            )
        }
        os.environ["AGENTSEC_SECRETARY"] = "1"
        os.environ.pop("AGENTSEC_WORKER", None)
        os.environ.pop("ANTIGRAVITY_CONVERSATION_ID", None)
        os.environ.pop("ANTIGRAVITY_ROOT_CONVERSATION_ID", None)

    def tearDown(self):
        for k, v in self.orig_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        super().tearDown()

    def _run_hook(self, fn, payload):
        out = io.StringIO()
        orig_stdin = sys.stdin
        try:
            sys.stdin = io.StringIO(json.dumps(payload))
            with contextlib.redirect_stdout(out):
                fn()
        finally:
            sys.stdin = orig_stdin
        raw = out.getvalue().strip()
        return json.loads(raw) if raw else {}

    def test_explicit_silent_terminates_when_watcher_armed(self):
        self.cs._watcher_armed_for = lambda who, conv="": True
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = "conv-s1"
        self.cs.cmd_silent(SimpleNamespace())
        self.assertTrue((self.home / self.cs.AGY_SILENT_FILE).exists())

        res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s1",
            "rootConversationId": "conv-s1",
            "invocationNum": 0,
        })
        self.assertEqual(res, {"terminationBehavior": "terminate"})
        # One-shot: consumed so next invocation does not terminate
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())
        res2 = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s1",
            "rootConversationId": "conv-s1",
            "invocationNum": 1,
        })
        self.assertEqual(res2, {})

    def test_explicit_silent_without_watcher_forces_watch_then_auto_terminates(self):
        armed = {"ok": False}
        self.cs._watcher_armed_for = lambda who, conv="": armed["ok"]
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: armed["ok"]
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = "conv-s2"
        self.cs.cmd_silent(SimpleNamespace())

        # Watcher not armed yet -> force_continue with reminder, switches marker to watch_heal
        res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s2",
            "rootConversationId": "conv-s2",
        })
        self.assertEqual(res.get("terminationBehavior"), "force_continue")
        steps = res.get("injectSteps") or []
        self.assertTrue(steps)
        self.assertIn("watch", steps[0]["systemMessage"]["systemMessage"])
        marker = self.cs.read_agy_silent(conv="conv-s2")
        self.assertEqual(marker.get("mode"), "watch_heal")

        # Once watch is armed on the immediately following invocation -> terminates silently with zero text
        armed["ok"] = True
        res_done = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s2",
            "rootConversationId": "conv-s2",
        })
        self.assertEqual(res_done, {"terminationBehavior": "terminate"})
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

        # If watch is STILL not armed on the next invocation, watch_heal is one-shot and cleared
        # immediately so it can never remain sticky into a later invocation.
        armed["ok"] = False
        self.cs.cmd_silent(SimpleNamespace())
        res_retry = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s2",
            "rootConversationId": "conv-s2",
        })
        self.assertEqual(res_retry.get("terminationBehavior"), "force_continue")
        self.assertEqual(self.cs.read_agy_silent(conv="conv-s2").get("mode"), "watch_heal")

        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s2",
            "rootConversationId": "conv-s2",
        }), {})
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

        armed["ok"] = True
        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s2",
            "rootConversationId": "conv-s2",
        }), {})

    def test_explicit_silent_skips_watch_check_when_watch_stop_heal_disabled(self):
        (self.home / "config.json").write_text(json.dumps({"watch_stop_heal": False}))
        self.cs._watcher_armed_for = lambda who, conv="": False
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: False
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = "conv-s3"
        self.cs.cmd_silent(SimpleNamespace())
        res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s3",
            "rootConversationId": "conv-s3",
        })
        self.assertEqual(res, {"terminationBehavior": "terminate"})

    def test_watch_stop_heal_full_chain_stop_preinvocation_watch_postinvocation(self):
        """Regression for blocker #1: Stop -> PreInvocation (first_in_turn=True) -> watch ->
        PostInvocation preserves the one-shot from_stop watch_heal marker once, auto-terminates
        silently, and never stays sticky across a second turn, user turn, or new event."""
        armed = {"ok": False}
        self.cs._watcher_armed_for = lambda who, conv="": armed["ok"]
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: armed["ok"]
        self.cs.agy_user_turn = lambda data, st: (False, {})
        self.cs.ensure_reminder_checker = lambda: None

        # 1) Stop triggers watch_stop_heal (marks status=idle and writes from_stop=True watch_heal)
        stop_res = self._run_hook(self.cs.hook_agy_secretary_stop, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "terminationReason": "NO_TOOL_CALL",
            "executionNum": 0,
            "continuationActive": False,
        })
        self.assertEqual(stop_res.get("decision"), "continue")
        marker = self.cs.read_agy_silent(conv="conv-h1")
        self.assertIsNotNone(marker)
        self.assertEqual(marker.get("mode"), "watch_heal")
        self.assertTrue(marker.get("from_stop"))

        # 2) Continuation fires PreInvocation with first_in_turn=True (status was idle)
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "invocationNum": 0,
            "initialNumSteps": 10,
            "lastUserInput": "",
        })
        # Marker kept once, with from_stop consumed (False) to prevent double-stickiness
        marker_after = self.cs.read_agy_silent(conv="conv-h1")
        self.assertIsNotNone(marker_after)
        self.assertEqual(marker_after.get("mode"), "watch_heal")
        self.assertFalse(marker_after.get("from_stop"))

        # 3) Secretary arms watch -> PostInvocation terminates silently with zero text
        armed["ok"] = True
        post_res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
        })
        self.assertEqual(post_res, {"terminationBehavior": "terminate"})
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

        # 4) No double-stickiness: a second first_in_turn PreInvocation clears consumed watch_heal
        armed["ok"] = False
        self._run_hook(self.cs.hook_agy_secretary_stop, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "terminationReason": "NO_TOOL_CALL",
            "executionNum": 0,
            "continuationActive": False,
        })
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "invocationNum": 0,
            "initialNumSteps": 20,
            "lastUserInput": "",
        })
        self.assertFalse(self.cs.read_agy_silent(conv="conv-h1").get("from_stop"))
        # Another new turn arrives before PostInvocation -> must clear
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "invocationNum": 0,
            "initialNumSteps": 25,
            "lastUserInput": "",
        })
        self.assertIsNone(self.cs.read_agy_silent(conv="conv-h1"))

        # 5) If user speaks on the continuation, PreInvocation clears from_stop watch_heal
        self._run_hook(self.cs.hook_agy_secretary_stop, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "terminationReason": "NO_TOOL_CALL",
            "executionNum": 0,
            "continuationActive": False,
        })
        self.cs.agy_user_turn = lambda data, st: (True, {})
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "invocationNum": 0,
            "initialNumSteps": 30,
            "lastUserInput": "user question",
        })
        self.assertIsNone(self.cs.read_agy_silent(conv="conv-h1"))

        # 6) If a new unread event arrives before continuation PreInvocation, it clears watch_heal
        self.cs.agy_user_turn = lambda data, st: (False, {})
        self._run_hook(self.cs.hook_agy_secretary_stop, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "terminationReason": "NO_TOOL_CALL",
            "executionNum": 0,
            "continuationActive": False,
        })
        ev_id = int(self.cs.record_event("worker foo DONE", kind="notice"))
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "invocationNum": 0,
            "initialNumSteps": 35,
            "lastUserInput": "",
        })
        self.assertIsNone(self.cs.read_agy_silent(conv="conv-h1"))
        armed["ok"] = True
        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
        }), {})
        # Event remains delivered (not silently swallowed by terminate)
        rec = self.cs.read_event(self.cs.events_root(None) / f"{ev_id:06d}.json")
        self.assertEqual(rec.get("status"), "delivered")

    def test_watch_heal_cleared_on_concurrent_event_never_swallows_report(self):
        """Regression for blocker #2: when `agentsec silent` without watch triggers force_continue
        (mode=watch_heal) and the subsequent `watch` immediately exits with a new unread worker
        report, watch_heal must be cleared (never left sticky to terminate & ack the report)."""
        armed = {"ok": False}
        self.cs._watcher_armed_for = lambda who, conv="": armed["ok"]
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: armed["ok"]
        self.cs.agy_user_turn = lambda data, st: (False, {})
        self.cs.ensure_reminder_checker = lambda: None
        conv = "conv-r2"
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = conv

        # Turn opens (first_in_turn=True)
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": conv,
            "rootConversationId": conv,
            "invocationNum": 0,
            "initialNumSteps": 1,
            "lastUserInput": "",
        })
        # Secretary calls `agentsec silent` without watch armed -> PostInvocation forces watch_heal
        self.cs.cmd_silent(SimpleNamespace())
        res1 = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": conv,
            "rootConversationId": conv,
        })
        self.assertEqual(res1.get("terminationBehavior"), "force_continue")
        self.assertEqual(self.cs.read_agy_silent(conv=conv).get("mode"), "watch_heal")

        # Concurrent unread worker report arrives; secretary runs watch which immediately delivers
        # the report and exits (so watcher is NOT armed!)
        ev_id = int(self.cs.record_event("worker bar DONE: important result", kind="notice"))
        ev = self.cs.read_event(self.cs.events_root(None) / f"{ev_id:06d}.json")
        self.cs.take_event(ev, who=None, conv=conv, via="watch", flushed=True, turn_claimed=False)
        armed["ok"] = False

        # PostInvocation sees watcher not armed -> returns {} and clears watch_heal (Layer b)
        res2 = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": conv,
            "rootConversationId": conv,
        })
        self.assertEqual(res2, {})
        self.assertIsNone(self.cs.read_agy_silent(conv=conv))

        # Same-turn PreInvocation (first_in_turn=False) claims the watch-delivered report
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": conv,
            "rootConversationId": conv,
            "invocationNum": 2,
            "initialNumSteps": 5,
            "lastUserInput": "",
        })
        self.assertIn(ev_id, self.cs._turn_claimed_ids(conv))

        # Secretary handles report and re-arms watch -> PostInvocation MUST NOT terminate silently
        armed["ok"] = True
        res3 = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": conv,
            "rootConversationId": conv,
        })
        self.assertEqual(res3, {})

        # Layer (a) independent check: mid-turn PreInvocation claiming a new watch event clears marker
        self.cs.mark_agy_silent(mode="watch_heal", conv=conv)
        ev2_id = int(self.cs.record_event("worker baz BLOCKED", kind="notice"))
        ev2 = self.cs.read_event(self.cs.events_root(None) / f"{ev2_id:06d}.json")
        self.cs.take_event(ev2, who=None, conv=conv, via="watch", flushed=True, turn_claimed=False)
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": conv,
            "rootConversationId": conv,
            "invocationNum": 3,
            "initialNumSteps": 8,
            "lastUserInput": "",
        })
        self.assertIsNone(self.cs.read_agy_silent(conv=conv))

        # Layer (c) independent check: even if a marker is still on disk when claimed_ids grew,
        # PostInvocation refuses to terminate and clears the marker
        self.cs.mark_agy_silent(mode="watch_heal", conv=conv, claimed_ids=[ev_id])
        self.assertIn(ev2_id, self.cs._turn_claimed_ids(conv))
        armed["ok"] = True
        res4 = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": conv,
            "rootConversationId": conv,
        })
        self.assertEqual(res4, {})
        self.assertIsNone(self.cs.read_agy_silent(conv=conv))

    def test_silent_marker_guards_conv_ttl_subagent_worker_and_turn_reset(self):
        self.cs._watcher_armed_for = lambda who, conv="": True

        # Non-secretary shell (neither AGENTSEC_SECRETARY nor AGENTSEC_WORKER) is a no-op
        os.environ.pop("AGENTSEC_SECRETARY", None)
        os.environ.pop("AGENTSEC_WORKER", None)
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = "conv-A"
        self.cs.cmd_silent(SimpleNamespace())
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

        # Worker without AGENTSEC_SECRETARY is a no-op
        os.environ["AGENTSEC_WORKER"] = "w1"
        self.cs.cmd_silent(SimpleNamespace())
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())
        os.environ.pop("AGENTSEC_WORKER", None)
        os.environ["AGENTSEC_SECRETARY"] = "1"

        # Subagent under secretary (CONVERSATION_ID != ROOT_CONVERSATION_ID) is a no-op
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = "sub-1"
        os.environ["ANTIGRAVITY_ROOT_CONVERSATION_ID"] = "conv-A"
        self.cs.cmd_silent(SimpleNamespace())
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

        # Root secretary (CONVERSATION_ID == ROOT_CONVERSATION_ID) arms marker
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = "conv-A"
        os.environ["ANTIGRAVITY_ROOT_CONVERSATION_ID"] = "conv-A"
        self.cs.cmd_silent(SimpleNamespace())
        self.assertTrue((self.home / self.cs.AGY_SILENT_FILE).exists())
        self.cs.clear_agy_silent()

        # Empty rec_conv in marker is rejected when cur_conv is non-empty
        self.cs.mark_agy_silent(mode="explicit", conv="")
        self.assertIsNone(self.cs.read_agy_silent(conv="conv-A"))
        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-A",
            "rootConversationId": "conv-A",
        }), {})
        self.cs.clear_agy_silent()

        # Different conversationId does not consume or trigger
        self.cs.mark_agy_silent(mode="explicit", conv="conv-A")
        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-B",
            "rootConversationId": "conv-B",
        }), {})
        self.assertTrue((self.home / self.cs.AGY_SILENT_FILE).exists())

        # Subagent hook does not trigger
        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "sub-1",
            "rootConversationId": "conv-A",
        }), {})

        # Expired TTL is ignored and cleaned up
        (self.home / self.cs.AGY_SILENT_FILE).write_text(json.dumps({
            "mode": "explicit", "conv": "conv-A", "at": time.time() - (self.cs.AGY_SILENT_TTL + 10),
        }))
        self.assertIsNone(self.cs.read_agy_silent(conv="conv-A"))
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

        # Stop without continue clears leftover marker
        self.cs.mark_agy_silent(mode="explicit", conv="conv-A")
        self._run_hook(self.cs.hook_agy_secretary_stop, {
            "conversationId": "conv-A",
            "rootConversationId": "conv-A",
            "terminationReason": "NO_TOOL_CALL",
            "executionNum": 0,
            "continuationActive": False,
        })
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

    def test_secretary_prompt_includes_silent_rules_for_agy(self):
        (self.home / "config.json").write_text(json.dumps({"secretary_agent": "agy"}))
        prompt = self.cs.secretary_prompt(agent="agy").read_text()
        self.assertIn("agentsec silent", prompt)
        self.assertIn("严禁", prompt)
        self.assertIn("·", prompt)
        self.assertIn("--no-wait", prompt)


class StuckOnDialogAndNoWaitTests(AgyBase):
    def test_stuck_on_dialog_early_returns_when_agy_screen_up_and_skips_remote_list_panes(self):
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "rw",
            "workers": {"rw": {"status": "STARTING", "window": "@9", "session": None}},
        }))
        calls = {"resolve": 0, "capture": 0}

        class FakeRemoteHost:
            backend = "ssh-tmux"

            def resolve_worker_pane(self, target):
                calls["resolve"] += 1
                return "%9"

            def capture_screen(self, target, lines=0, suggestion="drop"):
                calls["capture"] += 1
                return "Antigravity CLI\n> \n? for shortcuts"

            def is_alive(self, target):
                return True

        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            stuck = self.cs.stuck_on_dialog("rw", "@9", self.cs.AGENTS["agy"], wait=8, host=FakeRemoteHost())
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertFalse(stuck)
        self.assertEqual(calls["resolve"], 0)
        # up_after == 2 -> returns on 2nd poll instead of looping all 8 times
        self.assertEqual(calls["capture"], 2)

    def test_stuck_on_dialog_early_returns_immediately_when_session_started(self):
        # Registry starts with session=None, status=STARTING (fresh spawn); during poll 1
        # SessionStart records the new session id -> early returns right away.
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "w1",
            "workers": {"w1": {"status": "STARTING", "window": "@3", "session": None}},
        }))
        polls = {"n": 0}
        self.cs.resolve_worker_pane = lambda t: "%3"

        def _pane(t, suggestion="drop"):
            polls["n"] += 1
            if polls["n"] == 1:
                (self.home / "registry.json").write_text(json.dumps({
                    "focus": "w1",
                    "workers": {"w1": {"status": "STARTING", "window": "@3", "session": "conv-live"}},
                }))
            return "booting..."

        self.cs.pane_text = _pane
        self.cs.alive_windows = lambda: {"@3"}
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            stuck = self.cs.stuck_on_dialog("w1", "@3", self.cs.AGENTS["agy"], wait=8)
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertFalse(stuck)
        self.assertEqual(polls["n"], 1)

    def test_stuck_on_dialog_prefilled_session_does_not_early_exit_and_catches_trust_dialog(self):
        """Regression for blocker #3: when cmd_wake pre-populates an existing session (and/or
        non-STARTING status for --quiet) before stuck_on_dialog starts, a blank screen at 1s must
        NOT early-return before a delayed trust dialog appears."""
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "rw-wake",
            "workers": {"rw-wake": {"status": "STARTING", "window": "@11", "session": "conv-old"}},
        }))
        screens = [
            "",  # 1s: blank screen while agy is still starting in new dir
            "Do you trust this folder?\n1. Yes\nEnter to confirm",  # 2s: trust dialog appears
            "Antigravity CLI\n> \n? for shortcuts",
            "Antigravity CLI\n> \n? for shortcuts",
        ]
        sent = []
        captures = {"n": 0}

        class FakeRemoteHost:
            backend = "ssh-tmux"

            def capture_screen(self, target, lines=0, suggestion="drop"):
                captures["n"] += 1
                return screens.pop(0) if screens else "Antigravity CLI\n> \n? for shortcuts"

            def send_key(self, target, key):
                sent.append((target, key))

            def is_alive(self, target):
                return True

        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            stuck = self.cs.stuck_on_dialog("rw-wake", "@11", self.cs.AGENTS["agy"], wait=8, host=FakeRemoteHost())
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertFalse(stuck)
        self.assertEqual(sent, [("@11", "Enter")])
        self.assertGreaterEqual(captures["n"], 3)

        # Also verify --quiet wake (status already DONE, session already set) catches an unanswerable
        # dialog appearing on poll 2 instead of early-exiting on poll 1's blank screen.
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "rw-wake",
            "workers": {"rw-wake": {"status": "DONE", "window": "@12", "session": "conv-old"}},
        }))
        screens2 = [
            "",
            "Do you want to allow this workspace?\n1. Allow\n2. Deny",
        ]

        class FakeRemoteHost2:
            backend = "ssh-tmux"

            def capture_screen(self, target, lines=0, suggestion="drop"):
                return screens2.pop(0) if screens2 else ""

            def is_alive(self, target):
                return True

        out = io.StringIO()
        self.cs.time.sleep = lambda s: None
        try:
            with contextlib.redirect_stdout(out):
                stuck2 = self.cs.stuck_on_dialog("rw-wake", "@12", self.cs.AGENTS["agy"], wait=8, host=FakeRemoteHost2())
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertTrue(stuck2)
        self.assertIn("STUCK ON A DIALOG", out.getvalue())

    def test_cmd_wake_remote_dir_prefilled_session_catches_delayed_trust_dialog(self):
        """End-to-end regression for blocker #3 through `cmd_wake --dir` on a remote agy worker."""
        (self.home / "config.json").write_text(json.dumps({
            "tmux_session": "agentsec",
            "hosts": {"box": {"ssh": "dev@box.example"}},
        }))
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "rw-dir",
            "workers": {
                "rw-dir": {
                    "status": "SHELVED",
                    "status_before": "DONE",
                    "window": None,
                    "dir": "/srv/old-dir",
                    "model": "gemini-4-neon-high",
                    "agent": "agy",
                    "host": "dev@box.example",
                    "host_alias": "box",
                    "mode": "task",
                    "session": "conv-prev",
                },
            },
        }))
        screens = [
            "",  # poll 1: blank screen; old session is already in registry.json!
            "Do you trust this folder?\n1. Yes\nEnter to confirm",  # poll 2: trust dialog for new --dir
            "Antigravity CLI\n> \n? for shortcuts",
            "Antigravity CLI\n> \n? for shortcuts",
        ]
        sent = []
        captures = {"n": 0}

        class FakeRemoteHost:
            backend = "ssh-tmux"
            ssh_target = "dev@box.example"
            connect_timeout = 10

            def remote_dir_exists(self, path):
                return path == "/srv/new-dir"

            def remote_home(self):
                return "/home/dev"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SimpleNamespace(id="@77")

            def capture_screen(self, target, lines=0, suggestion="drop"):
                captures["n"] += 1
                return screens.pop(0) if screens else "Antigravity CLI\n> \n? for shortcuts"

            def send_key(self, target, key):
                sent.append((target, key))

            def is_alive(self, target):
                return True

        fake_host = FakeRemoteHost()
        self.cs.host_for = lambda w, cfg=None: fake_host
        self.cs.deploy_remote_worker_files = lambda h, name, initial, tok, **kw: {
            "agentsec_bin": "/home/dev/.agentsec-remote/bin/agentsec",
            "statusline_bin": "/home/dev/.agentsec-remote/bin/agentsec-agy-statusline",
            "bridge_sock": f"/home/dev/.agentsec-remote/{name}/bridge.sock",
            "initial_md": f"/home/dev/.agentsec-remote/{name}/initial.md",
            "agy_settings": f"/home/dev/.agentsec-remote/{name}/agy-settings.json",
        }
        self.cs.start_remote_bridge = lambda home, bin_p, h, name, rsock, tok: self.home / "remote-bridge" / f"{name}.sock"
        self.cs.open_remote_view_tab = lambda name, w, cfg, select=False: None
        self.cs.ensure_bridge_token = lambda home, name, rotate=False: "tok-wake"
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                self.cs.cmd_wake(SimpleNamespace(
                    name="rw-dir",
                    dir="/srv/new-dir",
                    model=None,
                    brief=None,
                    quiet=False,
                    instruction="continue in new dir",
                    intro=None,
                    effort=None,
                ))
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertEqual(sent, [("@77", "Enter")])
        self.assertGreaterEqual(captures["n"], 3)
        self.assertIn("woke rw-dir", out.getvalue())
        self.assertIn("/srv/old-dir → /srv/new-dir (--dir)", out.getvalue())

    def test_stuck_on_dialog_answers_trust_then_early_returns(self):
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "rw2",
            "workers": {"rw2": {"status": "STARTING", "window": "@10", "session": None}},
        }))
        screens = [
            "Do you trust this folder?\n1. Yes\nEnter to confirm",
            "Antigravity CLI\n> \n? for shortcuts",
            "Antigravity CLI\n> \n? for shortcuts",
        ]
        sent = []

        class FakeRemoteHost:
            backend = "ssh-tmux"

            def capture_screen(self, target, lines=0, suggestion="drop"):
                return screens.pop(0) if screens else "Antigravity CLI\n> \n? for shortcuts"

            def send_key(self, target, key):
                sent.append((target, key))

            def is_alive(self, target):
                return True

        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            stuck = self.cs.stuck_on_dialog("rw2", "@10", self.cs.AGENTS["agy"], wait=8, host=FakeRemoteHost())
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertFalse(stuck)
        self.assertEqual(sent, [("@10", "Enter")])

    def test_cmd_spawn_no_wait_skips_stuck_on_dialog(self):
        project = self.root / "proj"
        project.mkdir()
        stuck_called = []
        self.cs.stuck_on_dialog = lambda *a, **kw: (stuck_called.append(True) or False)
        self.cs.AGENTS["agy"].require = lambda what: None
        self.cs.AGENTS["agy"].room = lambda what, **kw: None
        self.cs.AGENTS["agy"].install = lambda: None
        self.cs.arrange_worker_sidebar = lambda win, name: None

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SimpleNamespace(id="@55")

        self.cs.session_host = lambda cfg=None: FakeHost()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.cs.cmd_spawn(SimpleNamespace(
                name="fastw", dir=str(project), host=None, model="gemini-4-neon-high",
                discuss=False, agent="agy", for_worker=None, budget=None, effort=None,
                profile=None, task="do fast work", no_wait=True,
            ))
        self.assertEqual(stuck_called, [])
        self.assertIn("spawned fastw", out.getvalue())


if __name__ == "__main__":
    unittest.main()
