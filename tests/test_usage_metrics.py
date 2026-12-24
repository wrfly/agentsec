"""Unit tests for real session & daily context / cache-hit metrics across agy, Claude, and Codex."""
from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
import urllib.request

from core.daemon import AgentSecDaemon
from core.transcript_streamer import TranscriptStreamer
from core.usage_metrics import (
    UsageMetricsCollector,
    calc_cache_hit_pct,
    calc_context_pct,
    resolve_context_window,
)


def _pb_varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _pb_f_varint(fn: int, v: int) -> bytes:
    return _pb_varint((fn << 3) | 0) + _pb_varint(v)


def _pb_f_bytes(fn: int, payload: bytes | str) -> bytes:
    b = payload.encode("utf-8") if isinstance(payload, str) else payload
    return _pb_varint((fn << 3) | 2) + _pb_varint(len(b)) + b


def _make_agy_db(
    path: Path,
    entries: list[tuple[int, str, float, int, int, int, str]],
) -> None:
    """Create a synthetic agy SQLite DB matching real agy protobuf layout.
    entries: (enum_id, model_slug, ts_sec, inp, out, cache_read, resp_id)
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type TEXT, metadata BLOB)")
    conn.execute("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)")
    seen_models: set[int] = set()
    for i, (enum_id, slug, ts_sec, inp, out, cache_read, resp_id) in enumerate(entries):
        usage = (
            _pb_f_varint(1, enum_id)
            + _pb_f_varint(2, inp)
            + _pb_f_varint(3, out)
            + (_pb_f_varint(5, cache_read) if cache_read else b"")
            + (_pb_f_bytes(7, resp_id) if resp_id else b"")
        )
        if enum_id not in seen_models:
            seen_models.add(enum_id)
            f1 = _pb_f_bytes(4, usage) + _pb_f_bytes(19, slug.rsplit("-", 1)[0])
            f3 = _pb_f_bytes(28, slug)
            conn.execute("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", (i, _pb_f_bytes(1, f1) + _pb_f_bytes(3, f3)))
        meta = _pb_f_bytes(1, _pb_f_varint(1, int(ts_sec))) + _pb_f_bytes(9, usage)
        conn.execute("INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)", (i, "PLANNER_RESPONSE", meta))
    conn.commit()
    conn.close()


def _http_get_json(url: str, token: str) -> dict:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.loads(resp.read().decode("utf-8"))


class UsageMetricsUnitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "agentsec"
        self.agy_dir = self.root / "agy"
        self.claude_dir = self.root / "claude"
        self.codex_dir = self.root / "codex"
        for d in (self.home, self.agy_dir, self.claude_dir, self.codex_dir):
            d.mkdir(parents=True, exist_ok=True)
        self.collector = UsageMetricsCollector()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_formula_helpers_and_context_window_resolution(self) -> None:
        self.assertIsNone(calc_cache_hit_pct(0, 0, 0))
        self.assertEqual(calc_cache_hit_pct(100, 0, 900), 90.0)
        self.assertEqual(calc_cache_hit_pct(100, 100, 800), 80.0)
        self.assertIsNone(calc_context_pct(None, 200_000))
        self.assertIsNone(calc_context_pct(50_000, None))
        self.assertEqual(calc_context_pct(50_000, 200_000), 25.0)
        self.assertEqual(calc_context_pct(250_000, 200_000), 100.0)

        self.assertEqual(resolve_context_window("gemini-4-neon-high", "agy"), 1_000_000)
        self.assertEqual(resolve_context_window("claude-sonnet-4-5", "claude"), 200_000)
        self.assertEqual(resolve_context_window("opus[1m]", "claude"), 1_000_000)
        self.assertEqual(
            resolve_context_window("claude-opus-5-5", "claude", observed_context_tokens=320_000),
            1_000_000,
        )
        self.assertEqual(resolve_context_window("gpt-5.3-codex", "codex", reported_window=258_400), 258_400)
        self.assertIsNone(resolve_context_window("custom-unknown-model", "unknown-engine"))

        # Claude settings.json autoCompactWindow override
        settings = self.claude_dir / "settings.json"
        settings.write_text(
            json.dumps({"modelSettings": {"claude-opus-5-5": {"autoCompactWindow": 1_000_000}}}),
            encoding="utf-8",
        )
        self.assertEqual(
            resolve_context_window("claude-opus-5-5", "claude", claude_settings_path=settings),
            1_000_000,
        )

    def test_agy_db_and_transcript_fallback_metrics(self) -> None:
        now_ts = time.time()
        _make_agy_db(
            self.agy_dir / "conversations" / "agy-conv-1.db",
            [
                (1527, "gemini-4-neon-high", now_ts, 20_000, 1_000, 80_000, "r1"),
                (1527, "gemini-4-neon-high", now_ts, 20_000, 1_000, 80_000, "r1"),  # dup resp_id ignored
                (1527, "gemini-4-neon-high", now_ts, 10_000, 2_000, 190_000, "r2"),
            ],
        )
        m = self.collector.collect_session_metrics(
            engine="agy",
            session_id="agy-conv-1",
            model="Gemini 4 Neon (High)",
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        # Latest step ctx: 10k + 190k = 200k / 1M = 20.0%
        self.assertEqual(m["context_tokens"], 200_000)
        self.assertEqual(m["context_window"], 1_000_000)
        self.assertEqual(m["context_pct"], 20.0)
        # Cumulative: in=30k, cr=270k, out=3k => hit = 270/(30+270) = 90.0%, total=303k
        self.assertEqual(m["cache_hit_rate"], 90.0)
        self.assertEqual(m["tokens_total"], 303_000)
        self.assertEqual(
            m["token_breakdown"],
            {"input_tokens": 30_000, "cache_creation_tokens": 0, "cache_read_tokens": 270_000, "output_tokens": 3_000},
        )

        # Fallback to transcript.jsonl when DB is absent
        tpath = self.agy_dir / "brain" / "agy-jsonl-only" / ".system_generated" / "logs" / "transcript.jsonl"
        tpath.parent.mkdir(parents=True, exist_ok=True)
        iso_now = dt.datetime.now(dt.timezone.utc).isoformat()
        tpath.write_text(
            "\n".join([
                json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "step_index": 1,
                    "created_at": iso_now,
                    "model": "gemini-4-neon-high",
                    "input_tokens": 50_000,
                    "cache_read_tokens": 200_000,
                    "output_tokens": 1_500,
                    "content": "hello",
                }),
                json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "step_index": 2,
                    "created_at": iso_now,
                    "model": "gemini-4-neon-high",
                    "input_tokens": 30_000,
                    "cache_read_tokens": 270_000,
                    "output_tokens": 2_500,
                    "content": "world",
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        m2 = self.collector.collect_session_metrics(
            engine="agy",
            session_id="agy-jsonl-only",
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertEqual(m2["context_tokens"], 300_000)
        self.assertEqual(m2["context_window"], 1_000_000)
        self.assertEqual(m2["context_pct"], 30.0)
        # hit = (200k + 270k) / (50k + 200k + 30k + 270k) = 470 / 550 = 85.5%
        self.assertEqual(m2["cache_hit_rate"], 85.5)

        # TranscriptStreamer live_metrics matches identically
        streamer = TranscriptStreamer(state_dir=self.home, agy_dir=self.agy_dir, claude_dir=self.claude_dir, codex_dir=self.codex_dir)
        turns_res = streamer.read_turns("agy", "agy-jsonl-only")
        self.assertEqual(turns_res["live_metrics"]["context_pct"], 30.0)
        self.assertEqual(turns_res["live_metrics"]["cache_hit_rate"], 85.5)

    def test_claude_streaming_dedup_and_subagent_accounting(self) -> None:
        iso_now = dt.datetime.now(dt.timezone.utc).isoformat()
        proj = self.claude_dir / "projects" / "demo-proj"
        proj.mkdir(parents=True, exist_ok=True)
        main = proj / "claude-sid-1.jsonl"
        main.write_text(
            "\n".join([
                # Streamed chunk 1 for m1
                json.dumps({
                    "type": "assistant",
                    "timestamp": iso_now,
                    "message": {
                        "id": "m1",
                        "model": "claude-sonnet-4-5",
                        "content": [{"type": "text", "text": "part 1"}],
                        "usage": {
                            "input_tokens": 1_000,
                            "cache_creation_input_tokens": 9_000,
                            "cache_read_input_tokens": 40_000,
                            "output_tokens": 100,
                        },
                    },
                }),
                # Streamed chunk 2 for same m1 -> replaces chunk 1 usage
                json.dumps({
                    "type": "assistant",
                    "timestamp": iso_now,
                    "message": {
                        "id": "m1",
                        "model": "claude-sonnet-4-5",
                        "content": [{"type": "text", "text": "part 2"}],
                        "usage": {
                            "input_tokens": 1_000,
                            "cache_creation_input_tokens": 9_000,
                            "cache_read_input_tokens": 40_000,
                            "output_tokens": 500,
                        },
                    },
                }),
                # Turn 2: ctx = 2k + 8k + 150k = 160k / 200k = 80.0%
                json.dumps({
                    "type": "assistant",
                    "timestamp": iso_now,
                    "message": {
                        "id": "m2",
                        "model": "claude-sonnet-4-5",
                        "content": [{"type": "text", "text": "done"}],
                        "usage": {
                            "input_tokens": 2_000,
                            "cache_creation_input_tokens": 8_000,
                            "cache_creation": {
                                "ephemeral_5m_input_tokens": 5_000,
                                "ephemeral_1h_input_tokens": 3_000,
                            },
                            "cache_read_input_tokens": 150_000,
                            "output_tokens": 1_500,
                        },
                    },
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        # Subagent transcript: contributes to totals & cache hit, NOT to main context_tokens
        sub_dir = proj / "claude-sid-1" / "subagents"
        sub_dir.mkdir(parents=True, exist_ok=True)
        (sub_dir / "agent-1.jsonl").write_text(
            json.dumps({
                "type": "assistant",
                "timestamp": iso_now,
                "message": {
                    "id": "s1",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 5_000,
                        "cache_creation_input_tokens": 0,
                        "cache_read_input_tokens": 35_000,
                        "output_tokens": 500,
                    },
                },
            }) + "\n",
            encoding="utf-8",
        )

        m = self.collector.collect_session_metrics(
            engine="claude",
            session_id="claude-sid-1",
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        # Main session context = 160k / 200k = 80.0% (NOT subagent's 40k!)
        self.assertEqual(m["context_tokens"], 160_000)
        self.assertEqual(m["context_window"], 200_000)
        self.assertEqual(m["context_pct"], 80.0)
        # Total input = 1k+2k+5k=8k, write = 9k+8k=17k, read = 40k+150k+35k=225k, out = 500+1500+500=2500
        # prompt = 250k, hit = 225/250 = 90.0%, total = 252_500
        self.assertEqual(m["cache_hit_rate"], 90.0)
        self.assertEqual(m["tokens_total"], 252_500)
        self.assertEqual(
            m["token_breakdown"],
            {"input_tokens": 8_000, "cache_creation_tokens": 17_000, "cache_read_tokens": 225_000, "output_tokens": 2_500},
        )

        streamer = TranscriptStreamer(state_dir=self.home, agy_dir=self.agy_dir, claude_dir=self.claude_dir, codex_dir=self.codex_dir)
        tres = streamer.read_turns("claude", "claude-sid-1")
        self.assertEqual(tres["live_metrics"]["context_pct"], 80.0)
        # Main-only stream hit = 190 / (3 + 17 + 190) = 190/210 = 90.5%
        self.assertEqual(tres["live_metrics"]["cache_hit_rate"], 90.5)

    def test_codex_rollout_token_count_metrics(self) -> None:
        iso_now = dt.datetime.now(dt.timezone.utc).isoformat()
        rpath = self.codex_dir / "sessions" / "2026" / "12" / "24" / "rollout-2026-12-24-codex-sid-1.jsonl"
        rpath.parent.mkdir(parents=True, exist_ok=True)
        rpath.write_text(
            "\n".join([
                json.dumps({"timestamp": iso_now, "type": "session_meta", "payload": {"model": "gpt-5.3-codex"}}),
                # Null info token_count event should be safely ignored
                json.dumps({"timestamp": iso_now, "type": "event_msg", "payload": {"type": "token_count", "info": None}}),
                json.dumps({
                    "timestamp": iso_now,
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "model_context_window": 258_400,
                            "last_token_usage": {"input_tokens": 129_200, "cached_input_tokens": 103_360, "output_tokens": 800},
                            "total_token_usage": {"input_tokens": 200_000, "cached_input_tokens": 160_000, "output_tokens": 2_000},
                        },
                    },
                }),
                # Duplicate cumulative event should NOT double count
                json.dumps({
                    "timestamp": iso_now,
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "model_context_window": 258_400,
                            "last_token_usage": {"input_tokens": 129_200, "cached_input_tokens": 103_360, "output_tokens": 800},
                            "total_token_usage": {"input_tokens": 200_000, "cached_input_tokens": 160_000, "output_tokens": 2_000},
                        },
                    },
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        m = self.collector.collect_session_metrics(
            engine="codex",
            session_id="codex-sid-1",
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertEqual(m["context_tokens"], 129_200)
        self.assertEqual(m["context_window"], 258_400)
        self.assertEqual(m["context_pct"], 50.0)
        # OpenAI input_tokens (200k) already includes cached_input_tokens (160k) => 160k / 200k = 80.0%
        self.assertEqual(m["cache_hit_rate"], 80.0)
        self.assertEqual(m["tokens_total"], 202_000)
        self.assertEqual(
            m["token_breakdown"],
            {"input_tokens": 40_000, "cache_creation_tokens": 0, "cache_read_tokens": 160_000, "output_tokens": 2_000},
        )

        streamer = TranscriptStreamer(state_dir=self.home, agy_dir=self.agy_dir, claude_dir=self.claude_dir, codex_dir=self.codex_dir)
        tres = streamer.read_turns("codex", "codex-sid-1")
        self.assertEqual(tres["live_metrics"]["context_pct"], 50.0)
        self.assertEqual(tres["live_metrics"]["cache_hit_rate"], 80.0)

    def test_daemon_api_state_multi_engine_and_empty_null_safety(self) -> None:
        now_dt = dt.datetime.now().astimezone()
        iso_now = now_dt.isoformat()
        iso_yesterday = (now_dt - dt.timedelta(days=2)).isoformat()

        # 1. Secretary on agy DB (today)
        _make_agy_db(
            self.agy_dir / "conversations" / "sec-agy-1.db",
            [(1527, "gemini-4-neon-high", now_dt.timestamp(), 100_000, 10_000, 400_000, "sr1")],
        )
        (self.home / "secretary.session").write_text("sec-agy-1\n", encoding="utf-8")

        # 2. Claude worker with both yesterday (excluded from today) and today usage
        cproj = self.claude_dir / "projects" / "p1"
        cproj.mkdir(parents=True, exist_ok=True)
        (cproj / "w-claude-sid.jsonl").write_text(
            "\n".join([
                json.dumps({
                    "type": "assistant",
                    "timestamp": iso_yesterday,
                    "message": {
                        "id": "old1",
                        "model": "claude-sonnet-4-5",
                        "usage": {"input_tokens": 500_000, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 50_000},
                    },
                }),
                json.dumps({
                    "type": "assistant",
                    "timestamp": iso_now,
                    "message": {
                        "id": "new1",
                        "model": "claude-sonnet-4-5",
                        "usage": {"input_tokens": 10_000, "cache_creation_input_tokens": 10_000, "cache_read_input_tokens": 160_000, "output_tokens": 5_000},
                    },
                }),
            ]) + "\n",
            encoding="utf-8",
        )

        # 3. Codex worker (today)
        rpath = self.codex_dir / "sessions" / "2026" / "12" / "24" / "rollout-2026-12-24-w-codex-sid.jsonl"
        rpath.parent.mkdir(parents=True, exist_ok=True)
        rpath.write_text(
            json.dumps({
                "timestamp": iso_now,
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "model_context_window": 200_000,
                        "last_token_usage": {"input_tokens": 190_000, "cached_input_tokens": 171_000, "output_tokens": 1_000},
                        "total_token_usage": {"input_tokens": 200_000, "cached_input_tokens": 180_000, "output_tokens": 2_000},
                    },
                },
            }) + "\n",
            encoding="utf-8",
        )

        (self.home / "config.json").write_text(
            json.dumps({"secretary_agent": "agy", "secretary_model": "gemini-4-neon-high"}),
            encoding="utf-8",
        )
        (self.home / "registry.json").write_text(
            json.dumps({
                "workers": {
                    "w-claude": {"agent": "claude", "model": "claude-sonnet-4-5", "session": "w-claude-sid", "status": "WORKING", "dir": str(self.root)},
                    "w-codex": {"agent": "codex", "model": "gpt-5.3-codex", "session": "w-codex-sid", "status": "WORKING", "dir": str(self.root)},
                    "w-empty": {"agent": "claude", "model": "claude-sonnet-4-5", "session": "missing-sid", "status": "WORKING", "dir": str(self.root)},
                }
            }),
            encoding="utf-8",
        )

        streamer = TranscriptStreamer(
            state_dir=self.home,
            agy_dir=self.agy_dir,
            claude_dir=self.claude_dir,
            codex_dir=self.codex_dir,
        )
        daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=streamer,
            enable_event_poller=False,
        )
        info = daemon.start(background=True)
        try:
            state = _http_get_json(f"{info['url']}/api/state", daemon.token)
            by_name = {s["name"]: s for s in state["sessions"]}

            # Secretary (agy): ctx = 500k / 1M = 50.0%, hit = 400k / 500k = 80.0%
            self.assertEqual(by_name["secretary"]["context_pct"], 50.0)
            self.assertEqual(by_name["secretary"]["context_tokens"], 500_000)
            self.assertEqual(by_name["secretary"]["context_window"], 1_000_000)
            self.assertEqual(by_name["secretary"]["cache_hit_rate"], 80.0)

            # Claude worker: ctx = 180k / 200k = 90.0%, cumulative includes yesterday + today
            self.assertEqual(by_name["w-claude"]["context_pct"], 90.0)
            self.assertEqual(by_name["w-claude"]["context_tokens"], 180_000)
            self.assertEqual(by_name["w-claude"]["context_window"], 200_000)
            self.assertAlmostEqual(by_name["w-claude"]["cache_hit_rate"], round(160_000 / 680_000 * 100, 1))

            # Codex worker: ctx = 190k / 200k = 95.0%, hit = 180k / 200k = 90.0%
            self.assertEqual(by_name["w-codex"]["context_pct"], 95.0)
            self.assertEqual(by_name["w-codex"]["cache_hit_rate"], 90.0)

            # Empty worker: strictly None (never fabricated!)
            self.assertIsNone(by_name["w-empty"]["context_pct"])
            self.assertIsNone(by_name["w-empty"]["context_tokens"])
            self.assertIsNone(by_name["w-empty"]["context_window"])
            self.assertIsNone(by_name["w-empty"]["cache_hit_rate"])
            self.assertIsNone(by_name["w-empty"]["tokens_total"])

            # Global today totals (excludes w-claude's yesterday bucket!):
            # agy today: in=100k, w=0, cr=400k, out=10k
            # claude today: in=10k, w=10k, cr=160k, out=5k
            # codex today: in=20k, w=0, cr=180k, out=2k
            # sum: in=130k, w=10k, cr=740k, out=17k => prompt=880k, total=897k, hit = 740/880 = 84.1%
            cost = state["cost"]
            self.assertEqual(state["cost_today"], cost)
            self.assertEqual(cost["tokens_today"], 897_000)
            self.assertEqual(cost["cache_hit_rate"], 84.1)
            self.assertEqual(
                cost["token_breakdown_today"],
                {"input_tokens": 130_000, "cache_creation_tokens": 10_000, "cache_read_tokens": 740_000, "output_tokens": 17_000},
            )
            self.assertGreater(cost["today_usd"], 0.0)
        finally:
            daemon.stop()

    def test_daemon_api_state_returns_null_metrics_when_no_usage_exists(self) -> None:
        empty_home = self.root / "empty-home"
        empty_home.mkdir(parents=True, exist_ok=True)
        streamer = TranscriptStreamer(
            state_dir=empty_home,
            agy_dir=self.root / "empty-agy",
            claude_dir=self.root / "empty-claude",
            codex_dir=self.root / "empty-codex",
        )
        daemon = AgentSecDaemon(
            empty_home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=streamer,
            enable_event_poller=False,
        )
        info = daemon.start(background=True)
        try:
            state = _http_get_json(f"{info['url']}/api/state", daemon.token)
            self.assertIsNone(state["cost"]["tokens_today"])
            self.assertIsNone(state["cost"]["cache_hit_rate"])
            self.assertIsNone(state["cost"]["token_breakdown_today"])
            sec = next(s for s in state["sessions"] if s["name"] == "secretary")
            self.assertIsNone(sec["context_pct"])
            self.assertIsNone(sec["context_tokens"])
            self.assertIsNone(sec["context_window"])
            self.assertIsNone(sec["cache_hit_rate"])
            self.assertIsNone(sec["tokens_total"])
        finally:
            daemon.stop()

    def test_claude_incomplete_first_line_does_not_crash(self) -> None:
        iso_now = dt.datetime.now(dt.timezone.utc).isoformat()
        proj = self.claude_dir / "projects" / "demo-proj"
        proj.mkdir(parents=True, exist_ok=True)
        main = proj / "partial-sid.jsonl"
        line = json.dumps({
            "type": "assistant",
            "timestamp": iso_now,
            "message": {
                "id": "m1",
                "model": "claude-sonnet-4-5",
                "usage": {
                    "input_tokens": 10_000,
                    "cache_creation_input_tokens": 0,
                    "cache_read_input_tokens": 90_000,
                    "output_tokens": 500,
                },
            },
        })
        # Write without trailing newline (simulates mid-write partial line)
        main.write_text(line, encoding="utf-8")
        m_partial = self.collector.collect_session_metrics(
            engine="claude",
            session_id="partial-sid",
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertIsNone(m_partial["context_pct"])
        self.assertIsNone(m_partial["cache_hit_rate"])

        # Complete line with trailing newline -> incrementally picked up
        main.write_text(line + "\n", encoding="utf-8")
        m_done = self.collector.collect_session_metrics(
            engine="claude",
            session_id="partial-sid",
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertEqual(m_done["context_pct"], 50.0)
        self.assertEqual(m_done["cache_hit_rate"], 90.0)

    def test_symlink_escape_and_corrupt_files_safely_rejected(self) -> None:
        iso_now = dt.datetime.now(dt.timezone.utc).isoformat()
        outside = self.root / "outside-secret"
        outside.mkdir(parents=True, exist_ok=True)

        # Outside Claude jsonl + symlink inside claude projects
        ext_claude = outside / "leaked.jsonl"
        ext_claude.write_text(
            json.dumps({
                "type": "assistant",
                "timestamp": iso_now,
                "message": {
                    "id": "m1",
                    "model": "claude-sonnet-4-5",
                    "usage": {"input_tokens": 1_000, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 9_000, "output_tokens": 100},
                },
            }) + "\n",
            encoding="utf-8",
        )
        proj = self.claude_dir / "projects" / "p1"
        proj.mkdir(parents=True, exist_ok=True)
        (proj / "symlink-claude.jsonl").symlink_to(ext_claude)

        # Outside agy DB + symlink inside agy conversations
        ext_db = outside / "ext.db"
        _make_agy_db(ext_db, [(1527, "gemini-4-neon-high", time.time(), 10_000, 1_000, 90_000, "r1")])
        (self.agy_dir / "conversations").mkdir(parents=True, exist_ok=True)
        (self.agy_dir / "conversations" / "symlink-agy.db").symlink_to(ext_db)

        # Outside codex rollout + symlink inside codex sessions
        ext_codex = outside / "rollout-ext.jsonl"
        ext_codex.write_text(
            json.dumps({
                "timestamp": iso_now,
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "model_context_window": 200_000,
                        "last_token_usage": {"input_tokens": 50_000, "cached_input_tokens": 40_000, "output_tokens": 500},
                        "total_token_usage": {"input_tokens": 50_000, "cached_input_tokens": 40_000, "output_tokens": 500},
                    },
                },
            }) + "\n",
            encoding="utf-8",
        )
        c_sess = self.codex_dir / "sessions" / "2026" / "12" / "24"
        c_sess.mkdir(parents=True, exist_ok=True)
        (c_sess / "rollout-2026-12-24-symlink-codex.jsonl").symlink_to(ext_codex)

        # All symlink escapes must return empty/null metrics
        for eng, sid in (("claude", "symlink-claude"), ("agy", "symlink-agy"), ("codex", "symlink-codex")):
            m = self.collector.collect_session_metrics(
                engine=eng,
                session_id=sid,
                agy_dir=self.agy_dir,
                claude_dirs=[self.claude_dir],
                codex_dirs=[self.codex_dir],
            )
            self.assertIsNone(m["context_pct"], f"symlink escape allowed for {eng}")
            self.assertIsNone(m["cache_hit_rate"], f"symlink escape allowed for {eng}")

        # Explicit transcript_path pointing outside allowed roots must also be rejected
        m_ext_tp = self.collector.collect_session_metrics(
            engine="claude",
            session_id="any",
            transcript_path=ext_claude,
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertIsNone(m_ext_tp["cache_hit_rate"])

        # Corrupt agy SQLite DB falls back gracefully to transcript.jsonl, and malformed token fields do not crash
        (self.agy_dir / "conversations" / "corrupt-agy.db").write_bytes(b"not a sqlite database")
        tpath = self.agy_dir / "brain" / "corrupt-agy" / ".system_generated" / "logs" / "transcript.jsonl"
        tpath.parent.mkdir(parents=True, exist_ok=True)
        tpath.write_text(
            "\n".join([
                "{broken json",
                json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "created_at": iso_now,
                    "input_tokens": "bad-str",
                    "cache_read_tokens": {},
                    "output_tokens": True,
                }),
                json.dumps({
                    "type": "PLANNER_RESPONSE",
                    "created_at": iso_now,
                    "model": "gemini-4-neon-high",
                    "input_tokens": 20_000,
                    "cache_read_tokens": 80_000,
                    "output_tokens": 1_000,
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        m_fb = self.collector.collect_session_metrics(
            engine="agy",
            session_id="corrupt-agy",
            agy_dir=self.agy_dir,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertEqual(m_fb["context_pct"], 10.0)
        self.assertEqual(m_fb["cache_hit_rate"], 80.0)

        # Path with URI-special characters (`#`, `?`, space) in agy_dir still opens read-only safely
        special_agy = self.root / "agy dir #1?v=2"
        _make_agy_db(
            special_agy / "conversations" / "special-sid.db",
            [(1527, "gemini-4-neon-high", time.time(), 10_000, 500, 90_000, "sp1")],
        )
        m_sp = self.collector.collect_session_metrics(
            engine="agy",
            session_id="special-sid",
            agy_dir=special_agy,
            claude_dirs=[self.claude_dir],
            codex_dirs=[self.codex_dir],
        )
        self.assertEqual(m_sp["context_pct"], 10.0)
        self.assertEqual(m_sp["cache_hit_rate"], 90.0)


if __name__ == "__main__":
    unittest.main()
