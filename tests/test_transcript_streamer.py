"""Unit tests for core.transcript_streamer (TranscriptStreamer & SessionInspector)."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.transcript_streamer import (
    PathAccessError,
    SessionInspector,
    TranscriptStreamer,
    parse_unified_diff,
    split_markdown_blocks,
)


def _write_jsonl(path: Path, entries: list[dict], *, append: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = "a" if append else "w"
    with open(path, mode, encoding="utf-8") as fh:
        for entry in entries:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")


class TestMarkdownBlockSplitter(unittest.TestCase):
    def test_stable_block_index_and_section_heading(self):
        md = (
            "# Architecture Overview\n\n"
            "Intro paragraph line 1.\nIntro line 2.\n\n"
            "```python\n"
            "# Not a heading inside code\n"
            "def add(a, b):\n"
            "    return a + b\n"
            "```\n\n"
            "## API Contract\n\n"
            "- Endpoint A\n"
            "- Endpoint B\n\n"
            "~~~bash\n"
            "echo hi\n"
            "~~~\n"
        )
        blocks, final_heading = split_markdown_blocks(md)
        self.assertEqual(final_heading, "API Contract")
        self.assertEqual([b["block_index"] for b in blocks], [0, 1, 2, 3, 4, 5])
        self.assertEqual([b["type"] for b in blocks], ["markdown", "markdown", "code", "markdown", "markdown", "code"])
        self.assertEqual(blocks[0]["section_heading"], "Architecture Overview")
        self.assertEqual(blocks[1]["section_heading"], "Architecture Overview")
        self.assertEqual(blocks[2]["section_heading"], "Architecture Overview")
        self.assertIn("def add(a, b):", blocks[2]["raw_markdown"])
        self.assertEqual(blocks[3]["section_heading"], "API Contract")
        self.assertEqual(blocks[4]["section_heading"], "API Contract")
        self.assertEqual(blocks[5]["section_heading"], "API Contract")
        # Determinism check
        blocks2, _ = split_markdown_blocks(md)
        self.assertEqual(blocks, blocks2)

    def test_unclosed_code_fence_preserved_losslessly(self):
        md = "## Partial\n\n```json\n{\"key\": 1"
        blocks, heading = split_markdown_blocks(md)
        self.assertEqual(heading, "Partial")
        self.assertEqual(len(blocks), 2)
        self.assertEqual(blocks[1]["type"], "code")
        self.assertIn('"key": 1', blocks[1]["raw_markdown"])


class TestTranscriptStreamerAgy(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.agy_dir = self.root / "agy"
        self.streamer = TranscriptStreamer(state_dir=self.root / "state", agy_dir=self.agy_dir)
        self.conv_id = "conv-1234"
        self.logs_dir = self.agy_dir / "brain" / self.conv_id / ".system_generated" / "logs"
        self.compact = self.logs_dir / "transcript.jsonl"
        self.full = self.logs_dir / "transcript_full.jsonl"

    def tearDown(self):
        self.tmp.cleanup()

    def test_agy_truncated_fields_hydration_and_live_steps_and_incremental(self):
        full_long_md = "# Analysis\n\n" + ("Detailed finding sentence. " * 40) + "\n\n```py\nprint(42)\n```"
        _write_jsonl(self.compact, [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "created_at": "2026-12-22T10:00:00Z",
                "content": "<USER_REQUEST>\nReview the daemon module.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOS: linux\n</ADDITIONAL_METADATA>",
            },
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-22T10:00:05Z",
                "model": "gemini-4-neon-high",
                "thinking": "Reading daemon.py first",
                "tool_calls": [
                    {
                        "name": "update_steps",
                        "args": {
                            "steps": json.dumps([
                                {"title": "Read daemon code", "status": "in_progress"},
                                {"title": "Write report", "status": "pending"},
                            ])
                        },
                    },
                    {
                        "name": "read_file",
                        "args": {"Path": '"/repo/core/daemon.py"'},
                    },
                ],
            },
            {
                "step_index": 2,
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-22T10:00:06Z",
                "content": "Steps updated",
            },
            {
                "step_index": 3,
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-22T10:00:07Z",
                "content": "Showing lines 1-50 of daemon.py",
            },
        ])
        _write_jsonl(self.full, [
            {"step_index": 0, "type": "USER_INPUT", "content": "<USER_REQUEST>\nReview the daemon module.\n</USER_REQUEST>"},
            {"step_index": 1, "type": "PLANNER_RESPONSE", "tool_calls": []},
            {"step_index": 2, "type": "GENERIC", "content": "Steps updated"},
            {"step_index": 3, "type": "GENERIC", "content": "Showing lines 1-50 of daemon.py"},
        ])

        res1 = self.streamer.read_turns("agy", self.conv_id)
        self.assertEqual(res1["total_turns"], 2)
        self.assertEqual(res1["turns"][0]["role"], "user")
        self.assertEqual(res1["turns"][0]["blocks"][0]["raw_markdown"], "Review the daemon module.")
        self.assertEqual(res1["live_model"], "gemini-4-neon-high")
        self.assertEqual(len(res1["live_steps"]), 2)
        self.assertEqual(res1["live_steps"][0]["title"], "Read daemon code")

        # Assistant turn has a single merged tool_group containing update_steps + read_file
        asst = res1["turns"][1]
        self.assertEqual(asst["role"], "assistant")
        self.assertEqual(len(asst["blocks"]), 1)
        self.assertEqual(asst["blocks"][0]["type"], "tool_group")
        self.assertEqual(len(asst["blocks"][0]["tool_calls"]), 2)
        self.assertEqual(asst["blocks"][0]["tool_calls"][1]["detail"], "daemon.py")
        self.assertIn("Showing lines 1-50", asst["blocks"][0]["tool_calls"][1]["result_preview"])

        # Append a truncated PLANNER_RESPONSE + corresponding full line (with content before step_index)
        offset_before = res1["offset"]
        _write_jsonl(self.compact, [
            {
                "step_index": 4,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-22T10:00:10Z",
                "content": "# Analysis\n\nDetailed...",
                "truncated_fields": ["content"],
            }
        ], append=True)
        _write_jsonl(self.full, [
            {
                "content": full_long_md,
                "step_index": 4,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-22T10:00:10Z",
            }
        ], append=True)

        delta = self.streamer.read_delta_turns("agy", self.conv_id)
        self.assertGreater(delta["offset"], offset_before)
        self.assertEqual(len(delta["turns"]), 1)
        updated_asst = delta["turns"][0]
        # Blocks: [tool_group, "# Analysis", paragraph, code block]
        self.assertEqual([b["type"] for b in updated_asst["blocks"]], ["tool_group", "markdown", "markdown", "code"])
        self.assertIn("Detailed finding sentence.", updated_asst["blocks"][2]["raw_markdown"])
        self.assertEqual(updated_asst["blocks"][2]["section_heading"], "Analysis")
        self.assertEqual(updated_asst["blocks"][3]["section_heading"], "Analysis")
        self.assertIn("print(42)", updated_asst["blocks"][3]["raw_markdown"])

        # Polling again with no new bytes produces empty delta
        delta2 = self.streamer.read_delta_turns("agy", self.conv_id)
        self.assertEqual(delta2["turns"], [])

    def test_partial_trailing_line_waits_for_newline(self):
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        line1 = json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "<USER_REQUEST>Hi</USER_REQUEST>"})
        line2 = json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "content": "Hello back!"})
        # Write complete line1 + partial line2 without trailing newline
        self.compact.write_text(line1 + "\n" + line2[:20], encoding="utf-8")

        r1 = self.streamer.read_turns("agy", self.conv_id)
        self.assertEqual(r1["total_turns"], 1)
        self.assertEqual(r1["offset"], len((line1 + "\n").encode("utf-8")))

        # Finish writing line2
        with open(self.compact, "a", encoding="utf-8") as fh:
            fh.write(line2[20:] + "\n")
        r2 = self.streamer.read_turns("agy", self.conv_id)
        self.assertEqual(r2["total_turns"], 2)
        self.assertEqual(r2["turns"][1]["blocks"][0]["raw_markdown"], "Hello back!")

    def test_file_truncation_pagination_and_missing_full_fallback(self):
        _write_jsonl(self.compact, [
            {"step_index": 0, "type": "USER_INPUT", "content": "<USER_REQUEST>First</USER_REQUEST>"},
            {"step_index": 1, "type": "SYSTEM_MESSAGE", "content": "Hook note"},
            {
                "step_index": 2,
                "type": "PLANNER_RESPONSE",
                "content": "Compact preview...",
                "truncated_fields": ["content"],
            },
        ])
        # Missing transcript_full.jsonl falls back gracefully to compact preview
        r1 = self.streamer.read_turns("agy", self.conv_id, include_system=False)
        self.assertEqual(r1["total_turns"], 2)
        self.assertEqual(r1["turns"][1]["blocks"][0]["raw_markdown"], "Compact preview...")

        # Pagination via since_turn_id and limit
        r_since = self.streamer.read_turns("agy", self.conv_id, since_turn_id="agy-step-0", include_system=False)
        self.assertEqual(len(r_since["turns"]), 1)
        self.assertEqual(r_since["turns"][0]["turn_id"], "agy-step-2")

        r_lim = self.streamer.read_turns("agy", self.conv_id, limit=1, include_system=False)
        self.assertEqual(len(r_lim["turns"]), 1)
        self.assertTrue(r_lim["has_more"])

        # File rewrite / shrinkage resets offset cleanly
        _write_jsonl(self.compact, [
            {"step_index": 0, "type": "USER_INPUT", "content": "<USER_REQUEST>Fresh</USER_REQUEST>"},
        ])
        r_fresh = self.streamer.read_turns("agy", self.conv_id)
        self.assertEqual(r_fresh["total_turns"], 1)
        self.assertEqual(r_fresh["turns"][0]["blocks"][0]["raw_markdown"], "Fresh")

    def test_agy_read_delta_turns_emits_late_generic_tool_result_and_error(self):
        _write_jsonl(self.compact, [
            {"step_index": 0, "type": "USER_INPUT", "created_at": "2026-12-22T10:00:00Z", "content": "<USER_REQUEST>Run tests</USER_REQUEST>"},
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-22T10:00:01Z",
                "tool_calls": [
                    {"id": "tc-1", "name": "run_command", "args": {"CommandLine": "pytest"}},
                ],
            },
        ])
        d1 = self.streamer.read_delta_turns("agy", self.conv_id)
        self.assertEqual(len(d1["turns"]), 2)
        self.assertEqual(d1["turns"][1]["blocks"][0]["tool_calls"][0]["result_preview"], "")
        self.assertFalse(d1["turns"][1]["blocks"][0]["tool_calls"][0]["is_error"])

        # Next poll receives standalone GENERIC tool execution error for tc-1
        _write_jsonl(self.compact, [
            {
                "step_index": 2,
                "type": "GENERIC",
                "tool_call_id": "tc-1",
                "status": "ERROR",
                "exit_code": 1,
                "content": "AssertionError: expected 1 == 2",
            }
        ], append=True)
        d2 = self.streamer.read_delta_turns("agy", self.conv_id)
        self.assertEqual(len(d2["turns"]), 1)
        tc = d2["turns"][0]["blocks"][0]["tool_calls"][0]
        self.assertEqual(tc["status"], "ERROR")
        self.assertTrue(tc["is_error"])
        self.assertIn("AssertionError", tc["result_preview"])

        # Subsequent poll with no new bytes returns empty delta
        self.assertEqual(self.streamer.read_delta_turns("agy", self.conv_id)["turns"], [])


class TestTranscriptStreamerClaudeCodexReports(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.streamer = TranscriptStreamer(
            state_dir=self.root / "state",
            claude_dir=self.root / "claude",
            codex_dir=self.root / "codex",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_claude_tool_use_result_merging_and_raw_markdown(self):
        sid = "cc-sess-1"
        p = self.root / "claude" / "projects" / "my-repo" / f"{sid}.jsonl"
        _write_jsonl(p, [
            {
                "type": "user",
                "uuid": "u-1",
                "timestamp": "2026-12-22T11:00:00Z",
                "message": {"role": "user", "content": "Check tests and explain"},
            },
            {
                "type": "assistant",
                "uuid": "a-1",
                "timestamp": "2026-12-22T11:00:02Z",
                "message": {
                    "id": "msg_1",
                    "model": "claude-opus-4-7",
                    "content": [
                        {"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "/repo/a.py"}},
                        {"type": "tool_use", "id": "tu_2", "name": "Bash", "input": {"command": "pytest -q"}},
                    ],
                },
            },
            {
                "type": "user",
                "uuid": "u-tr-1",
                "timestamp": "2026-12-22T11:00:04Z",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": "tu_1", "content": "def ok(): pass"},
                        {"type": "tool_result", "tool_use_id": "tu_2", "content": "1 failed", "is_error": True},
                    ],
                },
            },
            {
                "type": "assistant",
                "uuid": "a-2",
                "timestamp": "2026-12-22T11:00:06Z",
                "message": {
                    "id": "msg_2",
                    "content": [
                        {"type": "text", "text": "## Findings\n\nFound **1 failure**.\n\n```diff\n-old\n+new\n```"},
                    ],
                },
            },
        ])

        res = self.streamer.read_turns("claude", sid)
        self.assertEqual(res["total_turns"], 2)
        self.assertEqual(res["turns"][0]["role"], "user")
        self.assertEqual(res["turns"][1]["role"], "assistant")
        blocks = res["turns"][1]["blocks"]
        # [tool_group, "## Findings", "Found **1 failure**.", code]
        self.assertEqual([b["type"] for b in blocks], ["tool_group", "markdown", "markdown", "code"])
        tcs = blocks[0]["tool_calls"]
        self.assertEqual(len(tcs), 2)
        self.assertEqual(tcs[0]["result_preview"], "def ok(): pass")
        self.assertFalse(tcs[0]["is_error"])
        self.assertEqual(tcs[1]["status"], "ERROR")
        self.assertTrue(tcs[1]["is_error"])
        self.assertEqual(blocks[2]["raw_markdown"], "Found **1 failure**.")
        self.assertEqual(blocks[3]["section_heading"], "Findings")

    def test_codex_rollout_dedup_and_tool_calls(self):
        sid = "019a-codex-1"
        p = self.root / "codex" / "sessions" / "2026" / "12" / "22" / f"rollout-20261222-{sid}.jsonl"
        _write_jsonl(p, [
            {"timestamp": "2026-12-22T12:00:00Z", "type": "session_meta", "payload": {"model": "gpt-6.1-sol"}},
            {
                "timestamp": "2026-12-22T12:00:01Z",
                "type": "response_item",
                "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Fix bug #9"}]},
            },
            # Adjacent duplicate event_msg should not duplicate user turn
            {
                "timestamp": "2026-12-22T12:00:01Z",
                "type": "event_msg",
                "payload": {"type": "user_message", "message": "Fix bug #9"},
            },
            {
                "timestamp": "2026-12-22T12:00:03Z",
                "type": "response_item",
                "payload": {"type": "function_call", "call_id": "call_1", "name": "shell", "arguments": '{"cmd": "git status"}'},
            },
            {
                "timestamp": "2026-12-22T12:00:04Z",
                "type": "response_item",
                "payload": {"type": "function_call_output", "call_id": "call_1", "output": "On branch main"},
            },
            {
                "timestamp": "2026-12-22T12:00:06Z",
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "# Fix Summary\n\nPatched cleanly."}],
                },
            },
        ])

        res = self.streamer.read_turns("codex", sid)
        self.assertEqual(res["live_model"], "gpt-6.1-sol")
        self.assertEqual(res["total_turns"], 2)
        self.assertEqual(res["turns"][0]["blocks"][0]["raw_markdown"], "Fix bug #9")
        asst_blocks = res["turns"][1]["blocks"]
        self.assertEqual([b["type"] for b in asst_blocks], ["tool_group", "markdown", "markdown"])
        self.assertEqual(asst_blocks[0]["tool_calls"][0]["result_preview"], "On branch main")
        self.assertEqual(asst_blocks[2]["section_heading"], "Fix Summary")

    def test_agentsec_report_log_incremental(self):
        rep = self.root / "state" / "reports" / "worker-b.log"
        rep.parent.mkdir(parents=True, exist_ok=True)
        rep.write_text(
            "=== 2026-12-22T13:00:00Z task\n"
            "Build Battlefront B modules.\n"
            "=== 2026-12-22T13:05:00Z worker→secretary\n"
            "TYPE: PROGRESS\n"
            "DID: Finished parser\n",
            encoding="utf-8",
        )
        r1 = self.streamer.read_turns("agentsec", "worker-b")
        self.assertEqual(r1["total_turns"], 2)
        self.assertEqual(r1["turns"][0]["role"], "user")
        self.assertEqual(r1["turns"][0]["blocks"][0]["type"], "report")
        self.assertEqual(r1["turns"][1]["role"], "assistant")
        self.assertEqual(r1["turns"][1]["blocks"][0]["report_type"], "PROGRESS")

        # Append continuation line to open report + a new secretary→worker + DONE report
        with open(rep, "a", encoding="utf-8") as fh:
            fh.write(
                "NEXT: Write tests\n"
                "=== 2026-12-22T13:10:00Z secretary→worker\n"
                "Please also test symlinks.\n"
                "=== 2026-12-22T13:20:00Z worker→secretary\n"
                "TYPE: DONE\n"
                "DID: All green\n"
                "RESULT: 100% pass\n"
            )
        delta = self.streamer.read_delta_turns("agentsec", "worker-b")
        self.assertEqual(delta["total_turns"], 4)
        # Delta includes updated turn 1 + new turns 2 & 3
        self.assertEqual(len(delta["turns"]), 3)
        self.assertEqual(delta["turns"][0]["blocks"][0]["report_fields"]["NEXT"], "Write tests")
        self.assertEqual(delta["turns"][1]["role"], "user")
        self.assertEqual(delta["turns"][2]["blocks"][0]["report_type"], "DONE")

    def test_claude_read_delta_turns_emits_late_tool_result_and_error(self):
        sid = "cc-delta-tr"
        p = self.root / "claude" / "projects" / "my-repo" / f"{sid}.jsonl"
        _write_jsonl(p, [
            {"type": "user", "uuid": "u-1", "timestamp": "2026-12-22T11:00:00Z", "message": {"role": "user", "content": "Run check"}},
            {
                "type": "assistant",
                "uuid": "a-1",
                "timestamp": "2026-12-22T11:00:01Z",
                "message": {
                    "id": "msg_1",
                    "content": [
                        {"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "/repo/a.py"}},
                        {"type": "tool_use", "id": "tu_2", "name": "Bash", "input": {"command": "false"}},
                    ],
                },
            },
        ])
        d1 = self.streamer.read_delta_turns("claude", sid)
        self.assertEqual(len(d1["turns"]), 2)
        self.assertEqual(d1["turns"][1]["blocks"][0]["tool_calls"][1]["is_error"], False)

        # Separate poll receives tool_result (one OK, one error) without adding any new block/tool_call
        _write_jsonl(p, [
            {
                "type": "user",
                "uuid": "u-tr",
                "timestamp": "2026-12-22T11:00:02Z",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": "tu_1", "content": "print('ok')"},
                        {"type": "tool_result", "tool_use_id": "tu_2", "content": "exit status 1", "is_error": True},
                    ],
                },
            }
        ], append=True)
        d2 = self.streamer.read_delta_turns("claude", sid)
        self.assertEqual(len(d2["turns"]), 1)
        tcs = d2["turns"][0]["blocks"][0]["tool_calls"]
        self.assertEqual(tcs[0]["result_preview"], "print('ok')")
        self.assertFalse(tcs[0]["is_error"])
        self.assertEqual(tcs[1]["status"], "ERROR")
        self.assertTrue(tcs[1]["is_error"])
        self.assertEqual(tcs[1]["result_preview"], "exit status 1")
        self.assertEqual(self.streamer.read_delta_turns("claude", sid)["turns"], [])

    def test_codex_read_delta_turns_emits_late_function_call_output_and_error(self):
        sid = "019a-delta-codex"
        p = self.root / "codex" / "sessions" / "2026" / "12" / "22" / f"rollout-20261222-{sid}.jsonl"
        _write_jsonl(p, [
            {
                "timestamp": "2026-12-22T12:00:00Z",
                "type": "response_item",
                "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Check build"}]},
            },
            {
                "timestamp": "2026-12-22T12:00:01Z",
                "type": "response_item",
                "payload": {"type": "function_call", "call_id": "call_ok", "name": "shell", "arguments": '{"cmd": "echo hi"}'},
            },
            {
                "timestamp": "2026-12-22T12:00:02Z",
                "type": "response_item",
                "payload": {"type": "function_call", "call_id": "call_fail", "name": "shell", "arguments": '{"cmd": "make"}'},
            },
        ])
        d1 = self.streamer.read_delta_turns("codex", sid)
        self.assertEqual(len(d1["turns"]), 2)

        # Poll 2: standalone function_call_output for call_ok
        _write_jsonl(p, [
            {
                "timestamp": "2026-12-22T12:00:03Z",
                "type": "response_item",
                "payload": {"type": "function_call_output", "call_id": "call_ok", "output": "hi"},
            }
        ], append=True)
        d2 = self.streamer.read_delta_turns("codex", sid)
        self.assertEqual(len(d2["turns"]), 1)
        self.assertEqual(d2["turns"][0]["blocks"][0]["tool_calls"][0]["result_preview"], "hi")
        self.assertFalse(d2["turns"][0]["blocks"][0]["tool_calls"][0]["is_error"])

        # Poll 3: standalone function_call_output with non-zero exit_code error for call_fail
        _write_jsonl(p, [
            {
                "timestamp": "2026-12-22T12:00:04Z",
                "type": "response_item",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "call_fail",
                    "output": json.dumps({"output": "compile error", "metadata": {"exit_code": 2}}),
                },
            }
        ], append=True)
        d3 = self.streamer.read_delta_turns("codex", sid)
        self.assertEqual(len(d3["turns"]), 1)
        tc_fail = d3["turns"][0]["blocks"][0]["tool_calls"][1]
        self.assertEqual(tc_fail["status"], "ERROR")
        self.assertTrue(tc_fail["is_error"])
        self.assertIn("compile error", tc_fail["result_preview"])
        self.assertEqual(self.streamer.read_delta_turns("codex", sid)["turns"], [])

    def test_read_turns_since_offset_semantics_warm_and_cold(self):
        sid = "cc-offset-1"
        p = self.root / "claude" / "projects" / "my-repo" / f"{sid}.jsonl"
        _write_jsonl(p, [
            {"type": "user", "uuid": "u-1", "message": {"role": "user", "content": "Hello"}},
            {
                "type": "assistant",
                "uuid": "a-1",
                "message": {"id": "m1", "content": [{"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "/a.py"}}]},
            },
        ])
        r1 = self.streamer.read_turns("claude", sid)
        off1 = r1["offset"]
        self.assertEqual(len(r1["turns"]), 2)

        # No new bytes -> since_offset=off1 returns empty turns
        r_empty = self.streamer.read_turns("claude", sid, since_offset=off1)
        self.assertEqual(r_empty["turns"], [])
        self.assertEqual(r_empty["total_turns"], 2)

        # Append tool_result (modifies a-1) + new user turn u-2
        _write_jsonl(p, [
            {
                "type": "user",
                "uuid": "u-tr",
                "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": "ok"}]},
            },
            {"type": "user", "uuid": "u-2", "message": {"role": "user", "content": "Next"}},
        ], append=True)

        # Warm streamer with since_offset=off1 returns modified a-1 + new u-2
        r2 = self.streamer.read_turns("claude", sid, since_offset=off1)
        self.assertEqual([t["turn_id"] for t in r2["turns"]], ["a-1", "u-2"])
        self.assertEqual(r2["turns"][0]["blocks"][0]["tool_calls"][0]["result_preview"], "ok")

        # Cold streamer with since_offset=off1 produces identical delta
        cold = TranscriptStreamer(state_dir=self.root / "state", claude_dir=self.root / "claude", codex_dir=self.root / "codex")
        r2_cold = cold.read_turns("claude", sid, since_offset=off1)
        self.assertEqual([t["turn_id"] for t in r2_cold["turns"]], ["a-1", "u-2"])

        # since_offset=0 resets and returns all 3 turns
        r_all = self.streamer.read_turns("claude", sid, since_offset=0)
        self.assertEqual(len(r_all["turns"]), 3)

        # since_offset past EOF resets and resyncs full list
        r_resync = self.streamer.read_turns("claude", sid, since_offset=999999)
        self.assertEqual(len(r_resync["turns"]), 3)

        with self.assertRaises(ValueError):
            self.streamer.read_turns("claude", sid, since_offset=-1)

    def test_resolve_source_path_blocks_globs_traversal_and_outside_paths(self):
        # Create valid files under each source root + an outside file
        claude_file = self.root / "claude" / "projects" / "repo-a" / "cc-valid-1.jsonl"
        _write_jsonl(claude_file, [{"type": "user", "message": {"content": "hi"}}])
        codex_file = self.root / "codex" / "sessions" / "2026" / "12" / "22" / "rollout-20261222-cx-valid-1.jsonl"
        _write_jsonl(codex_file, [{"type": "session_meta", "payload": {}}])
        outside = self.root / "outside.jsonl"
        outside.write_text('{"secret": true}\n', encoding="utf-8")

        # Symlink inside claude projects pointing outside
        evil_link = self.root / "claude" / "projects" / "repo-a" / "evil-link.jsonl"
        os.symlink(outside, evil_link)

        # Valid IDs and explicit in-root path resolve cleanly
        self.assertEqual(self.streamer.resolve_source_path("claude", "cc-valid-1"), claude_file.resolve())
        self.assertEqual(self.streamer.resolve_source_path("codex", "cx-valid-1"), codex_file.resolve())
        self.assertEqual(self.streamer.resolve_source_path("claude", str(claude_file)), claude_file.resolve())

        # Glob wildcards, traversal, and outside paths must be rejected
        for bad_ident in ("*", "cc-*", "cc-valid-?", "[a-z]*", "../outside", "../../etc/passwd", str(outside), "evil-link"):
            with self.subTest(bad_ident=bad_ident):
                self.assertIsNone(self.streamer.resolve_source_path("claude", bad_ident))
                self.assertIsNone(self.streamer.resolve_source_path("codex", bad_ident))
                self.assertIsNone(self.streamer.resolve_source_path("agy", bad_ident))
                self.assertIsNone(self.streamer.resolve_source_path("agentsec", bad_ident))


class TestSessionInspector(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.inspector = SessionInspector()

    def tearDown(self):
        self.tmp.cleanup()

    def _git(self, *args: str) -> None:
        subprocess.run(["git", "-C", str(self.repo), *args], check=True, capture_output=True, text=True)

    def test_git_diff_structured_and_size_cap(self):
        self._git("init")
        self._git("config", "user.email", "test@example.com")
        self._git("config", "user.name", "Tester")
        (self.repo / "hello.py").write_text("a = 1\nb = 2\n", encoding="utf-8")
        (self.repo / "docs.md").write_text("# Doc\nold\n", encoding="utf-8")
        self._git("add", ".")
        self._git("commit", "-m", "init")

        (self.repo / "hello.py").write_text("a = 1\nb = 3\nc = 4\n", encoding="utf-8")
        (self.repo / "docs.md").write_text("# Doc\nnew line\n", encoding="utf-8")

        diff = self.inspector.get_git_diff(self.repo)
        self.assertTrue(diff["is_git_repo"])
        self.assertFalse(diff["truncated"])
        self.assertEqual(len(diff["files"]), 2)
        by_path = {f["path"]: f for f in diff["files"]}
        self.assertEqual(by_path["hello.py"]["additions"], 2)
        self.assertEqual(by_path["hello.py"]["deletions"], 1)
        self.assertEqual(diff["total_additions"], 3)
        self.assertEqual(diff["total_deletions"], 2)

        # Verify large diff truncation protection
        (self.repo / "big.txt").write_text("x\n", encoding="utf-8")
        self._git("add", "big.txt")
        self._git("commit", "-m", "add big")
        (self.repo / "big.txt").write_text(("abcdefghij" * 20 + "\n") * 200, encoding="utf-8")
        capped = self.inspector.get_git_diff(self.repo, max_bytes=2048)
        self.assertTrue(capped["truncated"])

    def test_read_safe_file_success_and_sha256(self):
        report = self.repo / "report.md"
        content = "# Findings\nAll checks passed.\n"
        report.write_text(content, encoding="utf-8")

        res = self.inspector.read_safe_file(report, allowed_roots=[self.repo])
        self.assertEqual(res["content"], content)
        self.assertEqual(res["sha256"], hashlib.sha256(content.encode("utf-8")).hexdigest())
        self.assertFalse(res["truncated"])
        self.assertEqual(res["line_count"], 2)

    def test_read_safe_file_blocks_traversal_symlinks_and_credentials(self):
        outside = self.root / "outside.txt"
        outside.write_text("secret outside", encoding="utf-8")

        # 1. Path traversal with ..
        with self.assertRaises(PathAccessError):
            self.inspector.read_safe_file(self.repo / ".." / "outside.txt", allowed_roots=[self.repo])

        # 2. Symlink escaping allowed root
        escape_link = self.repo / "escape.md"
        os.symlink(outside, escape_link)
        with self.assertRaises(PathAccessError):
            self.inspector.read_safe_file(escape_link, allowed_roots=[self.repo])

        # 3. Sensitive credential directories & files INSIDE allowed root
        secret_cases = [
            self.repo / "secrets" / "api.txt",
            self.repo / ".ssh" / "id_ed25519",
            self.repo / "nested" / "telegram.json",
            self.repo / "daemon.token",
            self.repo / ".env",
            self.repo / ".env.production",
            self.repo / ".envrc",
            self.repo / ".env_prod",
            self.repo / ".env-local",
            self.repo / ".ENVRC",
            self.repo / ".env.example.secret",
            self.repo / "tls" / "server.pem",
            self.repo / "tls" / "private.key",
            self.repo / "auth.json",
        ]
        for sp in secret_cases:
            sp.parent.mkdir(parents=True, exist_ok=True)
            sp.write_text("TOP_SECRET", encoding="utf-8")
            with self.subTest(secret_path=str(sp)):
                with self.assertRaises(PathAccessError):
                    self.inspector.read_safe_file(sp, allowed_roots=[self.repo])

        # Explicitly exempted .env templates remain readable
        for tpl_name in (".env.example", ".env.sample", ".env.template"):
            tpl = self.repo / tpl_name
            tpl.write_text("API_KEY=changeme\n", encoding="utf-8")
            with self.subTest(tpl_name=tpl_name):
                res = self.inspector.read_safe_file(tpl, allowed_roots=[self.repo])
                self.assertIn("API_KEY=changeme", res["content"])

        # 4. Symlink inside allowed root pointing to secrets/ file
        sneaky_link = self.repo / "harmless.md"
        os.symlink(self.repo / "secrets" / "api.txt", sneaky_link)
        with self.assertRaises(PathAccessError):
            self.inspector.read_safe_file(sneaky_link, allowed_roots=[self.repo])

        # 5. Sibling directory prefix collision (/tmp/.../repo vs /tmp/.../repo_evil)
        sibling = self.root / "repo_evil"
        sibling.mkdir()
        (sibling / "leak.md").write_text("do not read", encoding="utf-8")
        with self.assertRaises(PathAccessError):
            self.inspector.read_safe_file(sibling / "leak.md", allowed_roots=[self.repo])

    def test_read_safe_file_truncation_preserves_full_sha256_and_inspect_session(self):
        big = self.repo / "big_report.md"
        data = ("line of markdown\n" * 200)
        big.write_text(data, encoding="utf-8")
        res = self.inspector.read_safe_file(big, allowed_roots=[self.repo], max_bytes=100)
        self.assertTrue(res["truncated"])
        self.assertEqual(len(res["content"].encode("utf-8")), 100)
        self.assertEqual(res["sha256"], hashlib.sha256(data.encode("utf-8")).hexdigest())

        # inspect_session combines non-git diff, report_files, and live_steps
        insp = self.inspector.inspect_session(
            workdir=self.repo,
            allowed_roots=[self.repo],
            live_steps=[{"title": "Verify", "status": "done"}],
        )
        self.assertFalse(insp["git_diff"]["is_git_repo"])
        self.assertEqual([r["name"] for r in insp["report_files"]], ["big_report.md"])
        self.assertEqual(insp["live_steps"][0]["title"], "Verify")

        # git base_ref flag injection blocked
        self._git("init")
        with self.assertRaises(ValueError):
            self.inspector.get_git_diff(self.repo, base_ref="--output=/tmp/evil")

    def test_get_git_diff_timeout_stderr_drain_and_cap_truncation(self):
        self._git("init")
        self._git("config", "user.email", "test@example.com")
        self._git("config", "user.name", "Tester")
        (self.repo / "a.py").write_text("x = 1\n", encoding="utf-8")
        self._git("add", "a.py")
        self._git("commit", "-m", "init")

        real_popen = subprocess.Popen
        spawned: list[subprocess.Popen] = []

        # 1. Timeout when git diff hangs without writing stdout
        fast_inspector = SessionInspector(git_timeout=0.25)

        def hanging_popen(cmd, **kwargs):
            if "diff" not in cmd:
                return real_popen(cmd, **kwargs)
            p = real_popen([sys.executable, "-c", "import time; time.sleep(10)"], **kwargs)
            spawned.append(p)
            return p

        t0 = time.monotonic()
        with mock.patch("core.transcript_streamer.subprocess.Popen", side_effect=hanging_popen):
            res_timeout = fast_inspector.get_git_diff(self.repo)
        elapsed = time.monotonic() - t0
        self.assertTrue(res_timeout["is_git_repo"])
        self.assertTrue(res_timeout["truncated"])
        self.assertEqual(res_timeout["error"], "git diff timed out")
        self.assertLess(elapsed, 2.0)
        self.assertIsNotNone(spawned[-1].poll())

        # 1b. Timeout when git diff trickles bytes continuously past total monotonic deadline
        trickle_script = (
            "import sys, time\n"
            "for _ in range(200):\n"
            "    sys.stdout.buffer.write(b'x')\n"
            "    sys.stdout.buffer.flush()\n"
            "    time.sleep(0.05)\n"
        )

        def trickle_popen(cmd, **kwargs):
            if "diff" not in cmd:
                return real_popen(cmd, **kwargs)
            p = real_popen([sys.executable, "-c", trickle_script], **kwargs)
            spawned.append(p)
            return p

        t0 = time.monotonic()
        with mock.patch("core.transcript_streamer.subprocess.Popen", side_effect=trickle_popen):
            res_trickle = fast_inspector.get_git_diff(self.repo)
        elapsed_trickle = time.monotonic() - t0
        self.assertTrue(res_trickle["truncated"])
        self.assertEqual(res_trickle["error"], "git diff timed out")
        self.assertLess(elapsed_trickle, 2.0)
        self.assertIsNotNone(spawned[-1].poll())

        # 2. >64 KiB stderr written before stdout must NOT deadlock
        sample_diff = (
            "diff --git a/a.py b/a.py\n"
            "--- a/a.py\n"
            "+++ b/a.py\n"
            "@@ -1 +1 @@\n"
            "-x = 1\n"
            "+x = 2\n"
        )
        stderr_script = (
            "import sys; "
            "sys.stderr.buffer.write(b'E' * (150 * 1024)); sys.stderr.buffer.flush(); "
            f"sys.stdout.buffer.write({sample_diff.encode('utf-8')!r}); sys.stdout.buffer.flush()"
        )

        def heavy_stderr_popen(cmd, **kwargs):
            if "diff" not in cmd:
                return real_popen(cmd, **kwargs)
            p = real_popen([sys.executable, "-c", stderr_script], **kwargs)
            spawned.append(p)
            return p

        with mock.patch("core.transcript_streamer.subprocess.Popen", side_effect=heavy_stderr_popen):
            res_stderr = SessionInspector(git_timeout=3.0).get_git_diff(self.repo)
        self.assertFalse(res_stderr["truncated"])
        self.assertIsNone(res_stderr["error"])
        self.assertEqual(len(res_stderr["files"]), 1)
        self.assertEqual(res_stderr["files"][0]["path"], "a.py")

        # 3. Huge stdout exceeding cap terminates & reaps process promptly without deadlock
        flood_script = (
            "import sys\n"
            "chunk = b'diff --git a/a.py b/a.py\\n--- a/a.py\\n+++ b/a.py\\n@@ -1 +1 @@\\n' + (b'+line\\n' * 1000)\n"
            "try:\n"
            "    for _ in range(200):\n"
            "        sys.stdout.buffer.write(chunk)\n"
            "        sys.stdout.buffer.flush()\n"
            "except BrokenPipeError:\n"
            "    pass\n"
        )

        def flood_popen(cmd, **kwargs):
            if "diff" not in cmd:
                return real_popen(cmd, **kwargs)
            p = real_popen([sys.executable, "-c", flood_script], **kwargs)
            spawned.append(p)
            return p

        with mock.patch("core.transcript_streamer.subprocess.Popen", side_effect=flood_popen):
            res_cap = SessionInspector(git_timeout=3.0).get_git_diff(self.repo, max_bytes=2048)
        self.assertTrue(res_cap["truncated"])
        self.assertIsNone(res_cap["error"])
        self.assertIsNotNone(spawned[-1].poll())

    def test_list_report_files_excludes_secrets_and_outside_symlinks(self):
        (self.repo / "summary.md").write_text("# OK\n", encoding="utf-8")
        (self.repo / "secrets").mkdir()
        (self.repo / "secrets" / "secret.md").write_text("# DO NOT LEAK\n", encoding="utf-8")
        outside_md = self.root / "outside.md"
        outside_md.write_text("# OUTSIDE\n", encoding="utf-8")
        os.symlink(outside_md, self.repo / "link.md")

        reports = self.inspector.list_report_files([self.repo], allowed_roots=[self.repo])
        names = [r["name"] for r in reports]
        self.assertEqual(names, ["summary.md"])

    def test_parse_unified_diff_added_deleted_renamed(self):
        sample = (
            "diff --git a/old.py b/new.py\n"
            "similarity index 90%\n"
            "rename from old.py\n"
            "rename to new.py\n"
            "--- a/old.py\n"
            "+++ b/new.py\n"
            "@@ -1 +1 @@\n"
            "-x = 1\n"
            "+x = 2\n"
        )
        files, trunc = parse_unified_diff(sample)
        self.assertFalse(trunc)
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0]["status"], "renamed")
        self.assertEqual(files[0]["old_path"], "old.py")
        self.assertEqual(files[0]["path"], "new.py")
        self.assertEqual(files[0]["additions"], 1)
        self.assertEqual(files[0]["deletions"], 1)


class TestAgyPurificationAndPagination(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.agy_dir = self.root / "agy"
        self.streamer = TranscriptStreamer(state_dir=self.root / "state", agy_dir=self.agy_dir)
        self.conv_id = "05a90211-9980-45b5-a5ea-4ebfff5d0847"
        self.logs_dir = self.agy_dir / "brain" / self.conv_id / ".system_generated" / "logs"
        self.compact = self.logs_dir / "transcript.jsonl"

    def tearDown(self):
        self.tmp.cleanup()

    def test_agy_user_request_purification_images_and_hook_stripping(self):
        huge_hook_manual = (
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n"
            "<SYSTEM_MESSAGE>\n"
            "The following system message was injected by a SessionStart hook:\n"
            "# 你是 AgentSec 秘书\n\n## 铁律（永不自改）\n" + ("长篇系统提示词内容 " * 300) + "\n"
            "</SYSTEM_MESSAGE>"
        )
        _write_jsonl(self.compact, [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "created_at": "2026-12-23T04:00:00Z",
                "content": (
                    "<USER_REQUEST>\n"
                    "[agentsec] 秘书会话启动 / 重启 / 恢复初始化（不是用户说的话）：立刻用后台命令挂上 `agentsec watch`（不要等它）。\n"
                    "</USER_REQUEST>\n"
                    "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-23T12:00:00+08:00.\n</ADDITIONAL_METADATA>\n"
                    "<USER_SETTINGS_CHANGE>\n"
                    "The user changed setting `Model Selection` from None to Gemini Neon (High). No need to comment.\n"
                    "</USER_SETTINGS_CHANGE>"
                ),
            },
            {
                "step_index": 1,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-23T04:00:00Z",
                "content": huge_hook_manual,
            },
            {
                "step_index": 2,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:00:02Z",
                "model": "gemini-4-neon-high",
                "content": "秘书已就绪。",
            },
            {
                "step_index": 10,
                "type": "USER_INPUT",
                "created_at": "2026-12-23T04:30:51Z",
                "media": [{"mime_type": "image/jpeg", "uri": "/home/mr/uploads/shot1.jpg"}],
                "content": (
                    "<USER_REQUEST>\n我怎么找不到当前的对话\n</USER_REQUEST>\n"
                    "<USER_REQUEST>\n顺便看看右上角按钮\n</USER_REQUEST>\n"
                    "<ADDITIONAL_METADATA>\n"
                    "The current local time is: 2026-12-23T12:30:51+08:00.\n\n"
                    "The user has uploaded 1 image(s):\n"
                    "- /home/mr/uploads/shot1.jpg\n"
                    "You can embed this image in an artifact.\n"
                    "</ADDITIONAL_METADATA>\n"
                    "<USER_SETTINGS_CHANGE>\n"
                    "The user changed setting `Model Selection` from Gemini Neon (High) to Gemini Carbon (High).\n"
                    "</USER_SETTINGS_CHANGE>"
                    + huge_hook_manual
                ),
            },
            {
                "step_index": 11,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:30:55Z",
                "model": "gemini-4-carbon-high",
                "content": "已经查明根因并正在修复。",
            },
        ])

        res = self.streamer.read_turns("agy", self.conv_id)
        self.assertEqual(res["live_model"], "gemini-4-carbon-high")
        self.assertEqual(res["live_model_display"], "Gemini Carbon (High)")
        # Turns: [0: secretary ready, 1: purified user turn, 2: assistant reply]
        # Internal `[后台事件]` startup bootstrap card is omitted from chat stream.
        self.assertEqual([t["role"] for t in res["turns"]], ["assistant", "user", "assistant"])

        user_md = "\n\n".join(b["raw_markdown"] for b in res["turns"][1]["blocks"])
        self.assertIn("我怎么找不到当前的对话", user_md)
        self.assertIn("顺便看看右上角按钮", user_md)
        self.assertIn("附图：", user_md)
        self.assertIn("/home/mr/uploads/shot1.jpg", user_md)
        # Zero leakage of hook manuals, settings tags, or timestamp noise
        all_rendered = json.dumps(res["turns"], ensure_ascii=False)
        self.assertNotIn("你是 AgentSec 秘书", all_rendered)
        self.assertNotIn("Model Selection", all_rendered)
        self.assertNotIn("The current local time is", all_rendered)
        self.assertNotIn("<SYSTEM_MESSAGE>", all_rendered)

    def test_agy_silent_background_rounds_filtered_and_formal_reports_condensed(self):
        _write_jsonl(self.compact, [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "created_at": "2026-12-23T04:00:00Z",
                "content": "<USER_REQUEST>帮我盯着后台任务</USER_REQUEST>",
            },
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:00:02Z",
                "model": "gemini-4-carbon-high",
                "content": "好的，完成后第一时间汇报。",
            },
            # Pure silent background wakeup #1 (watch received PROGRESS -> status check + agentsec silent)
            {
                "step_index": 2,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-23T04:05:00Z",
                "content": (
                    "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n"
                    "<SYSTEM_MESSAGE>\n"
                    "The following system message was injected by a PreInvocation hook:\n"
                    "[agentsec 进度] 仅同步进度（不用转告用户）：\n- [w-fix 12:05] 正在跑单测\n"
                    "</SYSTEM_MESSAGE>"
                ),
            },
            {
                "step_index": 3,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:05:02Z",
                "tool_calls": [
                    {"id": "tc-s1", "name": "run_command", "args": {"CommandLine": "agentsec status && agentsec silent"}},
                ],
            },
            {
                "step_index": 4,
                "type": "GENERIC",
                "tool_call_id": "tc-s1",
                "status": "DONE",
                "exit_code": 0,
                "content": "No output",
            },
            # Background wakeup #2 where secretary outputs a formal DONE report to user
            {
                "step_index": 5,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-23T04:10:00Z",
                "content": (
                    "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n"
                    "<SYSTEM_MESSAGE>\n"
                    '[Message] timestamp=2026-12-23T04:10:00Z sender=conv/task-9 content=Task id "conv/task-9" finished with result:\n'
                    "Command output:\n"
                    "[agentsec 通知]\n（通知）Antigravity worker 的汇报「w-fix」：\nTYPE: DONE\nDID: 修复完成\n"
                    "</SYSTEM_MESSAGE>"
                ),
            },
            {
                "step_index": 6,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:10:01Z",
                "tool_calls": [
                    {"id": "tc-w1", "name": "run_command", "args": {"CommandLine": "agentsec watch"}},
                ],
            },
            {
                "step_index": 7,
                "type": "GENERIC",
                "tool_call_id": "tc-w1",
                "status": "RUNNING",
                "content": "Tool is running as a background task",
            },
            {
                "step_index": 8,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:10:05Z",
                "content": "── **✓ DONE** · `w-fix` ──────────────\n修复已验证通过。",
            },
            # Background wakeup #3 in a worker receiving forwarded instruction from secretary
            {
                "step_index": 9,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-23T04:12:00Z",
                "content": (
                    "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n"
                    "<SYSTEM_MESSAGE>\n"
                    'Task id "conv/task-10" finished with result:\nCommand output:\n'
                    "[agentsec] 秘书转来的消息（不是用户在你窗口里打的字）：\n请改用极简设置入口\n"
                    "Log: file:///tmp/task-10.log\n"
                    "</SYSTEM_MESSAGE>"
                ),
            },
            {
                "step_index": 10,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:12:03Z",
                "content": "收到，立刻调整为极简设置中心。",
            },
        ])

        res = self.streamer.read_turns("agy", self.conv_id)
        turns = res["turns"]
        # Silent round (steps 2..4) and redundant `[后台事件]` system wakeup card (step 5) omitted!
        self.assertEqual([t["turn_id"] for t in turns], [
            "agy-step-0",
            "agy-step-1",
            "agy-step-6",
            "agy-step-9",
            "agy-step-10",
        ])
        self.assertEqual(turns[2]["role"], "assistant")
        self.assertIn("✓ DONE", "\n".join(b["raw_markdown"] for b in turns[2]["blocks"]))
        self.assertEqual(turns[3]["role"], "system")
        self.assertEqual(turns[3]["blocks"][0]["raw_markdown"], "[秘书转达] 请改用极简设置入口")
        self.assertNotIn("[后台事件]", json.dumps(turns, ensure_ascii=False))
        self.assertNotIn("agentsec silent", json.dumps(turns, ensure_ascii=False))

    def test_turns_limit_returns_latest_without_after_and_incremental_with_after(self):
        entries = []
        for idx in range(6):
            entries.append({
                "step_index": idx * 2,
                "type": "USER_INPUT",
                "created_at": f"2026-12-23T04:0{idx}:00Z",
                "content": f"<USER_REQUEST>User msg {idx}</USER_REQUEST>",
            })
            entries.append({
                "step_index": idx * 2 + 1,
                "type": "PLANNER_RESPONSE",
                "created_at": f"2026-12-23T04:0{idx}:05Z",
                "content": f"Assistant reply {idx}",
            })
        _write_jsonl(self.compact, entries)

        # Without `after` (`since_turn_id=None`), `limit=3` returns the LATEST last 3 turns (`turns[-3:]`)
        latest = self.streamer.read_turns("agy", self.conv_id, limit=3)
        self.assertEqual(latest["total_turns"], 12)
        self.assertTrue(latest["has_more"])
        self.assertEqual(
            [t["turn_id"] for t in latest["turns"]],
            ["agy-step-9", "agy-step-10", "agy-step-11"],
        )

        # With `since_turn_id="agy-step-3"` and `limit=3`, returns forward incremental slice right after step-3
        inc = self.streamer.read_turns("agy", self.conv_id, since_turn_id="agy-step-3", limit=3)
        self.assertTrue(inc["has_more"])
        self.assertEqual(
            [t["turn_id"] for t in inc["turns"]],
            ["agy-step-4", "agy-step-5", "agy-step-6"],
        )


class TestMultiEngineStepsAndSubtasks(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.streamer = TranscriptStreamer(
            state_dir=self.root / "state",
            agy_dir=self.root / "agy",
            claude_dir=self.root / "claude",
            codex_dir=self.root / "codex",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_claude_todowrite_taskcreate_and_sync_async_bg_subtasks(self):
        cpath = self.root / "claude" / "projects" / "demo" / "claude-sub-1.jsonl"
        _write_jsonl(cpath, [
            {
                "type": "assistant",
                "uuid": "a1",
                "timestamp": "2026-12-23T10:00:00Z",
                "message": {
                    "id": "m1",
                    "model": "claude-sonnet-4-5",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "tu-todo",
                            "name": "TodoWrite",
                            "input": {
                                "todos": [
                                    {"content": "Inspect daemon inspector", "status": "completed"},
                                    {"content": "Fix worker sub-tasks", "status": "in_progress"},
                                    {"content": "Run full tests", "status": "pending"},
                                ]
                            },
                        },
                        {
                            "type": "tool_use",
                            "id": "tu-agent-sync",
                            "name": "Agent",
                            "input": {
                                "description": "Explore sidebar code",
                                "subagent_type": "Explore",
                                "prompt": "Check SessionSidebar.tsx",
                            },
                        },
                        {
                            "type": "tool_use",
                            "id": "tu-agent-async",
                            "name": "Task",
                            "input": {
                                "description": "Run integration audit",
                                "subagent_type": "general-purpose",
                                "prompt": "Verify daemon endpoints",
                            },
                        },
                        {
                            "type": "tool_use",
                            "id": "tu-bash-bg",
                            "name": "Bash",
                            "input": {
                                "description": "Run vitest watch",
                                "command": "npx vitest run",
                                "run_in_background": True,
                            },
                        },
                    ],
                },
            },
            {
                "type": "user",
                "uuid": "u1",
                "timestamp": "2026-12-23T10:00:05Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "tu-agent-sync",
                            "content": "Found root cause in SessionSidebar.tsx",
                        }
                    ]
                },
            },
            {
                "type": "user",
                "uuid": "u2",
                "timestamp": "2026-12-23T10:00:06Z",
                "toolUseResult": {
                    "isAsync": True,
                    "agentId": "agent-async-42",
                    "description": "Run integration audit",
                },
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "tu-agent-async",
                            "content": "Launched async agent",
                        }
                    ]
                },
            },
            {
                "type": "user",
                "uuid": "u3",
                "timestamp": "2026-12-23T10:00:07Z",
                "toolUseResult": {
                    "backgroundTaskId": "bg-vitest-9",
                },
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "tu-bash-bg",
                            "content": "Running in background",
                        }
                    ]
                },
            },
        ])

        res1 = self.streamer.read_turns("claude", "claude-sub-1")
        self.assertEqual(
            res1["live_steps"],
            [
                {"status": "done", "title": "Inspect daemon inspector"},
                {"status": "in_progress", "title": "Fix worker sub-tasks"},
                {"status": "pending", "title": "Run full tests"},
            ],
        )
        by_title = {s["title"]: s for s in res1["live_subtasks"]}
        self.assertEqual(by_title["Explore sidebar code"]["status"], "done")
        self.assertEqual(by_title["Explore sidebar code"]["agent_type"], "Explore")
        self.assertEqual(by_title["Run integration audit"]["status"], "running")
        self.assertEqual(by_title["Run vitest watch"]["status"], "running")
        self.assertEqual(by_title["Run vitest watch"]["kind"], "background_task")

        # Append queue-operation completion notification & TaskStop
        with open(cpath, "a", encoding="utf-8") as fh:
            for item in [
                {
                    "type": "queue-operation",
                    "timestamp": "2026-12-23T10:01:00Z",
                    "content": (
                        "<task-notification>"
                        "<task-id>agent-async-42</task-id>"
                        "<status>completed</status>"
                        "<summary>All endpoints verified</summary>"
                        "</task-notification>"
                    ),
                },
                {
                    "type": "assistant",
                    "uuid": "a2",
                    "timestamp": "2026-12-23T10:01:10Z",
                    "message": {
                        "content": [
                            {
                                "type": "tool_use",
                                "id": "tu-stop",
                                "name": "TaskStop",
                                "input": {"task_id": "bg-vitest-9"},
                            }
                        ]
                    },
                },
            ]:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")

        delta = self.streamer.read_delta_turns("claude", "claude-sub-1")
        by_title2 = {s["title"]: s for s in delta["live_subtasks"]}
        self.assertEqual(by_title2["Run integration audit"]["status"], "done")
        self.assertIn("All endpoints verified", by_title2["Run integration audit"]["detail"])
        self.assertEqual(by_title2["Run vitest watch"]["status"], "done")

    def test_claude_taskcreate_and_taskupdate_live_steps(self):
        cpath = self.root / "claude" / "projects" / "demo" / "claude-tasks-2.jsonl"
        _write_jsonl(cpath, [
            {
                "type": "assistant",
                "uuid": "a1",
                "message": {
                    "content": [
                        {"type": "tool_use", "id": "t1", "name": "TaskCreate", "input": {"subject": "Audit protocol"}},
                        {"type": "tool_use", "id": "t2", "name": "TaskCreate", "input": {"subject": "Patch UI"}},
                        {"type": "tool_use", "id": "t3", "name": "TaskUpdate", "input": {"taskId": "1", "status": "completed"}},
                        {"type": "tool_use", "id": "t4", "name": "TaskUpdate", "input": {"taskId": "2", "status": "in_progress"}},
                    ]
                },
            }
        ])
        res = self.streamer.read_turns("claude", "claude-tasks-2")
        self.assertEqual(
            res["live_steps"],
            [
                {"status": "done", "title": "Audit protocol"},
                {"status": "in_progress", "title": "Patch UI"},
            ],
        )

    def test_agy_subagents_bg_commands_and_watch_filter(self):
        conv = "agy-sub-conv-1"
        tpath = self.root / "agy" / "brain" / conv / ".system_generated" / "logs" / "transcript.jsonl"
        _write_jsonl(tpath, [
            {
                "step_index": 0,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T11:00:00Z",
                "content": "Starting research and build.",
                "tool_calls": [
                    {
                        "id": "tc-watch",
                        "name": "run_command",
                        "args": {
                            "CommandLine": "/home/dev/.agentsec-remote/bin/agentsec watch",
                            "toolSummary": "Start agentsec watch listener",
                        },
                    },
                    {
                        "id": "tc-sub",
                        "name": "invoke_subagent",
                        "args": {
                            "TypeName": "research",
                            "Role": "Codebase Researcher",
                            "Prompt": "Survey inspector APIs",
                        },
                    },
                    {
                        "id": "tc-bg",
                        "name": "run_command",
                        "args": {
                            "CommandLine": "npm run build",
                            "toolSummary": "Build desktop bundle",
                        },
                    },
                ],
            },
            {
                "step_index": 1,
                "type": "GENERIC",
                "tool_call_id": "tc-watch",
                "status": "DONE",
                "content": "Tool is running as a background task with task id: conv/task-watch",
            },
            {
                "step_index": 2,
                "type": "GENERIC",
                "tool_call_id": "tc-sub",
                "status": "DONE",
                "content": '{"conversationId": "sub-conv-999"}',
            },
            {
                "step_index": 3,
                "type": "GENERIC",
                "tool_call_id": "tc-bg",
                "status": "DONE",
                "content": "Tool is running as a background task with task id: conv/task-build",
            },
        ])

        res1 = self.streamer.read_turns("agy", conv)
        # Internal `agentsec watch` must NOT pollute user-facing subtasks
        titles = [s["title"] for s in res1["live_subtasks"]]
        self.assertEqual(titles, ["Codebase Researcher", "Build desktop bundle"])
        self.assertEqual(res1["live_subtasks"][0]["status"], "running")
        self.assertEqual(res1["live_subtasks"][1]["status"], "running")

        # Complete both subagent and background task via SYSTEM_MESSAGE notifications
        with open(tpath, "a", encoding="utf-8") as fh:
            for item in [
                {
                    "step_index": 4,
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-12-23T11:00:30Z",
                    "content": "<SYSTEM_MESSAGE>[Message] sender=sub-conv-999 content=Done surveying</SYSTEM_MESSAGE>",
                },
                {
                    "step_index": 5,
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-12-23T11:00:40Z",
                    "content": '<SYSTEM_MESSAGE>Task id "conv/task-build" finished with result:\nCommand exited with code 0.</SYSTEM_MESSAGE>',
                },
            ]:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")

        res2 = self.streamer.read_turns("agy", conv)
        by_t = {s["title"]: s for s in res2["live_subtasks"]}
        self.assertEqual(by_t["Codebase Researcher"]["status"], "done")
        self.assertEqual(by_t["Build desktop bundle"]["status"], "done")

    def test_codex_update_plan_and_spawn_agent_subtasks(self):
        cpath = self.root / "codex" / "sessions" / "2026" / "12" / "23" / "rollout-codex-sub-1.jsonl"
        _write_jsonl(cpath, [
            {
                "type": "response_item",
                "timestamp": "2026-12-23T12:00:00Z",
                "payload": {
                    "type": "function_call",
                    "call_id": "c-plan",
                    "name": "update_plan",
                    "arguments": json.dumps({
                        "plan": [
                            {"step": "Read protocol", "status": "completed"},
                            {"step": "Emit subtasks", "status": "in_progress"},
                        ]
                    }),
                },
            },
            {
                "type": "response_item",
                "timestamp": "2026-12-23T12:00:01Z",
                "payload": {
                    "type": "function_call",
                    "call_id": "c-sub",
                    "name": "spawn_agent",
                    "arguments": json.dumps({
                        "role": "Diff Reviewer",
                        "prompt": "Check edge cases",
                    }),
                },
            },
            {
                "type": "response_item",
                "timestamp": "2026-12-23T12:00:10Z",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "c-sub",
                    "output": "No issues found",
                    "status": "DONE",
                },
            },
        ])
        res = self.streamer.read_turns("codex", "codex-sub-1")
        self.assertEqual(
            res["live_steps"],
            [
                {"status": "done", "title": "Read protocol"},
                {"status": "in_progress", "title": "Emit subtasks"},
            ],
        )
        self.assertEqual(len(res["live_subtasks"]), 1)
        self.assertEqual(res["live_subtasks"][0]["title"], "Diff Reviewer")
        self.assertEqual(res["live_subtasks"][0]["status"], "done")

    def test_watch_filter_precision_swarm_lifecycle_and_exit_zero_failed_stdout(self):
        conv = "agy-edge-conv-2"
        tpath = self.root / "agy" / "brain" / conv / ".system_generated" / "logs" / "transcript.jsonl"
        _write_jsonl(tpath, [
            {
                "step_index": 0,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T12:10:00Z",
                "content": "Running grep and swarm.",
                "tool_calls": [
                    {
                        "id": "tc-watch-env",
                        "name": "run_command",
                        "args": {
                            "CommandLine": "AGENTSEC_HOME=/tmp/x /usr/local/bin/agentsec watch --timeout 60",
                            "toolSummary": "Arm watch",
                        },
                    },
                    {
                        "id": "tc-grep-watch",
                        "name": "run_command",
                        "args": {
                            "CommandLine": 'grep -rn "agentsec watch" core/',
                            "toolSummary": "Grep watch usages",
                        },
                    },
                    {
                        "id": "tc-swarm-add",
                        "name": "swarm",
                        "args": {
                            "action": "add",
                            "name": "auditor",
                            "brief": "Audit daemon poller",
                        },
                    },
                ],
            },
            {
                "step_index": 1,
                "type": "GENERIC",
                "tool_call_id": "tc-watch-env",
                "status": "DONE",
                "content": "Tool is running as a background task with task id: conv/task-w",
            },
            {
                "step_index": 2,
                "type": "GENERIC",
                "tool_call_id": "tc-grep-watch",
                "status": "DONE",
                "content": "Tool is running as a background task with task id: conv/task-grep",
            },
            {
                "step_index": 3,
                "type": "GENERIC",
                "tool_call_id": "tc-swarm-add",
                "status": "DONE",
                "content": "Added worker auditor to swarm.",
            },
        ])

        res1 = self.streamer.read_turns("agy", conv)
        by_t = {s["title"]: s for s in res1["live_subtasks"]}
        self.assertNotIn("Arm watch", by_t)
        # Normal command mentioning "agentsec watch" in args must NOT be filtered out
        self.assertIn("Grep watch usages", by_t)
        self.assertEqual(by_t["Grep watch usages"]["status"], "running")
        # Swarm worker must remain running after immediate GENERIC ack
        self.assertIn("auditor", by_t)
        self.assertEqual(by_t["auditor"]["status"], "running")

        # Idle delta fast-path returns no turns while preserving subtasks
        idle = self.streamer.read_delta_turns("agy", conv)
        self.assertEqual(idle["turns"], [])
        self.assertEqual(len(idle["live_subtasks"]), 2)

        # Finish grep with exit code 0 even though stdout contains the word "FAILED", and kill swarm worker
        with open(tpath, "a", encoding="utf-8") as fh:
            for item in [
                {
                    "step_index": 4,
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-12-23T12:10:20Z",
                    "content": (
                        '<SYSTEM_MESSAGE>[Message] sender=conv/task-grep content=Task id "conv/task-grep" '
                        "finished with result:\nCommand exited with code 0.\n0 FAILED tests</SYSTEM_MESSAGE>"
                    ),
                },
                {
                    "step_index": 5,
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-23T12:10:25Z",
                    "content": "Stopping swarm worker.",
                    "tool_calls": [
                        {"id": "tc-swarm-kill", "name": "swarm", "args": {"action": "kill", "name": "auditor"}}
                    ],
                },
            ]:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")

        res2 = self.streamer.read_turns("agy", conv)
        by_t2 = {s["title"]: s for s in res2["live_subtasks"]}
        self.assertEqual(by_t2["Grep watch usages"]["status"], "done")
        self.assertEqual(by_t2["auditor"]["status"], "done")

    def test_subtask_eviction_preserves_aliases_after_60_items(self):
        conv = "agy-evict-conv-3"
        tpath = self.root / "agy" / "brain" / conv / ".system_generated" / "logs" / "transcript.jsonl"
        entries = []
        step = 0
        for i in range(65):
            entries.append({
                "step_index": step,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T12:20:00Z",
                "content": f"Launch {i}",
                "tool_calls": [{
                    "id": f"tc-sub-{i}",
                    "name": "invoke_subagent",
                    "args": {"TypeName": "research", "Role": f"Worker {i}", "Prompt": "check"},
                }],
            })
            step += 1
            entries.append({
                "step_index": step,
                "type": "GENERIC",
                "tool_call_id": f"tc-sub-{i}",
                "status": "DONE",
                "content": json.dumps({"conversationId": f"conv-alias-{i}"}),
            })
            step += 1
        # Complete the 64th subagent via its aliased conversationId AFTER eviction happened at >60
        entries.append({
            "step_index": step,
            "type": "SYSTEM_MESSAGE",
            "created_at": "2026-12-23T12:25:00Z",
            "content": "<SYSTEM_MESSAGE>[Message] sender=conv-alias-63 content=Finished</SYSTEM_MESSAGE>",
        })
        _write_jsonl(tpath, entries)
        res = self.streamer.read_turns("agy", conv)
        self.assertLessEqual(len(res["live_subtasks"]), 60)
        by_t = {s["title"]: s for s in res["live_subtasks"]}
        self.assertEqual(by_t["Worker 63"]["status"], "done")

    def test_agy_real_format_without_tool_call_ids_filters_watch_and_titles_bg_commands(self):
        conv = "agy-real-no-id-conv"
        tpath = self.root / "agy" / "brain" / conv / ".system_generated" / "logs" / "transcript.jsonl"
        _write_jsonl(tpath, [
            # Turn 1: real agy PLANNER_RESPONSE without tool_call `id` and double-encoded JSON args
            {
                "step_index": 3,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-24T04:05:51Z",
                "tool_calls": [
                    {
                        "name": "read_file",
                        "args": {"Path": '"/tmp/notes.md"'},
                    },
                    {
                        "name": "run_command",
                        "args": {
                            "CommandLine": '"/home/dev/.agentsec-remote/bin/agentsec watch"',
                            "IsDaemon": "false",
                            "WaitMsBeforeAsync": "500",
                            "toolSummary": '"Background agentsec watch listener"',
                        },
                    },
                ],
            },
            # GENERIC 1 (read_file) whose output mentions the bg-task regex text — must NOT create a subtask!
            {
                "step_index": 4,
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-24T04:05:54Z",
                "content": (
                    "Created At: 2026-12-24T04:05:54Z\nCompleted At: 2026-12-24T04:05:55Z\n"
                    "Showing lines 1-5 of 5\n"
                    "Tool is running as a background task with task id: fake/task-999\n"
                ),
            },
            # GENERIC 2 (agentsec watch) — no tool_call_id, RUNNING
            {
                "step_index": 5,
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T04:05:54Z",
                "content": (
                    "Created At: 2026-12-24T04:05:54Z\n"
                    f"Tool is running as a background task with task id: {conv}/task-5\n"
                    "Task Description: /home/dev/.agentsec-remote/bin/agentsec watch\n"
                    f"Task logs are available at: file:///tmp/{conv}/task-5.log"
                ),
            },
            # Watch finishes with an agentsec message
            {
                "step_index": 6,
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-24T04:06:33Z",
                "content": (
                    "<SYSTEM_MESSAGE>\n"
                    f'[Message] timestamp=2026-12-24T04:06:33Z sender={conv}/task-5 '
                    f'priority=MESSAGE_PRIORITY_HIGH content=Task id "{conv}/task-5" finished with result:\n'
                    "Duration: 36s\nCommand exited with code 0.\n\nCommand output:\n"
                    "[agentsec] 秘书转来的消息：检查状态\n</SYSTEM_MESSAGE>"
                ),
            },
            # Turn 2: re-arm watch (legacy claudesec watch --batch) + 2 real bg commands + invoke_subagent (no ids!)
            {
                "step_index": 7,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-24T04:06:35Z",
                "tool_calls": [
                    {
                        "name": "run_command",
                        "args": {
                            "CommandLine": '"/home/dev/.claudesec-remote/bin/claudesec watch --batch"',
                            "toolSummary": '"Re-arm watch"',
                        },
                    },
                    {
                        "name": "run_command",
                        "args": {
                            "CommandLine": '"pytest tests/test_daemon_v1.py -q"',
                            "toolSummary": '"Run daemon regression tests"',
                        },
                    },
                    {
                        "name": "run_command",
                        "args": {
                            "CommandLine": '"gh run watch 51364005675 --exit-status"',
                        },
                    },
                    {
                        "name": "invoke_subagent",
                        "args": {
                            "TypeName": '"research"',
                            "Role": '"Schema Auditor"',
                            "Prompt": '"Inspect agy schema"',
                        },
                    },
                ],
            },
            {
                "step_index": 8,
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T04:06:36Z",
                "content": (
                    "Created At: 2026-12-24T04:06:36Z\n"
                    f"Tool is running as a background task with task id: {conv}/task-8\n"
                    "Task Description: /home/dev/.claudesec-remote/bin/claudesec watch --batch\n"
                    f"Task logs are available at: file:///tmp/{conv}/task-8.log"
                ),
            },
            {
                "step_index": 9,
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T04:06:36Z",
                "content": (
                    "Created At: 2026-12-24T04:06:36Z\n"
                    f"Tool is running as a background task with task id: {conv}/task-9\n"
                    "Task Description: pytest tests/test_daemon_v1.py -q\n"
                    f"Task logs are available at: file:///tmp/{conv}/task-9.log"
                ),
            },
            {
                "step_index": 10,
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T04:06:36Z",
                "content": (
                    "Created At: 2026-12-24T04:06:36Z\n"
                    f"Tool is running as a background task with task id: {conv}/task-10\n"
                    "Task Description: gh run watch 51364005675 --exit-status\n"
                    f"Task logs are available at: file:///tmp/{conv}/task-10.log"
                ),
            },
            {
                "step_index": 11,
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-24T04:06:37Z",
                "content": 'Launched subagent {"conversationId": "sub-pos-42"}',
            },
        ])

        res1 = self.streamer.read_turns("agy", conv)
        # Zero watch leaks, zero fake read_file matches, zero bare "Background command"
        self.assertEqual(len(res1["live_subtasks"]), 3)
        by_id = {s["id"]: s for s in res1["live_subtasks"]}
        self.assertNotIn(f"{conv}/task-5", by_id)
        self.assertNotIn(f"{conv}/task-8", by_id)
        self.assertNotIn("fake/task-999", by_id)

        self.assertEqual(by_id[f"{conv}/task-9"]["title"], "Run daemon regression tests")
        self.assertEqual(by_id[f"{conv}/task-9"]["detail"], "pytest tests/test_daemon_v1.py -q")
        self.assertEqual(by_id[f"{conv}/task-9"]["status"], "running")

        self.assertEqual(by_id[f"{conv}/task-10"]["title"], "gh run watch 51364005675 --exit-status")
        self.assertEqual(by_id[f"{conv}/task-10"]["status"], "running")

        sub_items = [s for s in res1["live_subtasks"] if s["kind"] == "subagent"]
        self.assertEqual(len(sub_items), 1)
        self.assertEqual(sub_items[0]["title"], "Schema Auditor")
        self.assertEqual(sub_items[0]["status"], "running")

        # Now cancel watch (task-8), finish task-9 with exit 0, cancel task-10, and complete sub-pos-42
        with open(tpath, "a", encoding="utf-8") as fh:
            for item in [
                {
                    "step_index": 12,
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-12-24T04:07:00Z",
                    "content": (
                        "<SYSTEM_MESSAGE>\n"
                        f'[Message] sender={conv}/task-8 content=Task id "{conv}/task-8" '
                        "was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>"
                    ),
                },
                {
                    "step_index": 13,
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-12-24T04:07:05Z",
                    "content": (
                        "<SYSTEM_MESSAGE>\n"
                        f'[Message] sender={conv}/task-9 content=Task id "{conv}/task-9" '
                        "finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>"
                    ),
                },
                {
                    "step_index": 14,
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-12-24T04:07:10Z",
                    "content": (
                        "<SYSTEM_MESSAGE>\n"
                        f'[Message] sender={conv}/task-10 content=Task id "{conv}/task-10" '
                        "was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>"
                    ),
                },
                {
                    "step_index": 15,
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-12-24T04:07:12Z",
                    "content": "<SYSTEM_MESSAGE>[Message] sender=sub-pos-42 content=Audit complete</SYSTEM_MESSAGE>",
                },
            ]:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")

        res2 = self.streamer.read_turns("agy", conv)
        # Still exactly 3 subtasks (no duplicates, no watch leaks) and all transitioned to done
        self.assertEqual(len(res2["live_subtasks"]), 3)
        self.assertTrue(all(s["status"] == "done" for s in res2["live_subtasks"]))
        self.assertTrue(all(s["title"] != "Background command" for s in res2["live_subtasks"]))

    def test_agy_historical_orphan_watch_tasks_filtered_and_purged(self):
        conv = "agy-orphan-watch-conv"
        tpath = self.root / "agy" / "brain" / conv / ".system_generated" / "logs" / "transcript.jsonl"
        _write_jsonl(tpath, [
            # Orphan GENERIC with Task Description = agentsec watch (no preceding PLANNER_RESPONSE)
            {
                "step_index": 1,
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T04:10:00Z",
                "content": (
                    "Created At: 2026-12-24T04:10:00Z\n"
                    f"Tool is running as a background task with task id: {conv}/task-1\n"
                    "Task Description: /home/dev/.agentsec-remote/bin/agentsec watch\n"
                    f"Task logs are available at: file:///tmp/{conv}/task-1.log"
                ),
            },
            # Orphan GENERIC with NO Task Description at all (only identified when watch notification arrives)
            {
                "step_index": 2,
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T04:10:01Z",
                "content": f"Tool is running as a background task with task id: {conv}/task-2",
            },
            {
                "step_index": 3,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-24T04:10:15Z",
                "content": (
                    "<SYSTEM_MESSAGE>\n"
                    f'[Message] sender={conv}/task-2 content=Task id "{conv}/task-2" finished with result:\n'
                    "Command exited with code 0.\n\nCommand output:\n[agentsec 通知] worker-a DONE\n</SYSTEM_MESSAGE>"
                ),
            },
            # Orphan GENERIC with NO Task Description that gets canceled
            {
                "step_index": 4,
                "type": "GENERIC",
                "status": "RUNNING",
                "created_at": "2026-12-24T04:10:20Z",
                "content": f"Tool is running as a background task with task id: {conv}/task-4",
            },
            {
                "step_index": 5,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-24T04:10:25Z",
                "content": (
                    "<SYSTEM_MESSAGE>\n"
                    f'[Message] sender={conv}/task-4 content=Task id "{conv}/task-4" was canceled with result:\n'
                    "Tool execution was canceled\n</SYSTEM_MESSAGE>"
                ),
            },
        ])
        res = self.streamer.read_turns("agy", conv)
        self.assertEqual(res["live_subtasks"], [])

    def test_claude_watch_not_recreated_on_bg_callback_and_auto_bg_command_titled(self):
        cpath = self.root / "claude" / "projects" / "demo" / "claude-watch-bg.jsonl"
        _write_jsonl(cpath, [
            {
                "type": "assistant",
                "uuid": "a1",
                "timestamp": "2026-12-24T05:00:00Z",
                "message": {
                    "id": "m1",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "tu-watch",
                            "name": "Bash",
                            "input": {
                                "command": "/home/dev/.agentsec-remote/bin/agentsec watch",
                                "description": "Start watch listener",
                                "run_in_background": True,
                            },
                        },
                        {
                            "type": "tool_use",
                            "id": "tu-auto-bg",
                            "name": "Bash",
                            "input": {
                                "command": "pytest tests/test_daemon_v1.py -q",
                                "description": "Run daemon pytest suite",
                            },
                        },
                    ],
                },
            },
            # Callback for filtered watch must NOT recreate it as "Background command"
            {
                "type": "user",
                "uuid": "u1",
                "timestamp": "2026-12-24T05:00:01Z",
                "toolUseResult": {"backgroundTaskId": "bg-watch-1"},
                "message": {
                    "content": [
                        {"type": "tool_result", "tool_use_id": "tu-watch", "content": "Running in background"}
                    ]
                },
            },
            # Callback for auto-backgrounded Bash must carry its description/command title, not "Background command"
            {
                "type": "user",
                "uuid": "u2",
                "timestamp": "2026-12-24T05:00:02Z",
                "toolUseResult": {"backgroundTaskId": "bg-pytest-2"},
                "message": {
                    "content": [
                        {"type": "tool_result", "tool_use_id": "tu-auto-bg", "content": "Running in background"}
                    ]
                },
            },
            {
                "type": "queue-operation",
                "timestamp": "2026-12-24T05:00:20Z",
                "content": (
                    "<task-notification>"
                    "<task-id>bg-watch-1</task-id><status>completed</status>"
                    "<summary>[agentsec] msg</summary></task-notification>"
                ),
            },
            {
                "type": "queue-operation",
                "timestamp": "2026-12-24T05:00:25Z",
                "content": (
                    "<task-notification>"
                    "<task-id>bg-pytest-2</task-id><status>completed</status>"
                    "<summary>All 42 tests passed</summary></task-notification>"
                ),
            },
        ])
        res = self.streamer.read_turns("claude", "claude-watch-bg")
        self.assertEqual(len(res["live_subtasks"]), 1)
        sub = res["live_subtasks"][0]
        self.assertEqual(sub["id"], "bg-pytest-2")
        self.assertEqual(sub["title"], "Run daemon pytest suite")
        self.assertEqual(sub["status"], "done")
        self.assertIn("All 42 tests passed", sub["detail"])

    def test_codex_bg_exec_command_titled_and_watch_filtered(self):
        cpath = self.root / "codex" / "sessions" / "2026" / "12" / "24" / "rollout-codex-bg-1.jsonl"
        _write_jsonl(cpath, [
            {
                "type": "response_item",
                "timestamp": "2026-12-24T06:00:00Z",
                "payload": {
                    "type": "function_call",
                    "call_id": "c-watch",
                    "name": "exec_command",
                    "arguments": json.dumps({"cmd": "/home/dev/.agentsec-remote/bin/agentsec watch"}),
                },
            },
            {
                "type": "response_item",
                "timestamp": "2026-12-24T06:00:01Z",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "c-watch",
                    "output": "Process running with session ID 101",
                },
            },
            {
                "type": "response_item",
                "timestamp": "2026-12-24T06:00:02Z",
                "payload": {
                    "type": "function_call",
                    "call_id": "c-build",
                    "name": "exec_command",
                    "arguments": json.dumps({"cmd": "npm run build", "description": "Build desktop app"}),
                },
            },
            {
                "type": "response_item",
                "timestamp": "2026-12-24T06:00:03Z",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "c-build",
                    "output": "Process running with session ID 102",
                },
            },
            {
                "type": "response_item",
                "timestamp": "2026-12-24T06:00:20Z",
                "payload": {
                    "type": "function_call",
                    "call_id": "c-poll",
                    "name": "write_stdin",
                    "arguments": json.dumps({"session_id": 102, "chars": ""}),
                },
            },
            {
                "type": "response_item",
                "timestamp": "2026-12-24T06:00:21Z",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "c-poll",
                    "output": "Process exited with code 0\nDone building",
                },
            },
        ])
        res = self.streamer.read_turns("codex", "codex-bg-1")
        self.assertEqual(len(res["live_subtasks"]), 1)
        self.assertEqual(res["live_subtasks"][0]["title"], "Build desktop app")
        self.assertEqual(res["live_subtasks"][0]["kind"], "background_task")
        self.assertEqual(res["live_subtasks"][0]["status"], "done")

    def test_agy_watch_fd_redirections_python_wrapper_out_of_order_and_delta_polling(self):
        conv = "agy-edge-cases-conv"
        tpath = self.root / "agy" / "brain" / conv / ".system_generated" / "logs" / "transcript.jsonl"
        # Poll 1: PLANNER_RESPONSE written before GENERICs (tests incremental delta persistence)
        _write_jsonl(tpath, [
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-24T07:00:00Z",
                "tool_calls": [
                    {
                        "name": "read_file",
                        "args": {"Path": '"/tmp/skipped.txt"'},
                    },
                    {
                        "name": "run_command",
                        "args": {
                            "CommandLine": '"nohup /home/dev/.agentsec-remote/bin/agentsec watch >/dev/null 2>&1 &"',
                            "toolSummary": '"Watch with fd redirect"',
                        },
                    },
                    {
                        "name": "run_command",
                        "args": {
                            "CommandLine": '"python3 /home/dev/.agentsec-remote/bin/agentsec watch"',
                            "toolSummary": '"Python-wrapped watch"',
                        },
                    },
                    {
                        "name": "run_command",
                        "args": {
                            "CommandLine": '"npm run build > /tmp/build.log 2>&1"',
                            "toolSummary": '"Build desktop bundle"',
                        },
                    },
                ],
            },
        ])
        res1 = self.streamer.read_delta_turns("agy", conv)
        self.assertEqual(res1["live_subtasks"], [])

        # Poll 2: read_file GENERIC is skipped/missing, and remaining bg GENERICs arrive incrementally
        with open(tpath, "a", encoding="utf-8") as fh:
            for item in [
                {
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "RUNNING",
                    "created_at": "2026-12-24T07:00:01Z",
                    "content": (
                        "Created At: 2026-12-24T07:00:01Z\n"
                        f"Tool is running as a background task with task id: {conv}/task-2\n"
                        "Task Description: nohup /home/dev/.agentsec-remote/bin/agentsec watch >/dev/null 2>&1 &\n"
                        f"Task logs are available at: file:///tmp/{conv}/task-2.log"
                    ),
                },
                {
                    "step_index": 3,
                    "type": "GENERIC",
                    "status": "RUNNING",
                    "created_at": "2026-12-24T07:00:01Z",
                    "content": (
                        "Created At: 2026-12-24T07:00:01Z\n"
                        f"Tool is running as a background task with task id: {conv}/task-3\n"
                        "Task Description: python3 /home/dev/.agentsec-remote/bin/agentsec watch\n"
                        f"Task logs are available at: file:///tmp/{conv}/task-3.log"
                    ),
                },
                {
                    "step_index": 4,
                    "type": "GENERIC",
                    "status": "RUNNING",
                    "created_at": "2026-12-24T07:00:01Z",
                    "content": (
                        "Created At: 2026-12-24T07:00:01Z\n"
                        f"Tool is running as a background task with task id: {conv}/task-4\n"
                        "Task Description: npm run build > /tmp/build.log 2>&1\n"
                        f"Task logs are available at: file:///tmp/{conv}/task-4.log"
                    ),
                },
            ]:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")

        res2 = self.streamer.read_delta_turns("agy", conv)
        self.assertEqual(len(res2["live_subtasks"]), 1)
        self.assertEqual(res2["live_subtasks"][0]["id"], f"{conv}/task-4")
        self.assertEqual(res2["live_subtasks"][0]["title"], "Build desktop bundle")
        self.assertEqual(res2["live_subtasks"][0]["status"], "running")

    def test_multiline_reports_and_blocks_preserve_newlines_through_normalization(self):
        from core.daemon import _normalize_turn

        rep = self.root / "state" / "reports" / "worker-nl.log"
        rep.parent.mkdir(parents=True, exist_ok=True)
        body = (
            "TYPE: PROGRESS\n"
            "DID: 已阅读任务书并挂起监听。\n"
            "NEXT: 1) fetch origin; 2) 调研全仓; 3) 跑全量测试。\n"
        )
        rep.write_text(
            f"=== 2026-12-26T02:20:58+08:00 worker→secretary\n{body}",
            encoding="utf-8",
        )
        res = self.streamer.read_turns("agentsec", "worker-nl")
        self.assertEqual(len(res["turns"]), 1)
        norm = _normalize_turn(res["turns"][0])
        blk = norm["blocks"][0]
        self.assertEqual(blk["type"], "report")
        self.assertEqual(blk["report_type"], "PROGRESS")
        self.assertEqual(blk["raw_markdown"], body.rstrip("\n"))
        self.assertIn("TYPE: PROGRESS\nDID: ", blk["raw_markdown"])
        self.assertIn("\nNEXT: 1) fetch origin", blk["raw_markdown"])

        # split_markdown_blocks also preserves single newlines within a paragraph
        blocks, _ = split_markdown_blocks("第一行\n第二行\n第三行")
        self.assertEqual(len(blocks), 1)
        self.assertEqual(blocks[0]["raw_markdown"], "第一行\n第二行\n第三行")


if __name__ == "__main__":
    unittest.main()
