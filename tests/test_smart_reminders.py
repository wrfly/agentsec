"""Comprehensive tests for cron scheduling, `remind --cron`, LLM fallback parser,
and daemon `/api/reminders` + `/api/reminders/parse` endpoints.

    python3 -m unittest tests.test_smart_reminders
"""

from __future__ import annotations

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
from unittest import mock

try:
    from zoneinfo import ZoneInfo
except ImportError:
    ZoneInfo = None  # type: ignore[misc, assignment]

REPO_ROOT = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
for _p in (str(REPO_ROOT), str(TESTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from core.cron_expr import next_cron_time, normalize_cron, parse_cron
from core.daemon import AgentSecDaemon
from core.reminder_parser import (
    _AGY_MODEL_CACHE,
    _CONV_ID_RE,
    OutputLimitExceeded,
    extract_json_object,
    parse_reminder_with_llm,
    validate_parsed_payload,
)
from test_external_sessions import load as load_agentsec

TZ_PLUS8 = dt.timezone(dt.timedelta(hours=8))


class CronExprTests(unittest.TestCase):
    def test_standard_cron_intervals_and_lists(self):
        # Every 15 minutes
        base = dt.datetime(2026, 12, 24, 14, 10, 30, tzinfo=TZ_PLUS8)
        self.assertEqual(
            next_cron_time("*/15 * * * *", base),
            dt.datetime(2026, 12, 24, 14, 15, 0, tzinfo=TZ_PLUS8),
        )
        # Exact match on base minute must advance to strictly AFTER base
        at_exact = dt.datetime(2026, 12, 24, 14, 15, 0, tzinfo=TZ_PLUS8)
        self.assertEqual(
            next_cron_time("*/15 * * * *", at_exact),
            dt.datetime(2026, 12, 24, 14, 30, 0, tzinfo=TZ_PLUS8),
        )
        # Multiple hours
        self.assertEqual(
            next_cron_time("30 9,18 * * *", dt.datetime(2026, 12, 24, 10, 0, tzinfo=TZ_PLUS8)),
            dt.datetime(2026, 12, 24, 18, 30, 0, tzinfo=TZ_PLUS8),
        )

    def test_weekdays_and_multi_weekday_schedules(self):
        # Friday 2026-12-25 09:00 -> next weekday 09:00 is Monday 2026-12-28 09:00
        fri = dt.datetime(2026, 12, 25, 9, 0, 0, tzinfo=TZ_PLUS8)
        self.assertEqual(
            next_cron_time("0 9 * * 1-5", fri),
            dt.datetime(2026, 12, 28, 9, 0, 0, tzinfo=TZ_PLUS8),
        )
        self.assertEqual(
            next_cron_time("0 9 * * MON-FRI", fri),
            dt.datetime(2026, 12, 28, 9, 0, 0, tzinfo=TZ_PLUS8),
        )

        # Mon/Wed/Fri 15:00 from Mon 2026-12-28 15:00 -> Wed 2026-12-30 15:00 -> Fri 2027-01-01 15:00
        mon = dt.datetime(2026, 12, 28, 15, 0, 0, tzinfo=TZ_PLUS8)
        wed = next_cron_time("0 15 * * 1,3,5", mon)
        self.assertEqual(wed, dt.datetime(2026, 12, 30, 15, 0, 0, tzinfo=TZ_PLUS8))
        fri_next = next_cron_time("0 15 * * MON,WED,FRI", wed)
        self.assertEqual(fri_next, dt.datetime(2027, 1, 1, 15, 0, 0, tzinfo=TZ_PLUS8))

        # Sunday as both 0, 7, SUN, and FRI-SUN / SAT-SUN ranges
        sat = dt.datetime(2026, 12, 26, 10, 0, 0, tzinfo=TZ_PLUS8)
        sun_expected = dt.datetime(2026, 12, 27, 10, 0, 0, tzinfo=TZ_PLUS8)
        for expr in ("0 10 * * 0", "0 10 * * 7", "0 10 * * SUN", "0 10 * * FRI-SUN", "0 10 * * SAT-SUN"):
            self.assertEqual(next_cron_time(expr, sat), sun_expected, expr)

    def test_month_end_L_across_non_leap_and_leap_years(self):
        # Non-leap 2026: Jan 31 -> Feb 28 -> Mar 31 -> Apr 30
        jan31 = dt.datetime(2026, 1, 31, 9, 0, 0, tzinfo=TZ_PLUS8)
        feb28 = next_cron_time("0 9 L * *", jan31)
        self.assertEqual(feb28, dt.datetime(2026, 2, 28, 9, 0, 0, tzinfo=TZ_PLUS8))
        mar31 = next_cron_time("0 9 L * *", feb28)
        self.assertEqual(mar31, dt.datetime(2026, 3, 31, 9, 0, 0, tzinfo=TZ_PLUS8))
        apr30 = next_cron_time("0 9 L * *", mar31)
        self.assertEqual(apr30, dt.datetime(2026, 4, 30, 9, 0, 0, tzinfo=TZ_PLUS8))

        # Leap year 2028: Jan 31 -> Feb 29 -> Mar 31
        jan31_2028 = dt.datetime(2028, 1, 31, 9, 0, 0, tzinfo=TZ_PLUS8)
        feb29_2028 = next_cron_time("0 9 L * *", jan31_2028)
        self.assertEqual(feb29_2028, dt.datetime(2028, 2, 29, 9, 0, 0, tzinfo=TZ_PLUS8))
        mar31_2028 = next_cron_time("0 9 L * *", feb29_2028)
        self.assertEqual(mar31_2028, dt.datetime(2028, 3, 31, 9, 0, 0, tzinfo=TZ_PLUS8))

        # Combined list with L: 1,L
        self.assertEqual(
            next_cron_time("0 9 1,L * *", dt.datetime(2026, 2, 28, 9, 0, 0, tzinfo=TZ_PLUS8)),
            dt.datetime(2026, 3, 1, 9, 0, 0, tzinfo=TZ_PLUS8),
        )

    def test_leap_day_feb_29_and_month_names(self):
        base = dt.datetime(2026, 3, 1, 0, 0, 0, tzinfo=TZ_PLUS8)
        self.assertEqual(
            next_cron_time("0 9 29 FEB *", base),
            dt.datetime(2028, 2, 29, 9, 0, 0, tzinfo=TZ_PLUS8),
        )
        # Non-leap century boundary: 2100 is not a leap year -> skips to 2104-02-29
        century_base = dt.datetime(2096, 3, 1, 0, 0, 0, tzinfo=TZ_PLUS8)
        self.assertEqual(
            next_cron_time("0 9 29 2 *", century_base),
            dt.datetime(2104, 2, 29, 9, 0, 0, tzinfo=TZ_PLUS8),
        )

    def test_dst_spring_forward_gap_skipped_cleanly(self):
        if ZoneInfo is None:
            self.skipTest("zoneinfo unavailable")
        try:
            ny = ZoneInfo("America/New_York")
        except Exception:
            self.skipTest("America/New_York tzdata unavailable")
        # 2026-03-08 02:30 does not exist in America/New_York (spring forward at 02:00 -> 03:00)
        before = dt.datetime(2026, 3, 8, 1, 30, 0, tzinfo=ny)
        nxt = next_cron_time("30 2 * * *", before)
        self.assertEqual((nxt.year, nxt.month, nxt.day, nxt.hour, nxt.minute), (2026, 3, 9, 2, 30))

    def test_invalid_and_impossible_cron_rejected_immediately(self):
        bad_exprs = [
            "",
            "   ",
            "* * * *",
            "* * * * * *",
            "60 * * * *",
            "0 24 * * *",
            "0 9 32 * *",
            "0 9 0 * *",
            "0 9 * 13 *",
            "0 9 * * 8",
            "*/0 * * * *",
            "0 9 * * 5-2",
            "10-5 * * * *",
            "0 9 31 2 *",   # Feb 31 impossible
            "0 9 30 2 *",   # Feb 30 impossible
            "0 9 31 4 *",   # Apr 31 impossible
            "0 9 L-1 * *",  # unsupported L offset
            "0 9 L/2 * *",
            "-0 9 * * *",
            "0 9 * * *\nrm -rf /",
            "0 9 1,,2 * *",
            "foo bar baz qux quux",
            "０ 9 * * *",   # fullwidth non-ASCII digit rejected
            "0 9 1/² * *",  # superscript digit rejected
        ]
        for expr in bad_exprs:
            with self.assertRaises(ValueError, msg=f"expected ValueError for {expr!r}"):
                parse_cron(expr)

    def test_normalize_cron_collapses_whitespace(self):
        self.assertEqual(normalize_cron("  0   9   *  *   1-5  "), "0 9 * * 1-5")


class AgentSecCronReminderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.cs = load_agentsec(self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def _run_cli(self, *argv):
        out = io.StringIO()
        saved = sys.argv
        sys.argv = ["agentsec", *argv]
        try:
            with contextlib.redirect_stdout(out):
                self.cs.main()
        finally:
            sys.argv = saved
        return out.getvalue()

    def test_cmd_remind_cron_persists_lists_and_reschedules_in_place(self):
        # Create cron reminder using `auto` next occurrence
        stdout = self._run_cli("remind", "--cron", "0 9 * * 1-5", "--", "auto", "secretary", "看日报")
        self.assertIn("r1:", stdout)
        self.assertIn("cron 0 9 * * 1-5", stdout)

        items = self.cs.read_reminders()
        self.assertEqual(len(items), 1)
        r = items[0]
        self.assertEqual(r["id"], "r1")
        self.assertEqual(r["cron"], "0 9 * * 1-5")
        self.assertIsNone(r["every"])
        self.assertEqual(r["status"], "pending")

        # Listed output displays cron expression
        listed = self._run_cli("remind", "--list")
        self.assertIn("r1", listed)
        self.assertIn("cron 0 9 * * 1-5", listed)

        # Simulate Friday 2026-12-25 09:00 due -> fire_due_reminders delivers & advances to Mon 2026-12-28 09:00
        fri = dt.datetime(2026, 12, 25, 9, 0, 0, tzinfo=TZ_PLUS8)
        with self.cs.reminders() as data:
            data["items"][0]["due"] = fri.isoformat(timespec="seconds")

        delivered = []
        orig_deliver = self.cs.deliver_reminder
        self.cs.deliver_reminder = lambda rec: (delivered.append(dict(rec)), "secretary alerted")[1]
        try:
            # Freeze "now" to Friday 09:00:10+08:00
            fake_now = dt.datetime(2026, 12, 25, 9, 0, 10, tzinfo=TZ_PLUS8)

            class FakeDateTime(dt.datetime):
                @classmethod
                def now(cls, tz=None):
                    return fake_now if tz is None else fake_now.astimezone(tz)

            with mock.patch.object(self.cs.dt, "datetime", FakeDateTime):
                self.cs.fire_due_reminders()
        finally:
            self.cs.deliver_reminder = orig_deliver

        self.assertEqual(len(delivered), 1)
        self.assertEqual(delivered[0]["id"], "r1")
        after = self.cs.read_reminders()[0]
        self.assertEqual(after["id"], "r1")  # Keeps original ID
        self.assertEqual(after["status"], "pending")
        self.assertEqual(
            dt.datetime.fromisoformat(after["due"]),
            dt.datetime(2026, 12, 28, 9, 0, 0, tzinfo=TZ_PLUS8),
        )
        self.assertIn("secretary alerted", after["result"])

        # Calling fire_due_reminders again in the SAME minute must NOT double-fire
        delivered.clear()
        orig_deliver2 = self.cs.deliver_reminder
        self.cs.deliver_reminder = lambda rec: (delivered.append(dict(rec)), "secretary alerted")[1]
        try:
            fake_same_min = dt.datetime(2026, 12, 25, 9, 0, 45, tzinfo=TZ_PLUS8)

            class FakeDateTime2(dt.datetime):
                @classmethod
                def now(cls, tz=None):
                    return fake_same_min if tz is None else fake_same_min.astimezone(tz)

            with mock.patch.object(self.cs.dt, "datetime", FakeDateTime2):
                self.cs.fire_due_reminders()
        finally:
            self.cs.deliver_reminder = orig_deliver2
        self.assertEqual(delivered, [])

    def test_every_fixed_interval_remains_backward_compatible(self):
        stdout = self._run_cli("remind", "--every", "1d", "--", "+1h", "secretary", "旧周期任务")
        self.assertIn("r1:", stdout)
        items = self.cs.read_reminders()
        self.assertEqual(items[0]["every"], 86400)
        self.assertNotIn("cron", items[0])

    def test_cmd_remind_rejects_every_plus_cron_and_invalid_cron(self):
        with self.assertRaises(SystemExit):
            self._run_cli("remind", "--every", "1d", "--cron", "0 9 * * 1-5", "--", "+30m", "secretary", "冲突")
        with self.assertRaises(SystemExit):
            self._run_cli("remind", "--cron", "0 9 31 2 *", "--", "auto", "secretary", "非法日期")


class ReminderParserUnitTests(unittest.TestCase):
    def setUp(self):
        _AGY_MODEL_CACHE.clear()
        self.now_iso = "2026-12-24T15:40:00+08:00"

    def test_extract_json_object_variants(self):
        self.assertEqual(extract_json_object('{"ok": true, "text": "hi"}'), {"ok": True, "text": "hi"})
        fenced = 'Here is the JSON:\n```json\n{"ok": true, "when": "2026-12-30 09:00", "text": "check"}\n```\n'
        self.assertEqual(
            extract_json_object(fenced),
            {"ok": True, "when": "2026-12-30 09:00", "text": "check"},
        )
        prose = 'Sure! {"ok": false, "reason": "no time"} Hope that helps.'
        self.assertEqual(extract_json_object(prose), {"ok": False, "reason": "no time"})
        self.assertIsNone(extract_json_object("not json at all"))

    def test_mock_agy_json_envelope_and_isolation_and_injection_defense(self):
        captured_calls = []

        def fake_bounded(argv, **kwargs):
            captured_calls.append((argv, kwargs))
            if len(argv) >= 2 and argv[1] == "models":
                return subprocess.CompletedProcess(
                    argv,
                    0,
                    stdout="gemini-4-neon-high   Gemini Neon (High)\ngemini-4-hydrogen-low  Gemini Hydrogen (Low)\n",
                    stderr="",
                )
            envelope = {
                "conversation_id": "abc12345-dead-beef-cafe-1234567890ab",
                "status": "SUCCESS",
                "response": json.dumps(
                    {
                        "ok": True,
                        "when": "2026-12-30 09:00",
                        "every": "",
                        "cron": "",
                        "target": "secretary",
                        "text": "检查发布日志",
                    },
                    ensure_ascii=False,
                ),
            }
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(envelope), stderr="")

        injected_input = "下周三去检查发布日志; $(rm -rf /) && --model evil"
        with mock.patch("core.reminder_parser.shutil.which", side_effect=lambda x: "/usr/bin/agy" if x == "agy" else None), \
             mock.patch("core.reminder_parser._run_subprocess_bounded", side_effect=fake_bounded), \
             mock.patch("core.reminder_parser._cleanup_agy_conversation_async") as m_clean, \
             mock.patch.dict(
                 os.environ,
                 {
                     "AGENTSEC_WORKER": "as-test",
                     "AGENTSEC_HOME": "/tmp/fake",
                     "AGENTSEC_BRIDGE_SOCK": "/tmp/fake/bridge.sock",
                     "ANTIGRAVITY_SOURCE_METADATA": '{"conversationId":"parent"}',
                     "ANTIGRAVITY_AGENTAPI_EXE": "/usr/bin/agy",
                     "CLAUDECODE": "1",
                     "CLAUDE_CODE_ENTRYPOINT": "cli",
                     "TMUX": "/tmp/tmux-1000/default,123,0",
                     "TMUX_PANE": "%1",
                 },
             ):
            res = parse_reminder_with_llm(
                injected_input,
                now_iso=self.now_iso,
                tz="Asia/Shanghai",
                workers=["secretary", "as-tmux-core"],
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["when"], "2026-12-30 09:00")
        self.assertEqual(res["target"], "secretary")
        self.assertEqual(res["text"], "检查发布日志")
        self.assertEqual(res["model"], "gemini-4-hydrogen-low")
        self.assertEqual(res["source"], "llm")
        m_clean.assert_called_once_with("/usr/bin/agy", "abc12345-dead-beef-cafe-1234567890ab")

        # Verify invocation security: isolated tmp cwd, AGENTSEC_*/ANTIGRAVITY_*/CLAUDE_CODE_*/TMUX* stripped, -p=<prompt>
        parse_call = next(c for c in captured_calls if any(a.startswith("-p=") for a in c[0]))
        argv, kwargs = parse_call
        self.assertIn("--model", argv)
        self.assertEqual(argv[argv.index("--model") + 1], "gemini-4-hydrogen-low")
        self.assertIn("--disable-slash-commands", argv)
        for forbidden_var in (
            "AGENTSEC_WORKER",
            "AGENTSEC_HOME",
            "AGENTSEC_BRIDGE_SOCK",
            "ANTIGRAVITY_SOURCE_METADATA",
            "ANTIGRAVITY_AGENTAPI_EXE",
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "TMUX",
            "TMUX_PANE",
        ):
            self.assertNotIn(forbidden_var, kwargs["env"])
        self.assertIn("agentsec-remparse-", kwargs["cwd"])
        # User input never became a separate flag token
        self.assertFalse(any(a == "evil" for a in argv))
        # Leading-dash conversation IDs are rejected by _CONV_ID_RE
        self.assertIsNone(_CONV_ID_RE.fullmatch("--all-conversations"))
        self.assertIsNotNone(_CONV_ID_RE.fullmatch("abc12345-dead-beef"))

    def test_markdown_fenced_cron_and_claude_fallback(self):
        def fake_which(name):
            if name == "agy":
                return "/usr/bin/agy"
            if name == "claude":
                return "/usr/bin/claude"
            return None

        def fake_bounded(argv, **kwargs):
            if argv[0] == "/usr/bin/agy":
                if len(argv) > 1 and argv[1] == "models":
                    return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")
                return subprocess.CompletedProcess(argv, 1, stdout="", stderr="agy unavailable")
            # Fallback claude -p --model haiku returns markdown fenced cron JSON
            fenced = '```json\n{"ok": true, "when": "2026-12-31 09:00", "every": "", "cron": "0 9 L * *", "target": "secretary", "text": "续费"}\n```'
            return subprocess.CompletedProcess(argv, 0, stdout=fenced, stderr="")

        with mock.patch("core.reminder_parser.shutil.which", side_effect=fake_which), \
             mock.patch("core.reminder_parser._run_subprocess_bounded", side_effect=fake_bounded):
            res = parse_reminder_with_llm("每月底提醒续费", now_iso=self.now_iso, tz="Asia/Shanghai")

        self.assertTrue(res["ok"])
        self.assertEqual(res["cron"], "0 9 L * *")
        self.assertEqual(res["when"], "2026-12-31 09:00")
        self.assertEqual(res["model"], "haiku")

    def test_graceful_errors_on_malformed_json_timeout_overflow_past_time_and_no_cli(self):
        # 1. No CLI installed
        with mock.patch("core.reminder_parser.shutil.which", return_value=None):
            res = parse_reminder_with_llm("下周三开会", now_iso=self.now_iso)
            self.assertFalse(res["ok"])
            self.assertEqual(res["error_code"], "cli_unavailable")

        # 2. Timeout
        with mock.patch("core.reminder_parser.shutil.which", side_effect=lambda x: "/usr/bin/agy" if x == "agy" else None), \
             mock.patch("core.reminder_parser._run_subprocess_bounded", side_effect=subprocess.TimeoutExpired(["agy"], 15)):
            res = parse_reminder_with_llm("下周三开会", now_iso=self.now_iso)
            self.assertFalse(res["ok"])
            self.assertEqual(res["error_code"], "timeout")

        # 3. Output size overflow
        with mock.patch("core.reminder_parser.shutil.which", side_effect=lambda x: "/usr/bin/agy" if x == "agy" else None), \
             mock.patch("core.reminder_parser._run_subprocess_bounded", side_effect=OutputLimitExceeded("too big")):
            res = parse_reminder_with_llm("下周三开会", now_iso=self.now_iso)
            self.assertFalse(res["ok"])
            self.assertEqual(res["error_code"], "output_too_large")

        # 4. Malformed JSON
        with mock.patch("core.reminder_parser.shutil.which", side_effect=lambda x: "/usr/bin/claude" if x == "claude" else None), \
             mock.patch("core.reminder_parser._run_subprocess_bounded", return_value=subprocess.CompletedProcess(["claude"], 0, stdout="Sorry, I cannot help.", stderr="")):
            res = parse_reminder_with_llm("下周三开会", now_iso=self.now_iso)
            self.assertFalse(res["ok"])
            self.assertEqual(res["error_code"], "invalid_json")

        # 5. Payload validation catches past date, invalid cron, conflicting every+cron, bad target, leading dash text,
        # non-string types, and timedelta overflow
        now_dt = dt.datetime.fromisoformat(self.now_iso)
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "2026-12-20 09:00", "text": "past"}, now_dt)["error_code"],
            "past_time",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "+99999999999999d", "text": "huge"}, now_dt)["error_code"],
            "invalid_when",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "2026-12-30 09:00", "cron": "0 9 31 2 *", "text": "x"}, now_dt)["error_code"],
            "invalid_cron",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "2026-12-30 09:00", "every": "1d", "cron": "0 9 * * 1-5", "text": "x"}, now_dt)["error_code"],
            "conflicting_recurrence",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "2026-12-30 09:00", "target": "--bad", "text": "x"}, now_dt)["error_code"],
            "invalid_target",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "2026-12-30 09:00", "text": "-bad"}, now_dt)["error_code"],
            "invalid_text",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "2026-12-30 09:00", "text": ["not-a-str"]}, now_dt)["error_code"],
            "invalid_text",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": 12345, "text": "ok"}, now_dt)["error_code"],
            "invalid_when",
        )
        self.assertEqual(
            validate_parsed_payload({"ok": True, "when": "2026-12-30 09:00", "target": {"bad": 1}, "text": "ok"}, now_dt)["error_code"],
            "invalid_target",
        )
        # If cron is valid and model returned a slightly past `when`, auto-snap `when` to next cron trigger!
        snapped = validate_parsed_payload(
            {"ok": True, "when": "2026-12-24 09:00", "cron": "0 9 * * 1-5", "text": "看报表"},
            now_dt,
        )
        self.assertTrue(snapped["ok"])
        self.assertEqual(snapped["when"], "2026-12-25 09:00")

    def test_real_subprocess_output_limit_and_env_isolation(self):
        # 1. Real subprocess dumping >256 KiB is terminated immediately with output_too_large
        res_big = parse_reminder_with_llm(
            "每月底续费",
            now_iso=self.now_iso,
            config={"reminder_parse_cmd": [sys.executable, "-c", 'print("X" * (400 * 1024))']},
        )
        self.assertFalse(res_big["ok"])
        self.assertEqual(res_big["error_code"], "output_too_large")

        # 2. Real subprocess sees clean env (no AGENTSEC_*/ANTIGRAVITY_*/CLAUDE_CODE_*/TMUX*) and empty isolated cwd
        inspect_script = (
            "import json, os; "
            "leaked = [k for k in os.environ if k.startswith(('AGENTSEC_', 'ANTIGRAVITY_', 'CLAUDE_CODE_')) or k in ('CLAUDECODE', 'TMUX', 'TMUX_PANE')]; "
            "assert not leaked, f'leaked env: {leaked}'; "
            "assert 'agentsec-remparse-' in os.getcwd(), os.getcwd(); "
            "assert os.listdir('.') == [], os.listdir('.'); "
            'print(json.dumps({"ok": True, "when": "2026-12-30 09:00", "every": "", "cron": "", "target": "secretary", "text": "隔离验证通过"}))'
        )
        with mock.patch.dict(
            os.environ,
            {
                "AGENTSEC_WORKER": "as-leak",
                "ANTIGRAVITY_CONVERSATION_ID": "conv-leak",
                "CLAUDECODE": "1",
                "CLAUDE_CODE_SSE_PORT": "9999",
                "TMUX": "/tmp/tmux-fake",
                "TMUX_PANE": "%99",
            },
        ):
            res_iso = parse_reminder_with_llm(
                "下周三验证隔离",
                now_iso=self.now_iso,
                config={"reminder_parse_cmd": [sys.executable, "-c", inspect_script]},
            )
        self.assertTrue(res_iso["ok"], res_iso)
        self.assertEqual(res_iso["text"], "隔离验证通过")

    def test_custom_reminder_parse_cmd_from_config(self):
        py_script = (
            'import json; print(json.dumps({"ok": True, "when": "2026-12-30 15:00", '
            '"every": "", "cron": "0 15 * * 1,3,5", "target": "secretary", "text": "周例会"}))'
        )
        res = parse_reminder_with_llm(
            "每周一三五下午3点周例会",
            now_iso=self.now_iso,
            config={"reminder_parse_cmd": [sys.executable, "-c", py_script]},
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["cron"], "0 15 * * 1,3,5")
        self.assertEqual(res["text"], "周例会")


class DaemonSmartReminderApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.daemon = AgentSecDaemon(
            self.home, host="127.0.0.1", port=0, enable_event_poller=False
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self):
        self.daemon.stop()
        self.tmp.cleanup()

    def _req(self, method: str, path: str, body=None):
        import urllib.error
        import urllib.request

        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Authorization": f"Bearer {self.token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"{self.base}{path}",
            data=data,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode("utf-8"))

    def test_post_reminders_with_cron_and_get_state_returns_cron(self):
        status, payload = self._req(
            "POST",
            "/api/reminders",
            {
                "when": "auto",
                "cron": "0 9 * * 1-5",
                "target": "secretary",
                "text": "每个工作日看报表",
            },
        )
        self.assertEqual(status, 201)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["reminder"]["cron"], "0 9 * * 1-5")
        self.assertEqual(payload["reminder"]["text"], "每个工作日看报表")

        st_code, state = self._req("GET", "/api/state")
        self.assertEqual(st_code, 200)
        self.assertEqual(len(state["reminders"]), 1)
        self.assertEqual(state["reminders"][0]["cron"], "0 9 * * 1-5")

        # Reject invalid cron and conflicting every+cron with 400
        bad_code, _ = self._req(
            "POST",
            "/api/reminders",
            {"when": "auto", "cron": "0 9 31 2 *", "target": "secretary", "text": "bad"},
        )
        self.assertEqual(bad_code, 400)

        conflict_code, _ = self._req(
            "POST",
            "/api/reminders",
            {"when": "+30m", "every": "1d", "cron": "0 9 * * 1-5", "target": "secretary", "text": "both"},
        )
        self.assertEqual(conflict_code, 400)

    def test_post_reminders_parse_route_success_and_graceful_failure(self):
        fake_ok = {
            "ok": True,
            "when": "2026-12-30 09:00",
            "every": "",
            "cron": "0 9 * * 1-5",
            "target": "secretary",
            "text": "看报表",
            "source": "llm",
            "model": "mock-light",
        }
        with mock.patch("core.daemon.parse_reminder_with_llm", return_value=fake_ok) as m_parse:
            code, res = self._req(
                "POST",
                "/api/reminders/parse",
                {"text": "每个工作日早上9点看报表", "now_iso": "2026-12-24T15:40:00+08:00", "tz": "Asia/Shanghai"},
            )
        self.assertEqual(code, 200)
        self.assertEqual(res, fake_ok)
        m_parse.assert_called_once()

        # Unavailable CLI returns HTTP 200 structured error (never 500)
        with mock.patch("core.reminder_parser.shutil.which", return_value=None):
            code2, res2 = self._req("POST", "/api/reminders/parse", {"text": "下周三检查日志"})
        self.assertEqual(code2, 200)
        self.assertFalse(res2["ok"])
        self.assertEqual(res2["error_code"], "cli_unavailable")

        # Invalid non-string payload fields return HTTP 200 structured error (never 500)
        code3, res3 = self._req("POST", "/api/reminders/parse", {"text": ["not", "a", "string"]})
        self.assertEqual(code3, 200)
        self.assertFalse(res3["ok"])
        self.assertEqual(res3["error_code"], "invalid_input")


if __name__ == "__main__":
    unittest.main()
