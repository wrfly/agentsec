"""Monthly sharding for history/INDEX.md, 50-entry hot window, summary truncation,
backward-compatible readers, `claudesec history search|tail|reindex`, and `claudesec memory search`.

    PYTHONPATH=tests python3 -m unittest tests/test_history_index.py
"""
import contextlib
import datetime as dt
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from test_external_sessions import load


class HistoryIndexTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "state"
        self.home.mkdir()
        self.cs = load(self.home)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}))
        self.cs.lang.cache_clear()

    def tearDown(self):
        self.tmp.cleanup()

    def _run_cli(self, *argv):
        out = io.StringIO()
        saved_argv = sys.argv
        sys.argv = ["claudesec", *argv]
        try:
            with contextlib.redirect_stdout(out):
                self.cs.main()
        finally:
            sys.argv = saved_argv
        return out.getvalue()

    def _make_line(self, date, project, worker, status, summary, tags, rel):
        tag_str = " ".join(f"#{t}" for t in tags)
        return f"- {date} · {project} · {worker} · {status} · {summary} · {tag_str} → {rel}"

    def test_index_add_shards_by_month_deduplicates_and_truncates_summary(self):
        long_summary = "第一行说明\n第二行详情 " + ("长摘要内容" * 30)
        rel = "2026-12/2026-12-10-alpha.md"
        self.cs.index_add(rel, f"- 2026-12-10 · cmux · alpha · DONE · {long_summary} · #feat #cli")

        shard = self.home / "history" / "2026-12" / "INDEX.md"
        top = self.home / "history" / "INDEX.md"
        self.assertTrue(shard.is_file())
        self.assertTrue(top.is_file())

        shard_items = [l for l in shard.read_text().splitlines() if l.startswith("- ")]
        self.assertEqual(len(shard_items), 1)
        parsed = self.cs._parse_history_line(shard_items[0])
        self.assertIsNotNone(parsed)
        self.assertNotIn("\n", parsed["summary"])
        self.assertLessEqual(len(parsed["summary"]), 80)
        self.assertTrue(parsed["summary"].endswith("…"))
        self.assertEqual(parsed["tags"], ["feat", "cli"])
        self.assertEqual(parsed["rel"], rel)

        # Updating the same rel replaces in-place without duplicates
        self.cs.index_add(rel, "- 2026-12-11 · cmux · alpha · DONE · 更新后的「含 · 分隔符」摘要 · ")
        shard_items = [l for l in shard.read_text().splitlines() if l.startswith("- ")]
        self.assertEqual(len(shard_items), 1)
        parsed2 = self.cs._parse_history_line(shard_items[0])
        self.assertEqual(parsed2["date"], "2026-12-11")
        self.assertEqual(parsed2["summary"], "更新后的「含 · 分隔符」摘要")
        self.assertEqual(parsed2["tags"], [])

        # Top-level has monthly directory using `* ` (not `- `) and the entry under `- `
        top_text = top.read_text()
        self.assertIn("* 2026-12 (1 条) → 2026-12/INDEX.md", top_text)
        top_items = [l for l in top_text.splitlines() if l.startswith("- ")]
        self.assertEqual(len(top_items), 1)
        self.assertIn("更新后的「含 · 分隔符」摘要", top_items[0])

    def test_cmd_archive_keeps_full_summary_in_body_and_truncates_in_index(self):
        full_summary = "完整结果第一行\n完整结果第二行 " + ("细节信息" * 35)
        saved_stdin = sys.stdin
        sys.stdin = io.StringIO("process body\n")
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                self.cs.cmd_archive(SimpleNamespace(
                    name="subtask", subagent=True, summary=full_summary,
                    tags="audit,perf", files="a.py", task="t", dir=str(self.home),
                ))
        finally:
            sys.stdin = saved_stdin

        today = dt.date.today().isoformat()
        month = today[:7]
        archive_path = self.home / "history" / month / f"{today}-subtask.md"
        self.assertTrue(archive_path.is_file())
        self.assertIn(full_summary, archive_path.read_text())

        shard_lines = [l for l in (self.home / "history" / month / "INDEX.md").read_text().splitlines() if l.startswith("- ")]
        self.assertEqual(len(shard_lines), 1)
        parsed = self.cs._parse_history_line(shard_lines[0])
        self.assertLessEqual(len(parsed["summary"]), 80)
        self.assertNotIn("\n", parsed["summary"])

    def test_hot_window_caps_at_50_skips_delegated_and_keeps_chronological_order(self):
        # Seed 70 entries across 3 months: 60 main tasks + 10 #delegated
        for i in range(1, 71):
            d = dt.date(2026, 10, 1) + dt.timedelta(days=i)
            date_s = d.isoformat()
            month = date_s[:7]
            rel = f"{month}/{date_s}-w{i:02d}.md"
            tags = "#delegated #cursor" if i % 7 == 0 else "#feat"
            self.cs.index_add(rel, f"- {date_s} · proj · w{i:02d} · DONE · task number {i:02d} · {tags}")

        top_text = (self.home / "history" / "INDEX.md").read_text()
        top_items = [l for l in top_text.splitlines() if l.startswith("- ")]
        self.assertEqual(len(top_items), 50)
        # None of the top-level hot window items should be #delegated
        for line in top_items:
            self.assertNotIn("#delegated", line)
        # Chronological order: dates are non-decreasing, newest is last
        dates = [self.cs._parse_history_line(l)["date"] for l in top_items]
        self.assertEqual(dates, sorted(dates))
        # w70 is delegated (70 % 7 == 0), so newest main task in hot window is w69
        self.assertIn("· w69 ·", top_items[-1])
        # w70 MUST still exist in its monthly shard
        w70_month = (dt.date(2026, 10, 1) + dt.timedelta(days=70)).isoformat()[:7]
        self.assertIn("· w70 ·", (self.home / "history" / w70_month / "INDEX.md").read_text())

        # Re-archiving an old worker from 2026-10 with a newer date puts it at bottom of hot window
        self.cs.index_add("2026-10/2026-10-02-w01.md", "- 2026-12-20 · proj · w01 · DONE · re-archived · #feat")
        top_items_after = [l for l in (self.home / "history" / "INDEX.md").read_text().splitlines() if l.startswith("- ")]
        self.assertEqual(len(top_items_after), 50)
        self.assertIn("· w01 ·", top_items_after[-1])
        # And 2026-10 shard has no duplicate for w01
        oct_w01 = [l for l in (self.home / "history" / "2026-10" / "INDEX.md").read_text().splitlines()
                   if "2026-10/2026-10-02-w01.md" in l]
        self.assertEqual(len(oct_w01), 1)

    def test_index_add_auto_migrates_legacy_top_level_index_without_loss(self):
        hist = self.home / "history"
        hist.mkdir(parents=True)
        legacy_lines = [
            "# claudesec 历史索引",
            "",
            self._make_line("2026-10-20", "proj", "old1", "DONE", "legacy one", ["fix"], "2026-10/2026-10-20-old1.md"),
            self._make_line("2026-11-05", "proj", "old2", "DONE", "为 boss：delegated legacy", ["delegated"], "2026-11/2026-11-05-old2.md"),
        ]
        (hist / "INDEX.md").write_text("\n".join(legacy_lines) + "\n")

        self.cs.index_add("2026-12/2026-12-16-new1.md", "- 2026-12-16 · proj · new1 · DONE · brand new · #feat")

        # Backup created
        backups = list((self.home / "backups").glob("history-INDEX-*.md"))
        self.assertEqual(len(backups), 1)
        self.assertIn("old1", backups[0].read_text())
        # Legacy items preserved in their monthly shards
        self.assertIn("old1", (hist / "2026-10" / "INDEX.md").read_text())
        self.assertIn("old2", (hist / "2026-11" / "INDEX.md").read_text())
        self.assertIn("new1", (hist / "2026-12" / "INDEX.md").read_text())
        # Top-level has old1 and new1 (skips #delegated old2)
        top_items = [l for l in (hist / "INDEX.md").read_text().splitlines() if l.startswith("- ")]
        self.assertEqual(len(top_items), 2)
        self.assertIn("old1", top_items[0])
        self.assertIn("new1", top_items[1])

    def test_readers_skip_monthly_index_and_resolve_delegation_from_shard(self):
        hist = self.home / "history" / "2026-11"
        hist.mkdir(parents=True)
        proj = Path(self.tmp.name) / "myproj"
        proj.mkdir()
        (hist / "2026-11-10-d1.md").write_text(self.cs.frontmatter(
            date="2026-11-10", project=str(proj), worker="d1", model="gpt-5",
            session="sess-d1", status="DONE", files=[], tags=["delegated", "cursor"]
        ) + "## 任务\nx\n")
        (hist / "2026-11-11-main1.md").write_text(self.cs.frontmatter(
            date="2026-11-11", project=str(proj), worker="main1", model="sonnet",
            session="sess-m1", status="DONE", files=[], tags=["feat"]
        ) + "## 任务\ny\n")

        self.cs.index_add("2026-11/2026-11-10-d1.md", "- 2026-11-10 · myproj · d1 · DONE · 为 leader：subtask done · #delegated #cursor")
        self.cs.index_add("2026-11/2026-11-11-main1.md", "- 2026-11-11 · myproj · main1 · DONE · main task · #feat")

        # Confirm #delegated is NOT in top-level INDEX.md, only in monthly shard
        self.assertNotIn("· d1 ·", (self.home / "history" / "INDEX.md").read_text())
        self.assertIn("· d1 ·", (hist / "INDEX.md").read_text())

        # archived_delegation resolves delegated_by from monthly shard even though top-level omits #delegated
        past = self.cs.archived_delegation("d1")
        self.assertIsNotNone(past)
        self.assertEqual(past["delegated_by"], "leader")
        self.assertEqual(past["session"], "sess-d1")

        # worker_places skips monthly INDEX.md and finds both workers
        places = self.cs.worker_places()
        self.assertIn("d1", places)
        self.assertIn("main1", places)
        self.assertNotIn("INDEX", places)

        # managed_sessions skips monthly INDEX.md and doesn't cache it
        self.cs._HISTORY_FILE_CACHE.clear()
        sessions = self.cs.managed_sessions()
        self.assertEqual(sessions.get("sess-m1"), "main1")
        self.assertNotIn(str(hist / "INDEX.md"), self.cs._HISTORY_FILE_CACHE)

    def test_startup_briefing_reads_hot_window_without_directory_lines_zh_and_en(self):
        self.cs.external_sessions = lambda: []
        self.cs.alive_windows = lambda: set()
        self.cs.spend_today_line = lambda **kw: ""
        self.cs.worker_usage = lambda workers: {}
        self.cs.worker_moneys = lambda workers: {}
        (self.home / "registry.json").write_text(json.dumps({"focus": None, "workers": {}}))

        for i in range(1, 13):
            date_s = f"2026-12-{i:02d}"
            self.cs.index_add(f"2026-12/{date_s}-t{i:02d}.md",
                              f"- {date_s} · proj · t{i:02d} · DONE · summary {i:02d} · #feat")

        brief_zh = self.cs.secretary_startup_briefing()
        self.assertIn("历史索引最近 8 条", brief_zh)
        self.assertIn("claudesec history search", brief_zh)
        self.assertIn("· t12 ·", brief_zh)
        self.assertIn("· t05 ·", brief_zh)
        self.assertNotIn("· t04 ·", brief_zh)
        self.assertNotIn("* 2026-12", brief_zh)

        # Rebuild in English and verify zero Chinese chars in English briefing
        (self.home / "config.json").write_text(json.dumps({"language": "en"}))
        self.cs.lang.cache_clear()
        self.cs.history_reindex(backup=False)
        brief_en = self.cs.secretary_startup_briefing()
        self.assertIn("The last 8 lines of the history index", brief_en)
        self.assertIn("claudesec history search", brief_en)
        self.assertIn("· t12 ·", brief_en)
        bad_zh = [c for c in brief_en if "\u4e00" <= c <= "\u9fff"]
        self.assertEqual(bad_zh, [], f"unexpected Chinese in English briefing: {brief_en}")

    def test_history_reindex_lossless_recovers_orphans_and_is_idempotent(self):
        hist = self.home / "history"
        (hist / "2026-10").mkdir(parents=True)
        (hist / "2026-11").mkdir(parents=True)
        (hist / "2026-12").mkdir(parents=True)

        long_legacy_sum = "历史超长摘要保留关键信息 " + ("很长的细节词" * 25) + " TAIL_TOKEN_XYZ"
        legacy_entries = [
            self._make_line("2026-10-20", "cmux", "oct1", "DONE", long_legacy_sum, ["audit"], "2026-10/2026-10-20-oct1.md"),
            self._make_line("2026-11-02", "cmux", "oct2", "DONE", "re-archived in Nov", ["fix"], "2026-10/2026-10-29-oct2.md"),
            self._make_line("2026-11-15", "atlas", "novdel", "DONE", "为 boss：delegated work", ["delegated"], "2026-11/2026-11-15-novdel.md"),
        ]
        for i in range(1, 56):
            d = (dt.date(2026, 11, 1) + dt.timedelta(days=i)).isoformat()
            m = d[:7]
            legacy_entries.append(
                self._make_line(d, "atlas", f"job{i:02d}", "DONE", f"detail {i:02d} " + ("x" * 100), ["feat"], f"{m}/{d}-job{i:02d}.md")
            )
        (hist / "INDEX.md").write_text("# claudesec 历史索引\n\n" + "\n".join(legacy_entries) + "\n")

        # Add an unindexed frontmatter archive file AND a hand-written non-frontmatter note
        (hist / "2026-10" / "2026-10-25-orphan.md").write_text(
            self.cs.frontmatter(date="2026-10-25", project="/tmp/demo", worker="orphan",
                                status="DONE", tags=["recover"])
            + "## 任务\nfind bug\n\n## 结果\nRecovered summary from archive body.\n"
        )
        (hist / "2026-10" / "2026-10-22-handnote.md").write_text("# Just a manual note without frontmatter\n")

        out1 = self._run_cli("history", "reindex", "--json")
        res1 = json.loads(out1)
        self.assertEqual(res1["total"], len(legacy_entries) + 1)  # +1 recovered frontmatter orphan; handnote skipped
        self.assertEqual(res1["recovered"], 1)
        self.assertEqual(res1["hot_count"], 50)
        self.assertIsNotNone(res1["backup"])
        self.assertTrue(Path(res1["backup"]).is_file())
        self.assertLess(res1["top_bytes_after"], res1["top_bytes_before"])

        # Monthly shard preserves full legacy summary losslessly (including TAIL_TOKEN_XYZ)
        oct_text = (hist / "2026-10" / "INDEX.md").read_text()
        self.assertIn("TAIL_TOKEN_XYZ", oct_text)
        self.assertIn("2026-10/2026-10-29-oct2.md", oct_text)  # keyed by rel's month
        self.assertIn("Recovered summary from archive body.", oct_text)
        self.assertNotIn("2026-10-22-handnote.md", oct_text)

        # Top-level hot window has 50 items, truncated summaries <=80 chars, no #delegated
        top_text_1 = (hist / "INDEX.md").read_text()
        top_items = [l for l in top_text_1.splitlines() if l.startswith("- ")]
        self.assertEqual(len(top_items), 50)
        for l in top_items:
            self.assertNotIn("#delegated", l)
            self.assertLessEqual(len(self.cs._parse_history_line(l)["summary"]), 80)

        # Second reindex is strictly idempotent: 0 changed files, no new backup, identical content
        shards_before = {p.name: (p / "INDEX.md").read_text() for p in sorted(hist.iterdir()) if p.is_dir()}
        out2 = self._run_cli("history", "reindex", "--json")
        res2 = json.loads(out2)
        self.assertEqual(res2["changed_files"], 0)
        self.assertIsNone(res2["backup"])
        self.assertEqual(res2["recovered"], 0)
        self.assertEqual(res2["total"], res1["total"])
        self.assertEqual((hist / "INDEX.md").read_text(), top_text_1)
        shards_after = {p.name: (p / "INDEX.md").read_text() for p in sorted(hist.iterdir()) if p.is_dir()}
        self.assertEqual(shards_after, shards_before)

    def test_history_search_filters_ordering_line_cap_and_legacy_fallback(self):
        hist = self.home / "history"
        hist.mkdir(parents=True)
        # First test fallback on un-sharded legacy INDEX.md
        legacy = [
            "# claudesec 历史索引",
            "",
            self._make_line("2026-10-20", "alert-atlas", "badpod-a", "DONE",
                            "BadPod migration P99 analysis " + ("extra " * 30), ["badpod", "p99"],
                            "2026-10/2026-10-20-badpod-a.md"),
            self._make_line("2026-11-05", "alert-atlas", "rv100", "DONE",
                            "Review BadPod MR !100", ["badpod", "review"],
                            "2026-11/2026-11-05-rv100.md"),
            self._make_line("2026-11-06", "cmux", "del1", "DONE",
                            "为 boss：delegated BadPod check", ["badpod", "delegated"],
                            "2026-11/2026-11-06-del1.md"),
            self._make_line("2026-12-15", "cmux", "hist-w", "DONE",
                            "Slim history index and search CLI", ["claudesec", "history"],
                            "2026-12/2026-12-15-hist-w.md"),
        ]
        (hist / "INDEX.md").write_text("\n".join(legacy) + "\n")

        # Fallback works before reindex
        out_fallback = self._run_cli("history", "search", "badpod")
        self.assertIn("命中 3 条", out_fallback)
        self.assertIn("2026-11/2026-11-06-del1.md", out_fallback)
        # Newest first
        self.assertLess(out_fallback.index("del1"), out_fallback.index("rv100"))
        self.assertLess(out_fallback.index("rv100"), out_fallback.index("badpod-a"))
        # Line cap <= 140 chars while strictly preserving ` → rel`
        for line in out_fallback.splitlines():
            if line.startswith("- "):
                self.assertLessEqual(len(line), self.cs.HISTORY_SEARCH_LINE_MAX)
                self.assertRegex(line, r" → \d{4}-\d{2}/[^ ]+\.md$")

        # Now reindex into monthly shards and verify all filters
        self.cs.history_reindex(backup=False)

        # Multi-keyword AND + case-insensitive
        j = json.loads(self._run_cli("history", "search", "BADPOD", "p99", "--json"))
        self.assertEqual(j["total"], 1)
        self.assertEqual(j["entries"][0]["worker"], "badpod-a")
        self.assertTrue(j["entries"][0]["path"].endswith("history/2026-10/2026-10-20-badpod-a.md"))

        # --no-delegated and --no-review
        j2 = json.loads(self._run_cli("history", "search", "badpod", "--no-delegated", "--no-review", "--json"))
        self.assertEqual([e["worker"] for e in j2["entries"]], ["badpod-a"])

        # --month, --project, --worker, --tag, --since, --until, --limit
        j_month = json.loads(self._run_cli("history", "search", "--month", "2026-11", "--json"))
        self.assertEqual([e["worker"] for e in j_month["entries"]], ["del1", "rv100"])

        j_proj = json.loads(self._run_cli("history", "search", "--project", "cmux", "--json"))
        self.assertEqual([e["worker"] for e in j_proj["entries"]], ["hist-w", "del1"])

        j_worker = json.loads(self._run_cli("history", "search", "--worker", "rv100", "--json"))
        self.assertEqual([e["worker"] for e in j_worker["entries"]], ["rv100"])

        j_tag = json.loads(self._run_cli("history", "search", "--tag", "#review", "--json"))
        self.assertEqual([e["worker"] for e in j_tag["entries"]], ["rv100"])

        j_range = json.loads(self._run_cli("history", "search", "--since", "2026-11-01", "--until", "2026-11-30", "--json"))
        self.assertEqual([e["worker"] for e in j_range["entries"]], ["del1", "rv100"])

        out_lim = self._run_cli("history", "search", "badpod", "--limit", "1")
        self.assertIn("命中 3 条（显示最新 1 条）", out_lim)
        self.assertIn("其余 2 条略", out_lim)

        # history tail returns chronological order (oldest first, newest last)
        out_tail = self._run_cli("history", "tail", "2")
        tail_items = [l for l in out_tail.splitlines() if l.startswith("- ")]
        self.assertEqual(len(tail_items), 2)
        self.assertIn("· del1 ·", tail_items[0])
        self.assertIn("· hist-w ·", tail_items[1])

        j_tail = json.loads(self._run_cli("history", "tail", "2", "--no-delegated", "--json"))
        self.assertEqual([e["worker"] for e in j_tail["entries"]], ["rv100", "hist-w"])

    def test_memory_search_matches_index_and_body_and_ranks_title_hits_first(self):
        (self.home / "config.json").write_text(json.dumps({"language": "zh", "secretary_agent": "agy"}))
        mem = self.home / "memory"
        mem.mkdir(parents=True)
        (mem / "INDEX.md").write_text(
            "# ClaudeSec 本机记忆索引\n\n"
            "- [Bad Pod 策略与现状](badpod-policy.md) — 弱信号轮换(<2倍)直挡，US-TTP gowallet留dry_run\n"
            "- [环境与发版策略](deploy-policy.md) — alert-atlas PPE直发，prod同步暂停\n"
            "- [已删链接测试](ghost-note.md) — 只在索引里的孤立记录 keyword_orphan\n"
        )
        (mem / "badpod-policy.md").write_text(
            "---\nname: Bad Pod Policy\n---\n# Bad Pod 策略\n"
            "弱信号轮换直接阻断，R=2.0。\n"
        )
        (mem / "deploy-policy.md").write_text(
            "# 发版策略\nPPE 直发；注意 badpod 关键路径变更仍需用户确认。\n"
        )

        out = self._run_cli("memory", "search", "badpod")
        self.assertIn("命中 2 条记忆", out)
        # Title/filename hit (`badpod-policy.md`) ranks ahead of body-only hit (`deploy-policy.md`)
        self.assertLess(out.index("badpod-policy.md"), out.index("deploy-policy.md"))
        self.assertIn("Bad Pod 策略与现状", out)
        self.assertLess(len(out.encode("utf-8")), 1500)

        # Multi-keyword AND search matching body + title
        j = json.loads(self._run_cli("memory", "search", "badpod", "PPE", "--json"))
        self.assertEqual(j["total"], 1)
        self.assertEqual(j["matches"][0]["file"], "deploy-policy.md")

        # Index-only entry is still searchable
        j_ghost = json.loads(self._run_cli("memory", "search", "keyword_orphan", "--json"))
        self.assertEqual(j_ghost["total"], 1)
        self.assertEqual(j_ghost["matches"][0]["file"], "ghost-note.md")

        # No match message
        out_none = self._run_cli("memory", "search", "no_such_token_xyz")
        self.assertIn("未找到匹配的记忆", out_none)

    def test_prompts_guide_to_history_and_memory_search(self):
        sec_text = (self.cs.PROMPTS / "secretary.md").read_text()
        self.assertIn("claudesec history search", sec_text)
        self.assertIn("claudesec history tail", sec_text)
        self.assertIn("claudesec memory search", sec_text)
        self.assertIn("不要用文件读取工具整读 `history/INDEX.md`", sec_text)
        rev_text = (self.cs.PROMPTS / "review.md").read_text()
        self.assertIn("claudesec history search", rev_text)

    def test_config_overrides_and_english_cli_outputs(self):
        (self.home / "config.json").write_text(json.dumps({
            "language": "en",
            "history_index_recent": 3,
            "history_summary_max": 20,
            "secretary_agent": "agy",
        }))
        self.cs.lang.cache_clear()
        for i in range(1, 6):
            d = f"2026-12-{i:02d}"
            self.cs.index_add(f"2026-12/{d}-e{i}.md",
                              f"- {d} · proj · e{i} · DONE · very long english summary number {i} · #feat")

        top_items = [l for l in (self.home / "history" / "INDEX.md").read_text().splitlines() if l.startswith("- ")]
        self.assertEqual(len(top_items), 3)
        self.assertIn("· e5 ·", top_items[-1])
        for l in top_items:
            self.assertLessEqual(len(self.cs._parse_history_line(l)["summary"]), 20)

        (self.home / "memory").mkdir(parents=True, exist_ok=True)
        (self.home / "memory" / "INDEX.md").write_text("- [Policy](p.md) — english policy note\n")
        (self.home / "memory" / "p.md").write_text("# Policy\nDetails about english policy.\n")

        for cmd in (
            ("history", "search", "summary"),
            ("history", "tail", "2"),
            ("history", "reindex", "--no-backup"),
            ("memory", "search", "policy"),
        ):
            out = self._run_cli(*cmd)
            bad_zh = [c for c in out if "\u4e00" <= c <= "\u9fff"]
            self.assertEqual(bad_zh, [], f"unexpected Chinese in `{' '.join(cmd)}`: {out}")

    def test_concurrent_multiprocess_index_add_and_reindex_lose_zero_entries(self):
        # Regression for P1-1: 6 processes x 5 entries each + concurrent reindex must lose 0/30 entries.
        repo_root = Path(__file__).resolve().parent.parent
        worker_code = (
            "import importlib.machinery, importlib.util, sys\n"
            "from pathlib import Path\n"
            "p = Path(sys.argv[1])\n"
            "home = Path(sys.argv[2])\n"
            "pid_idx = int(sys.argv[3])\n"
            "loader = importlib.machinery.SourceFileLoader('cs_conc', str(p))\n"
            "spec = importlib.util.spec_from_loader('cs_conc', loader)\n"
            "mod = importlib.util.module_from_spec(spec)\n"
            "loader.exec_module(mod)\n"
            "mod.HOME = home\n"
            "for j in range(5):\n"
            "    w = f'p{pid_idx}-j{j}'\n"
            "    rel = f'2026-12/2026-12-16-{w}.md'\n"
            "    mod.index_add(rel, f'- 2026-12-16 · proj · {w} · DONE · concurrent {w} · #conc')\n"
            "if pid_idx % 2 == 0:\n"
            "    mod.history_reindex(backup=False)\n"
        )
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ANTIGRAVITY_", "CLAUDESEC_"))}
        env["CLAUDESEC_HOME"] = str(self.home)
        procs = [
            subprocess.Popen(
                [sys.executable, "-c", worker_code, str(repo_root / "bin" / "claudesec"), str(self.home), str(idx)],
                env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            for idx in range(6)
        ]
        for proc in procs:
            out, err = proc.communicate(timeout=30)
            self.assertEqual(proc.returncode, 0, f"worker failed: out={out!r} err={err!r}")

        shard_lines = [
            l for l in (self.home / "history" / "2026-12" / "INDEX.md").read_text(encoding="utf-8").splitlines()
            if l.startswith("- ")
        ]
        self.assertEqual(len(shard_lines), 30)
        workers_found = {self.cs._parse_history_line(l)["worker"] for l in shard_lines}
        expected = {f"p{i}-j{j}" for i in range(6) for j in range(5)}
        self.assertEqual(workers_found, expected)
        # Lock file exists under history/ and does not interfere with readers
        self.assertTrue((self.home / "history" / ".index.lock").exists())
        self.assertEqual(self.cs.worker_places(), {})
        self.assertIsNone(self.cs.archived_delegation("p0-j0"))
        self.assertEqual(self.cs.managed_sessions(), {})

    def test_legacy_summary_mentioning_sharded_heading_or_zero_shards_never_wipes_index(self):
        # Regression for P1-2: substring "## 月度索引" / "## Monthly indexes" in a legacy summary,
        # OR a standalone heading when zero monthly shards exist on disk, must still backup & migrate.
        hist = self.home / "history"
        hist.mkdir(parents=True)
        legacy_lines = [
            "# claudesec 历史索引",
            "",
            self._make_line("2026-10-20", "cmux", "mention1", "DONE",
                            "设计文档提到 ## 月度索引 和 ## Monthly indexes 标题", ["plan"],
                            "2026-10/2026-10-20-mention1.md"),
            self._make_line("2026-11-05", "cmux", "keepme", "DONE",
                            "普通旧记录绝不能被清空", ["fix"],
                            "2026-11/2026-11-05-keepme.md"),
        ]
        (hist / "INDEX.md").write_text("\n".join(legacy_lines) + "\n", encoding="utf-8")

        self.cs.index_add("2026-12/2026-12-16-fresh.md", "- 2026-12-16 · cmux · fresh · DONE · new entry · #feat")

        backups = list((self.home / "backups").glob("history-INDEX-*.md"))
        self.assertEqual(len(backups), 1)
        self.assertIn("mention1", (hist / "2026-10" / "INDEX.md").read_text(encoding="utf-8"))
        self.assertIn("keepme", (hist / "2026-11" / "INDEX.md").read_text(encoding="utf-8"))
        self.assertIn("fresh", (hist / "2026-12" / "INDEX.md").read_text(encoding="utf-8"))

        # Second scenario: standalone heading line exists in top INDEX.md, but zero monthly shards on disk
        tmp2 = Path(self.tmp.name) / "state2"
        tmp2.mkdir()
        cs2 = load(tmp2)
        (tmp2 / "config.json").write_text(json.dumps({"language": "zh"}))
        hist2 = tmp2 / "history"
        hist2.mkdir(parents=True)
        (hist2 / "INDEX.md").write_text(
            "# claudesec 历史索引\n\n## 月度索引\n"
            + self._make_line("2026-10-12", "cmux", "orphan-top", "DONE", "still here", ["fix"],
                              "2026-10/2026-10-12-orphan-top.md") + "\n",
            encoding="utf-8",
        )
        cs2.index_add("2026-12/2026-12-16-second.md", "- 2026-12-16 · cmux · second · DONE · added · #feat")
        self.assertEqual(len(list((tmp2 / "backups").glob("history-INDEX-*.md"))), 1)
        self.assertIn("orphan-top", (hist2 / "2026-10" / "INDEX.md").read_text(encoding="utf-8"))
        self.assertIn("second", (hist2 / "2026-12" / "INDEX.md").read_text(encoding="utf-8"))

    def test_skipped_non_standard_lines_reported_and_counts_match_reindex(self):
        # Regression for P2-1
        hist = self.home / "history"
        hist.mkdir(parents=True)
        (hist / "INDEX.md").write_text(
            "# claudesec 历史索引\n\n"
            "- malformed line without arrow or separators\n"
            + self._make_line("2026-11-01", "proj", "good1", "DONE", "ok1", ["fix"], "2026-11/2026-11-01-good1.md") + "\n",
            encoding="utf-8",
        )
        # Auto-migration via index_add reports skipped line to stderr and keeps month counts aligned
        err_buf = io.StringIO()
        with contextlib.redirect_stderr(err_buf):
            self.cs.index_add("2026-11/2026-11-02-good2.md", "- 2026-11-02 · proj · good2 · DONE · ok2 · #feat")
        self.assertIn("跳过 1 条非标准行", err_buf.getvalue())
        self.assertIn("* 2026-11 (2 条) → 2026-11/INDEX.md", (hist / "INDEX.md").read_text(encoding="utf-8"))

        # Inject a malformed line into monthly shard and verify reindex reports skipped == 1
        shard = hist / "2026-11" / "INDEX.md"
        shard.write_text(shard.read_text(encoding="utf-8") + "- broken shard line\n", encoding="utf-8")
        # index_add count ignores the malformed line just like reindex does
        self.cs.index_add("2026-11/2026-11-03-good3.md", "- 2026-11-03 · proj · good3 · DONE · ok3 · #feat")
        self.assertIn("* 2026-11 (3 条) → 2026-11/INDEX.md", (hist / "INDEX.md").read_text(encoding="utf-8"))

        out_text = self._run_cli("history", "reindex")
        self.assertIn("跳过非标准索引行：1 条", out_text)
        res_after = json.loads(self._run_cli("history", "reindex", "--json"))
        self.assertEqual(res_after["skipped"], 0)
        self.assertEqual(res_after["months"], {"2026-11": 3})

    def test_month_filter_consistent_before_and_after_reindex_and_rejects_invalid_format(self):
        # Regression for P2-2: cross-month re-archive (date=2026-11-02, rel=2026-10/...) must match
        # the exact same --month before and after reindex, and invalid --month fails explicitly.
        hist = self.home / "history"
        hist.mkdir(parents=True)
        (hist / "INDEX.md").write_text(
            "# claudesec 历史索引\n\n"
            + self._make_line("2026-11-02", "proj", "cross", "DONE", "re-archived oct worker", ["fix"],
                              "2026-10/2026-10-29-cross.md") + "\n"
            + self._make_line("2026-11-05", "proj", "novw", "DONE", "nov worker", ["feat"],
                              "2026-11/2026-11-05-novw.md") + "\n",
            encoding="utf-8",
        )
        oct_before = json.loads(self._run_cli("history", "search", "--month", "2026-10", "--json"))
        nov_before = json.loads(self._run_cli("history", "search", "--month", "2026-11", "--json"))
        self.assertEqual([e["worker"] for e in oct_before["entries"]], ["cross"])
        self.assertEqual([e["worker"] for e in nov_before["entries"]], ["novw"])

        self.cs.history_reindex(backup=False)
        oct_after = json.loads(self._run_cli("history", "search", "--month", "2026-10", "--json"))
        nov_after = json.loads(self._run_cli("history", "search", "--month", "2026-11", "--json"))
        self.assertEqual([e["worker"] for e in oct_after["entries"]], ["cross"])
        self.assertEqual([e["worker"] for e in nov_after["entries"]], ["novw"])

        for bad_month in ("2026-13", "2026-00", "2026-1", "not-a-month"):
            with self.assertRaises(SystemExit) as e1:
                self._run_cli("history", "search", "--month", bad_month)
            self.assertIn("--month", str(e1.exception))
            with self.assertRaises(SystemExit) as e2:
                self._run_cli("history", "tail", "--month", bad_month)
            self.assertIn("--month", str(e2.exception))

    def test_limit_and_tail_count_validation_unified(self):
        # Regression for P2-4: negative values fail explicitly; 0 returns all entries consistently.
        for i in range(1, 5):
            self.cs.index_add(f"2026-12/2026-12-0{i}-w{i}.md", f"- 2026-12-0{i} · proj · w{i} · DONE · item {i} · #feat")
        (self.home / "config.json").write_text(json.dumps({"language": "zh", "secretary_agent": "agy"}))
        (self.home / "memory").mkdir(parents=True, exist_ok=True)
        (self.home / "memory" / "a.md").write_text("# A\ncommon_tok\n", encoding="utf-8")
        (self.home / "memory" / "b.md").write_text("# B\ncommon_tok\n", encoding="utf-8")

        for bad_cmd in (
            ("history", "search", "--limit", "-1"),
            ("history", "tail", "-1"),
            ("memory", "search", "common_tok", "--limit", "-2"),
        ):
            with self.assertRaises(SystemExit):
                self._run_cli(*bad_cmd)

        self.assertEqual(json.loads(self._run_cli("history", "search", "--limit", "0", "--json"))["shown"], 4)
        self.assertEqual(json.loads(self._run_cli("history", "tail", "0", "--json"))["shown"], 4)
        self.assertEqual(json.loads(self._run_cli("memory", "search", "common_tok", "--limit", "0", "--json"))["shown"], 2)

    def test_memory_search_chinese_colon_legacy_memory_md_dual_index_dedup_and_empty_dir(self):
        # Regression for P2-3
        (self.home / "config.json").write_text(json.dumps({"language": "zh", "secretary_agent": "agy"}))
        # 1. Missing memory directory
        out_missing = self._run_cli("memory", "search", "anything")
        self.assertIn("未找到记忆目录", out_missing)
        self.assertEqual(json.loads(self._run_cli("memory", "search", "anything", "--json"))["total"], 0)

        # 2. Empty memory directory
        mem = self.home / "memory"
        mem.mkdir(parents=True)
        self.assertIn("未找到匹配的记忆", self._run_cli("memory", "search", "anything"))

        # 3. Pure MEMORY.md (no INDEX.md) + Chinese full-width colon `：`
        (mem / "MEMORY.md").write_text(
            "# 记忆索引\n"
            "- [中文冒号规则](cn-rule.md)：使用全角冒号分隔的描述\n"
            "- duplicate unlinked bullet token_dup\n",
            encoding="utf-8",
        )
        (mem / "cn-rule.md").write_text("# 中文冒号\n正文内容。\n", encoding="utf-8")
        j_cn = json.loads(self._run_cli("memory", "search", "全角冒号", "--json"))
        self.assertEqual(j_cn["total"], 1)
        self.assertEqual(j_cn["matches"][0]["title"], "中文冒号规则")
        self.assertEqual(j_cn["matches"][0]["file"], "cn-rule.md")

        # 4. Dual INDEX.md + MEMORY.md coexisting: duplicate unlinked extra_lines deduplicated
        (mem / "INDEX.md").write_text(
            "# 新索引\n"
            "- [中文冒号规则](cn-rule.md) — INDEX 优先描述\n"
            "- duplicate unlinked bullet token_dup\n",
            encoding="utf-8",
        )
        j_dup = json.loads(self._run_cli("memory", "search", "token_dup", "--json"))
        self.assertEqual(j_dup["total"], 1)
        self.assertEqual(j_dup["matches"][0]["file"], "INDEX.md")


if __name__ == "__main__":
    unittest.main()
