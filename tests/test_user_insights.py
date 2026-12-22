"""Unit tests for core.user_insights (UserInsightsAnalyzer)."""
from __future__ import annotations

import json
from pathlib import Path
import stat
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.user_insights import UserInsightsAnalyzer


SAMPLE_QUEUE_MD = """# 决策队列

## 待问

- #41 [worker-x] 下一步是否拆模块？（中）

## 已处理

- #39 [as-mem] 2026-12-20 用户答：按推荐做
- #38 [lodge-ui] 2026-12-20 用户答：全部同意，直接上
- #37 [kfd-ops] 2026-12-19 用户答：ok
- #36 [xixitv-hls] 2026-12-18 用户答：选方案 A
- #35@2026-12-15 [tether] 用户答：不要用轮询，改成 WebSocket 推送
- #34 [as-core] 2026-12-14 用户答：你定，照办
"""

SAMPLE_LESSONS_MD = """# 秘书的教训

- 2026-12-21 · spawn · 开并行 worker 没开独立 worktree · 「并行改同一个 repo 必须开独立 worktree」
- 2026-12-20 · spawn · 派单任务书太长 · 「不要估工时，直接给路径和范围」
- 2026-12-19 · push · 回复中发了一个句号占位 · 「禁止孤立标点占位」
- 2026-12-18 · route · 把简单自检汇报给了用户 · 「自检无异常不要打扰我」

## 已处理

- 2026-12-15 · spawn · 没传 --dir 就 spawn · 「开 worker 必须显式指定项目目录」（已进规则）
- 2026-12-14 · status · 汇报太啰嗦 · 「结论先行，几行内给关键数字和 PR 链接」
"""


