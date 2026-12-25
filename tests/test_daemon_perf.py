"""Unit tests for backend daemon performance optimizations (P0-3, P1-1, P1-2):
- `UsageMetricsCollector`: 30s TTL cache, history YYYY-MM / YYYY-MM-DD pruning,
  bounded `_history_cache`, and cached safe-path checks without breaking symlink safety.
- `UmbSqliteStore.sync_from_legacy_events`: O(1) skip when unchanged, in-place status
  transition detection, and incremental new-file import.
- `AgentSecDaemon.state_snapshot`: slimmed `queue.done` / `notices.done` / `recent_events`
  with `done_total` + `?full=1` full history + no duplicate `load_queue` reads.
- `AgentSecDaemon._poll_once`: `spinner_text` visual-frame debounce, `state.updated`
  2s coalescing throttle with immediate push for `prompt_dialog` / `status` transitions,
  and single-fork `tmux list-panes -a` batching (preserving `tmux -CC` compatibility).
"""
from __future__ import annotations

import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest import mock
import urllib.request

from core.daemon import (
    AgentSecDaemon,
    STATE_EVENT_TEXT_MAX_CHARS,
    STATE_NOTICES_DONE_LIMIT,
    STATE_QUEUE_DONE_LIMIT,
    STATE_RECENT_EVENTS_LIMIT,
    _normalize_spinner_text_for_diff,
)
from core.queue_store import QueueStore
from core.transcript_streamer import TranscriptStreamer
from core.umb_store import UmbSqliteStore
from core.usage_metrics import UsageMetricsCollector


def _http_get_json(url: str, token: str) -> dict:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.loads(resp.read().decode("utf-8"))


class UsageMetricsPerfTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-perf-usage-")
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.agy_dir = self.root / "agy"
        self.claude_dir = self.root / "claude"
        self.codex_dir = self.root / "codex"
        for d in (self.home, self.agy_dir, self.claude_dir, self.codex_dir):
            d.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_claude_usage(
        self,
        sid: str,
        iso_ts: str,
        inp: int,
        cr: int,
        out: int,
        *,
        msg_id: str = "m1",
        append: bool = False,
    ) -> Path:
        proj = self.claude_dir / "projects" / "demo"
        proj.mkdir(parents=True, exist_ok=True)
        p = proj / f"{sid}.jsonl"
        line = (
            json.dumps({
                "type": "assistant",
                "timestamp": iso_ts,
                "message": {
                    "id": msg_id,
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": inp,
                        "cache_creation_input_tokens": 0,
                        "cache_read_input_tokens": cr,
                        "output_tokens": out,
                    },
                },
            })
            + "\n"
        )
        if append and p.exists():
            with open(p, "a", encoding="utf-8") as fh:
                fh.write(line)
        else:
            p.write_text(line, encoding="utf-8")
        return p

    def test_collect_today_summary_ttl_cache_and_invalidation(self) -> None:
        now_dt = dt.datetime(2026, 12, 25, 14, 0, 0).astimezone()
        iso_now = now_dt.isoformat()
        tp = self._write_claude_usage("ttl-sid", iso_now, 10_000, 90_000, 1_000, msg_id="m1")

        collector = UsageMetricsCollector(today_summary_ttl_sec=30.0)
        sources = [{"engine": "claude", "session_id": "ttl-sid", "transcript_path": str(tp)}]

        mono = [1000.0]
        with mock.patch("core.usage_metrics.time.monotonic", side_effect=lambda: mono[0]):
            s1 = collector.collect_today_summary(
                home=self.home,
                session_sources=sources,
                agy_dir=self.agy_dir,
                claude_dirs=[self.claude_dir],
                codex_dirs=[self.codex_dir],
                now_dt=now_dt,
            )
            self.assertEqual(s1["tokens_today"], 101_000)

            # Append a new turn on disk; within 30s TTL cache must serve cached value without rescanning
            self._write_claude_usage("ttl-sid", iso_now, 10_000, 90_000, 1_000, msg_id="m2", append=True)
            mono[0] = 1015.0
            with mock.patch.object(collector, "_collect_raw_session", wraps=collector._collect_raw_session) as spy_raw:
                s2 = collector.collect_today_summary(
                    home=self.home,
                    session_sources=sources,
                    agy_dir=self.agy_dir,
                    claude_dirs=[self.claude_dir],
                    codex_dirs=[self.codex_dir],
                    now_dt=now_dt,
                )
                self.assertEqual(spy_raw.call_count, 0)
            self.assertEqual(s2["tokens_today"], 101_000)

            # force_refresh=True bypasses TTL and picks up appended turn
            s3 = collector.collect_today_summary(
                home=self.home,
                session_sources=sources,
                agy_dir=self.agy_dir,
                claude_dirs=[self.claude_dir],
                codex_dirs=[self.codex_dir],
                now_dt=now_dt,
                force_refresh=True,
            )
            self.assertEqual(s3["tokens_today"], 202_000)

            # Append again + clear_today_summary_cache() invalidates immediately
            self._write_claude_usage("ttl-sid", iso_now, 10_000, 90_000, 1_000, msg_id="m3", append=True)
            collector.clear_today_summary_cache()
            s4 = collector.collect_today_summary(
                home=self.home,
                session_sources=sources,
                agy_dir=self.agy_dir,
                claude_dirs=[self.claude_dir],
                codex_dirs=[self.codex_dir],
                now_dt=now_dt,
            )
            self.assertEqual(s4["tokens_today"], 303_000)

            # Advancing past 30s TTL triggers automatic recomputation
            self._write_claude_usage("ttl-sid", iso_now, 10_000, 90_000, 1_000, msg_id="m4", append=True)
            mono[0] = 1050.0
            s5 = collector.collect_today_summary(
                home=self.home,
                session_sources=sources,
                agy_dir=self.agy_dir,
                claude_dirs=[self.claude_dir],
                codex_dirs=[self.codex_dir],
                now_dt=now_dt,
            )
            self.assertEqual(s5["tokens_today"], 404_000)

    def test_archived_history_prunes_old_months_and_days_and_caps_cache(self) -> None:
        hist = self.home / "history"
        # Old month dir (must be pruned without scanning inside)
        old_month = hist / "2026-09"
        old_month.mkdir(parents=True, exist_ok=True)
        for i in range(10):
            (old_month / f"2026-09-15-old-{i}.md").write_text(
                f'---\nsession: "old-m-{i}"\nworker: "w-{i}"\nagent: "claude"\n---\n',
                encoding="utf-8",
            )

        # Current month dir: mix of old day (pruned), today-2 (pruned), today-1 (kept), today (kept)
        cur_month = hist / "2026-12"
        cur_month.mkdir(parents=True, exist_ok=True)
        (cur_month / "2026-12-01-ancient.md").write_text(
            '---\nsession: "old-day"\nworker: "w-old"\nagent: "claude"\n---\n',
            encoding="utf-8",
        )
        (cur_month / "2026-12-23-two-days-ago.md").write_text(
            '---\nsession: "day-minus-2"\nworker: "w-2"\nagent: "claude"\n---\n',
            encoding="utf-8",
        )
        (cur_month / "2026-12-24-yesterday.md").write_text(
            '---\nsession: "day-minus-1"\nworker: "w-1"\nagent: "claude"\n---\n',
            encoding="utf-8",
        )
        (cur_month / "2026-12-25-today.md").write_text(
            '---\nsession: "day-today"\nworker: "w-0"\nagent: "claude"\n---\n',
            encoding="utf-8",
        )

        # Symlink escape inside today's window must still be blocked
        outside = self.root / "outside-hist.md"
        outside.write_text(
            '---\nsession: "escaped-sid"\nworker: "w-evil"\nagent: "claude"\n---\n',
            encoding="utf-8",
        )
        (cur_month / "2026-12-25-evil.md").symlink_to(outside)

        collector = UsageMetricsCollector(max_history_cache_entries=32)
        scanned_dirs: list[str] = []
        orig_scandir = os.scandir

        def _spy_scandir(p):
            scanned_dirs.append(str(p))
            return orig_scandir(p)

        cutoff = dt.date(2026, 12, 24)  # today=2026-12-25 -> cutoff=today-1
        with mock.patch("core.usage_metrics.os.scandir", side_effect=_spy_scandir):
            sessions = collector._archived_history_sessions(self.home, since_date=cutoff)

        sids = {sid for sid, _ in sessions}
        self.assertEqual(sids, {"day-minus-1", "day-today"})
        self.assertNotIn("escaped-sid", sids)
        # 2026-09 directory was never scanned at all
        self.assertFalse(any("2026-09" in d for d in scanned_dirs), f"old month scanned: {scanned_dirs}")
        # Only in-window files live in _history_cache
        self.assertEqual(len(collector._history_cache), 2)

        # Day rollover drops out-of-window entries from _history_cache
        sessions_next = collector._archived_history_sessions(self.home, since_date=dt.date(2026, 12, 25))
        self.assertEqual({sid for sid, _ in sessions_next}, {"day-today"})
        self.assertEqual(len(collector._history_cache), 1)

    def test_cached_safe_path_skips_realpath_and_blocks_symlink_replacement(self) -> None:
        iso_now = dt.datetime.now().astimezone().isoformat()
        tp = self._write_claude_usage("fast-sid", iso_now, 10_000, 90_000, 1_000)
        collector = UsageMetricsCollector()

        # First call populates safe path + transcript caches
        m1 = collector.collect_session_metrics(
            engine="claude",
            session_id="fast-sid",
            transcript_path=tp,
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertEqual(m1["cache_hit_rate"], 90.0)

        # Second call skips os.path.realpath completely
        with mock.patch("core.usage_metrics.os.path.realpath", wraps=os.path.realpath) as spy_rp:
            m2 = collector.collect_session_metrics(
                engine="claude",
                session_id="fast-sid",
                transcript_path=tp,
                agy_dir=self.agy_dir,
                claude_dirs=[self.claude_dir],
                codex_dirs=[self.codex_dir],
            )
            self.assertEqual(m2["cache_hit_rate"], 90.0)
            self.assertEqual(spy_rp.call_count, 0)

        # Replacing file at same path with an escaping symlink is still caught & rejected!
        outside = self.root / "outside.jsonl"
        outside.write_text(tp.read_text(encoding="utf-8"), encoding="utf-8")
        tp.unlink()
        tp.symlink_to(outside)
        m3 = collector.collect_session_metrics(
            engine="claude",
            session_id="fast-sid",
            transcript_path=tp,
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertIsNone(m3["cache_hit_rate"])

    def test_cached_safe_path_blocks_parent_directory_symlink_escape(self) -> None:
        iso_now = dt.datetime.now().astimezone().isoformat()
        tp = self._write_claude_usage("parent-swap-sid", iso_now, 10_000, 90_000, 1_000)
        collector = UsageMetricsCollector()

        # Populate safe-path cache
        m1 = collector.collect_session_metrics(
            engine="claude",
            session_id="parent-swap-sid",
            transcript_path=tp,
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertEqual(m1["cache_hit_rate"], 90.0)

        # Move parent dir outside allowed root (preserving file inode!) and replace with symlink
        proj_demo = tp.parent
        escaped_demo = self.root / "escaped-demo"
        proj_demo.rename(escaped_demo)
        proj_demo.symlink_to(escaped_demo)

        # Must reject immediately even though leaf file kept the exact same inode
        m2 = collector.collect_session_metrics(
            engine="claude",
            session_id="parent-swap-sid",
            transcript_path=tp,
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertIsNone(m2["cache_hit_rate"])

    def test_archived_history_cross_year_and_leap_year_boundaries(self) -> None:
        hist = self.home / "history"
        # Cross-year boundary: 2026-12-31 -> 2027-01-01
        for rel, sid in (
            ("2026-11/2026-11-30-nov.md", "nov-30"),
            ("2026-12/2026-12-30-dec30.md", "dec-30"),
            ("2026-12/2026-12-31-dec31.md", "dec-31"),
            ("2027-01/2027-01-01-jan01.md", "jan-01"),
            ("2027-01/undated-notes.md", "undated-jan"),
            # Leap-year boundary: 2024-02-29 -> 2024-03-01
            ("2024-02/2024-02-28-feb28.md", "feb-28"),
            ("2024-02/2024-02-29-feb29.md", "feb-29"),
            ("2024-03/2024-03-01-mar01.md", "mar-01"),
        ):
            p = hist / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(
                f'---\nsession: "{sid}"\nworker: "w-{sid}"\nagent: "claude"\n---\n',
                encoding="utf-8",
            )

        collector = UsageMetricsCollector()

        # On 2027-01-01, cutoff is 2026-12-31 -> keeps dec-31, jan-01, undated-jan (and prunes dec-30, nov-30, 2024)
        ny_sids = {
            sid
            for sid, _ in collector._archived_history_sessions(
                self.home,
                since_date=dt.date(2027, 1, 1) - dt.timedelta(days=1),
            )
        }
        self.assertEqual(ny_sids, {"dec-31", "jan-01", "undated-jan"})

        # On leap-year 2024-03-01, cutoff is 2024-02-29 -> keeps feb-29, mar-01 (plus later dates), prunes feb-28
        leap_sids = {
            sid
            for sid, _ in collector._archived_history_sessions(
                self.home,
                since_date=dt.date(2024, 3, 1) - dt.timedelta(days=1),
            )
        }
        self.assertIn("feb-29", leap_sids)
        self.assertIn("mar-01", leap_sids)
        self.assertNotIn("feb-28", leap_sids)


class UmbLegacySyncIncrementalTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-perf-umb-")
        self.home = Path(self.tmp.name)
        self.store = UmbSqliteStore(self.home)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_sync_from_legacy_events_o1_skip_inplace_update_and_new_file(self) -> None:
        ev_dir = self.home / "events"
        ev_dir.mkdir(parents=True, exist_ok=True)
        for i in range(1, 21):
            (ev_dir / f"{i:06d}.json").write_text(
                json.dumps({
                    "id": i,
                    "at": "2026-12-25T10:00:00+08:00",
                    "kind": "report",
                    "status": "acked",
                    "fp": f"fp-{i}",
                    "text": f"acked msg {i}",
                    "acked_at": "2026-12-25T10:01:00+08:00",
                }),
                encoding="utf-8",
            )
        p21 = ev_dir / "000021.json"
        p21.write_text(
            json.dumps({
                "id": 21,
                "at": "2026-12-25T10:02:00+08:00",
                "kind": "report",
                "status": "new",
                "fp": "fp-21",
                "text": "pending msg 21",
            }),
            encoding="utf-8",
        )

        # Initial import (immediately after write -> within 50ms racy window)
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 21)

        # Wait past 50ms racy-mtime guard, then run one settling call so dir_sig locks in
        time.sleep(0.06)
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 0)

        # Steady state: unchanged directory & unchanged pending file -> O(1) 0 SQLite connections, 0 scandir
        with (
            mock.patch.object(self.store, "_connect", wraps=self.store._connect) as spy_conn,
            mock.patch("core.umb_store.os.scandir", wraps=os.scandir) as spy_scandir,
        ):
            self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 0)
            self.assertEqual(spy_conn.call_count, 0)
            self.assertEqual(spy_scandir.call_count, 0)

        # In-place update of pending file 21 -> acked (directory mtime unchanged!) must be detected
        p21.write_text(
            json.dumps({
                "id": 21,
                "at": "2026-12-25T10:02:00+08:00",
                "kind": "report",
                "status": "acked",
                "fp": "fp-21",
                "text": "pending msg 21",
                "acked_at": "2026-12-25T10:03:00+08:00",
            }),
            encoding="utf-8",
        )
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 0)
        evs = self.store.list_events(target="secretary", limit=50)
        ev21 = next(e for e in evs if e["legacy_file_id"] == 21)
        self.assertEqual(ev21["status"], "acked")
        self.assertEqual(ev21["acked_at"], "2026-12-25T10:03:00+08:00")

        # Wait past 50ms racy window & settle file 21 into acked_sigs -> now 0 pending files remain
        time.sleep(0.06)
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 0)

        # Now zero pending files remain -> O(1) 0 SQLite & 0 scandir
        with (
            mock.patch.object(self.store, "_connect", wraps=self.store._connect) as spy_conn,
            mock.patch("core.umb_store.os.scandir", wraps=os.scandir) as spy_scandir,
        ):
            self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 0)
            self.assertEqual(spy_conn.call_count, 0)
            self.assertEqual(spy_scandir.call_count, 0)

        # Adding 000022.json only parses/syncs file 22 (not the 21 acked files)
        (ev_dir / "000022.json").write_text(
            json.dumps({
                "id": 22,
                "at": "2026-12-25T10:05:00+08:00",
                "kind": "report",
                "status": "new",
                "fp": "fp-22",
                "text": "brand new 22",
            }),
            encoding="utf-8",
        )
        with mock.patch.object(
            UmbSqliteStore, "_sync_one_legacy_file", wraps=UmbSqliteStore._sync_one_legacy_file
        ) as spy_one:
            self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 1)
            self.assertEqual(spy_one.call_count, 1)
        self.assertEqual(len(self.store.list_events(target="secretary", limit=50)), 22)

    def test_umb_racy_same_tick_new_file_and_partial_json_not_lost(self) -> None:
        ev_dir = self.home / "events"
        ev_dir.mkdir(parents=True, exist_ok=True)
        p1 = ev_dir / "000001.json"
        p1.write_text(
            json.dumps({"id": 1, "kind": "report", "status": "acked", "text": "first"}),
            encoding="utf-8",
        )
        # Scan immediately inside 50ms racy window
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 1)
        orig_dir_st = os.stat(ev_dir)

        # Simulate a second file created within the exact same filesystem mtime tick
        p2 = ev_dir / "000002.json"
        p2.write_text(
            json.dumps({"id": 2, "kind": "report", "status": "new", "text": "same-tick second"}),
            encoding="utf-8",
        )
        os.utime(ev_dir, ns=(orig_dir_st.st_atime_ns, orig_dir_st.st_mtime_ns))

        # Even after 50ms passes, the unsettled racy scan must NOT have poisoned dir_sig!
        time.sleep(0.06)
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 1)
        ids = {e["legacy_file_id"] for e in self.store.list_events(target="secretary", limit=20)}
        self.assertEqual(ids, {1, 2})

        # Partial non-atomic write (invalid JSON) that finishes in-place later must still be imported
        p3 = ev_dir / "000003.json"
        p3.write_text('{"id": 3, "text": "half', encoding="utf-8")
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 0)
        time.sleep(0.06)
        # Finish writing in-place (directory mtime unchanged!)
        p3.write_text(
            json.dumps({"id": 3, "kind": "report", "status": "new", "text": "completed third"}),
            encoding="utf-8",
        )
        self.assertEqual(self.store.sync_from_legacy_events(self.home, target="secretary"), 1)
        ids = {e["legacy_file_id"] for e in self.store.list_events(target="secretary", limit=20)}
        self.assertEqual(ids, {1, 2, 3})

    def test_queue_store_racy_mtime_same_size_overwrite_not_stale(self) -> None:
        qs = QueueStore(self.home)
        qpath = self.home / "queue.md"
        npath = self.home / "notices.md"
        qpath.write_text("## 待答\n\n- #1 [w-1] alpha\n", encoding="utf-8")
        npath.write_text("## 待办\n\n- #2 [w-1] alpha\n", encoding="utf-8")

        # Read immediately inside 50ms racy window
        q1 = qs.load_queue()
        n1 = qs.load_notices()
        self.assertIn("alpha", q1["doing"][0]["text"])
        self.assertIn("alpha", n1["open"][0]["text"])

        # Simulate same-tick, same-byte-length in-place overwrite (identical ino, mtime_ns, size!)
        q_st = qpath.stat()
        n_st = npath.stat()
        qpath.write_text("## 待答\n\n- #1 [w-1] bravo\n", encoding="utf-8")
        npath.write_text("## 待办\n\n- #2 [w-1] bravo\n", encoding="utf-8")
        os.utime(qpath, ns=(q_st.st_atime_ns, q_st.st_mtime_ns))
        os.utime(npath, ns=(n_st.st_atime_ns, n_st.st_mtime_ns))

        # Wait past 50ms -> cache must NOT serve stale "alpha"
        time.sleep(0.06)
        q2 = qs.load_queue()
        n2 = qs.load_notices()
        self.assertIn("bravo", q2["doing"][0]["text"])
        self.assertIn("bravo", n2["open"][0]["text"])


class DaemonStateSlimAndPollingPerfTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-perf-daemon-")
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir(parents=True, exist_ok=True)
        self.streamer = TranscriptStreamer(
            state_dir=self.home,
            agy_dir=self.root / "agy",
            claude_dir=self.root / "claude",
            codex_dir=self.root / "codex",
        )
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=self.streamer,
            enable_event_poller=False,
            state_broadcast_throttle_sec=2.0,
        )
        self.info = self.daemon.start(background=True)

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_state_snapshot_slimming_full_param_and_no_duplicate_queue_reads(self) -> None:
        # Build queue.md with 2 open doing + 50 done items (newest first: #200 down to #151)
        q_lines = [
            "## 待答",
            "",
            "- #1 [w-1] Open question one",
            "- #2 [w-2] Open question two",
            "",
            "## 已处理",
            "",
        ]
        for i in range(50):
            num = 200 - i
            q_lines.append(f"- #{num} [w-1] 2026-12-25 用户答：decision #{num}")
        (self.home / "queue.md").write_text("\n".join(q_lines) + "\n", encoding="utf-8")

        # Build notices.md with 1 open + 40 done items (newest first: #300 down to #261)
        n_lines = [
            "## 待办",
            "",
            "- #3 [w-1] Open notice",
            "",
            "## 已完成",
            "",
        ]
        for i in range(40):
            num = 300 - i
            n_lines.append(f"- #{num} [w-1] 2026-12-25 notice done #{num}")
        (self.home / "notices.md").write_text("\n".join(n_lines) + "\n", encoding="utf-8")

        # Populate 25 UMB events with long payloads
        long_body = "A" * 2000
        for i in range(25):
            self.daemon.umb.publish(
                f"event-{i:02d}: {long_body}",
                source="system",
                target="secretary",
                enforce_acl=False,
                ring=False,
            )

        # Default slim GET /api/state
        with (
            mock.patch.object(self.daemon.queue_store, "load_queue", wraps=self.daemon.queue_store.load_queue) as spy_lq,
            mock.patch.object(self.daemon.queue_store, "load_notices", wraps=self.daemon.queue_store.load_notices) as spy_ln,
        ):
            slim = _http_get_json(f"{self.info['url']}/api/state", self.daemon.token)
            self.assertEqual(spy_lq.call_count, 1)
            self.assertEqual(spy_ln.call_count, 1)

        self.assertEqual(len(slim["queue"]["doing"]), 2)
        self.assertEqual(len(slim["decisions"]), 2)
        self.assertEqual(len(slim["queue"]["done"]), STATE_QUEUE_DONE_LIMIT)
        self.assertEqual(slim["queue"]["done_total"], 50)
        # Most recent done items preserved at head (#200 .. #181)
        self.assertEqual(slim["queue"]["done"][0]["num"], 200)

        self.assertEqual(len(slim["notices"]["open"]), 1)
        self.assertEqual(len(slim["todos"]), 1)
        self.assertEqual(len(slim["notices"]["done"]), STATE_NOTICES_DONE_LIMIT)
        self.assertEqual(slim["notices"]["done_total"], 40)
        self.assertEqual(slim["notices"]["done"][0]["num"], 300)

        self.assertEqual(len(slim["recent_events"]), STATE_RECENT_EVENTS_LIMIT)
        self.assertTrue(slim["recent_events"][-1]["text"].startswith("event-24:"))
        self.assertTrue(slim["recent_events"][-1]["text_truncated"])
        self.assertLessEqual(len(slim["recent_events"][-1]["text"]), STATE_EVENT_TEXT_MAX_CHARS + 1)

        # Full history on demand via GET /api/state?full=1
        full = _http_get_json(f"{self.info['url']}/api/state?full=1", self.daemon.token)
        self.assertEqual(len(full["queue"]["done"]), 50)
        self.assertEqual(full["queue"]["done_total"], 50)
        self.assertEqual(len(full["notices"]["done"]), 40)
        self.assertEqual(full["notices"]["done_total"], 40)
        self.assertEqual(len(full["recent_events"]), 25)
        self.assertGreater(len(full["recent_events"][0]["text"]), 2000)
        self.assertNotIn("text_truncated", full["recent_events"][0])

    def test_spinner_debounce_and_urgent_dialog_bypasses_state_throttle(self) -> None:
        # Pure helper check
        self.assertEqual(
            _normalize_spinner_text_for_diff("⠋ Thinking… (6s)"),
            _normalize_spinner_text_for_diff("⠙ Thinking… (7s)"),
        )
        self.assertEqual(
            _normalize_spinner_text_for_diff("⣾ Running tests (1m 02s)"),
            _normalize_spinner_text_for_diff("⣽ Running tests (1m 03s)"),
        )
        self.assertNotEqual(
            _normalize_spinner_text_for_diff("⠋ Thinking… (6s)"),
            _normalize_spinner_text_for_diff("⠙ Running pytest (6s)"),
        )

        emitted: list[tuple[str, dict]] = []
        orig_bc = self.daemon.broadcast_event

        def _cap_bc(ev_type: str, payload: dict, *, session=None):
            emitted.append((ev_type, payload))
            return orig_bc(ev_type, payload, session=session)

        screens = [
            "⠋ Thinking… (6s)\n────────\n> \n────────\nesc to interrupt\n",
            "⠙ Thinking… (7s)\n────────\n> \n────────\nesc to interrupt\n",
            "⠹ Thinking… (8s)\n────────\n> \n────────\nesc to interrupt\n",
            "⠸ Thinking… (1m 02s)\n────────\n> \n────────\nesc to interrupt\n",
            "⠼ Reading files… (1s)\n────────\n> \n────────\nesc to interrupt\n",
            (
                "Bash command\n"
                "  rm -rf /tmp/demo\n"
                "Do you want to proceed?\n"
                "❯ 1. Yes\n"
                "  2. No\n"
                "Enter to confirm · Esc to cancel\n"
            ),
            "────────\n> hello draft\n────────\n",
        ]
        idx = {"i": 0}
        mono = [100.0]

        def _fake_screen(_name: str) -> str:
            return screens[idx["i"]]

        self.daemon._event_clients.append(mock.MagicMock())
        sigs = {
            k: self.daemon._file_sig(self.home / fn)
            for k, fn in (("registry", "registry.json"), ("queue", "queue.md"), ("notices", "notices.md"), ("reminders", "reminders.json"))
        }
        try:
            with (
                mock.patch.object(self.daemon, "_capture_session_screen", side_effect=_fake_screen),
                mock.patch.object(self.daemon, "broadcast_event", side_effect=_cap_bc),
                mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"),
                mock.patch("core.daemon.time.monotonic", side_effect=lambda: mono[0]),
            ):
                # Ticks 0..3: pure braille + elapsed time jitter -> only tick 0 broadcasts tui.state
                for i in range(4):
                    idx["i"] = i
                    mono[0] = 100.0 + i * 0.2
                    self.daemon._poll_once(sigs)
                tui_evs = [e for e in emitted if e[0] == "tui.state"]
                self.assertEqual(len(tui_evs), 1)

                # Tick 4: step text changed -> broadcasts tui.state immediately
                idx["i"] = 4
                mono[0] = 100.8
                self.daemon._poll_once(sigs)
                self.assertEqual(len([e for e in emitted if e[0] == "tui.state"]), 2)

                # Low-priority state.updated broadcast, then verify second low-priority within 2s is throttled
                emitted.clear()
                self.assertTrue(self.daemon._broadcast_state_updated(urgent=False))
                self.assertEqual(len([e for e in emitted if e[0] == "state.updated"]), 1)
                mono[0] = 101.2  # only 0.4s elapsed (< 2.0s)
                self.assertFalse(self.daemon._broadcast_state_updated(urgent=False))
                self.assertEqual(len([e for e in emitted if e[0] == "state.updated"]), 1)
                self.assertTrue(self.daemon._state_broadcast_pending)

                # Tick 5 (still within 2s window!): prompt_dialog appears -> MUST bypass throttle immediately!
                idx["i"] = 5
                mono[0] = 101.4
                self.daemon._poll_once(sigs)
                ev_types = [t for t, _ in emitted]
                self.assertIn("tui.dialog", ev_types)
                self.assertEqual(ev_types.count("state.updated"), 2)
                self.assertFalse(self.daemon._state_broadcast_pending)

                # Tick 6 (still within 2s window!): dialog cleared + draft entered -> urgent status change bypasses throttle!
                idx["i"] = 6
                mono[0] = 101.6
                self.daemon._poll_once(sigs)
                self.assertEqual([t for t, _ in emitted].count("state.updated"), 3)

                # Pending low-priority update flushes once 2s throttle window elapses
                emitted.clear()
                mono[0] = 102.0
                self.assertFalse(self.daemon._broadcast_state_updated(urgent=False))
                self.assertEqual(len(emitted), 0)
                mono[0] = 104.0  # >2s since 101.6
                self.daemon._poll_once(sigs)
                self.assertEqual([t for t, _ in emitted].count("state.updated"), 1)
        finally:
            self.daemon._event_clients.clear()

    def test_poll_once_batches_tmux_list_panes_all_into_single_fork(self) -> None:
        workers = {
            f"w-{i}": {"agent": "claude", "status": "WORKING", "dir": str(self.root), "window": f"w-{i}"}
            for i in range(5)
        }
        (self.home / "config.json").write_text(json.dumps({"tmux_session": "agentsec"}), encoding="utf-8")
        (self.home / "registry.json").write_text(json.dumps({"workers": workers}), encoding="utf-8")

        tmux_calls: list[tuple[str, ...]] = []

        def _fake_tmux(sock, *args, **kwargs):
            tmux_calls.append(args)
            cmd = args[0] if args else ""
            if cmd == "list-panes" and "-a" in args:
                lines = [f"agentsec\t@0\tsecretary\t%0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec"]
                for i in range(5):
                    lines.append(f"agentsec\t@{i+1}\tw-{i}\t%{i+1}\tworker\t{self.root}\tclaude")
                return subprocess.CompletedProcess(["tmux", *args], 0, "\n".join(lines) + "\n", "")
            if cmd == "capture-pane":
                return subprocess.CompletedProcess(["tmux", *args], 0, "────────\n> \n────────\n", "")
            return subprocess.CompletedProcess(["tmux", *args], 1, "", "unexpected call")

        self.daemon._event_clients.append(mock.MagicMock())
        sigs = {
            k: self.daemon._file_sig(self.home / fn)
            for k, fn in (("registry", "registry.json"), ("queue", "queue.md"), ("notices", "notices.md"), ("reminders", "reminders.json"))
        }
        try:
            with (
                mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"),
                mock.patch("core.daemon._tmux_cli_run", side_effect=_fake_tmux),
            ):
                self.daemon._poll_once(sigs)
        finally:
            self.daemon._event_clients.clear()

        list_panes_calls = [a for a in tmux_calls if a and a[0] == "list-panes"]
        capture_calls = [a for a in tmux_calls if a and a[0] == "capture-pane"]
        self.assertEqual(len(list_panes_calls), 1, f"expected single list-panes -a fork, got {list_panes_calls}")
        self.assertIn("-a", list_panes_calls[0])
        self.assertEqual(len(capture_calls), 6)  # secretary + 5 workers
        self.assertIn("secretary", self.daemon._last_tui_states)
        for i in range(5):
            self.assertIn(f"w-{i}", self.daemon._last_tui_states)

    def test_poll_once_urgent_queue_notices_reminders_and_tmux_cc_bridge_preserved(self) -> None:
        emitted: list[str] = []
        orig_bc = self.daemon.broadcast_event

        def _cap_bc(ev_type: str, payload: dict, *, session=None):
            emitted.append(ev_type)
            return orig_bc(ev_type, payload, session=session)

        fake_bridge = mock.MagicMock()
        fake_bridge.is_alive.return_value = True
        fake_bridge.capture_pane.return_value = "────────\n> \n────────\n"

        mono = [200.0]
        self.daemon._event_clients.append(mock.MagicMock())
        sigs = {
            k: self.daemon._file_sig(self.home / fn)
            for k, fn in (("registry", "registry.json"), ("queue", "queue.md"), ("notices", "notices.md"), ("reminders", "reminders.json"))
        }
        try:
            with (
                mock.patch.object(self.daemon, "tmux_bridge", fake_bridge),
                mock.patch.object(self.daemon, "_bridge_matches_meta", return_value=True),
                mock.patch.object(self.daemon, "_resolve_tmux_target", return_value=("%9", "@9")),
                mock.patch.object(self.daemon, "broadcast_event", side_effect=_cap_bc),
                mock.patch("core.daemon._tmux_cli_run") as spy_cli,
                mock.patch("core.daemon.time.monotonic", side_effect=lambda: mono[0]),
            ):
                # Trigger an initial low-priority state.updated to start the 2s throttle window
                self.assertTrue(self.daemon._broadcast_state_updated(urgent=False))
                emitted.clear()

                # Queue change 0.1s later MUST bypass 2s throttle (0ms) and use tmux -CC bridge
                mono[0] = 200.1
                (self.home / "queue.md").write_text("## 待答\n\n- #1 [w-1] q1\n", encoding="utf-8")
                self.daemon._poll_once(sigs)
                self.assertIn("queue.updated", emitted)
                self.assertEqual(emitted.count("state.updated"), 1)
                self.assertEqual(spy_cli.call_count, 0)
                self.assertGreaterEqual(fake_bridge.capture_pane.call_count, 1)

                # Notices change 0.1s later MUST also bypass 2s throttle immediately
                emitted.clear()
                mono[0] = 200.2
                (self.home / "notices.md").write_text("## 待办\n\n- #2 [w-1] n1\n", encoding="utf-8")
                self.daemon._poll_once(sigs)
                self.assertIn("queue.updated", emitted)
                self.assertEqual(emitted.count("state.updated"), 1)

                # Reminders change 0.1s later MUST also bypass 2s throttle immediately
                emitted.clear()
                mono[0] = 200.3
                (self.home / "reminders.json").write_text(json.dumps([{"id": "r1", "text": "ping"}]), encoding="utf-8")
                self.daemon._poll_once(sigs)
                self.assertEqual(emitted.count("state.updated"), 1)
                self.assertEqual(spy_cli.call_count, 0)
        finally:
            self.daemon._event_clients.clear()

    def test_poll_once_throttles_idle_tmux_captures_and_reuses_pane_index(self) -> None:
        workers = {
            f"w-{i}": {"agent": "claude", "status": "WORKING", "dir": str(self.root), "window": f"w-{i}"}
            for i in range(5)
        }
        (self.home / "config.json").write_text(json.dumps({"tmux_session": "agentsec"}), encoding="utf-8")
        (self.home / "registry.json").write_text(json.dumps({"workers": workers}), encoding="utf-8")

        tmux_calls: list[tuple[str, ...]] = []
        mono = [100.0]

        def _fake_tmux(sock, *args, **kwargs):
            tmux_calls.append(args)
            cmd = args[0] if args else ""
            if cmd == "list-panes" and "-a" in args:
                lines = [f"agentsec\t@0\tsecretary\t%0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec"]
                for i in range(5):
                    lines.append(f"agentsec\t@{i+1}\tw-{i}\t%{i+1}\tworker\t{self.root}\tclaude")
                return subprocess.CompletedProcess(["tmux", *args], 0, "\n".join(lines) + "\n", "")
            if cmd == "capture-pane":
                return subprocess.CompletedProcess(["tmux", *args], 0, "────────\n> \n────────\n", "")
            return subprocess.CompletedProcess(["tmux", *args], 1, "", "unexpected call")

        self.daemon._event_clients.append(mock.MagicMock())
        sigs = {
            k: self.daemon._file_sig(self.home / fn)
            for k, fn in (("registry", "registry.json"), ("queue", "queue.md"), ("notices", "notices.md"), ("reminders", "reminders.json"))
        }
        try:
            with (
                mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"),
                mock.patch("core.daemon._tmux_cli_run", side_effect=_fake_tmux),
                mock.patch("core.daemon.time.monotonic", side_effect=lambda: mono[0]),
            ):
                # Tick 1 (t=100): initial capture discovers all 6 sessions (1 list-panes + 6 captures)
                self.daemon._poll_once(sigs)
                self.assertEqual(len([a for a in tmux_calls if a[0] == "list-panes"]), 1)
                self.assertEqual(len([a for a in tmux_calls if a[0] == "capture-pane"]), 6)

                # Ticks 2..4 (t=101, 102, 103): all sessions are calm idle ->
                # pane index reused (0 new list-panes), idle workers skipped, secretary captured once at t=102
                tmux_calls.clear()
                for t in (101.0, 102.0, 103.0):
                    mono[0] = t
                    self.daemon._poll_once(sigs)
                self.assertEqual(len([a for a in tmux_calls if a[0] == "list-panes"]), 0)
                self.assertEqual(len([a for a in tmux_calls if a[0] == "capture-pane"]), 1)

                # Explicit wake on a worker (e.g., user sent a message) captures that worker immediately
                tmux_calls.clear()
                mono[0] = 103.5
                self.daemon._wake_poller("w-2")
                self.daemon._poll_once(sigs)
                self.assertEqual(len([a for a in tmux_calls if a[0] == "capture-pane"]), 1)
                self.assertIn("%3", tmux_calls[0])
        finally:
            self.daemon._event_clients.clear()

    def test_adaptive_poll_interval_backoff_and_state_dedup(self) -> None:
        self.daemon._poll_interval = 1.0
        self.daemon._poll_idle_max_interval = 4.0
        self.daemon._poll_idle_grace_sec = 10.0

        # No WS clients -> 5s idle sleep
        self.assertGreaterEqual(self.daemon._compute_next_poll_interval(now_m=100.0), 5.0)

        self.daemon._event_clients.append(mock.MagicMock())
        try:
            self.daemon._last_poll_activity_monotonic = 100.0
            # Within grace period -> fast base interval
            self.assertEqual(self.daemon._compute_next_poll_interval(now_m=105.0), 1.0)
            # Beyond grace period with all sessions idle -> backs off exponentially up to 4.0s
            iv1 = self.daemon._compute_next_poll_interval(now_m=115.0)
            iv2 = self.daemon._compute_next_poll_interval(now_m=120.0)
            iv3 = self.daemon._compute_next_poll_interval(now_m=125.0)
            iv4 = self.daemon._compute_next_poll_interval(now_m=130.0)
            self.assertGreater(iv1, 1.0)
            self.assertGreater(iv2, iv1)
            self.assertEqual(iv4, 4.0)
            self.assertGreaterEqual(iv3, iv2)

            # Active thinking session snaps back immediately to 1.0s
            self.daemon._last_tui_states["secretary"] = {"status": "thinking"}
            self.assertEqual(self.daemon._compute_next_poll_interval(now_m=135.0), 1.0)
            self.daemon._last_tui_states["secretary"] = {"status": "idle"}

            # Semantic dedup suppresses duplicate unchanged state.updated snapshots
            emitted: list[str] = []
            orig_bc = self.daemon.broadcast_event
            with mock.patch.object(
                self.daemon,
                "broadcast_event",
                side_effect=lambda ev, payload, **kw: (emitted.append(ev), orig_bc(ev, payload, **kw))[1],
            ):
                self.daemon._state_broadcast_throttle_sec = 0.0
                self.assertTrue(self.daemon._broadcast_state_updated(urgent=False, dedup=True))
                self.assertFalse(self.daemon._broadcast_state_updated(urgent=False, dedup=True))
                self.assertEqual(emitted.count("state.updated"), 1)
                # Once state changes (e.g. a new reminder), dedup allows broadcast immediately
                (self.home / "reminders.json").write_text(json.dumps([{"id": "r-new", "text": "hi"}]), encoding="utf-8")
                self.assertTrue(self.daemon._broadcast_state_updated(urgent=False, dedup=True))
                self.assertEqual(emitted.count("state.updated"), 2)
        finally:
            self.daemon._event_clients.clear()


if __name__ == "__main__":
    unittest.main()
