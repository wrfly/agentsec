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
        self.orig_env = {k: os.environ.get(k) for k in ("AGENTSEC_SECRETARY", "AGENTSEC_WORKER", "ANTIGRAVITY_CONVERSATION_ID")}
        os.environ["AGENTSEC_SECRETARY"] = "1"
        os.environ.pop("AGENTSEC_WORKER", None)
        os.environ.pop("ANTIGRAVITY_CONVERSATION_ID", None)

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

        # Still not armed -> stays in turn
        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s2",
            "rootConversationId": "conv-s2",
        }), {})

        # Once watch is armed -> terminates silently with zero text
        armed["ok"] = True
        res_done = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s2",
            "rootConversationId": "conv-s2",
        })
        self.assertEqual(res_done, {"terminationBehavior": "terminate"})
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())

    def test_explicit_silent_skips_watch_check_when_watch_stop_heal_disabled(self):
        (self.home / "config.json").write_text(json.dumps({"watch_stop_heal": False}))
        self.cs._watcher_armed_for = lambda who, conv="": False
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: False
        self.cs.cmd_silent(SimpleNamespace())
        res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-s3",
            "rootConversationId": "conv-s3",
        })
        self.assertEqual(res, {"terminationBehavior": "terminate"})

    def test_stop_hook_watch_heal_arms_silent_auto_termination(self):
        armed = {"ok": False}
        self.cs._watcher_armed_for = lambda who, conv="": armed["ok"]
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: armed["ok"]

        stop_res = self._run_hook(self.cs.hook_agy_secretary_stop, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
            "terminationReason": "NO_TOOL_CALL",
            "executionNum": 0,
            "continuationActive": False,
        })
        self.assertEqual(stop_res.get("decision"), "continue")
        self.assertEqual(self.cs.read_agy_silent(conv="conv-h1").get("mode"), "watch_heal")

        # Secretary arms watch in continuation -> PostInvocation ends silently without stray "·"
        armed["ok"] = True
        post_res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-h1",
            "rootConversationId": "conv-h1",
        })
        self.assertEqual(post_res, {"terminationBehavior": "terminate"})

    def test_silent_marker_guards_conv_ttl_subagent_worker_and_turn_reset(self):
        self.cs._watcher_armed_for = lambda who, conv="": True

        # Worker without AGENTSEC_SECRETARY is a no-op
        os.environ.pop("AGENTSEC_SECRETARY", None)
        os.environ["AGENTSEC_WORKER"] = "w1"
        self.cs.cmd_silent(SimpleNamespace())
        self.assertFalse((self.home / self.cs.AGY_SILENT_FILE).exists())
        os.environ.pop("AGENTSEC_WORKER", None)
        os.environ["AGENTSEC_SECRETARY"] = "1"

        # Different conversationId does not consume or trigger
        self.cs.mark_agy_silent(mode="explicit", conv="conv-A")
        self.assertEqual(self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": "conv-B",
            "rootConversationId": "conv-B",
        }), {})
        self.assertTrue((self.home / self.cs.AGY_SILENT_FILE).exists())

        # Subagent does not trigger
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
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "w1",
            "workers": {"w1": {"status": "STARTING", "window": "@3", "session": "conv-live"}},
        }))
        polls = {"n": 0}
        self.cs.resolve_worker_pane = lambda t: "%3"
        self.cs.pane_text = lambda t, suggestion="drop": (polls.__setitem__("n", polls["n"] + 1) or "booting...")
        self.cs.alive_windows = lambda: {"@3"}
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            stuck = self.cs.stuck_on_dialog("w1", "@3", self.cs.AGENTS["agy"], wait=8)
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertFalse(stuck)
        self.assertEqual(polls["n"], 1)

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
