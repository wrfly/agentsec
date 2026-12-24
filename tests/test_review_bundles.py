"""Unit tests for core.review_bundles (ReviewBundleService & BatchReviewBundle v1)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.review_bundles import ReviewBundleService, SCHEMA_VERSION


def _sample_item(
    *,
    source_type: str = "turn",
    source_id: str = "worker-a",
    turn_id: str | None = "agy-step-10",
    block_index: int | None = 2,
    section_heading: str | None = "API Design",
    file_path: str | None = None,
    file_sha256: str | None = None,
    line_start: int | None = None,
    line_end: int | None = None,
    exact: str = "Use polling every 5s",
    comment: str = "改为事件驱动推送，不要轮询",
    attachment_ids: list[str] | None = None,
) -> dict:
    return {
        "comment": comment,
        "attachment_ids": attachment_ids or [],
        "anchor": {
            "source_type": source_type,
            "source_id": source_id,
            "turn_id": turn_id,
            "block_index": block_index,
            "section_heading": section_heading,
            "file_path": file_path,
            "file_sha256": file_sha256,
            "line_start": line_start,
            "line_end": line_end,
            "quote": {"exact": exact, "prefix": "before ", "suffix": " after"},
        },
    }


class TestReviewBundleService(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name) / "state"
        self.svc = ReviewBundleService(self.state_dir)

    def tearDown(self):
        self.tmp.cleanup()

    def test_draft_persistence_permissions_and_reload(self):
        # Empty draft before first save
        empty = self.svc.get_draft("worker-alpha")
        self.assertEqual(empty["schema_version"], SCHEMA_VERSION)
        self.assertEqual(empty["items"], [])
        self.assertEqual(empty["summary_note"], "")

        items = [
            _sample_item(exact="quote 1", comment="fix 1"),
            _sample_item(
                source_type="report_file",
                turn_id=None,
                block_index=None,
                file_path="/repo/report.md",
                file_sha256="abcdef1234567890",
                line_start=12,
                line_end=18,
                exact="quote 2",
                comment="fix 2",
            ),
        ]
        saved = self.svc.save_draft("worker-alpha", "整体偏保守，请激进优化", items)
        self.assertEqual(len(saved["items"]), 2)
        self.assertIsNotNone(saved["updated_at"])

        draft_file = self.state_dir / "drafts" / "worker-alpha.json"
        self.assertTrue(draft_file.is_file())
        self.assertEqual(stat.S_IMODE(draft_file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(draft_file.parent.stat().st_mode), 0o700)

        # Simulate desktop restart: fresh service instance loads identical draft
        svc2 = ReviewBundleService(self.state_dir)
        reloaded = svc2.get_draft("worker-alpha")
        self.assertEqual(reloaded["summary_note"], "整体偏保守，请激进优化")
        self.assertEqual(len(reloaded["items"]), 2)
        self.assertEqual(reloaded["items"][1]["anchor"]["line_start"], 12)
        self.assertEqual(reloaded["items"][1]["anchor"]["line_end"], 18)

        # Clear draft
        self.assertTrue(svc2.clear_draft("worker-alpha"))
        self.assertFalse(svc2.clear_draft("worker-alpha"))
        self.assertEqual(svc2.get_draft("worker-alpha")["items"], [])

    def test_target_name_and_anchor_validation(self):
        with self.assertRaises(ValueError):
            self.svc.get_draft("../escape")
        with self.assertRaises(ValueError):
            self.svc.save_draft("-flag", "", [])
        with self.assertRaises(ValueError):
            self.svc.save_draft("ok", "", [_sample_item(source_type="unknown")])
        with self.assertRaises(ValueError):
            self.svc.save_draft("ok", "", [_sample_item(line_start=20, line_end=10)])

    def test_submit_direct_route_archives_formats_delivers_and_clears_draft(self):
        item1 = _sample_item(
            source_type="turn",
            turn_id="agy-step-5",
            block_index=1,
            section_heading="Cache Strategy",
            exact="TTL = 3600",
            comment="TTL 太长，改成 300s",
            attachment_ids=["att-20261222-111122223333"],
        )
        item2 = _sample_item(
            source_type="git_diff",
            turn_id=None,
            block_index=None,
            section_heading=None,
            file_path="/repo/core/daemon.py",
            file_sha256="1234567890abcdef",
            line_start=45,
            line_end=50,
            exact="os.system(cmd)",
            comment="禁止 os.system，必须用 subprocess.run 列表参数",
        )
        self.svc.save_draft("worker-b", "修完后补两个单测", [item1, item2])

        delivered: list[tuple[str, str]] = []

        def fake_deliver(target: str, text: str) -> str:
            delivered.append((target, text))
            return "ok"

        res = self.svc.submit_review(
            "worker-b",
            "direct",
            [item1, item2],
            summary_note="修完后补两个单测",
            attachments_map={
                "att-20261222-111122223333": {"remote_path": "/remote/.agentsec/attachments/2026-12/att-shot.png"}
            },
            deliver_fn=fake_deliver,
        )

        self.assertEqual(res["effective_target"], "worker-b")
        self.assertEqual(res["route_mode"], "direct")
        self.assertFalse(res["spilled"])
        self.assertIsNone(res["markdown_path"])
        self.assertTrue(res["delivered"])
        self.assertTrue(res["draft_cleared"])
        self.assertEqual(len(delivered), 1)
        self.assertEqual(delivered[0][0], "worker-b")

        body = delivered[0][1]
        self.assertIn("### #1", body)
        self.assertIn("### #2", body)
        self.assertIn("> TTL = 3600\n\n**批注/指令**：TTL 太长，改成 300s", body)
        self.assertIn("**批注/指令**：TTL 太长，改成 300s\n\n**附图/附件**：", body)
        self.assertIn("> os.system(cmd)\n\n**批注/指令**：禁止 os.system，必须用 subprocess.run 列表参数", body)
        self.assertIn("/remote/.agentsec/attachments/2026-12/att-shot.png", body)
        self.assertIn("/repo/core/daemon.py` L45-L50", body)
        self.assertIn("修完后补两个单测", body)

        # Verify JSON archive exists with 0600 permissions
        archive = Path(res["archive_json_path"])
        self.assertTrue(archive.is_file())
        self.assertEqual(stat.S_IMODE(archive.stat().st_mode), 0o600)
        archived_data = json.loads(archive.read_text(encoding="utf-8"))
        self.assertEqual(archived_data["schema_version"], "v1")
        self.assertEqual(archived_data["item_count"] if "item_count" in archived_data else len(archived_data["items"]), 2)
        # Draft cleared
        self.assertEqual(self.svc.get_draft("worker-b")["items"], [])

    def test_submit_via_secretary_includes_origin_and_involved_files(self):
        items = [
            _sample_item(
                source_type="report_file",
                file_path="/repo/docs/audit.md",
                line_start=10,
                line_end=15,
                exact="Risk level: low",
                comment="这个风险应该是 High，请另派安全 worker 复核",
            ),
            _sample_item(
                source_type="git_diff",
                file_path="/repo/core/auth.py",
                line_start=88,
                line_end=92,
                exact="if token == expected:",
                comment="应使用 hmac.compare_digest",
            ),
            _sample_item(
                source_type="report_file",
                file_path="/repo/docs/audit.md",
                line_start=30,
                line_end=30,
                exact="Done",
                comment="补充回归步骤",
            ),
        ]
        self.svc.save_draft("worker-audit", "需要秘书统一排期", items)

        delivered: list[tuple[str, str]] = []
        res = self.svc.submit_review(
            "worker-audit",
            "via_secretary",
            items,
            summary_note="需要秘书统一排期",
            origin_session="worker-audit",
            deliver_fn=lambda tgt, txt: delivered.append((tgt, txt)),
        )

        self.assertEqual(res["effective_target"], "secretary")
        self.assertEqual(res["origin_session"], "worker-audit")
        self.assertEqual(res["involved_files"], ["/repo/docs/audit.md", "/repo/core/auth.py"])
        self.assertEqual(delivered[0][0], "secretary")
        text = delivered[0][1]
        self.assertIn("转交秘书统筹", text)
        self.assertIn("`worker-audit`", text)
        self.assertIn("`/repo/docs/audit.md`", text)
        self.assertIn("`/repo/core/auth.py`", text)
        self.assertTrue(res["draft_cleared"])

    def test_submit_spills_over_32kib_to_markdown_file_with_compact_pointer(self):
        # Create 6 large items totalling > 32 KiB
        big_quote = "Line of detailed output for review testing. " * 160  # ~7 KiB each
        items = [
            _sample_item(
                turn_id=f"turn-{i}",
                block_index=i,
                section_heading=f"Section {i}",
                file_path=f"/repo/file_{i}.py",
                line_start=1,
                line_end=50,
                exact=big_quote,
                comment=f"Comment number {i}: refine error handling",
            )
            for i in range(1, 7)
        ]

        delivered: list[tuple[str, str]] = []
        res = self.svc.submit_review(
            "worker-huge",
            "direct",
            items,
            summary_note="Overall big review",
            deliver_fn=lambda tgt, txt: delivered.append((tgt, txt)),
        )

        self.assertTrue(res["spilled"])
        self.assertGreater(res["full_bytes"], 32 * 1024)
        self.assertLess(res["delivered_bytes"], 8 * 1024)
        self.assertIsNotNone(res["markdown_path"])

        md_path = Path(res["markdown_path"])
        self.assertTrue(md_path.is_file())
        self.assertEqual(stat.S_IMODE(md_path.stat().st_mode), 0o600)
        full_disk = md_path.read_text(encoding="utf-8")
        self.assertIn("### #6", full_disk)
        self.assertEqual(full_disk, res["full_markdown"])

        # Compact pointer sent to agent includes first 3 items + full path pointer
        compact = delivered[0][1]
        self.assertIn(str(md_path), compact)
        self.assertIn("#1 ", compact)
        self.assertIn("#2 ", compact)
        self.assertIn("#3 ", compact)
        self.assertIn("其余 3 条批注", compact)
        self.assertNotIn("### #4", compact)

    def test_failed_delivery_preserves_draft(self):
        items = [_sample_item(comment="keep me on failure")]
        self.svc.save_draft("worker-c", "note", items)

        def failing_deliver(_t: str, _txt: str) -> None:
            raise RuntimeError("tmux unreachable")

        with self.assertRaises(RuntimeError):
            self.svc.submit_review("worker-c", "direct", items, deliver_fn=failing_deliver)

        # Draft must NOT be cleared when delivery fails
        still_there = self.svc.get_draft("worker-c")
        self.assertEqual(len(still_there["items"]), 1)
        self.assertEqual(still_there["items"][0]["comment"], "keep me on failure")

    def test_via_secretary_spill_over_32kib_and_tmux_capture_anchor(self):
        big_quote = "Terminal capture block output line. " * 250
        items = [
            _sample_item(
                source_type="tmux_capture_block",
                source_id="pane-%3",
                turn_id=None,
                block_index=None,
                section_heading=None,
                file_path=f"/repo/report_{i}.md",
                line_start=1,
                line_end=10,
                exact=big_quote,
                comment=f"Secretary item {i}",
            )
            for i in range(1, 6)
        ]
        delivered: list[tuple[str, str]] = []
        res = self.svc.submit_review(
            "worker-term",
            "via_secretary",
            items,
            origin_session="worker-term",
            deliver_fn=lambda tgt, txt: delivered.append((tgt, txt)),
        )
        self.assertTrue(res["spilled"])
        self.assertEqual(res["effective_target"], "secretary")
        self.assertEqual(delivered[0][0], "secretary")
        self.assertIn("转交秘书统筹", delivered[0][1])
        self.assertIn("`worker-term`", delivered[0][1])
        self.assertIn("`/repo/report_1.md`", delivered[0][1])
        self.assertIn(res["markdown_path"], delivered[0][1])

        with self.assertRaises(ValueError):
            self.svc.submit_review("worker-term", "invalid_mode", items)
        with self.assertRaises(ValueError):
            self.svc.submit_review("worker-term", "direct", [])


if __name__ == "__main__":
    unittest.main()
