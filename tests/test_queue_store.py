"""Unit & concurrency tests for `core.queue_store.QueueStore`."""
from __future__ import annotations

import concurrent.futures
import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path

from core.queue_store import QueueStore, parse_queue_line, repair_queue_lines


REAL_QUEUE_ZH = """# 决策队列

说明文本。

## 记录

- #10 [idea-w] 以后可以加暗黑主题

## 搁置

- #20 [later-w] Telegram 机器人支持（低）

## 待问（按优先级）

- #104 [as-tmux-core] 是否启用 pause-after=5？（高）
- #105 [x] 简短 worker 名 x 不应误判为复选框（中）
- [unnumbered] 还没编号的问题

## 待答

- #83 [pricing] 2026-10-20 已问：余额不足怎么办？

## 已处理

- #104 [old-w] 2026-10-01 用户答：先不启用
- #12@2026-10-15 [web] 用户答：选方案 B
- #12@old [legacy] 旧格式无日期
"""

REAL_NOTICES_ZH = """# 待办事项

## 待办

- #52 [review] 去 review 窗口说 push
- #54 装浏览器扩展

## 已完成

- #7 [old] 2026-10-02 重启服务
- #7@2026-09-01 [older] 更早的同号待办
"""


class QueueStoreParsingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}), encoding="utf-8")
        self.store = QueueStore(self.home)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_empty_home_returns_empty_structures(self) -> None:
        self.assertEqual(
            self.store.load_queue(),
            {"todo": [], "doing": [], "later": [], "ideas": [], "done": []},
        )
        self.assertEqual(self.store.load_notices(), {"open": [], "done": []})

    def test_load_real_checkbox_free_queue_and_retired_items(self) -> None:
        (self.home / "queue.md").write_text(REAL_QUEUE_ZH, encoding="utf-8")
        q = self.store.load_queue()

        self.assertEqual(set(q.keys()), {"todo", "doing", "later", "ideas", "done"})
        self.assertEqual(len(q["ideas"]), 1)
        self.assertEqual(q["ideas"][0]["num"], 10)
        self.assertEqual(q["ideas"][0]["worker"], "idea-w")
        self.assertEqual(q["ideas"][0]["text"], "以后可以加暗黑主题")

        self.assertEqual(len(q["later"]), 1)
        self.assertEqual(q["later"][0]["num"], 20)
        self.assertEqual(q["later"][0]["priority"], "low")
        self.assertEqual(q["later"][0]["text"], "Telegram 机器人支持")

        self.assertEqual(len(q["todo"]), 3)
        self.assertEqual(q["todo"][0], {
            "num": 104,
            "archived_date": None,
            "worker": "as-tmux-core",
            "text": "是否启用 pause-after=5？",
            "priority": "high",
            "asked_at": None,
            "raw_line": "- #104 [as-tmux-core] 是否启用 pause-after=5？（高）",
        })
        # Worker literally named [x] must not be eaten as a checkbox
        self.assertEqual(q["todo"][1]["num"], 105)
        self.assertEqual(q["todo"][1]["worker"], "x")
        self.assertEqual(q["todo"][1]["priority"], "medium")
        self.assertIsNone(q["todo"][2]["num"])
        self.assertEqual(q["todo"][2]["worker"], "unnumbered")

        self.assertEqual(len(q["doing"]), 1)
        self.assertEqual(q["doing"][0]["num"], 83)
        self.assertEqual(q["doing"][0]["worker"], "pricing")
        self.assertEqual(q["doing"][0]["asked_at"], "2026-10-20")
        self.assertEqual(q["doing"][0]["text"], "余额不足怎么办？")

        self.assertEqual(len(q["done"]), 3)
        self.assertEqual(q["done"][0]["num"], 104)
        self.assertIsNone(q["done"][0]["archived_date"])
        self.assertEqual(q["done"][1]["num"], 12)
        self.assertEqual(q["done"][1]["archived_date"], "2026-10-15")
        self.assertEqual(q["done"][1]["worker"], "web")
        self.assertEqual(q["done"][1]["text"], "用户答：选方案 B")
        self.assertEqual(q["done"][2]["num"], 12)
        self.assertEqual(q["done"][2]["archived_date"], "old")

    def test_english_headings_and_legacy_heading_aliases(self) -> None:
        (self.home / "queue.md").write_text("""# Decision queue

## Ideas
- #1 [w] note one

## Backlog
- #2 [w] later item (low)

## To ask (by priority)
- #3 [w] urgent question (high)

## 已问未答
- #4 [w] 2026-11-01 asked: waiting for answer

## Done
- #5@2026-10-30 [w] user answered: yes
""", encoding="utf-8")
        q = self.store.load_queue()
        self.assertEqual(q["ideas"][0]["num"], 1)
        self.assertEqual(q["later"][0]["priority"], "low")
        self.assertEqual(q["todo"][0]["priority"], "high")
        self.assertEqual(q["doing"][0]["asked_at"], "2026-11-01")
        self.assertEqual(q["doing"][0]["text"], "waiting for answer")
        self.assertEqual(q["done"][0]["archived_date"], "2026-10-30")

    def test_legacy_checkbox_prefix_tolerated_before_number(self) -> None:
        item = parse_queue_line("- [ ] #42 [bot] old checkbox item (med)")
        self.assertIsNotNone(item)
        assert item is not None
        self.assertEqual(item["num"], 42)
        self.assertEqual(item["worker"], "bot")
        self.assertEqual(item["priority"], "medium")
        self.assertEqual(item["text"], "old checkbox item")

    def test_repair_damaged_line_numbers_and_doubled_sections(self) -> None:
        damaged = "\n".join([
            "  1\t## 待问（按优先级）",
            "  2\t- #74 [runner] 问题一（低）",
            "  3\t## 已处理",
            "  4\t- #71 [old] 2026-10-20 用户答：A",
            "## 待问",
            "- #93 [feature] 问题二（高）",
            "## 已处理",
            "- #100 [new] 2026-10-24 用户答：B",
        ])
        (self.home / "queue.md").write_text(damaged, encoding="utf-8")
        lines, problems = repair_queue_lines(damaged.splitlines())
        self.assertEqual(len(problems), 2)
        q = self.store.load_queue()
        self.assertEqual([i["num"] for i in q["todo"]], [74, 93])
        self.assertEqual([i["num"] for i in q["done"]], [100, 71])  # newest first

        # Mutation repairs and writes backup of damaged file
        self.store.decide_item(74, "删掉", today="2026-12-22")
        backups = list((self.home / "backups").glob("queue-*.md"))
        self.assertEqual(len(backups), 1)
        reloaded = self.store.load_queue()
        self.assertEqual([i["num"] for i in reloaded["todo"]], [93])
        self.assertEqual(reloaded["done"][0]["num"], 74)
        self.assertIn("用户答：删掉", reloaded["done"][0]["text"])


class QueueStoreMutationAndWrapTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}), encoding="utf-8")
        self.store = QueueStore(self.home)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_decide_item_retires_existing_done_same_number(self) -> None:
        (self.home / "queue.md").write_text(REAL_QUEUE_ZH, encoding="utf-8")
        moved = self.store.decide_item(104, "启用 pause-after=5", move_to="done", today="2026-12-22")
        self.assertEqual(moved["num"], 104)
        self.assertEqual(moved["section"], "done")
        self.assertEqual(moved["previous_section"], "todo")
        self.assertIn("2026-12-22 用户答：启用 pause-after=5", moved["raw_line"])

        raw = (self.home / "queue.md").read_text(encoding="utf-8")
        # Old #104 in 已处理 was retired to #104@2026-10-01
        self.assertIn("- #104@2026-10-01 [old-w] 用户答：先不启用", raw)
        # New #104 sits at top of 已处理
        q = self.store.load_queue()
        self.assertEqual(q["done"][0]["num"], 104)
        self.assertIsNone(q["done"][0]["archived_date"])
        self.assertEqual(q["done"][1]["num"], 104)
        self.assertEqual(q["done"][1]["archived_date"], "2026-10-01")
        # Removed from todo
        self.assertNotIn(104, [i["num"] for i in q["todo"]])

    def test_decide_item_move_to_doing_and_later_and_missing(self) -> None:
        (self.home / "queue.md").write_text(REAL_QUEUE_ZH, encoding="utf-8")
        asked = self.store.decide_item(105, "", move_to="doing", today="2026-12-22")
        self.assertEqual(asked["section"], "doing")
        self.assertEqual(asked["asked_at"], "2026-12-22")

        # Moving back to later strips asked_at
        deferred = self.store.decide_item(105, "下周再看", move_to="backlog")
        self.assertEqual(deferred["section"], "later")
        self.assertIsNone(deferred["asked_at"])
        self.assertIn("下周再看", deferred["text"])

        with self.assertRaises(KeyError):
            self.store.decide_item(9999, "不存在")

    def test_decide_item_blocks_open_notice_number_even_when_old_done_queue_exists(self) -> None:
        (self.home / "queue.md").write_text(
            "# 决策队列\n\n## 待问（按优先级）\n\n## 已处理\n\n- #52 [old] 2026-10-01 用户答：旧决策\n",
            encoding="utf-8",
        )
        (self.home / "notices.md").write_text(REAL_NOTICES_ZH, encoding="utf-8")
        with self.assertRaises(ValueError) as ctx:
            self.store.decide_item(52, "误当成决策")
        self.assertIn("complete_notice(52)", str(ctx.exception))

    def test_nested_locked_reentrancy_does_not_deadlock(self) -> None:
        with self.store._locked():
            with self.store._locked():
                item = self.store.add_queue_item("嵌套锁内写入", worker="reentrant")
        self.assertEqual(item["num"], 1)
        # Outer lock was cleanly released and can be re-acquired
        with self.store._locked():
            q = self.store.load_queue()
        self.assertEqual(len(q["todo"]), 1)

    def test_wrap_around_and_cross_file_retirement(self) -> None:
        (self.home / "config.json").write_text(
            json.dumps({"language": "zh", "queue_max_number": 4}), encoding="utf-8"
        )
        (self.home / "queue.md").write_text("""# 决策队列

## 记录

- #1 [w] 记录

## 搁置

## 待问（按优先级）

- #2 [w] 待问（中）

## 待答

## 已处理

- #3 [qold] 2026-10-10 用户答：旧队列
""", encoding="utf-8")
        (self.home / "notices.md").write_text("""# 待办事项

## 待办

- #4 [w] 未完成待办

## 已完成

- #3 [nold] 2026-10-11 旧待办
""", encoding="utf-8")
        (self.home / "queue.last").write_text("4\n", encoding="utf-8")

        # Wraps past 4 -> skips #1 (ideas), #2 (todo), #4 (open notice), picks #3!
        added = self.store.add_queue_item("新问题", worker="alpha", priority="high")
        self.assertEqual(added["num"], 3)
        self.assertEqual(added["worker"], "alpha")
        self.assertEqual(added["priority"], "high")

        # Both old closed #3 entries (in queue.md and notices.md) were retired
        q_raw = (self.home / "queue.md").read_text(encoding="utf-8")
        n_raw = (self.home / "notices.md").read_text(encoding="utf-8")
        self.assertIn("- #3@2026-10-10 [qold] 用户答：旧队列", q_raw)
        self.assertIn("- #3@2026-10-11 [nold] 旧待办", n_raw)

        # Now all 1..4 are open -> overflow allocates #5 cleanly
        overflow = self.store.add_notice("全满后的溢出待办", worker="beta")
        self.assertEqual(overflow["num"], 5)

        # Complete notice #4 -> next allocation wraps back into 1..4 and reuses #4
        done_notice = self.store.complete_notice(4, today="2026-12-22")
        self.assertEqual(done_notice["num"], 4)
        self.assertEqual(done_notice["done_date"], "2026-12-22")

        reused = self.store.add_queue_item("复用四号", worker="gamma")
        self.assertEqual(reused["num"], 4)
        self.assertIn("- #4@2026-12-22 [w] 未完成待办", (self.home / "notices.md").read_text(encoding="utf-8"))

    def test_notices_load_add_complete_and_errors(self) -> None:
        (self.home / "notices.md").write_text(REAL_NOTICES_ZH, encoding="utf-8")
        loaded = self.store.load_notices()
        self.assertEqual([n["num"] for n in loaded["open"]], [52, 54])
        self.assertEqual(loaded["open"][0]["worker"], "review")
        self.assertIsNone(loaded["open"][1]["worker"])
        self.assertEqual(loaded["done"][0]["num"], 7)
        self.assertEqual(loaded["done"][0]["done_date"], "2026-10-02")
        self.assertEqual(loaded["done"][1]["archived_date"], "2026-09-01")

        done52 = self.store.complete_notice(52, today="2026-12-22")
        self.assertEqual(done52["num"], 52)
        self.assertEqual(done52["section"], "done")
        self.assertEqual(done52["done_date"], "2026-12-22")

        with self.assertRaises(ValueError):
            self.store.complete_notice(52)
        with self.assertRaises(KeyError):
            self.store.complete_notice(999)

    def test_concurrent_thread_writes_preserve_unique_numbers_and_integrity(self) -> None:
        (self.home / "config.json").write_text(
            json.dumps({"language": "zh", "queue_max_number": 999}), encoding="utf-8"
        )
        total = 24

        def worker_fn(idx: int) -> int:
            store = QueueStore(self.home)
            if idx % 3 == 0:
                res = store.add_notice(f"notice task {idx}", worker=f"w{idx}")
            else:
                res = store.add_queue_item(f"question {idx}", worker=f"w{idx}", priority="medium")
            return int(res["num"])

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            nums = list(pool.map(worker_fn, range(total)))

        self.assertEqual(len(nums), total)
        self.assertEqual(len(set(nums)), total, f"duplicate numbers allocated: {nums}")
        self.assertEqual(sorted(nums), list(range(1, total + 1)))

        q = self.store.load_queue()
        n = self.store.load_notices()
        self.assertEqual(len(q["todo"]), 16)
        self.assertEqual(len(n["open"]), 8)

    def test_interop_with_bin_agentsec_queue_doctor(self) -> None:
        """Files created and mutated by QueueStore must pass `bin/agentsec queue doctor` cleanly."""
        from test_external_sessions import load

        cs = load(self.home)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}), encoding="utf-8")

        i1 = self.store.add_queue_item("第一个决策", worker="w1", priority="high")
        i2 = self.store.add_queue_item("第二个决策", worker="w2", section="doing")
        self.store.add_queue_item("记个想法", worker="w3", section="ideas")
        self.store.add_queue_item("先搁置", worker="w4", section="later")
        self.store.decide_item(i1["num"], "采用方案 A")

        # Verify bin/agentsec's queue_items sees the exact remaining open items
        open_items = cs.queue_items(cs.queue_text())
        open_nums = {num for _, num, *_ in open_items}
        self.assertEqual(open_nums, {i2["num"], 3, 4})

        # Verify no repair problems exist
        raw = (self.home / "queue.md").read_text(encoding="utf-8").splitlines()
        _, problems = cs.repair_queue(raw)
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
