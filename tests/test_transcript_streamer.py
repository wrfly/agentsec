"""Unit tests for core.transcript_streamer (TranscriptStreamer & SessionInspector)."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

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


if __name__ == "__main__":
    unittest.main()
