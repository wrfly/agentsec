"""Regression tests for hard blocking terminal text/Enter injection during active
`ask_question` / `permission` dialogs across all 4 live terminal paths (`tmux_cc`,
`tmux_cli`, `ssh_tmux`, `pty`), transcript race-window fallback, HTTP 409 responses,
and safe async queueing for `submit_review` / `decide_queue_item`.
"""
from __future__ import annotations

import base64
import fcntl
import json
import os
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Optional
from unittest import mock

from core.daemon import AgentSecDaemon

REAL_AGY_ASK_SCREEN = """? #119 定时任务自然语言解析：是否接入轻量模型兜底？

Question
────────────────────────────────────────────────────────────
Question 1/1: #119 定时任务自然语言解析：是否接入轻量模型兜底？

> 1. (Recommended) 轻量模型兜底 + 底层补齐 cron 循环
  2. 只做轻量模型兜底
  3. 先不做
  4. Write-in...

  ↑/↓ Navigate · enter Select · esc Skip · ctrl+r Review
esc to cancel                  Gemini Neon · high · ⚑ 1 needs you
"""

CLAUDE_PERMISSION_SCREEN = (
    "● Write(core/queue_store.py)\n"
    "\n"
    " Overwrite file core/queue_store.py\n"
    " Do you want to overwrite core/queue_store.py?\n"
    " ❯ 1. Yes\n"
    "   2. Yes, allow all edits during this session (shift+tab)\n"
    "   3. No\n"
    "\n"
    " Esc to cancel · Tab to amend\n"
)

IDLE_SCREEN = """● Ready.
────────────────────────────────────────────────────────────
> 
────────────────────────────────────────────────────────────
auto · Gemini 4 Neon (High) │ ctx 30%
"""

TINY_PNG_B64 = base64.b64encode(
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
).decode("ascii")


