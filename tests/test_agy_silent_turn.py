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

    def test_post_invocation_terminate_acks_claimed_events_and_prevents_watch_redelivery(self):
        """When PostInvocation terminates a turn silently (`terminationBehavior: terminate`),
        claimed events must be acked immediately so skipping Stop or emitting a trailing
        USER_CANCELED Stop can never leave them `delivered` and cause `agentsec watch` to
        redeliver them on a later turn, while unclaimed mid-turn watch deliveries stay intact."""
        self.cs._watcher_armed_for = lambda who, conv="": True
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: True
        self.cs.agy_user_turn = lambda data, st: (False, {})
        self.cs.ensure_reminder_checker = lambda: None
        conv = "conv-ack-term"
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = conv

        # Two desktop watch messages delivered to this turn
        id1 = int(self.cs.record_event("[agentsec] 用户从桌面端发来的消息：\n问题", kind="message"))
        id2 = int(self.cs.record_event("[agentsec] 用户从桌面端发来的消息：\n没对齐", kind="message"))
        for eid in (id1, id2):
            ev = self.cs.read_event(self.cs.events_root(None) / f"{eid:06d}.json")
            self.cs.take_event(ev, who=None, conv=conv, via="watch", flushed=True, turn_claimed=False)

        # Turn claims both events in PreInvocation
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": conv,
            "rootConversationId": conv,
            "invocationNum": 0,
            "initialNumSteps": 10,
            "lastUserInput": "",
        })
        self.assertEqual(self.cs._turn_claimed_ids(conv), sorted([id1, id2]))

        # A third message arrives via watch AFTER PreInvocation (unclaimed, meant for the next turn)
        id3 = int(self.cs.record_event("[agentsec] 用户从桌面端发来的消息：\n第三条", kind="message"))
        ev3 = self.cs.read_event(self.cs.events_root(None) / f"{id3:06d}.json")
        self.cs.take_event(ev3, who=None, conv=conv, via="watch", flushed=True, turn_claimed=False)

        # Secretary finishes with `agentsec silent` -> PostInvocation terminates silently
        self.cs.cmd_silent(SimpleNamespace())
        res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {
            "conversationId": conv,
            "rootConversationId": conv,
        })
        self.assertEqual(res, {"terminationBehavior": "terminate"})
        self.assertEqual(self.cs.read_agy_secretary_state().get("status"), "idle")

        # Claimed events id1 & id2 MUST already be acked; unclaimed id3 MUST remain delivered
        r1 = self.cs.read_event(self.cs.events_root(None) / f"{id1:06d}.json")
        r2 = self.cs.read_event(self.cs.events_root(None) / f"{id2:06d}.json")
        r3 = self.cs.read_event(self.cs.events_root(None) / f"{id3:06d}.json")
        self.assertEqual(r1.get("status"), "acked")
        self.assertEqual(r2.get("status"), "acked")
        self.assertEqual(r3.get("status"), "delivered")
        self.assertTrue(r3.get("turn_released_at"))

        # Even if a trailing Stop fires with COMPLETED or USER_CANCELED, id1/id2 stay acked and id3 is NOT wrongly acked
        self._run_hook(self.cs.hook_agy_secretary_stop, {
            "conversationId": conv,
            "rootConversationId": conv,
            "terminationReason": "COMPLETED",
        })
        self.assertEqual(self.cs.read_event(self.cs.events_root(None) / f"{id1:06d}.json").get("status"), "acked")
        self.assertEqual(self.cs.read_event(self.cs.events_root(None) / f"{id2:06d}.json").get("status"), "acked")
        self.assertEqual(self.cs.read_event(self.cs.events_root(None) / f"{id3:06d}.json").get("status"), "delivered")

        # Next turn opens: id1/id2 must NOT be requeued; id3 is claimed cleanly
        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "conversationId": conv,
            "rootConversationId": conv,
            "invocationNum": 0,
            "initialNumSteps": 20,
            "lastUserInput": "",
        })
        self.assertEqual(self.cs.pending_events()[1], 0)
        self.assertEqual(self.cs._turn_claimed_ids(conv), [id3])

    def test_silent_terminate_and_trailing_stop_clean_empty_turn_when_conv_id_omitted(self):
        """When neither env nor hook payload carries conversationId, cmd_silent, PostInvocation,
        and trailing Stop must all consistently fall back to recorded session_id — including
        clearing the empty-turn sentinel `{recorded: []}` left by keep_empty_turn=True."""
        self.cs._watcher_armed_for = lambda who, conv="": True
        self.cs._wait_watcher_armed = lambda conv, timeout=0.3: True
        self.cs.agy_user_turn = lambda data, st: (False, {})
        self.cs.ensure_reminder_checker = lambda: None
        conv = "sec-fallback-silent"
        self.cs.update_agy_secretary_state(session_id=conv, status="idle")
        os.environ.pop("ANTIGRAVITY_CONVERSATION_ID", None)
        os.environ.pop("ANTIGRAVITY_ROOT_CONVERSATION_ID", None)

        id1 = int(self.cs.record_event("[agentsec] 用户从桌面端发来的消息：\n无conv测试", kind="message"))
        ev1 = self.cs.read_event(self.cs.events_root(None) / f"{id1:06d}.json")
        self.cs.take_event(ev1, who=None, conv=conv, via="watch", flushed=True, turn_claimed=False)

        self._run_hook(self.cs.hook_agy_secretary_prompt, {
            "invocationNum": 0,
            "initialNumSteps": 10,
            "lastUserInput": "",
        })
        self.assertEqual(self.cs._turn_claimed_ids(conv), [id1])

        self.cs.cmd_silent(SimpleNamespace())
        res = self._run_hook(self.cs.hook_agy_secretary_post_invocation, {})
        self.assertEqual(res, {"terminationBehavior": "terminate"})
        self.assertEqual(self.cs.read_event(self.cs.events_root(None) / f"{id1:06d}.json").get("status"), "acked")
        self.assertIn(conv, self.cs._read_turn_events(None))

        # Trailing Stop with no conversationId must still resolve `conv` via `{conv: []}` and pop it cleanly
        self._run_hook(self.cs.hook_agy_secretary_stop, {"terminationReason": "COMPLETED"})
        self.assertNotIn(conv, self.cs._read_turn_events(None))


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

    def test_stuck_on_dialog_local_agy_auto_trust_then_ready(self):
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "gnome-topbar-mon",
            "workers": {"gnome-topbar-mon": {"status": "STARTING", "window": "@21", "session": None}},
        }))
        trust_with_spinner = (
            " Welcome to the Antigravity CLI. You are currently not signed in.\n"
            "\n"
            " ⣷  Signing in...\n"
            "\n"
            "Accessing workspace:\n"
            "/home/dev/.agentsec/work/gnome-topbar-mon\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        ready_screen = (
            "────────────────────────────────────────\n"
            "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 2%\n"
        )
        screens = [trust_with_spinner, ready_screen]
        sent = []
        self.cs.resolve_worker_pane = lambda t: "%42" if t == "@21" else t
        self.cs.pane_text = lambda t, suggestion="drop": screens.pop(0) if screens else ready_screen
        self.cs.alive_windows = lambda: {"@21"}
        self.cs.tmux = lambda *a, **k: (sent.append(a) or "") if a and a[0] == "send-keys" else ""
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                stuck = self.cs.stuck_on_dialog("gnome-topbar-mon", "@21", self.cs.AGENTS["agy"], wait=8)
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertFalse(stuck)
        self.assertNotIn("STUCK ON A DIALOG", out.getvalue())
        self.assertEqual(sent, [("send-keys", "-t", "%42", "Enter")])

    def test_stuck_on_dialog_local_and_remote_agy_trust_persists_after_enter_reports_stuck_once(self):
        trust_screen = (
            "Accessing workspace:\n"
            "/home/dev/.agentsec/work/gnome-topbar-mon\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            # 1) Local: Enter is sent at most once; if dialog remains, report STUCK ON A DIALOG
            (self.home / "registry.json").write_text(json.dumps({
                "focus": "local-stuck",
                "workers": {"local-stuck": {"status": "STARTING", "window": "@22", "session": None}},
            }))
            local_sent = []
            self.cs.resolve_worker_pane = lambda t: "%43" if t == "@22" else t
            self.cs.pane_text = lambda t, suggestion="drop": trust_screen
            self.cs.alive_windows = lambda: {"@22"}
            self.cs.tmux = lambda *a, **k: (local_sent.append(a) or "") if a and a[0] == "send-keys" else ""
            out_local = io.StringIO()
            with contextlib.redirect_stdout(out_local):
                stuck_local = self.cs.stuck_on_dialog("local-stuck", "@22", self.cs.AGENTS["agy"], wait=8)
            self.assertTrue(stuck_local)
            self.assertIn("STUCK ON A DIALOG", out_local.getvalue())
            self.assertEqual(local_sent, [("send-keys", "-t", "%43", "Enter")])

            # 2) Remote (--host): Enter is sent at most once; if dialog remains, report STUCK ON A DIALOG
            (self.home / "registry.json").write_text(json.dumps({
                "focus": "remote-stuck",
                "workers": {"remote-stuck": {"status": "STARTING", "window": "@23", "session": None}},
            }))
            remote_sent = []

            class StuckRemoteHost:
                backend = "ssh-tmux"

                def capture_screen(self, target, lines=0, suggestion="drop"):
                    return trust_screen

                def send_key(self, target, key):
                    remote_sent.append((target, key))

                def is_alive(self, target):
                    return True

            out_remote = io.StringIO()
            with contextlib.redirect_stdout(out_remote):
                stuck_remote = self.cs.stuck_on_dialog(
                    "remote-stuck", "@23", self.cs.AGENTS["agy"], wait=8, host=StuckRemoteHost(),
                )
            self.assertTrue(stuck_remote)
            self.assertIn("STUCK ON A DIALOG", out_remote.getvalue())
            self.assertEqual(remote_sent, [("@23", "Enter")])
        finally:
            self.cs.time.sleep = orig_sleep

    def test_stuck_on_dialog_agy_trust_cursor_on_no_never_presses_enter(self):
        no_selected = (
            "Accessing workspace:\n"
            "/home/dev/.agentsec/work/gnome-topbar-mon\n"
            "Do you trust the contents of this project?\n"
            "  Yes, I trust this folder\n"
            "> No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "no-sel",
            "workers": {"no-sel": {"status": "STARTING", "window": "@24", "session": None}},
        }))
        sent = []

        class NoSelRemoteHost:
            backend = "ssh-tmux"

            def capture_screen(self, target, lines=0, suggestion="drop"):
                return no_selected

            def send_key(self, target, key):
                sent.append((target, key))

            def is_alive(self, target):
                return True

        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                stuck = self.cs.stuck_on_dialog("no-sel", "@24", self.cs.AGENTS["agy"], wait=8, host=NoSelRemoteHost())
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertTrue(stuck)
        self.assertEqual(sent, [])
        self.assertIn("STUCK ON A DIALOG", out.getvalue())

    def test_stuck_on_dialog_agy_trust_on_last_poll_still_verifies_outcome(self):
        trust_screen = (
            "Accessing workspace:\n"
            "/home/dev/.agentsec/work/gnome-topbar-mon\n"
            "Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        ready_screen = "Antigravity CLI\n> \n? for shortcuts"
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "late-trust",
            "workers": {"late-trust": {"status": "STARTING", "window": "@25", "session": None}},
        }))
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            # Case A: trust dialog appears on final poll (wait=2), Enter clears it on verification poll
            screens_ok = ["", trust_screen, ready_screen]
            sent_ok = []

            class LateOkHost:
                backend = "ssh-tmux"

                def capture_screen(self, target, lines=0, suggestion="drop"):
                    return screens_ok.pop(0) if screens_ok else ready_screen

                def send_key(self, target, key):
                    sent_ok.append((target, key))

                def is_alive(self, target):
                    return True

            self.assertFalse(
                self.cs.stuck_on_dialog("late-trust", "@25", self.cs.AGENTS["agy"], wait=2, host=LateOkHost())
            )
            self.assertEqual(sent_ok, [("@25", "Enter")])
            self.assertEqual(screens_ok, [])  # verification poll ran

            # Case B: trust dialog appears on final poll (wait=2), Enter fails to clear -> stuck
            screens_bad = ["", trust_screen, trust_screen]
            sent_bad = []

            class LateBadHost:
                backend = "ssh-tmux"

                def capture_screen(self, target, lines=0, suggestion="drop"):
                    return screens_bad.pop(0) if screens_bad else trust_screen

                def send_key(self, target, key):
                    sent_bad.append((target, key))

                def is_alive(self, target):
                    return True

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                stuck = self.cs.stuck_on_dialog("late-trust", "@25", self.cs.AGENTS["agy"], wait=2, host=LateBadHost())
            self.assertTrue(stuck)
            self.assertEqual(sent_bad, [("@25", "Enter")])
            self.assertIn("STUCK ON A DIALOG", out.getvalue())
        finally:
            self.cs.time.sleep = orig_sleep

    def test_stuck_on_dialog_agy_partial_trust_render_and_live_tui_trust_quote(self):
        partial_trust = (
            "Accessing workspace:\n"
            "/home/dev/.agentsec/work/gnome-topbar-mon\n"
            "Do you trust the contents of this project?\n"
        )
        full_trust = (
            partial_trust
            + "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        live_quoting_trust = (
            "● Read(initial.md)\n"
            "  ⎿  Do you trust the contents of this project?\n"
            "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 4%\n"
        )
        (self.home / "registry.json").write_text(json.dumps({
            "focus": "partial-w",
            "workers": {"partial-w": {"status": "STARTING", "window": "@26", "session": None}},
        }))
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            screens = [partial_trust, full_trust, live_quoting_trust]
            sent = []

            class PartialHost:
                backend = "ssh-tmux"

                def capture_screen(self, target, lines=0, suggestion="drop"):
                    return screens.pop(0) if screens else live_quoting_trust

                def send_key(self, target, key):
                    sent.append((target, key))

                def is_alive(self, target):
                    return True

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                stuck = self.cs.stuck_on_dialog("partial-w", "@26", self.cs.AGENTS["agy"], wait=8, host=PartialHost())
            self.assertFalse(stuck)
            self.assertEqual(sent, [("@26", "Enter")])
            self.assertNotIn("STUCK ON A DIALOG", out.getvalue())
        finally:
            self.cs.time.sleep = orig_sleep

    def test_cmd_spawn_local_agy_auto_trusts_without_stuck_warning(self):
        project = self.root / "gnome-topbar-mon"
        project.mkdir()
        trust_screen = (
            "Accessing workspace:\n"
            f"{project}\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        ready_screen = "Antigravity CLI\n> \n? for shortcuts"
        screens = [trust_screen, ready_screen]
        sent = []
        self.cs.AGENTS["agy"].require = lambda what: None
        self.cs.AGENTS["agy"].room = lambda what, **kw: None
        self.cs.AGENTS["agy"].install = lambda: None
        self.cs.arrange_worker_sidebar = lambda win, name: None
        self.cs.resolve_worker_pane = lambda t: "%56" if t == "@56" else t
        self.cs.pane_text = lambda t, suggestion="drop": screens.pop(0) if screens else ready_screen
        self.cs.alive_windows = lambda: {"@56"}

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                return SimpleNamespace(id="@56")

            def send_key(self, target, key):
                sent.append((target, key))

        fake_host = FakeHost()
        self.cs.session_host = lambda cfg=None: fake_host
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                self.cs.cmd_spawn(SimpleNamespace(
                    name="gnome-topbar-mon", dir=str(project), host=None, model="gemini-4-neon-high",
                    discuss=False, agent="agy", for_worker=None, budget=None, effort=None,
                    profile=None, task="build monitor", no_wait=False,
                ))
        finally:
            self.cs.time.sleep = orig_sleep
        self.assertEqual(sent, [("%56", "Enter")])
        self.assertIn("spawned gnome-topbar-mon", out.getvalue())
        self.assertNotIn("STUCK ON A DIALOG", out.getvalue())

    def test_confirm_resume_local_agy_auto_trust_cap_and_no_selected(self):
        trust_screen = (
            "Accessing workspace:\n"
            "/home/dev/.agentsec/work/gnome-topbar-mon\n"
            "Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        no_selected = trust_screen.replace("> Yes, I trust this folder", "  Yes, I trust this folder").replace("  No, exit", "> No, exit")
        agy = self.cs.AGENTS["agy"]
        d = self.home / "workers" / "w-res"
        d.mkdir(parents=True, exist_ok=True)
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        try:
            # 1) Trust dialog persists after 1 Enter -> capped at 1 Enter, returns ("dialog", screen)
            sent = []
            self.cs.pane_text = lambda target, suggestion="drop": trust_screen
            self.cs.tmux = lambda *a, **k: (
                "0" if a and a[0] == "display"
                else (sent.append(a) or "") if a and a[0] == "send-keys"
                else ""
            )
            verdict, scr = agy.confirm_resume("w-res", "%9", d, "conv-1")
            self.assertEqual(verdict, "dialog")
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0][-1], "Enter")

            # 2) Cursor on No -> 0 keys sent, immediately returns ("dialog", screen)
            sent.clear()
            self.cs.pane_text = lambda target, suggestion="drop": no_selected
            verdict2, _ = agy.confirm_resume("w-res", "%9", d, "conv-1")
            self.assertEqual(verdict2, "dialog")
            self.assertEqual(sent, [])
        finally:
            self.cs.time.sleep = orig_sleep

    def test_cmd_spawn_default_work_dir_and_wake_auto_trust_with_statusline(self):
        """End-to-end regression for `agentsec spawn vultr-phase0 --agent agy` (default
        `~/.agentsec/work/<name>` workspace) and `confirm_resume` / remote `stuck_on_dialog`
        when agy renders the 2-line `agentsec-agy-statusline` below the trust modal."""
        expected_dir = self.home / "work" / "vultr-phase0"
        trust_with_sl = (
            "Accessing workspace:\n"
            f"{expected_dir}\n"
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
        screens = [trust_with_sl, ready_with_sl]
        sent = []
        spawned_cwds = []
        self.cs.AGENTS["agy"].require = lambda what: None
        self.cs.AGENTS["agy"].room = lambda what, **kw: None
        self.cs.AGENTS["agy"].install = lambda: None
        self.cs.arrange_worker_sidebar = lambda win, name: None
        self.cs.resolve_worker_pane = lambda t: "%77" if t == "@77" else t
        self.cs.pane_text = lambda t, suggestion="drop": screens.pop(0) if screens else ready_with_sl
        self.cs.alive_windows = lambda: {"@77"}

        class FakeHost:
            backend = "tmux"

            def spawn(self, name, cwd, cmd, env=None, *, target=None):
                spawned_cwds.append(Path(cwd))
                return SimpleNamespace(id="@77")

            def send_key(self, target, key):
                sent.append((target, key))

        orig_session_host = self.cs.session_host
        self.cs.session_host = lambda cfg=None: FakeHost()
        orig_sleep = self.cs.time.sleep
        self.cs.time.sleep = lambda s: None
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                self.cs.cmd_spawn(SimpleNamespace(
                    name="vultr-phase0", dir=None, host=None, model="gemini-4-neon-high",
                    discuss=False, agent="agy", for_worker=None, budget=None, effort=None,
                    profile=None, task="verify vultr phase 0", no_wait=False,
                ))
            self.assertEqual(spawned_cwds, [expected_dir.resolve()])
            self.assertEqual(sent, [("%77", "Enter")])
            self.assertIn("spawned vultr-phase0", out.getvalue())
            self.assertNotIn("STUCK ON A DIALOG", out.getvalue())

            # Remote `stuck_on_dialog` with 2-line statusline auto-confirms cleanly.
            (self.home / "registry.json").write_text(json.dumps({
                "focus": "rem-sl",
                "workers": {"rem-sl": {"status": "STARTING", "window": "@88", "session": None, "host": "dev@syd"}},
            }))
            rem_screens = [trust_with_sl, ready_with_sl]
            rem_sent = []

            class RemoteHostOk:
                backend = "ssh-tmux"

                def capture_screen(self, target, lines=0, suggestion="drop"):
                    return rem_screens.pop(0) if rem_screens else ready_with_sl

                def send_key(self, target, key):
                    rem_sent.append((target, key))

                def is_alive(self, target):
                    return True

            self.assertFalse(
                self.cs.stuck_on_dialog("rem-sl", "@88", self.cs.AGENTS["agy"], wait=6, host=RemoteHostOk())
            )
            self.assertEqual(rem_sent, [("@88", "Enter")])

            # Local `confirm_resume` (wake) with 2-line resumed statusline auto-confirms once.
            self.cs.session_host = orig_session_host
            resume_trust_sl = (
                "Accessing workspace:\n"
                f"{expected_dir}\n"
                "Do you trust the contents of this project?\n"
                "> Yes, I trust this folder\n"
                "  No, exit\n"
                "  ↑/↓ Navigate · enter Confirm\n"
                "auto · Gemini 4 Neon (High) │ ctx 20% │ ⛁ 90%\n"
                "5h ▰▰▰▰▰▱▱▱ 62% ⟳3h10m │ 7d ▰▰▰▰▰▰▱▱ 80% ⟳5d12h │ ↑133.9k ↓31.9k ⛁1.17M │ $0.19\n"
            )
            wake_screens = [resume_trust_sl, ready_with_sl]
            wake_sent = []
            d = self.home / "workers" / "w-wake-sl"
            d.mkdir(parents=True, exist_ok=True)
            self.cs.pane_text = lambda target, suggestion="drop": wake_screens.pop(0) if wake_screens else ready_with_sl
            self.cs.tmux = lambda *a, **k: (
                "0" if a and a[0] == "display"
                else (wake_sent.append(a) or "") if a and a[0] == "send-keys"
                else ""
            )
            verdict, _ = self.cs.AGENTS["agy"].confirm_resume("w-wake-sl", "%19", d, "conv-wake-1")
            self.assertEqual(verdict, "ok")
            self.assertEqual(len(wake_sent), 1)
            self.assertEqual(wake_sent[0][-1], "Enter")
        finally:
            self.cs.time.sleep = orig_sleep


if __name__ == "__main__":
    unittest.main()