class TestUserInsightsAnalyzer(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name) / "state"
        self.analyzer = UserInsightsAnalyzer(self.state_dir)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_history(
        self,
        month: str,
        filename: str,
        *,
        date: str,
        archived: str,
        project: str,
        worker: str,
        task: str,
        status: str = "DONE",
        tags: list[str] | None = None,
        mode: str | None = None,
        delegated_by: str | None = None,
        user_decisions: str = "无",
        process_turns: int = 3,
    ) -> Path:
        d = self.state_dir / "history" / month
        d.mkdir(parents=True, exist_ok=True)
        fm = [
            "---",
            f'date: "{date}"',
            f'archived: "{archived}"',
            f'project: "{project}"',
            f'worker: "{worker}"',
            f'status: "{status}"',
            f"tags: {json.dumps(tags or [], ensure_ascii=False)}",
        ]
        if mode:
            fm.append(f'mode: "{mode}"')
        if delegated_by:
            fm.append(f'delegated_by: "{delegated_by}"')
        fm.append("---")

        trace_lines = []
        for i in range(process_turns):
            direction = "worker→secretary" if i % 2 == 0 else "secretary→worker"
            trace_lines.append(f"=== {archived} {direction}")
            trace_lines.append(f"TYPE: PROGRESS turn {i + 1}")
        trace = "\n".join(trace_lines)

        content = (
            "\n".join(fm)
            + f"\n\n## 任务\n{task}\n\n"
            + f"## 用户决策\n{user_decisions}\n\n"
            + f"## 结果\nCompleted {worker}\n\n"
            + f"## 过程\n```\n{trace}\n```\n"
        )
        path = d / filename
        path.write_text(content, encoding="utf-8")
        return path

    def test_empty_state_dir_degrades_gracefully_without_zero_division(self) -> None:
        res = self.analyzer.analyze(persist=True)

        # Exact top-level schema matching GET /api/insights
        self.assertEqual(
            set(res.keys()),
            {
                "generated_at",
                "profile",
                "activity",
                "recommendations",
                "communication_guide_markdown",
                "report_path",
            },
        )
        profile = res["profile"]
        self.assertEqual(profile["avg_prompt_chars"], 0.0)
        self.assertEqual(profile["brevity_level"], "no_data")
        self.assertEqual(profile["code_switching_terms"], [])
        self.assertEqual(profile["anti_patterns"], [])
        self.assertEqual(profile["auto_decide_rate"], 0.0)
        self.assertEqual(profile["recommend_adopt_rate"], 0.0)
        self.assertEqual(profile["top_correction_categories"], [])

        activity = res["activity"]
        self.assertEqual(activity["total_tasks"], 0)
        self.assertEqual(activity["autonomous_ratio"], 0.0)
        self.assertEqual(activity["discuss_ratio"], 0.0)
        self.assertEqual(activity["attention_leverage"], 0.0)
        self.assertEqual(activity["top_projects"], [])
        self.assertEqual(activity["peak_hours"], [])

        self.assertTrue(len(res["recommendations"]) >= 1)
        self.assertIn("User Communication Guide", res["communication_guide_markdown"])

        # Persisted files exist with strict 0600 permissions
        prof_path = self.state_dir / "profile" / "communication_profile.json"
        rep_path = Path(res["report_path"])
        self.assertTrue(prof_path.is_file())
        self.assertTrue(rep_path.is_file())
        self.assertEqual(stat.S_IMODE(prof_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(prof_path.parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(rep_path.stat().st_mode), 0o600)
        self.assertEqual(self.analyzer.load_cached_profile(), res)

    def test_persist_false_does_not_write_files(self) -> None:
        res = self.analyzer.analyze(persist=False)
        self.assertEqual(res["activity"]["total_tasks"], 0)
        self.assertFalse((self.state_dir / "profile" / "communication_profile.json").exists())
        self.assertFalse((self.state_dir / "reports" / "user-communication-and-attention.md").exists())
        self.assertIsNone(self.analyzer.load_cached_profile())

    def test_full_realistic_state_analysis_and_gemini_protection(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        # Sentinel GEMINI.md must NEVER be read or altered
        gemini_path = self.state_dir / "GEMINI.md"
        gemini_path.write_text("NEVER_READ_GEMINI_SENTINEL", encoding="utf-8")

        (self.state_dir / "queue.md").write_text(SAMPLE_QUEUE_MD, encoding="utf-8")
        (self.state_dir / "lessons.md").write_text(SAMPLE_LESSONS_MD, encoding="utf-8")

        # Also add a history INDEX.md (must be ignored by task scanner)
        (self.state_dir / "history" / "2026-12").mkdir(parents=True, exist_ok=True)
        (self.state_dir / "history" / "2026-12" / "INDEX.md").write_text("# 2026-12\n- line\n", encoding="utf-8")

        # 5 autonomous tasks + 1 discuss task across peak hours (14, 17, 21) and projects
        self._write_history(
            "2026-12", "2026-12-18-lodge1.md",
            date="2026-12-18", archived="2026-12-18T14:15:00+08:00",
            project="/home/dev/github/AgentLodge", worker="lodge-api",
            task="给 AgentLodge 加一个 worker PR 状态检查 API，顺便跑完单测",
            tags=["feat"], process_turns=6,
        )
        self._write_history(
            "2026-12", "2026-12-19-lodge2.md",
            date="2026-12-19", archived="2026-12-19T14:40:00+08:00",
            project="/home/dev/github/AgentLodge", worker="lodge-ui",
            task="修一下 tmux sidebar 渲染闪烁并提 PR",
            tags=["fix"], process_turns=5,
        )
        self._write_history(
            "2026-12", "2026-12-20-lodge3.md",
            date="2026-12-20", archived="2026-12-20T21:10:00+08:00",
            project="/home/dev/github/AgentLodge", worker="lodge-db",
            task="优化 worker 队列索引性能并补 benchmark",
            tags=["perf"], process_turns=5,
        )
        self._write_history(
            "2026-12", "2026-12-20-cs1.md",
            date="2026-12-20", archived="2026-12-20T21:45:00+08:00",
            project="/home/dev/github/claudesec-wt-mem-insights", worker="as-mem",
            task="在 worktree 里重构 memory 索引和 BM25 检索，推 PR 到 main",
            tags=["feat"], process_turns=6,
        )
        self._write_history(
            "2026-12", "2026-12-21-cs2.md",
            date="2026-12-21", archived="2026-12-21T17:20:00+08:00",
            project="/home/dev/github/claudesec", worker="as-sub",
            task="delegated worker check should not skew user prompt avg length " + ("x" * 300),
            tags=["delegated"], delegated_by="as-mem", process_turns=4,
        )
        self._write_history(
            "2026-12", "2026-12-21-kfd1.md",
            date="2026-12-21", archived="2026-12-21T17:50:00+08:00",
            project="/home/dev/github/kfd", worker="kfd-arch",
            task="讨论一下 kfd 的 daemon 架构怎么拆分最合适",
            tags=["discuss"], mode="discuss",
            user_decisions="- 2026-12-21 用户决策：先拆核心模块",
            process_turns=4,
        )

        res = self.analyzer.analyze(persist=True)
        profile = res["profile"]
        activity = res["activity"]

        # Prompt brevity & code switching (delegated 300-char prompt excluded!)
        self.assertGreater(profile["avg_prompt_chars"], 15.0)
        self.assertLess(profile["avg_prompt_chars"], 85.0)
        self.assertEqual(profile["brevity_level"], "concise_imperative")
        terms_low = {t.lower() for t in profile["code_switching_terms"]}
        self.assertTrue({"worker", "pr", "worktree"}.issubset(terms_low))
        self.assertNotIn("never_read_gemini_sentinel", terms_low)

        # Queue adoption & auto-decide rates
        # 5 of 6 queue answers adopted (#39,#38,#37,#36,#34), 1 rejected (#35) => 5/6 = 0.83
        self.assertAlmostEqual(profile["recommend_adopt_rate"], 0.83, places=2)
        self.assertGreater(profile["auto_decide_rate"], 0.65)

        # Lessons top correction categories (spawn=3, push=1, route=1, status=1)
        self.assertEqual(profile["top_correction_categories"][0], {"category": "spawn", "count": 3})

        # Anti-patterns extracted from lessons
        joined_anti = "\n".join(profile["anti_patterns"])
        self.assertIn("不要估工时", joined_anti)
        self.assertIn("禁止孤立标点占位", joined_anti)

        # Activity breakdown
        self.assertEqual(activity["total_tasks"], 6)
        self.assertAlmostEqual(activity["autonomous_ratio"], 0.83, places=2)
        self.assertAlmostEqual(activity["discuss_ratio"], 0.17, places=2)
        self.assertGreater(activity["attention_leverage"], 1.5)

        # Worktree `claudesec-wt-mem-insights` merged cleanly into `claudesec`
        self.assertEqual(activity["top_projects"][0], {"project": "AgentLodge", "count": 3})
        self.assertEqual(activity["top_projects"][1], {"project": "claudesec", "count": 2})
        self.assertEqual(activity["top_projects"][2], {"project": "kfd", "count": 1})

        # Peak hours as [{hour, count}] objects sorted chronologically: 14, 17, 21
        self.assertEqual(
            activity["peak_hours"],
            [
                {"hour": 14, "count": 2},
                {"hour": 17, "count": 2},
                {"hour": 21, "count": 2},
            ],
        )

        # Report & profile persisted accurately
        report_text = Path(res["report_path"]).read_text(encoding="utf-8")
        self.assertIn("# User Communication & Attention Insights", report_text)
        self.assertIn("14:00 (2)", report_text)
        self.assertIn("AgentLodge", report_text)
        self.assertIn("spawn", report_text)
        self.assertEqual(gemini_path.read_text(encoding="utf-8"), "NEVER_READ_GEMINI_SENTINEL")

    def test_attention_leverage_higher_for_autonomous_than_discuss(self) -> None:
        auto_dir = Path(self.tmp.name) / "auto_state"
        disc_dir = Path(self.tmp.name) / "disc_state"

        # Build high-autonomy state
        a = UserInsightsAnalyzer(auto_dir)
        self.state_dir = auto_dir
        for i in range(4):
            self._write_history(
                "2026-12", f"2026-12-20-a{i}.md",
                date="2026-12-20", archived=f"2026-12-20T1{i}:00:00+08:00",
                project="/repo/AgentLodge", worker=f"auto-{i}",
                task="自主跑完构建和测试", process_turns=6,
            )

        # Build high-touch discuss state
        d = UserInsightsAnalyzer(disc_dir)
        self.state_dir = disc_dir
        for i in range(4):
            self._write_history(
                "2026-12", f"2026-12-20-d{i}.md",
                date="2026-12-20", archived=f"2026-12-20T1{i}:00:00+08:00",
                project="/repo/AgentLodge", worker=f"disc-{i}",
                task="讨论设计方案", mode="discuss", tags=["discuss"],
                user_decisions="- 2026-12-20 用户决策：确认方案",
                process_turns=2,
            )

        auto_res = a.analyze(persist=False)
        disc_res = d.analyze(persist=False)
        self.assertGreater(
            auto_res["activity"]["attention_leverage"],
            disc_res["activity"]["attention_leverage"],
        )

    def test_queue_only_and_malformed_files_do_not_crash(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        (self.state_dir / "queue.md").write_text(SAMPLE_QUEUE_MD, encoding="utf-8")
        # Add a non-frontmatter hand-written note in history
        (self.state_dir / "history" / "2026-12").mkdir(parents=True, exist_ok=True)
        (self.state_dir / "history" / "2026-12" / "2026-12-01-note.md").write_text(
            "just random text without frontmatter or headings\n",
            encoding="utf-8",
        )

        res = self.analyzer.analyze(persist=False)
        self.assertEqual(res["activity"]["total_tasks"], 0)
        self.assertAlmostEqual(res["profile"]["recommend_adopt_rate"], 0.83, places=2)
        self.assertGreater(res["profile"]["auto_decide_rate"], 0.0)

    def test_english_state_multimonth_peak_hours_and_memory_enrichment(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        # English queue.md and lessons.md
        (self.state_dir / "queue.md").write_text(
            "# Decision queue\n\n## Done\n\n"
            "- #1 [w1] 2026-11-10 User answered: yes, proceed with option A\n"
            "- #2 [w2] 2026-12-02 User answered: no, cancel the migration\n",
            encoding="utf-8",
        )
        (self.state_dir / "lessons.md").write_text(
            "# Lessons\n\n"
            "- 2026-11-15 · push · noisy ping · \"Never send status pings with no delta\"\n\n"
            "## Done\n\n"
            "- 2026-11-10 · route · wrong worker · \"Do not route infra tasks to frontend\"\n",
            encoding="utf-8",
        )
        # Memory enrichment + GEMINI.md sentinel inside memory/
        mem_dir = self.state_dir / "memory"
        mem_dir.mkdir(parents=True, exist_ok=True)
        (mem_dir / "GEMINI.md").write_text("MEM_GEMINI_SENTINEL", encoding="utf-8")
        (mem_dir / "pref_direct.md").write_text(
            "---\nname: pref_direct\ndescription: Prefer concise bullet points with file paths\ntype: preference\n---\nBody\n",
            encoding="utf-8",
        )
        (mem_dir / "fb_no_sleep.md").write_text(
            "---\nname: fb_no_sleep\ndescription: Avoid shell sleep loops for reminders\ntype: feedback\n---\nBody\n",
            encoding="utf-8",
        )

        # Multi-month history with 5 distinct hours (top 4 should be [9, 14, 18, 22])
        hour_schedule = [
            ("2026-11", "2026-11-01-a.md", "2026-11-01T09:10:00Z"),
            ("2026-11", "2026-11-02-b.md", "2026-11-02T09:40:00Z"),
            ("2026-11", "2026-11-03-c.md", "2026-11-03T14:05:00Z"),
            ("2026-12", "2026-12-01-d.md", "2026-12-01T14:25:00Z"),
            ("2026-12", "2026-12-02-e.md", "2026-12-02T18:00:00Z"),
            ("2026-12", "2026-12-03-f.md", "2026-12-03T18:30:00Z"),
            ("2026-12", "2026-12-04-g.md", "2026-12-04T22:15:00Z"),
            ("2026-12", "2026-12-05-h.md", "2026-12-05T22:45:00Z"),
            ("2026-12", "2026-12-06-i.md", "2026-12-06T03:00:00Z"),
        ]
        for month, fname, ts in hour_schedule:
            d = self.state_dir / "history" / month
            d.mkdir(parents=True, exist_ok=True)
            (d / fname).write_text(
                f"---\ndate: \"{ts[:10]}\"\narchived: \"{ts}\"\nproject: \"/repos/tether\"\n"
                f"worker: \"w-{fname[11]}\"\nstatus: \"DONE\"\ntags: [\"ops\"]\n---\n\n"
                "## Task\nCheck tether tunnel health and update PR\n\n"
                "## User decisions\nnone\n\n"
                "## Process\n```\n"
                f"=== {ts} worker→secretary\nTYPE: DONE\n```\n",
                encoding="utf-8",
            )

        res = self.analyzer.analyze(persist=False)
        self.assertEqual(res["activity"]["total_tasks"], 9)
        self.assertEqual(
            res["activity"]["peak_hours"],
            [
                {"hour": 9, "count": 2},
                {"hour": 14, "count": 2},
                {"hour": 18, "count": 2},
                {"hour": 22, "count": 2},
            ],
        )
        self.assertAlmostEqual(res["profile"]["recommend_adopt_rate"], 0.5, places=2)
        joined_anti = "\n".join(res["profile"]["anti_patterns"])
        self.assertIn("Never send status pings with no delta", joined_anti)
        self.assertIn("Avoid shell sleep loops for reminders", joined_anti)
        joined_prefs = "\n".join(res["profile"]["preferred_style"])
        self.assertIn("Prefer concise bullet points with file paths", joined_prefs)
        self.assertEqual((mem_dir / "GEMINI.md").read_text(encoding="utf-8"), "MEM_GEMINI_SENTINEL")

    def test_peak_hours_uneven_counts_and_symlink_protection(self) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir(parents=True, exist_ok=True)

        # External secret files targeted by symlinks
        ext_mem = outside / "secret_mem.txt"
        ext_mem.write_text(
            "---\nname: leak\ndescription: Never leak OUTSIDE_MEM_SECRET\ntype: feedback\n---\nBody\n",
            encoding="utf-8",
        )
        ext_hist = outside / "secret_hist.md"
        ext_hist.write_text(
            '---\ndate: "2026-12-20"\narchived: "2026-12-20T04:00:00Z"\nproject: "/outside/secret_proj"\n'
            'worker: "leak-w"\nstatus: "DONE"\n---\n\n## Task\nOUTSIDE_HIST_SECRET\n',
            encoding="utf-8",
        )
        ext_month_dir = outside / "2026-11"
        ext_month_dir.mkdir(parents=True, exist_ok=True)
        (ext_month_dir / "2026-11-10-leak.md").write_text(
            '---\ndate: "2026-11-10"\narchived: "2026-11-10T05:00:00Z"\nproject: "/outside/month_proj"\n'
            'worker: "leak-m"\nstatus: "DONE"\n---\n\n## Task\nOUTSIDE_MONTH_SECRET\n',
            encoding="utf-8",
        )
        ext_queue = outside / "secret_queue.md"
        ext_queue.write_text(
            "# Queue\n\n## Done\n\n- #1 [leak] 2026-12-20 User answered: ok OUTSIDE_QUEUE_SECRET\n",
            encoding="utf-8",
        )
        ext_lessons = outside / "secret_lessons.md"
        ext_lessons.write_text(
            "# Lessons\n\n- 2026-12-20 · leakcat · bad · \"Never expose OUTSIDE_LESSONS_SECRET\"\n",
            encoding="utf-8",
        )

        # GEMINI.md sentinel
        gemini_path = self.state_dir / "GEMINI.md"
        gemini_path.write_text(
            "---\nname: gemini\ndescription: Never leak GEMINI_INSIGHTS_SECRET\ntype: feedback\n---\nBody\n",
            encoding="utf-8",
        )

        # Plant symlinks across memory/, history/, queue.md, lessons.md
        mem_dir = self.state_dir / "memory"
        mem_dir.mkdir(parents=True, exist_ok=True)
        (mem_dir / "leak_ext.md").symlink_to(ext_mem)
        (mem_dir / "leak_gemini.md").symlink_to(Path("..") / "GEMINI.md")

        hist_dir = self.state_dir / "history"
        (hist_dir / "2026-12").mkdir(parents=True, exist_ok=True)
        (hist_dir / "2026-12" / "2026-12-20-leak.md").symlink_to(ext_hist)
        (hist_dir / "2026-11").symlink_to(ext_month_dir)

        (self.state_dir / "queue.md").symlink_to(ext_queue)
        (self.state_dir / "lessons.md").symlink_to(ext_lessons)

        # Legitimate tasks with uneven hour counts: hour 14 (3 tasks), hour 9 (2 tasks), hour 21 (1 task)
        for idx, ts in enumerate([
            "2026-12-18T14:05:00Z",
            "2026-12-19T14:15:00Z",
            "2026-12-20T14:45:00Z",
            "2026-12-18T09:10:00Z",
            "2026-12-19T09:30:00Z",
            "2026-12-20T21:00:00Z",
        ]):
            self._write_history(
                "2026-12", f"2026-12-20-legit-{idx}.md",
                date="2026-12-20", archived=ts,
                project="/repo/agentsec", worker=f"w-{idx}",
                task="修复单测并推送 PR",
            )

        res = self.analyzer.analyze(persist=True)
        serialized = json.dumps(res, ensure_ascii=False)
        report_text = Path(res["report_path"]).read_text(encoding="utf-8")

        for sentinel in (
            "OUTSIDE_MEM_SECRET",
            "OUTSIDE_HIST_SECRET",
            "OUTSIDE_MONTH_SECRET",
            "OUTSIDE_QUEUE_SECRET",
            "OUTSIDE_LESSONS_SECRET",
            "GEMINI_INSIGHTS_SECRET",
            "leakcat",
            "secret_proj",
            "month_proj",
        ):
            self.assertNotIn(sentinel, serialized)
            self.assertNotIn(sentinel, report_text)

        self.assertEqual(res["activity"]["total_tasks"], 6)
        self.assertEqual(
            res["activity"]["peak_hours"],
            [
                {"hour": 9, "count": 2},
                {"hour": 14, "count": 3},
                {"hour": 21, "count": 1},
            ],
        )
        self.assertIn("14:00 (3)", report_text)
        self.assertEqual(res["profile"]["top_correction_categories"], [])
        self.assertEqual(res["profile"]["recommend_adopt_rate"], 0.0)


if __name__ == "__main__":
    unittest.main()