def _http_json(
    url: str,
    *,
    method: str = "GET",
    token: str = "",
    body: Optional[dict[str, Any]] = None,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace")
            return exc.code, json.loads(raw) if raw.strip() else {}
        finally:
            exc.close()


class _RecordingTmuxBridge:
    def __init__(self, screen: str) -> None:
        self.connected = True
        self.screen = screen
        self.inject_calls: list[tuple[str, str, bool]] = []
        self.literal_calls: list[tuple[str, str, bool]] = []
        self.send_keys_calls: list[tuple[str, tuple[str, ...]]] = []

    def capture_pane(
        self,
        target: str,
        join_wrapped: bool = True,
        keep_ansi: bool = True,
        **kwargs: Any,
    ) -> str:
        return self.screen

    def inject_text(
        self,
        target: str,
        text: str,
        submit: bool = True,
        check_draft_fn: Any = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        self.inject_calls.append((target, text, submit))
        return {"ok": True, "target": target, "submitted": bool(submit)}

    def send_literal(self, target: str, text: str, submit: bool = True, **kwargs: Any) -> None:
        self.literal_calls.append((target, text, submit))

    def send_keys(self, target: str, *keys: str, **kwargs: Any) -> None:
        self.send_keys_calls.append((target, keys))


class _RecordingPtySession:
    def __init__(self, screen: str) -> None:
        self.screen = screen
        self.sent: list[tuple[str, bool, bool]] = []

    def is_alive(self) -> bool:
        return True

    def capture_screen(self, lines: int = 80) -> str:
        return self.screen

    def send_input(self, text: str, *, bracketed_paste: bool = True, submit: bool = True) -> None:
        self.sent.append((text, bracketed_paste, submit))


class _RecordingRemoteHost:
    def __init__(self, screen: str) -> None:
        self.screen = screen
        self.sent: list[tuple[str, str, bool]] = []

    def is_alive(self, win: str) -> bool:
        return True

    def capture_screen(self, win: str, lines: int = 60, timeout: float = 5.0) -> str:
        return self.screen

    def send_input(
        self,
        win: str,
        text: str,
        *,
        bracketed_paste: bool = True,
        submit: bool = True,
        submit_delay: float = 0.1,
    ) -> None:
        self.sent.append((win, text, submit))


class DialogSendGuardTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="agentsec-dlg-guard-")
        self.home = Path(self._tmp.name) / "home"
        self.home.mkdir(parents=True)
        self.agy_dir = Path(self._tmp.name) / "agy"
        self.claude_dir = Path(self._tmp.name) / "claude"
        self.conv_id = "conv-sec-guard-001"
        logs_dir = self.agy_dir / "brain" / self.conv_id / ".system_generated" / "logs"
        logs_dir.mkdir(parents=True)
        self.agy_transcript = logs_dir / "transcript.jsonl"
        self.agy_transcript.write_text("", encoding="utf-8")

        self.claude_session_id = "claude-worker-sess-1"
        claude_proj = self.claude_dir / "projects" / "-tmp-proj"
        claude_proj.mkdir(parents=True)
        self.claude_transcript = claude_proj / f"{self.claude_session_id}.jsonl"
        self.claude_transcript.write_text("", encoding="utf-8")

        (self.home / "config.json").write_text(
            json.dumps({
                "secretary_agent": "agy",
                "tmux_session": "agentsec-guard",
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
                "workers": {
                    "w-claude": {
                        "agent": "claude",
                        "engine": "claude",
                        "transcript_path": str(self.claude_transcript),
                        "dir": str(self.home),
                        "state": "RUNNING",
                    },
                    "w-remote": {
                        "agent": "agy",
                        "engine": "agy",
                        "host": "gpu-box",
                        "window": "@9",
                        "dir": "/srv/repo",
                        "state": "RUNNING",
                    },
                },
            }),
            encoding="utf-8",
        )
        (self.home / "workers" / "w-claude").mkdir(parents=True, exist_ok=True)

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

    def test_deliver_text_blocks_ask_question_and_permission_across_all_4_paths_even_with_force(self) -> None:
        for label, screen in (
            ("ask_question", REAL_AGY_ASK_SCREEN),
            ("permission", CLAUDE_PERMISSION_SCREEN),
        ):
            for force in (False, True):
                with self.subTest(dialog=label, force=force):
                    # 1. PTY path
                    fake_pty = _RecordingPtySession(screen)
                    with mock.patch.object(self.daemon.pty_host, "get_session", return_value=fake_pty):
                        res = self.daemon._deliver_text("secretary", "hello", submit=True, force=force)
                    self.assertFalse(res["ok"])
                    self.assertEqual(res["via"], "pty")
                    self.assertEqual(res["reason"], "dialog_active")
                    self.assertEqual(fake_pty.sent, [])

                    # 2. tmux_cc path
                    fake_bridge = _RecordingTmuxBridge(screen)
                    self.daemon.tmux_bridge = fake_bridge
                    try:
                        with (
                            mock.patch.object(self.daemon, "_bridge_matches_meta", return_value=True),
                            mock.patch.object(self.daemon, "_resolve_tmux_target", return_value=("%10", "@1")),
                        ):
                            res = self.daemon._deliver_text("secretary", "hello", submit=True, force=force)
                    finally:
                        self.daemon.tmux_bridge = None
                    self.assertFalse(res["ok"])
                    self.assertEqual(res["via"], "tmux_cc")
                    self.assertEqual(res["reason"], "dialog_active")
                    self.assertEqual(fake_bridge.inject_calls, [])
                    self.assertEqual(fake_bridge.send_keys_calls, [])

                    # 3. tmux_cli path (even if active agy watch lock is held!)
                    mutating_cmds: list[tuple[str, ...]] = []

                    def _fake_tmux_cli(sock: Optional[str], *args: str, **kwargs: Any) -> subprocess.CompletedProcess[str]:
                        cmd = args[0] if args else ""
                        if cmd == "capture-pane":
                            return subprocess.CompletedProcess(["tmux", *args], 0, screen, "")
                        if cmd in ("load-buffer", "paste-buffer", "send-keys"):
                            mutating_cmds.append(args)
                        return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

                    watch_lock = self.home / "events-watch.lock"
                    with open(watch_lock, "w", encoding="utf-8") as lock_fh:
                        lock_fh.write(json.dumps({"pid": os.getpid(), "conv": self.conv_id}) + "\n")
                        lock_fh.flush()
                        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                        try:
                            with (
                                mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"),
                                mock.patch.object(
                                    self.daemon,
                                    "_resolve_cli_tmux_target",
                                    return_value=("%11", "@2", None),
                                ),
                                mock.patch("core.daemon._tmux_cli_run", side_effect=_fake_tmux_cli),
                            ):
                                res = self.daemon._deliver_text("secretary", "hello", submit=True, force=force)
                        finally:
                            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
                    self.assertFalse(res["ok"])
                    self.assertEqual(res["via"], "tmux_cli")
                    self.assertEqual(res["reason"], "dialog_active")
                    self.assertEqual(mutating_cmds, [])

                    # 4. ssh_tmux path
                    fake_rhost = _RecordingRemoteHost(screen)
                    with (
                        mock.patch("core.daemon.shutil.which", return_value=None),
                        mock.patch.object(
                            self.daemon,
                            "_build_remote_host",
                            return_value=(fake_rhost, "@9"),
                        ),
                    ):
                        res = self.daemon._deliver_text("w-remote", "hello", submit=True, force=force)
                    self.assertFalse(res["ok"])
                    self.assertEqual(res["via"], "ssh_tmux")
                    self.assertEqual(res["reason"], "dialog_active")
                    self.assertEqual(fake_rhost.sent, [])

    def test_http_send_and_secretary_chat_return_409_dialog_active_and_never_swallow_attachments(self) -> None:
        code_up, att = _http_json(
            f"{self.base}/api/attachments",
            method="POST",
            token=self.token,
            body={
                "filename": "screenshot.png",
                "mime_type": "image/png",
                "data_base64": TINY_PNG_B64,
            },
        )
        self.assertEqual(code_up, 201)

        fake_bridge = _RecordingTmuxBridge(REAL_AGY_ASK_SCREEN)
        self.daemon.tmux_bridge = fake_bridge
        try:
            with (
                mock.patch.object(self.daemon, "_bridge_matches_meta", return_value=True),
                mock.patch.object(self.daemon, "_resolve_tmux_target", return_value=("%10", "@1")),
            ):
                for force in (False, True):
                    code, body = _http_json(
                        f"{self.base}/api/sessions/secretary/send",
                        method="POST",
                        token=self.token,
                        body={
                            "text": "帮我看下这张截图",
                            "attachment_ids": [att["id"]],
                            "force": force,
                        },
                    )
                    self.assertEqual(code, 409)
                    self.assertFalse(body["ok"])
                    self.assertEqual(body["reason"], "dialog_active")
                    self.assertTrue(body.get("error"))

                    # Slash command with force=True must also be blocked during active dialog
                    code_sl, body_sl = _http_json(
                        f"{self.base}/api/sessions/secretary/send",
                        method="POST",
                        token=self.token,
                        body={"text": "/compact", "force": force},
                    )
                    self.assertEqual(code_sl, 409)
                    self.assertFalse(body_sl["ok"])
                    self.assertEqual(body_sl["reason"], "dialog_active")

                    # Legacy /api/secretary/chat must also return 409 dialog_active
                    code_chat, body_chat = _http_json(
                        f"{self.base}/api/secretary/chat",
                        method="POST",
                        token=self.token,
                        body={"text": "普通聊天消息", "force": force},
                    )
                    self.assertEqual(code_chat, 409)
                    self.assertFalse(body_chat["ok"])
                    self.assertEqual(body_chat["reason"], "dialog_active")
                    self.assertTrue(body_chat.get("error"))
        finally:
            self.daemon.tmux_bridge = None

        self.assertEqual(fake_bridge.inject_calls, [])
        self.assertEqual(fake_bridge.literal_calls, [])
        self.assertEqual(fake_bridge.send_keys_calls, [])
        self.assertFalse((self.home / "events" / "000001.json").exists())

    def test_transcript_pending_ask_question_race_fallback_for_agy_and_claude(self) -> None:
        # 1. agy transcript has pending ask_question while TUI screen still shows IDLE_SCREEN
        self.agy_transcript.write_text(
            json.dumps({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "tool_calls": [
                    {
                        "name": "ask_question",
                        "args": {
                            "questions": json.dumps([
                                {
                                    "question": "是否合并 PR？",
                                    "options": ["(Recommended) 合并", "暂不合并"],
                                }
                            ], ensure_ascii=False),
                        },
                    }
                ],
            }, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

        fake_bridge = _RecordingTmuxBridge(IDLE_SCREEN)
        self.daemon.tmux_bridge = fake_bridge
        try:
            with (
                mock.patch.object(self.daemon, "_bridge_matches_meta", return_value=True),
                mock.patch.object(self.daemon, "_resolve_tmux_target", return_value=("%10", "@1")),
            ):
                code, body = _http_json(
                    f"{self.base}/api/sessions/secretary/send",
                    method="POST",
                    token=self.token,
                    body={"text": "竞态期间发的消息", "force": True},
                )
                self.assertEqual(code, 409)
                self.assertEqual(body["reason"], "dialog_active")
                self.assertEqual(fake_bridge.inject_calls, [])

                # Once answered (USER_INPUT appended), sending succeeds
                with self.agy_transcript.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps({"step_index": 2, "type": "USER_INPUT", "text": "合并"}) + "\n")

                code2, body2 = _http_json(
                    f"{self.base}/api/sessions/secretary/send",
                    method="POST",
                    token=self.token,
                    body={"text": "现在可以发送了"},
                )
                self.assertEqual(code2, 200)
                self.assertTrue(body2["ok"])
                self.assertEqual(len(fake_bridge.inject_calls), 1)
        finally:
            self.daemon.tmux_bridge = None

        # 2. Claude transcript has pending AskUserQuestion while screen still shows IDLE_SCREEN
        self.claude_transcript.write_text(
            json.dumps({
                "type": "assistant",
                "message": {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_ask_1",
                            "name": "AskUserQuestion",
                            "input": {
                                "questions": [
                                    {
                                        "question": "Which env?",
                                        "options": [{"label": "staging"}, {"label": "prod"}],
                                    }
                                ]
                            },
                        }
                    ],
                },
            }) + "\n",
            encoding="utf-8",
        )

        fake_pty = _RecordingPtySession(IDLE_SCREEN)
        with mock.patch.object(self.daemon.pty_host, "get_session", return_value=fake_pty):
            res = self.daemon._deliver_text("w-claude", "hello", submit=True, force=True)
            self.assertFalse(res["ok"])
            self.assertEqual(res["reason"], "dialog_active")
            self.assertEqual(fake_pty.sent, [])

            # Append matching tool_result -> unblocks delivery
            with self.claude_transcript.open("a", encoding="utf-8") as fh:
                fh.write(
                    json.dumps({
                        "type": "user",
                        "message": {
                            "role": "user",
                            "content": [
                                {
                                    "type": "tool_result",
                                    "tool_use_id": "toolu_ask_1",
                                    "content": "staging",
                                }
                            ],
                        },
                    }) + "\n"
                )
            res_ok = self.daemon._deliver_text("w-claude", "hello after answer", submit=True)
            self.assertTrue(res_ok["ok"])
            self.assertEqual(len(fake_pty.sent), 1)

    def test_submit_review_and_decide_queue_item_queue_safely_during_active_dialog(self) -> None:
        # Seed queue.md via QueueStore with item #1 for w-claude
        self.daemon.queue_store.add_queue_item("是否开启缓存？", worker="w-claude", section="doing")

        fake_bridge = _RecordingTmuxBridge(REAL_AGY_ASK_SCREEN)
        self.daemon.tmux_bridge = fake_bridge
        try:
            with (
                mock.patch.object(self.daemon, "_bridge_matches_meta", return_value=True),
                mock.patch.object(self.daemon, "_resolve_tmux_target", return_value=("%20", "@5")),
            ):
                # 1. decide_queue_item must NEVER inject Enter into active dialog; queues via UMB
                dec_res = self.daemon.decide_queue_item(1, "开启缓存", target_worker="w-claude")
                self.assertTrue(dec_res["delivery"]["ok"])
                self.assertEqual(dec_res["delivery"]["via"], "umb_fallback")
                self.assertEqual(dec_res["delivery"]["deferred_reason"], "dialog_active")
                self.assertEqual(fake_bridge.inject_calls, [])

                # 2. submit_review with active agy watch lock queues safely into watch_queue
                watch_lock = self.home / "events-watch.lock"
                with open(watch_lock, "w", encoding="utf-8") as lock_fh:
                    lock_fh.write(json.dumps({"pid": os.getpid(), "conv": self.conv_id}) + "\n")
                    lock_fh.flush()
                    fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    try:
                        rev_res = self.daemon.submit_review({
                            "target_session": "secretary",
                            "route_mode": "direct",
                            "summary_note": "请检查这两处",
                            "items": [
                                {
                                    "id": "r1",
                                    "anchor": {
                                        "source_type": "report_file",
                                        "file_path": "/tmp/arch.md",
                                        "line_start": 10,
                                        "line_end": 12,
                                        "quote": {"exact": "Use polling", "prefix": "", "suffix": ""},
                                    },
                                    "comment": "补充守卫",
                                }
                            ],
                        })
                    finally:
                        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)

                self.assertTrue(rev_res["ok"])
                self.assertEqual(rev_res["deliver_result"]["via"], "watch_queue")
                self.assertEqual(rev_res["deliver_result"]["deferred_reason"], "dialog_active")
                self.assertEqual(fake_bridge.inject_calls, [])
                self.assertEqual(fake_bridge.send_keys_calls, [])
                self.assertTrue((self.home / "events" / "000001.json").exists())
        finally:
            self.daemon.tmux_bridge = None

    def test_historical_answered_questions_never_false_block_and_worker_pty_send_blocks_force(self) -> None:
        # 1. agy historical ask_question followed by GENERIC tool result + newer PLANNER_RESPONSE
        self.agy_transcript.write_text(
            "\n".join([
                json.dumps({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "tool_calls": [
                        {
                            "name": "ask_question",
                            "args": {
                                "questions": json.dumps([
                                    {"question": "历史问题？", "options": ["是", "否"]}
                                ], ensure_ascii=False),
                            },
                        }
                    ],
                }, ensure_ascii=False),
                json.dumps({"step_index": 2, "type": "GENERIC", "status": "DONE", "content": "是"}, ensure_ascii=False),
                json.dumps({"step_index": 3, "type": "PLANNER_RESPONSE", "status": "DONE", "response": "已完成"}, ensure_ascii=False),
            ]) + "\n",
            encoding="utf-8",
        )
        fake_pty_idle = _RecordingPtySession(IDLE_SCREEN)
        with mock.patch.object(self.daemon.pty_host, "get_session", return_value=fake_pty_idle):
            res_agy = self.daemon._deliver_text("secretary", "后续消息", submit=True)
        self.assertTrue(res_agy["ok"])
        self.assertEqual(len(fake_pty_idle.sent), 1)

        # 2. claude historical AskUserQuestion followed by tool_result + subsequent assistant/user turns
        self.claude_transcript.write_text(
            "\n".join([
                json.dumps({
                    "type": "assistant",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {
                                "type": "tool_use",
                                "id": "toolu_old_1",
                                "name": "AskUserQuestion",
                                "input": {"questions": [{"question": "Old?", "options": [{"label": "A"}]}]},
                            }
                        ],
                    },
                }),
                json.dumps({
                    "type": "user",
                    "message": {
                        "role": "user",
                        "content": [{"type": "tool_result", "tool_use_id": "toolu_old_1", "content": "A"}],
                    },
                }),
                json.dumps({
                    "type": "assistant",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": "All done."}],
                    },
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        fake_pty_claude = _RecordingPtySession(IDLE_SCREEN)
        with mock.patch.object(self.daemon.pty_host, "get_session", return_value=fake_pty_claude):
            res_cl = self.daemon._deliver_text("w-claude", "next task", submit=True)
        self.assertTrue(res_cl["ok"])
        self.assertEqual(len(fake_pty_claude.sent), 1)

        # 3. /api/workers/<name>/send blocks active dialog on PTY even with force=True
        fake_pty_dlg = _RecordingPtySession(CLAUDE_PERMISSION_SCREEN)
        with mock.patch.object(self.daemon.pty_host, "get_session", return_value=fake_pty_dlg):
            code, body = _http_json(
                f"{self.base}/api/workers/w-claude/send",
                method="POST",
                token=self.token,
                body={"text": "force attempt", "force": True},
            )
        self.assertEqual(code, 409)
        self.assertFalse(body["ok"])
        self.assertEqual(body["reason"], "dialog_active")
        self.assertEqual(fake_pty_dlg.sent, [])


if __name__ == "__main__":
    unittest.main()
