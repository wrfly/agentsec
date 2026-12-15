"""Compact default outputs for high-frequency secretary CLI calls & hooks:
- `claudesec status`: default folds shelved workers to 1-line summary, caps reminders, and
  summarizes external agents on 1 line; `--active`, `--shelved`, `--shelved-limit N`, and
  `--all` provide focused or full legacy views.
- `claudesec queue list`: default shows only To ask / Waiting and folds Backlog / Ideas into
  a count summary; `--all` shows every open item.
- `claudesec peek`: default drops pure TUI horizontal dividers & block-art lines while keeping
  prompts, CC suggestions, status bars and errors; `--raw` keeps unfiltered lines.
- `take_progress` / PreInvocation hooks / `cmd_shelve`: concise framing & line cap.

    PYTHONPATH=tests python3 -m unittest tests/test_status_slim.py
"""
import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from test_external_sessions import load


class StatusSlimTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.cs = load(self.home)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}))
        self.cs.external_sessions = lambda: []
        self.cs.alive_windows = lambda: {"@1"}
        self.cs.spend_today_line = lambda **kw: "今天花费：秘书 $1.0 · 全部 $5.0 · agy 额度 5h 90%"
        self.cs.worker_usage = lambda workers: {n: None for n in workers}
        self.cs.worker_moneys = lambda workers: {n: "$0.1" for n in workers}

    def tearDown(self):
        self.tmp.cleanup()

    def _seed_registry(self, shelved_count=20):
        workers = {
            "act1": {
                "status": "PROGRESS",
                "dir": "/tmp/proj-act",
                "model": "sonnet",
                "task": "doing active task",
                "last_summary": "running checks",
                "window": "@1",
            },
        }
        for i in range(1, shelved_count + 1):
            workers[f"sh-{i:03d}"] = {
                "status": "SHELVED",
                "dir": f"/tmp/proj-{i:03d}",
                "model": "sonnet",
                "shelved_at": f"2026-12-{(i % 20) + 1:02d}T10:00:00+08:00",
                "shelf_summary": f"summary for shelved worker #{i:03d} " + ("detail " * 6),
                "window": None,
            }
        # Ensure highest indices are strictly the newest
        for offset in range(min(5, shelved_count)):
            idx = shelved_count - offset
            workers[f"sh-{idx:03d}"]["shelved_at"] = f"2026-12-28T{23 - offset:02d}:00:00+08:00"
        (self.home / "registry.json").write_text(json.dumps({"focus": "act1", "workers": workers}))

    def _seed_reminders(self, count=6):
        items = []
        for i in range(1, count + 1):
            items.append({
                "id": f"r{i}",
                "due": f"2099-01-{i:02d}T09:00:00+08:00",
                "target": "secretary",
                "text": f"reminder item #{i} details",
                "every": None,
                "status": "pending",
                "created_at": "2026-12-16T00:00:00+08:00",
            })
        (self.home / "reminders.json").write_text(json.dumps({"next_id": count + 1, "items": items}))

    def _capture_status(self, **flags):
        ns = SimpleNamespace(
            all=flags.get("all", False),
            shelved=flags.get("shelved", False),
            active=flags.get("active", False),
            shelved_limit=flags.get("shelved_limit", None),
        )
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cs.cmd_status(ns)
        return buf.getvalue()

    def test_status_default_folds_shelved_caps_reminders_and_compacts_agents(self):
        self._seed_registry(shelved_count=20)
        self._seed_reminders(count=6)
        usage_calls = []
        orig_usage = self.cs.worker_usage

        def track_usage(workers):
            usage_calls.append(set(workers.keys()))
            return orig_usage(workers)

        self.cs.worker_usage = track_usage

        out = self._capture_status()
        # Active worker and spend line present
        self.assertIn("act1", out)
        self.assertIn("今天花费", out)
        # Shelved folded: total + 3 most recent names, older names omitted
        self.assertIn("搁置：共 20 个", out)
        self.assertIn("sh-020", out)
        self.assertIn("sh-019", out)
        self.assertIn("sh-018", out)
        self.assertNotIn("sh-001", out)
        self.assertNotIn("summary for shelved worker #020", out)
        # worker_usage was NOT computed for the 20 folded shelved workers
        self.assertEqual(usage_calls, [{"act1"}])
        # Reminders capped to STATUS_REMINDERS_LIMIT (3)
        self.assertIn("定时任务（共 6 条，仅列最近 3 条", out)
        self.assertIn("r1", out)
        self.assertIn("r3", out)
        self.assertNotIn("r4", out)
        # Compact single-line agents summary (not verbose multi-line blocks)
        self.assertIn("可用 agent：", out)
        self.assertIn("claudesec status --all", out)
        self.assertNotIn("config.json 里", out)

    def test_status_all_prints_full_shelved_reminders_and_verbose_agents(self):
        self._seed_registry(shelved_count=12)
        self._seed_reminders(count=6)
        out = self._capture_status(all=True)
        for i in range(1, 13):
            self.assertIn(f"sh-{i:03d}", out)
        for i in range(1, 7):
            self.assertIn(f"r{i}", out)
        self.assertNotIn("可用 agent：", out)
        self.assertIn("worker：", out)

    def test_status_shelved_expands_only_shelved_table(self):
        self._seed_registry(shelved_count=12)
        self._seed_reminders(count=6)
        out = self._capture_status(shelved=True)
        for i in range(1, 13):
            self.assertIn(f"sh-{i:03d}", out)
        # Reminders and agents stay compact without --all
        self.assertIn("定时任务（共 6 条，仅列最近 3 条", out)
        self.assertIn("可用 agent：", out)

    def test_status_shelved_limit_controls_rows(self):
        self._seed_registry(shelved_count=12)
        out = self._capture_status(shelved_limit=2)
        self.assertIn("共 12 个，仅列最近 2 个", out)
        self.assertIn("sh-012", out)
        self.assertIn("sh-011", out)
        self.assertNotIn("sh-001", out)

        out0 = self._capture_status(shelved_limit=0)
        self.assertIn("搁置：共 12 个", out0)
        self.assertNotIn("仅列最近 0 个", out0)

    def test_status_active_prints_only_active_workers_and_spend(self):
        self._seed_registry(shelved_count=12)
        self._seed_reminders(count=6)
        (self.home / "notices.md").write_text("# 待办事项\n\n## 待办\n\n- #1 验收\n\n## 已完成\n")
        out = self._capture_status(active=True)
        self.assertIn("act1", out)
        self.assertIn("今天花费", out)
        self.assertNotIn("搁置", out)
        self.assertNotIn("定时任务", out)
        self.assertNotIn("待办事项", out)
        self.assertNotIn("可用 agent", out)

    def test_status_conflicting_or_negative_flags_exit(self):
        with self.assertRaises(SystemExit):
            self._capture_status(active=True, all=True)
        with self.assertRaises(SystemExit):
            self._capture_status(active=True, shelved=True)
        with self.assertRaises(SystemExit):
            self._capture_status(active=True, shelved_limit=5)
        with self.assertRaises(SystemExit):
            self._capture_status(shelved_limit=-1)

    def test_status_english_has_no_chinese(self):
        (self.home / "config.json").write_text(json.dumps({"language": "en"}))
        self.cs.lang.cache_clear()
        self.cs.spend_today_line = lambda **kw: "Spent today: secretary $1.0 · everything $5.0"
        self._seed_registry(shelved_count=10)
        self._seed_reminders(count=5)
        for flags in ({}, {"all": True}, {"shelved": True}, {"active": True}, {"shelved_limit": 2}):
            out = self._capture_status(**flags)
            bad = [c for c in out if "\u4e00" <= c <= "\u9fff"]
            self.assertEqual(bad, [], f"unexpected Chinese in English status ({flags}): {out}")


class QueueListSlimTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.cs = load(self.home)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}))
        (self.home / "queue.md").write_text(
            "# 决策队列\n\n"
            "## 待问\n\n"
            "- #1 [w1] 要不要发版？\n\n"
            "## 待答\n\n"
            "- #2 [w2] 选方案 A 还是 B？ （2026-12-15 问过）\n\n"
            "## 搁置\n\n"
            "- #3 [w3] 先放着的议题 1\n"
            "- #4 [w4] 先放着的议题 2\n\n"
            "## 记录\n\n"
            "- #5 [w5] 以后再做的 P2 1\n"
            "- #6 [w6] 以后再做的 P2 2\n"
            "- #7 [w7] 以后再做的 P2 3\n\n"
            "## 已处理\n\n"
            "- #8 [w8] 2026-12-10 已定\n"
        )

    def tearDown(self):
        self.tmp.cleanup()

    def _run_queue_list(self, older=None, include_all=False):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.cs.queue_list(older=older, include_all=include_all)
        return buf.getvalue()

    def test_queue_list_default_folds_backlog_and_ideas(self):
        out = self._run_queue_list()
        self.assertIn("#1", out)
        self.assertIn("#2", out)
        self.assertNotIn("#3", out)
        self.assertNotIn("#5", out)
        self.assertIn("搁置 2 条", out)
        self.assertIn("记录 3 条", out)
        self.assertIn("claudesec queue list --all", out)

    def test_queue_list_all_includes_backlog_and_ideas(self):
        out = self._run_queue_list(include_all=True)
        for num in ("#1", "#2", "#3", "#4", "#5", "#6", "#7"):
            self.assertIn(num, out)
        self.assertNotIn("claudesec queue list --all", out)

    def test_queue_list_when_only_passive_items_exist(self):
        (self.home / "queue.md").write_text(
            "# 决策队列\n\n## 待问\n\n## 待答\n\n## 搁置\n\n- #3 [w3] 先放着\n\n## 记录\n\n- #5 [w5] 记一下\n\n## 已处理\n"
        )
        out = self._run_queue_list()
        self.assertIn("没有待问 / 待答的条目", out)
        self.assertIn("搁置 1 条", out)
        self.assertIn("记录 1 条", out)

    def test_queue_list_english_has_no_chinese(self):
        (self.home / "config.json").write_text(json.dumps({"language": "en"}))
        self.cs.lang.cache_clear()
        (self.home / "queue.md").write_text(
            "# Decision queue\n\n"
            "## To ask\n\n"
            "- #1 [w1] Should we ship?\n\n"
            "## Waiting\n\n"
            "- #2 [w2] Option A or B? (asked 2026-12-15)\n\n"
            "## Backlog\n\n"
            "- #3 [w3] Deferred item 1\n"
            "- #4 [w4] Deferred item 2\n\n"
            "## Ideas\n\n"
            "- #5 [w5] Later idea 1\n"
            "- #6 [w6] Later idea 2\n"
            "- #7 [w7] Later idea 3\n\n"
            "## Done\n"
        )
        out = self._run_queue_list()
        self.assertIn("2 backlog", out)
        self.assertIn("3 ideas", out)
        bad = [c for c in out if "\u4e00" <= c <= "\u9fff"]
        self.assertEqual(bad, [], f"unexpected Chinese in English queue list: {out}")


class PeekAndHookSlimTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.cs = load(self.home)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}))
        (self.home / "registry.json").write_text(json.dumps({"focus": None, "workers": {
            "w": {"status": "PROGRESS", "dir": "/tmp", "task": "t", "agent": "agy", "session": "s1", "window": "@2"},
        }}))

    def tearDown(self):
        self.tmp.cleanup()

    def test_peek_drops_dividers_and_block_art_but_keeps_content_and_raw_mode(self):
        screen = "\n".join([
            "  ▄▀▀      ▀▀▄  ",
            "─" * 100,
            "● Bash(go test ./...)   ",
            "Error: build failed on line 42",
            "❯ 【CC 建议，不是用户输入】continue",
            "═" * 80,
            "auto · Gemini 4 Neon (High) │ ctx 48%",
        ])
        fake_host = SimpleNamespace(capture_screen=lambda *a, **k: screen)
        with mock.patch.object(self.cs, "host_for", return_value=fake_host), \
                mock.patch.object(self.cs, "_worker_alive", return_value=True), \
                mock.patch.object(self.cs, "agent_running", return_value=True), \
                mock.patch.object(self.cs, "worker_busy", return_value=False):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.cs.cmd_peek(SimpleNamespace(name="w", n=15, raw=False))
            slim = buf.getvalue()
            self.assertNotIn("─" * 10, slim)
            self.assertNotIn("═" * 10, slim)
            self.assertNotIn("▄▀▀", slim)
            self.assertIn("Error: build failed on line 42", slim)
            self.assertIn("【CC 建议，不是用户输入】", slim)
            self.assertIn("auto · Gemini 4 Neon", slim)
            # Trailing spaces stripped
            for line in slim.splitlines():
                self.assertEqual(line, line.rstrip())

            buf_raw = io.StringIO()
            with contextlib.redirect_stdout(buf_raw):
                self.cs.cmd_peek(SimpleNamespace(name="w", n=15, raw=True))
            raw_out = buf_raw.getvalue()
            self.assertIn("─" * 100, raw_out)
            self.assertIn("▄▀▀", raw_out)

    def test_take_progress_truncates_to_progress_line_max(self):
        long_did = "A" * 150
        long_next = "B" * 150
        inbox = self.home / self.cs.PROGRESS_INBOX
        inbox.write_text(json.dumps({
            "name": "w",
            "at": "2026-12-16T01:00:00+08:00",
            "text": f"TYPE: PROGRESS\nDID: {long_did}\nNEXT: {long_next}\n",
        }) + "\n")
        lines = self.cs.take_progress()
        self.assertEqual(len(lines), 1)
        body = lines[0].split("] ", 1)[1]
        self.assertLessEqual(len(body), self.cs.PROGRESS_LINE_MAX)
        self.assertTrue(body.endswith("…"))

    def test_cli_argparse_accepts_new_flags(self):
        # Verify CLI parser wiring directly via subprocess --help on subcommands
        import subprocess
        script = str(Path(self.cs.__file__).resolve())
        for args, expected in (
            (["status", "--help"], ("--all", "--shelved", "--shelved-limit", "--active")),
            (["queue", "list", "--help"], ("--all", "--older")),
            (["peek", "--help"], ("--raw",)),
        ):
            r = subprocess.run([sys.executable, script, *args], capture_output=True, text=True, check=True)
            for flag in expected:
                self.assertIn(flag, r.stdout)


if __name__ == "__main__":
    unittest.main()
