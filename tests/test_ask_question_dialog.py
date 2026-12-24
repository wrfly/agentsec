"""Integration & unit tests for agy/Claude ask_question dialog projection,
transcript hydration, secretary/worker `/api/state` surfacing, WS push, and
reliable `POST /api/sessions/<name>/dialog` key/write-in delivery.
"""
from __future__ import annotations

import json
import tempfile
import unittest
import urllib.request
from pathlib import Path
from typing import Any
from unittest import mock

from core.daemon import AgentSecDaemon

REAL_AGY_Q1_SCREEN = """? #119 定时任务自然语言解析：是否接入轻量模型兜底？

Question
────────────────────────────────────────────────────────────
Question 1/1: #119 定时任务自然语言解析：是否接入轻量模型兜底？

> 1. (Recommended) 轻量模型兜底 + 底层补齐 cron
循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）
  2. 只做轻量模型兜底（仅覆盖复杂单次时间与现有固定周期，不改底层调度格式）
  3. 先不做，继续用现有本地规则 + 复杂提醒直接跟秘书说
  4. Write-in...

  ↑/↓ Navigate · enter Select · esc Skip · ctrl+r Review
esc to cancel                  Gemini Neon · high · ⚑ 1 needs you · alt+[ agents
auto · Gemini 4 Neon (High) │ ctx 34%
5h ▰▰▰▰▰▰▱▱ 71% ⟳3h19m │ 7d ▰▰▰▰▰▱▱▱ 58% ⟳6d12h
"""

REAL_AGY_MULTI_Q2_SCREEN = """Question
────────────────────────────────────────────────────────────────────────────────

Question 2/2: Select metrics to export

  1. [x] Latency histogram
  2. [x] Cache hit ratio
  3. [ ] Memory pressure
> 4. Write-in...

  ↑/↓ Navigate · ← Back · space Toggle · enter Write-in · esc Skip
esc to cancel                  Gemini Neon · high · ⚑ 1 needs you · alt+[ agents
"""

REAL_AGY_WRITE_IN_OPEN_SCREEN = """Question 1/1: #119 定时任务自然语言解析：是否接入轻量模型兜底？

  1. (Recommended) 轻量模型兜底 + 底层补齐 cron
循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）
  2. 只做轻量模型兜底（仅覆盖复杂单次时间与现有固定周期，不改底层调度格式）
  3. 先不做，继续用现有本地规则 + 复杂提醒直接跟秘书说
> 4. Write-in...

  Your answer:

  enter Submit · esc Back
esc to cancel                  Gemini Neon · high
"""

AGY_IDLE_SCREEN = """● 已按你的选择完成处理。
────────────────────────────────────────────────────────────────────────────────
> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)
────────────────────────────────────────────────────────────────────────────────
auto · Gemini 4 Neon (High) │ ctx 36%
"""


class AskQuestionDialogDaemonTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="agentsec-ask-dlg-")
        self.home = Path(self._tmp.name) / "home"
        self.home.mkdir(parents=True)
        self.agy_dir = Path(self._tmp.name) / "agy"
        self.conv_id = "conv-sec-ask-119"
        logs_dir = self.agy_dir / "brain" / self.conv_id / ".system_generated" / "logs"
        logs_dir.mkdir(parents=True)
        self.transcript_path = logs_dir / "transcript.jsonl"

        # Seed config & registry with secretary running on agy
        (self.home / "config.json").write_text(
            json.dumps({
                "secretary_agent": "agy",
                "tmux_session": "agentsec-test",
            }),
            encoding="utf-8",
        )
        (self.home / "registry.json").write_text(
            json.dumps({
                "secretary": {
                    "engine": "agy",
                    "agy_conv_id": self.conv_id,
                    "dir": str(self.home),
                },
                "workers": {},
            }),
            encoding="utf-8",
        )

        # Write pending ask_question tool call in agy transcript
        questions_payload = [
            {
                "question": "#119 定时任务自然语言解析：是否接入轻量模型兜底？",
                "is_multi_select": False,
                "options": [
                    "(Recommended) 轻量模型兜底 + 底层补齐 cron 循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）",
                    "只做轻量模型兜底（仅覆盖复杂单次时间与现有固定周期，不改底层调度格式）",
                    "先不做，继续用现有本地规则 + 复杂提醒直接跟秘书说",
                ],
            }
        ]
        self.transcript_path.write_text(
            json.dumps({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "tool_calls": [
                    {
                        "name": "ask_question",
                        "args": {"questions": json.dumps(questions_payload, ensure_ascii=False)},
                    }
                ],
            }, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

        self.daemon = AgentSecDaemon(
            home=self.home,
            host="127.0.0.1",
            port=0,
            enable_event_poller=False,
        )
        self.daemon.transcripts.agy_dir = self.agy_dir
        self.daemon.start()
        self.base = self.daemon.url
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self._tmp.cleanup()

    def _req(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, dict[str, Any]]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Authorization": f"Bearer {self.token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{self.base}{path}", data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_secretary_ask_question_projects_to_state_turns_and_ws_events(self) -> None:
        emitted: list[tuple[str, dict[str, Any]]] = []
        orig_broadcast = self.daemon.broadcast_event

        def _capture_broadcast(ev_type: str, payload: dict[str, Any], *, session: str | None = None) -> None:
            emitted.append((ev_type, payload))
            orig_broadcast(ev_type, payload, session=session)

        # Simulate active WS client so _poll_once scans secretary
        dummy_ws = mock.MagicMock()
        self.daemon._event_clients.append(dummy_ws)
        try:
            with (
                mock.patch.object(self.daemon, "_capture_session_screen", return_value=REAL_AGY_Q1_SCREEN),
                mock.patch.object(self.daemon, "broadcast_event", side_effect=_capture_broadcast),
                mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"),
            ):
                self.daemon._poll_once({})
        finally:
            self.daemon._event_clients.clear()

        ev_types = [t for t, _ in emitted]
        self.assertIn("tui.state", ev_types)
        self.assertIn("tui.dialog", ev_types)
        self.assertIn("state.updated", ev_types)

        # `/api/state` exposes secretary as waiting_permission with pending_dialog + prompt_dialog
        status_code, state = self._req("GET", "/api/state")
        self.assertEqual(status_code, 200)
        sec = next(s for s in state["sessions"] if s["name"] == "secretary")
        self.assertEqual(sec["status"], "waiting_permission")
        self.assertTrue(sec["pending_dialog"])
        self.assertTrue(sec.get("needs_user"))
        dlg = sec["prompt_dialog"]
        self.assertIsNotNone(dlg)
        self.assertEqual(dlg["kind"], "question")
        self.assertEqual(dlg["title"], "#119 定时任务自然语言解析：是否接入轻量模型兜底？")
        self.assertEqual(dlg["question_index"], 1)
        self.assertEqual(dlg["question_total"], 1)
        self.assertTrue(dlg["options"][0]["recommended"])
        self.assertEqual(
            dlg["options"][0]["label"],
            "(Recommended) 轻量模型兜底 + 底层补齐 cron 循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）",
        )
        self.assertEqual(dlg["options"][0]["keys"], ["Enter"])
        self.assertEqual(dlg["options"][1]["keys"], ["Down", "Enter"])
        self.assertTrue(dlg["options"][3]["is_write_in"])

    def test_dialog_endpoint_select_write_in_multiselect_and_skip_delivery(self) -> None:
        sent_keys_log: list[list[str]] = []
        sent_text_log: list[tuple[str, bool]] = []
        screens = [REAL_AGY_Q1_SCREEN, AGY_IDLE_SCREEN]

        def _next_screen(_name: str) -> str:
            return screens.pop(0) if len(screens) > 1 else screens[0]

        def _fake_send_keys(_sname: str, _meta: Any, keys: list[str]) -> str:
            sent_keys_log.append(list(keys))
            return "mock_tmux"

        def _fake_send_literal(_sname: str, _meta: Any, text: str, *, submit: bool = True) -> str:
            sent_text_log.append((text, submit))
            return "mock_tmux"

        # 1. Single-select option index 2 (cursor at 0 -> Down Down Enter)
        with (
            mock.patch.object(self.daemon, "_capture_session_screen", side_effect=_next_screen),
            mock.patch.object(self.daemon, "_send_keys_to_session", side_effect=_fake_send_keys),
        ):
            code, res = self._req("POST", "/api/sessions/secretary/dialog", {"action": "select", "option_index": 2})
        self.assertEqual(code, 200)
        self.assertTrue(res["ok"])
        self.assertEqual(sent_keys_log, [["Down", "Down", "Enter"]])
        self.assertIsNone(res["prompt_dialog"])

        # 2. Write-in custom Chinese text (cursor at 0 -> Down Down Down Enter -> literal text + Enter)
        sent_keys_log.clear()
        sent_text_log.clear()
        screens = [REAL_AGY_Q1_SCREEN, REAL_AGY_WRITE_IN_OPEN_SCREEN, AGY_IDLE_SCREEN]
        with (
            mock.patch.object(self.daemon, "_capture_session_screen", side_effect=_next_screen),
            mock.patch.object(self.daemon, "_send_keys_to_session", side_effect=_fake_send_keys),
            mock.patch.object(self.daemon, "_send_literal_text_to_session", side_effect=_fake_send_literal),
        ):
            code, res = self._req(
                "POST",
                "/api/sessions/secretary/dialog",
                {"action": "write_in", "text": "先补齐 cron 底层再上轻量模型"},
            )
        self.assertEqual(code, 200)
        self.assertTrue(res["ok"])
        self.assertEqual(sent_keys_log, [["Down", "Down", "Down", "Enter"]])
        self.assertEqual(sent_text_log, [("先补齐 cron 底层再上轻量模型", True)])
        self.assertIsNone(res["prompt_dialog"])

        # 3. Multi-select: live has [0:x, 1:x, 2: ] with cursor on Write-in (idx 3);
        # desired is [0, 2] -> toggle idx 1 off (Up Up Space), toggle idx 2 on (Down Space), Enter
        sent_keys_log.clear()
        screens = [REAL_AGY_MULTI_Q2_SCREEN, AGY_IDLE_SCREEN]
        with (
            mock.patch.object(self.daemon, "_capture_session_screen", side_effect=_next_screen),
            mock.patch.object(self.daemon, "_send_keys_to_session", side_effect=_fake_send_keys),
        ):
            code, res = self._req(
                "POST",
                "/api/sessions/secretary/dialog",
                {"action": "multi_select", "selected_indices": [0, 2]},
            )
        self.assertEqual(code, 200)
        self.assertEqual(sent_keys_log, [["Up", "Up", "Space"], ["Down", "Space"], ["Enter"]])

        # 4. Multi-select when no toggles needed and cursor is currently on Write-in (idx 3):
        # MUST move Up off Write-in before pressing Enter so agy submits instead of opening Write-in!
        sent_keys_log.clear()
        screens = [REAL_AGY_MULTI_Q2_SCREEN, AGY_IDLE_SCREEN]
        with (
            mock.patch.object(self.daemon, "_capture_session_screen", side_effect=_next_screen),
            mock.patch.object(self.daemon, "_send_keys_to_session", side_effect=_fake_send_keys),
        ):
            code, res = self._req(
                "POST",
                "/api/sessions/secretary/dialog",
                {"action": "multi_select", "selected_indices": [0, 1]},
            )
        self.assertEqual(code, 200)
        self.assertEqual(sent_keys_log, [["Up", "Enter"]])

        # 5. Skip from Write-in open mode sends Escape twice (exit Write-in, then skip question)
        sent_keys_log.clear()
        screens = [REAL_AGY_WRITE_IN_OPEN_SCREEN, AGY_IDLE_SCREEN]
        with (
            mock.patch.object(self.daemon, "_capture_session_screen", side_effect=_next_screen),
            mock.patch.object(self.daemon, "_send_keys_to_session", side_effect=_fake_send_keys),
        ):
            code, res = self._req("POST", "/api/sessions/secretary/dialog", {"action": "skip"})
        self.assertEqual(code, 200)
        self.assertEqual(sent_keys_log, [["Escape"], ["Escape"]])

    def test_stale_completed_transcript_does_not_create_dialog_on_idle_screen(self) -> None:
        # Append GENERIC tool result so ask_question is completed
        with self.transcript_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"step_index": 2, "type": "GENERIC", "status": "DONE", "content": "ok"}) + "\n")

        with mock.patch.object(self.daemon, "_capture_session_screen", return_value=AGY_IDLE_SCREEN):
            turns = self.daemon.get_session_turns("secretary")
        self.assertEqual(turns["tui_state"]["status"], "idle")
        self.assertIsNone(turns["tui_state"]["prompt_dialog"])

    def test_dialog_security_rejects_control_chars_newlines_oob_and_inactive_dialog(self) -> None:
        import urllib.error

        sent_keys_log: list[list[str]] = []
        sent_text_log: list[tuple[str, bool]] = []

        def _fake_send_keys(_sname: str, _meta: Any, keys: list[str]) -> str:
            sent_keys_log.append(list(keys))
            return "mock_tmux"

        def _fake_send_literal(_sname: str, _meta: Any, text: str, *, submit: bool = True) -> str:
            sent_text_log.append((text, submit))
            return "mock_tmux"

        def _post_expect_400(payload: dict[str, Any]) -> None:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                self._req("POST", "/api/sessions/secretary/dialog", payload)
            try:
                self.assertEqual(ctx.exception.code, 400)
            finally:
                ctx.exception.close()

        # 1. Write-in strictly rejects CR, LF, Ctrl-C (\x03), ESC (\x1b), C1 CSI (\x9b), DEL (\x7f), U+2028
        # BEFORE sending any navigation keys to tmux
        bad_payloads = [
            "hello\nrm -rf /",
            "hello\rworld",
            "abort\x03now",
            "seq\x1b[A",
            "csi\x9b31m",
            "del\x7fchar",
            "sep\u2028line",
        ]
        with (
            mock.patch.object(self.daemon, "_capture_session_screen", return_value=REAL_AGY_Q1_SCREEN),
            mock.patch.object(self.daemon, "_send_keys_to_session", side_effect=_fake_send_keys),
            mock.patch.object(self.daemon, "_send_literal_text_to_session", side_effect=_fake_send_literal),
        ):
            for bad in bad_payloads:
                _post_expect_400({"action": "write_in", "text": bad})
            # Also reject bad write_in_text on multi_select before toggling checkboxes
            _post_expect_400({
                "action": "multi_select",
                "selected_indices": [0],
                "write_in_text": "bad\x03input",
            })
            # Reject out-of-bounds, negative, and bool option_index
            _post_expect_400({"action": "select", "option_index": -1})
            _post_expect_400({"action": "select", "option_index": 99})
            _post_expect_400({"action": "select", "option_index": True})
            # Reject out-of-bounds or write-in index in multi_select
            _post_expect_400({"action": "multi_select", "selected_indices": [-1]})
            _post_expect_400({"action": "multi_select", "selected_indices": [99]})
            _post_expect_400({"action": "multi_select", "selected_indices": [3]})
            # Reject control chars in raw keys
            _post_expect_400({"action": "keys", "keys": ["\x03"]})
            _post_expect_400({"action": "keys", "keys": ["\x1b[A"]})

        self.assertEqual(sent_keys_log, [])
        self.assertEqual(sent_text_log, [])

        # 2. When NO live dialog is active on screen, structured actions MUST fail with 400 and send zero keys
        with (
            mock.patch.object(self.daemon, "_capture_session_screen", return_value=AGY_IDLE_SCREEN),
            mock.patch.object(self.daemon, "_send_keys_to_session", side_effect=_fake_send_keys),
            mock.patch.object(self.daemon, "_send_literal_text_to_session", side_effect=_fake_send_literal),
        ):
            _post_expect_400({"action": "select", "option_index": 0})
            _post_expect_400({"action": "write_in", "text": "hello", "option_index": 3})
            _post_expect_400({"action": "multi_select", "selected_indices": [0]})
            _post_expect_400({"action": "skip"})

        self.assertEqual(sent_keys_log, [])
        self.assertEqual(sent_text_log, [])

    def test_transcript_enrichment_never_leaks_mismatched_or_historical_questions(self) -> None:
        from core.daemon import _read_pending_ask_questions_from_transcript

        # 1. Live screen shows a DIFFERENT 1/1 question than the transcript's 1/1 question:
        # enrichment MUST NOT overwrite live screen title/options just because question_total matches!
        different_q_screen = """Question
────────────────────────────────────────────────────────────
Question 1/1: Which theme color do you prefer?

> 1. Ocean blue
  2. Forest green
  3. Write-in...

  ↑/↓ Navigate · enter Select · esc Skip
esc to cancel                  Gemini Neon · high
"""
        with mock.patch.object(self.daemon, "_capture_session_screen", return_value=different_q_screen):
            turns = self.daemon.get_session_turns("secretary")
        dlg = turns["tui_state"]["prompt_dialog"]
        self.assertIsNotNone(dlg)
        assert dlg is not None
        self.assertEqual(dlg["title"], "Which theme color do you prefer?")
        self.assertEqual(dlg["options"][0]["label"], "Ocean blue")
        self.assertEqual(dlg["options"][1]["label"], "Forest green")

        # 2. Claude transcript with old AskUserQuestion followed by a plain-text user turn or
        # newer assistant turn MUST return None (never leak old AskUserQuestion)
        claude_path = self.home / "claude_hist.jsonl"
        claude_path.write_text(
            "\n".join([
                json.dumps({
                    "type": "assistant",
                    "message": {
                        "role": "assistant",
                        "content": [{
                            "type": "tool_use",
                            "id": "tu_old",
                            "name": "AskUserQuestion",
                            "input": {
                                "questions": [{
                                    "question": "Old question?",
                                    "options": [{"label": "Old A"}, {"label": "Old B"}],
                                }]
                            },
                        }],
                    },
                }),
                json.dumps({
                    "type": "user",
                    "message": {"role": "user", "content": "Never mind, continue"},
                }),
                json.dumps({
                    "type": "assistant",
                    "message": {"role": "assistant", "content": [{"type": "text", "text": "Continuing."}]},
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        self.assertIsNone(_read_pending_ask_questions_from_transcript("claude", claude_path))


if __name__ == "__main__":
    unittest.main()
