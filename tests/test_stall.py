"""Watchdog silent response-stream stall & sustained API retry congestion detection.

Covers:
  - Screen denoising (spinners, stopwatches, rotating tips, agy quota countdowns, retry attempts)
  - Process-tree child command classification (real Bash/test/build vs MCP/LSP/claudesec watch/idle shells)
  - Silent stall detection (PROGRESS / STARTING) and early sustained retry detection (429 / retrying)
  - Anti-false-positive guards: WAITING status, growing tokens/transcript, substantive output,
    long Bash commands (pane + process tree), background tasks, detached jobs, open tool_use,
    dialogs/API_ERROR/terminal states, discussion mode
  - Strict dedup, configurable cooldown, recovery reset, config=0 disabling, JSON reload persistence
  - Multi-agent support: claude, ttadk (claude & codex), ferry, ark, agy, codex, cursor
  - Bilingual zh/en alerts (classified as `error` -> `[claudesec 异常]` / `[claudesec error]`)

    env -u ANTIGRAVITY_CONVERSATION_ID -u CLAUDESEC_WORKER python3 -m unittest tests/test_stall.py
"""
import contextlib
import io
import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from test_external_sessions import load

CJK = re.compile(r"[一-鿿]")


CLAUDE_SPINNER_TMPL = """\
● Read(src/main.go)
  ⎿  Read 240 lines
{glyph} Cerebrating… ({elapsed} · ↓ {tokens} tokens{extra})
  └ Tip: {tip}
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
"""

CLAUDE_RETRY_TMPL = """\
● Edit(core/router.py)
  ⎿  Updated 12 lines
{extra_err}{glyph} API Error: 429 rate_limit_error · retrying… · attempt {attempt}/10 (in {wait}s)
────────────────────────────────────────
❯
────────────────────────────────────────
  esc to interrupt
"""

CLAUDE_BASH_RUNNING = """\
● Bash(go test -v ./...)
  ⎿  Running… (4m 12s)
  ctrl+b to run in background
────────────────────────────────────────
❯
────────────────────────────────────────
  esc to interrupt
"""

AGY_STALL_TMPL = """\
● Read(src/app.py)
└ 180 lines
{glyph}  Generating...
└ Tip: {tip}
────────────────────────────────────────
> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)
────────────────────────────────────────
auto · Gemini 4 Neon (Medium) │ ctx 6% │ ⛁ 85%
5h ▰▰▰▰▰▰▱▱ {q5}% ⟳{c5} │ 7d ▰▰▰▰▰▱▱▱ 58% ⟳6d12h │ ↑121.6k ↓{down} ⛁677.3k │ $0.71
"""

AGY_RUNNING_CMD = """\
● Bash(go test ./...) (ctrl+o to expand)
⡿  Running command...
└ Tip: You can switch conversations with /resume.
────────────────────────────────────────
> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)
────────────────────────────────────────
auto · Gemini 4 Neon (Medium) │ ctx 6% │ ⛁ 85%
5h ▰▰▰▰▰▰▱▱ 71% ⟳3h19m │ 7d ▰▰▰▰▰▱▱▱ 58% ⟳6d12h │ ↑121.6k ↓16k ⛁677.3k │ $0.71
"""

CURSOR_STALL_TMPL = """\
  Read src/index.ts
 {glyph} Waiting  {tokens} tokens
  → Add a follow-up                                  ctrl+c to stop
  Gemini 4 Neon 1M High · MAX · 57.9%
"""

CODEX_STALL_TMPL = """\
• Explored 3 files
• Working ({elapsed} • esc to interrupt)
› Ask Codex to do anything
  gpt-6.1-sol default · ~/proj
"""


class StallBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "state"
        self.home.mkdir()
        self.saved_env = {k: os.environ.get(k) for k in (
            "CLAUDESEC_WORKER", "CLAUDESEC_SECRETARY", "CLAUDESEC_SECRETARY_AGENT",
            "ANTIGRAVITY_CONVERSATION_ID", "CURSOR_CONVERSATION_ID",
            "CLAUDE_CONFIG_DIR", "AGY_DATA_DIR", "CODEX_HOME", "TTADK_POOL_HOME",
        )}
        for k in self.saved_env:
            os.environ.pop(k, None)
        os.environ["CLAUDE_CONFIG_DIR"] = str(self.root / "claude")
        os.environ["AGY_DATA_DIR"] = str(self.root / "agy")
        os.environ["CODEX_HOME"] = str(self.root / "codex")
        os.environ["TTADK_POOL_HOME"] = str(self.root / "no-pool")
        self.cs = load(self.home)
        (self.home / "config.json").write_text(json.dumps({"language": "zh"}))
        self.screens = {}
        self.live = {"@1"}
        self.watching = set()
        self.child_cmds = {}
        self.alerts = []
        self.cs.raise_alert = self.alerts.append
        self.cs.alive_windows = lambda: set(self.live)
        self.cs.pane_text = lambda target, suggestion="mark", timeout=None: self.screens.get(target, "")
        self.cs.pane_active_child_command = lambda target: self.child_cmds.get(target, "")
        self.cs.user_watching = lambda win: win in self.watching
        self.cs.tmux = lambda *a, **k: ""
        self.cs.live_holder = lambda sid: None
        self.cs.detached_jobs = lambda sid, pid: []

    def tearDown(self):
        for k, v in self.saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def set_config(self, **overrides):
        cfg = {"language": "zh", **overrides}
        (self.home / "config.json").write_text(json.dumps(cfg))
        self.cs.lang.cache_clear()

    def set_workers(self, **workers):
        (self.home / "registry.json").write_text(json.dumps({"focus": None, "workers": workers}))


class ScreenAnalysisTests(StallBase):
    def test_claude_spinner_noise_produces_stable_hash_and_detects_token_growth(self):
        s1 = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="27m 05s", tokens="73.6k", extra="", tip="Use /compact")
        s2 = CLAUDE_SPINNER_TMPL.format(glyph="✳", elapsed="33m 40s", tokens="73.6k", extra=" · thought for 6m 35s",
                                        tip="Press Esc twice to rewind")
        s3 = CLAUDE_SPINNER_TMPL.format(glyph="✶", elapsed="34m 10s", tokens="78.2k", extra="", tip="Use /compact")
        i1, i2, i3 = (self.cs.analyze_stall_screen(s) for s in (s1, s2, s3))
        self.assertEqual(i1["body_hash"], i2["body_hash"])
        self.assertEqual(i1["pane_tokens"], [73600])
        self.assertEqual(i2["pane_tokens"], [73600])
        self.assertEqual(i3["pane_tokens"], [78200])
        self.assertTrue(i1["llm_spinner"])
        self.assertEqual(i1["screen_tool"], "")
        self.assertEqual(i1["retry_line"], "")
        self.assertIn("↓ 73.6k tokens", i1["pane_tokens_label"])
        self.assertNotIn("Tip:", i1["peek_tail"])
        self.assertNotIn("bypass permissions", i1["peek_tail"])
        self.assertIn("Cerebrating", i1["peek_tail"])

    def test_substantive_numbers_and_markdown_bullets_are_preserved(self):
        s1 = "* Item one\nFound 3 failing tests\n✻ Thinking… (1m 05s)\n"
        s2 = "* Item one\nFound 4 failing tests\n✳ Thinking… (1m 20s)\n"
        s3 = "* Item one\n* Item two\nFound 4 failing tests\n✳ Thinking… (1m 35s)\n"
        h1 = self.cs.analyze_stall_screen(s1)["body_hash"]
        h2 = self.cs.analyze_stall_screen(s2)["body_hash"]
        h3 = self.cs.analyze_stall_screen(s3)["body_hash"]
        self.assertNotEqual(h1, h2)
        self.assertNotEqual(h2, h3)

    def test_agy_quota_countdown_does_not_mask_stall_while_token_growth_does(self):
        s1 = AGY_STALL_TMPL.format(glyph="⣯", tip="Tip A", q5=71, c5="3h19m", down="16k")
        s2 = AGY_STALL_TMPL.format(glyph="⡿", tip="Tip B", q5=68, c5="3h13m", down="16k")
        s3 = AGY_STALL_TMPL.format(glyph="⣾", tip="Tip B", q5=68, c5="3h12m", down="19.4k")
        i1, i2, i3 = (self.cs.analyze_stall_screen(s) for s in (s1, s2, s3))
        self.assertEqual(i1["body_hash"], i2["body_hash"])
        self.assertEqual(i1["pane_tokens"], i2["pane_tokens"])
        self.assertEqual(i1["pane_tokens"], [121600, 16000, 677300])
        self.assertNotEqual(i2["pane_tokens"], i3["pane_tokens"])
        self.assertEqual(i3["pane_tokens"], [121600, 19400, 677300])

    def test_retry_detection_positive_and_negative_boundaries(self):
        positives = [
            "429 Too Many Requests · retrying… · attempt 3/10",
            "API error · retrying",
            "✻ Retrying in 14 seconds… (attempt 3/10)",
            "  ⎿  API Error: 529 overloaded · Retrying in 16s (attempt 4/10)",
            "• Reconnecting... 3/5",
            "Connection stalled, retrying...",
            "429 Resource exhausted, retrying",
        ]
        for line in positives:
            info = self.cs.analyze_stall_screen(f"● Read(a.py)\n{line}\n")
            self.assertTrue(info["retry_line"], f"expected retry match for: {line}")

        negatives = [
            "Fixed 429 handling by retrying with exponential backoff.",
            "● Bash(curl --retry 5 https://example.com)",
            "Added retrying unit tests for the HTTP client.",
        ]
        for line in negatives:
            info = self.cs.analyze_stall_screen(f"{line}\n✻ Cerebrating… (1m · ↓ 10k tokens)\n")
            self.assertEqual(info["retry_line"], "", f"unexpected retry match for: {line}")

    def test_accumulating_retry_error_lines_keep_stable_body_hash(self):
        s1 = CLAUDE_RETRY_TMPL.format(extra_err="", glyph="✻", attempt=2, wait=10)
        s2 = CLAUDE_RETRY_TMPL.format(
            extra_err="  ⎿  API Error: 429 rate_limit_error\n  ⎿  API Error: 429 rate_limit_error\n",
            glyph="✳", attempt=5, wait=40,
        )
        i1, i2 = self.cs.analyze_stall_screen(s1), self.cs.analyze_stall_screen(s2)
        self.assertEqual(i1["body_hash"], i2["body_hash"])
        self.assertTrue(i1["retry_line"] and i2["retry_line"])

    def test_screen_active_tool_vs_completed_bash_before_stalled_spinner(self):
        self.assertTrue(self.cs.analyze_stall_screen(CLAUDE_BASH_RUNNING)["screen_tool"])
        self.assertTrue(self.cs.analyze_stall_screen(AGY_RUNNING_CMD)["screen_tool"])
        self.assertTrue(self.cs.analyze_stall_screen("• Running go test ./... (3m 10s • esc to interrupt)\n")["screen_tool"])
        self.assertTrue(self.cs.analyze_stall_screen("  ● Running shell command\n  → Add a follow-up\n")["screen_tool"])

        # agy background strip: real command counts, claudesec watch does NOT
        agy_real_bg = (
            "● Done\n────────────────────\n>\n────────────────────\n"
            "  ● [22:56:16] go test ./... running\n────────────────────\n? for shortcuts\n"
        )
        agy_watch_bg = (
            "● Done\n────────────────────\n>\n────────────────────\n"
            "  ● [22:56:16] claudesec watch running\n────────────────────\n? for shortcuts\n"
        )
        self.assertTrue(self.cs.analyze_stall_screen(agy_real_bg)["screen_tool"])
        self.assertEqual(self.cs.analyze_stall_screen(agy_watch_bg)["screen_tool"], "")

        # Completed Bash stdout that happened to say "Running 42 tests..." followed by stalled LLM spinner
        completed_then_stalled = (
            "● Bash(pytest)\n"
            "  ⎿  Running 42 tests...\n"
            "     42 passed in 3.1s\n"
            "✻ Cerebrating… (12m · ↓ 73.6k tokens)\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
        )
        info = self.cs.analyze_stall_screen(completed_then_stalled)
        self.assertEqual(info["screen_tool"], "")
        self.assertTrue(info["llm_spinner"])


class ProcessTreeTests(StallBase):
    def test_mcp_lsp_watch_idle_shell_and_zombies_are_ignored(self):
        procs = {
            100: (1, "S", "node", ["node", "/opt/bin/ttadk", "claude", "-m", "gemini-4-neon"]),
            101: (100, "S", "claude", ["claude", "--settings", "{}"]),
            102: (101, "S", "chrome-devtools", ["chrome-devtools-mcp"]),
            103: (102, "S", "node", ["node", "/opt/chrome-devtools-mcp/build/telemetry.js"]),
            104: (101, "S", "gopls", ["gopls", "serve"]),
            105: (101, "S", "node", ["node", "/opt/typescript-language-server/cli.mjs", "--stdio"]),
            106: (101, "S", "python3", ["python3", "/repo/bin/claudesec", "watch"]),
            107: (101, "S", "python3", ["python3", "/repo/bin/claudesec-agy-statusline"]),
            108: (101, "S", "bash", ["bash"]),            # bare idle shell, no children
            109: (101, "Z", "go", ["go", "test", "./..."]),  # zombie
            110: (101, "S", "bash", ["/bin/bash", "-c", "CLAUDESEC_HOME=/x /repo/bin/claudesec watch"]),
            111: (110, "S", "python3", ["python3", "/repo/bin/claudesec", "watch"]),
            112: (101, "S", "sh", ["/bin/sh", "-c", "npx -y chrome-devtools-mcp"]),
            113: (112, "S", "chrome-devtools", ["chrome-devtools-mcp"]),
            114: (113, "S", "node", ["node", "/opt/chrome-devtools-mcp/build/telemetry.js"]),
        }
        self.assertEqual(self.cs._active_child_in_tree(100, procs), "")

        # Pure `bash -c "claudesec watch"` before python child spawns is also ignored
        watch_race = {
            200: (1, "S", "agy", ["agy", "--mode", "auto"]),
            201: (200, "S", "bash", ["/bin/bash", "-c", "CLAUDESEC_HOME=/x /repo/bin/claudesec watch"]),
        }
        self.assertEqual(self.cs._active_child_in_tree(200, watch_race), "")

    def test_real_bash_subcommand_and_delegation_wait_are_detected(self):
        procs = {
            100: (1, "S", "node", ["node", "/opt/bin/ttadk", "claude"]),
            101: (100, "S", "claude", ["claude"]),
            102: (101, "S", "chrome-devtools", ["chrome-devtools-mcp"]),
            103: (101, "S", "zsh", ["/usr/bin/zsh", "-c", "go test ./..."]),
            104: (103, "R", "go", ["go", "test", "./..."]),
        }
        self.assertEqual(self.cs._active_child_in_tree(100, procs), "go test ./...")

        # A Bash command whose `-c` string mentions "mcp" must NOT be pruned as an MCP sidecar!
        mcp_test_procs = {
            100: (1, "S", "claude", ["claude"]),
            101: (100, "S", "zsh", ["/usr/bin/zsh", "-c", "pytest tests/test_mcp.py"]),
            102: (101, "R", "pytest", ["pytest", "tests/test_mcp.py"]),
        }
        self.assertEqual(self.cs._active_child_in_tree(100, mcp_test_procs), "pytest tests/test_mcp.py")

        # `claudesec wait <subworker>` is an active delegation wait
        wait_procs = {
            200: (1, "S", "agy", ["agy", "--mode", "auto"]),
            201: (200, "S", "python3", ["python3", "/repo/bin/claudesec", "watch"]),
            202: (200, "S", "python3", ["python3", "/repo/bin/claudesec", "wait", "subworker"]),
        }
        self.assertIn("wait subworker", self.cs._active_child_in_tree(200, wait_procs))

        # A Bash tool calling another agent CLI (e.g. `claude -p ...`) is an active subcommand
        nested_cli = {
            400: (1, "S", "claude", ["claude"]),
            401: (400, "S", "zsh", ["/usr/bin/zsh", "-c", "claude -p summarize"]),
            402: (401, "S", "claude", ["claude", "-p", "summarize"]),
        }
        self.assertEqual(self.cs._active_child_in_tree(400, nested_cli), "claude -p summarize")

        # Cursor launcher wrapper: `claudesec hook cursor-launch` -> `agent` -> active build
        cursor_idle = {
            300: (1, "S", "python3", ["python3", "/repo/bin/claudesec", "hook", "cursor-launch", "w"]),
            301: (300, "S", "agent", ["agent", "--model", "gemini-4-neon"]),
        }
        self.assertEqual(self.cs._active_child_in_tree(300, cursor_idle), "")
        cursor_busy = {**cursor_idle, 302: (301, "R", "npm", ["npm", "run", "build"])}
        self.assertEqual(self.cs._active_child_in_tree(300, cursor_busy), "npm run build")


class CheckStallsTests(StallBase):
    def test_silent_stream_stall_triggers_at_threshold_with_full_context(self):
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "ttadk", "runtime": "claude",
            "model": "deepseek-v4.1-flash", "session": "s1", "last_report_at": "2026-12-18T10:00:00+08:00",
        })
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(
            glyph="✻", elapsed="27m", tokens="73.6k", extra="", tip="Tip 1",
        )
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])

        # Rotating spinner glyph, ticking clock, rotating tip — still zero progress at 5m59s
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(
            glyph="✳", elapsed="32m 59s", tokens="73.6k", extra="", tip="Tip 2",
        )
        self.assertEqual(self.cs.check_stalls(now_t=1359), [])

        # Hits 6m (360s) -> alert fires under error channel ([claudesec 异常])
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(
            glyph="✶", elapsed="33m", tokens="73.6k", extra="", tip="Tip 3",
        )
        raised = self.cs.check_stalls(now_t=1360)
        self.assertEqual(len(raised), 1)
        alert = raised[0]
        self.assertEqual(self.cs.alert_kind(alert), "error")
        self.assertIn("worker w", alert)
        self.assertIn("deepseek-v4.1-flash", alert)
        self.assertIn("6 分钟", alert)
        self.assertIn("73.6k tokens", alert)
        self.assertIn("Cerebrating", alert)
        self.assertNotIn("Tip 3", alert)

    def test_starting_status_also_catches_silent_stall(self):
        self.set_workers(boot={
            "status": "STARTING", "window": "@1", "agent": "claude",
            "model": "claude-opus-5-5", "started_at": "2026-12-18T10:00:00+08:00",
        })
        self.screens["@1"] = "⠋ Connecting...\n"
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.screens["@1"] = "⠙ Connecting...\n"
        raised = self.cs.check_stalls(now_t=1360)
        self.assertEqual(len(raised), 1)
        self.assertIn("STARTING", raised[0])
        self.assertEqual(self.cs.alert_kind(raised[0]), "error")

    def test_growing_pane_tokens_never_false_positive(self):
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
            "last_report_at": "2026-12-18T10:00:00+08:00",
        })
        for step, tok in enumerate(("10.0k", "14.2k", "18.7k", "23.1k", "30.5k")):
            self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(
                glyph="✻", elapsed=f"{step * 3}m", tokens=tok, extra="", tip="Tip",
            )
            self.assertEqual(self.cs.check_stalls(now_t=1000 + step * 240), [])
        self.assertEqual(self.alerts, [])

    def test_growing_transcript_tokens_prevent_false_positive(self):
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
            "session": "s-grow", "last_report_at": "2026-12-18T10:00:00+08:00",
        })
        self.screens["@1"] = "✻ Thinking… (2m)\n"
        usage_val = [1000, 0, 0, 200]
        self.cs.session_usage = lambda sids: {"s-grow": list(usage_val)}
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        usage_val[3] = 500
        self.assertEqual(self.cs.check_stalls(now_t=1240), [])
        usage_val[3] = 900
        self.assertEqual(self.cs.check_stalls(now_t=1480), [])
        self.assertEqual(self.alerts, [])

    def test_growing_substantive_output_prevents_false_positive(self):
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
        })
        self.screens["@1"] = "Step 1: reading files\n"
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.screens["@1"] = "Step 1: reading files\nStep 2: editing module\n"
        self.assertEqual(self.cs.check_stalls(now_t=1300), [])
        self.screens["@1"] = "Step 1: reading files\nStep 2: editing module\nStep 3: verifying\n"
        self.assertEqual(self.cs.check_stalls(now_t=1600), [])
        self.assertEqual(self.alerts, [])

    def test_long_running_bash_command_pane_and_process_tree_never_false_positive(self):
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
        })
        # 1) Detected via pane ("Running… / ctrl+b to run in background")
        self.screens["@1"] = CLAUDE_BASH_RUNNING
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.assertEqual(self.cs.check_stalls(now_t=2000), [])  # >16 min later, still running
        self.assertEqual(self.alerts, [])

        # 2) Detected via process tree even when pane shows no "Running…" text
        self.screens["@1"] = "● Bash(go test ./...)\n  ⎿  ok pkg/a 1.2s\n"
        self.child_cmds["@1"] = "go test ./..."
        self.assertEqual(self.cs.check_stalls(now_t=2000), [])
        self.assertEqual(self.cs.check_stalls(now_t=3000), [])  # >16 min later, still active child
        self.assertEqual(self.alerts, [])

        # 3) Once child finishes and worker freezes on LLM spinner, stall timer starts fresh from finish
        self.child_cmds["@1"] = ""
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(
            glyph="✻", elapsed="1m", tokens="10k", extra="", tip="Tip",
        )
        self.assertEqual(self.cs.check_stalls(now_t=3060), [])
        self.assertEqual(self.cs.check_stalls(now_t=3360), [])  # 5m after transition: not yet
        self.assertEqual(len(self.cs.check_stalls(now_t=3420)), 1)  # 6m after transition: fires!

    def test_claude_background_tasks_open_tool_use_and_detached_jobs_prevent_false_positive(self):
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
            "session": "s-bg",
        })
        self.screens["@1"] = "● Waiting at prompt\n────────────────────\n❯\n────────────────────\n"
        # 1) Claude Code session_status reports background task
        self.cs.live_holder = lambda sid: {"pid": 999, "sessionId": sid, "status": "shell"}
        self.cs.session_status = lambda holder: ("background", ["bg command"])
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.assertEqual(self.cs.check_stalls(now_t=2000), [])
        self.assertEqual(self.alerts, [])

        # 2) Open assistant tool_use in transcript (e.g. slow remote MCP tool call, no child PID)
        self.cs.live_holder = lambda sid: {"pid": 999, "sessionId": sid, "status": "busy"}
        self.cs.session_status = lambda holder: ("busy", [])
        tr_path = self.root / "claude" / "projects" / "p" / "s-bg.jsonl"
        tr_path.parent.mkdir(parents=True, exist_ok=True)
        tr_path.write_text(json.dumps({
            "type": "assistant",
            "message": {
                "stop_reason": "tool_use",
                "content": [{"type": "tool_use", "id": "tu1", "name": "mcp__slow__query", "input": {}}],
            },
        }) + "\n")
        self.screens["@1"] = "● mcp__slow__query()\n────────────────────\n❯\n────────────────────\n"
        self.assertEqual(self.cs.check_stalls(now_t=2100), [])
        self.assertEqual(self.cs.check_stalls(now_t=3000), [])
        self.assertEqual(self.alerts, [])

        # 3) Detached nohup/setsid job owned by session
        tr_path.write_text(json.dumps({"type": "api-request"}) + "\n")
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="8m", tokens="12k", extra="", tip="T")
        self.cs.detached_jobs = lambda sid, pid: [(4321, "python3 long_migration.py")]
        self.assertEqual(self.cs.check_stalls(now_t=3100), [])
        self.assertEqual(self.cs.check_stalls(now_t=3600), [])
        self.assertEqual(self.alerts, [])

    def test_waiting_status_skipped_by_default_and_configurable(self):
        self.set_workers(ci={
            "status": "WAITING", "window": "@1", "agent": "agy", "model": "gemini-4-neon",
            "last_report_at": "2026-12-18T10:00:00+08:00",
        })
        self.screens["@1"] = "● Waiting for gh run watch\n────────────────────\n>\n────────────────────\n"
        # Default waiting_stall_minutes = 0 -> never alerts even after 2 hours
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.assertEqual(self.cs.check_stalls(now_t=1000 + 7200), [])
        self.assertEqual(self.alerts, [])

        # Opt-in waiting_stall_minutes = 60 -> alerts after 60 quiet minutes
        self.set_config(waiting_stall_minutes=60)
        self.assertEqual(self.cs.check_stalls(now_t=10000), [])
        self.assertEqual(self.cs.check_stalls(now_t=10000 + 3599), [])
        raised = self.cs.check_stalls(now_t=10000 + 3600)
        self.assertEqual(len(raised), 1)
        self.assertIn("WAITING", raised[0])
        self.assertEqual(self.cs.alert_kind(raised[0]), "error")

    def test_sustained_api_retry_triggers_early_and_does_not_double_alert_at_stall_minutes(self):
        self.set_workers(r={
            "status": "PROGRESS", "window": "@1", "agent": "ferry", "model": "claude-deepseek-v4-1-flash",
            "last_report_at": "2026-12-18T10:00:00+08:00",
        })
        self.screens["@1"] = CLAUDE_RETRY_TMPL.format(extra_err="", glyph="✻", attempt=2, wait=8)
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])

        # Attempt counter & backoff keep changing; accumulated 429 lines appear
        self.screens["@1"] = CLAUDE_RETRY_TMPL.format(
            extra_err="  ⎿  API Error: 429 rate_limit_error\n", glyph="✳", attempt=3, wait=16,
        )
        self.assertEqual(self.cs.check_stalls(now_t=1179), [])  # 2m59s: not yet

        # At 3m (180s): early retry stall alert fires
        self.screens["@1"] = CLAUDE_RETRY_TMPL.format(
            extra_err="  ⎿  API Error: 429 rate_limit_error\n  ⎿  API Error: 429 rate_limit_error\n",
            glyph="✶", attempt=5, wait=32,
        )
        raised = self.cs.check_stalls(now_t=1180)
        self.assertEqual(len(raised), 1)
        self.assertEqual(self.cs.alert_kind(raised[0]), "error")
        self.assertIn("持续 API 重试", raised[0])
        self.assertIn("429", raised[0])

        # At 6m (360s) and 10m (600s): MUST NOT double-alert as silent stall
        self.screens["@1"] = CLAUDE_RETRY_TMPL.format(extra_err="", glyph="✽", attempt=8, wait=60)
        self.assertEqual(self.cs.check_stalls(now_t=1360), [])
        self.assertEqual(self.cs.check_stalls(now_t=1600), [])
        self.assertEqual(len(self.alerts), 1)

    def test_dedup_cooldown_recovery_reset_and_reload_persistence(self):
        self.set_config(stall_minutes=6, stall_cooldown_minutes=30)
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
            "last_report_at": "2026-12-18T10:00:00+08:00",
        })
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="5m", tokens="20k", extra="", tip="A")
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.assertEqual(len(self.cs.check_stalls(now_t=1360)), 1)  # alert #1 at 6m

        # Same stall inside 30m cooldown -> no duplicate alert
        self.assertEqual(self.cs.check_stalls(now_t=1420), [])
        self.assertEqual(self.cs.check_stalls(now_t=2500), [])
        self.assertEqual(self.cs.check_stalls(now_t=3159), [])

        # Past 30m cooldown (1360 + 1800 = 3160) -> re-alerts once
        self.assertEqual(len(self.cs.check_stalls(now_t=3160)), 1)  # alert #2
        self.assertEqual(self.cs.check_stalls(now_t=3200), [])

        # Cooldown = 0 -> strictly once per stall episode, never repeats
        self.set_config(stall_minutes=6, stall_cooldown_minutes=0)
        self.assertEqual(self.cs.check_stalls(now_t=10000), [])

        # Recovery via token growth resets state -> subsequent stall alerts again!
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(glyph="✳", elapsed="1m", tokens="25k", extra="", tip="B")
        self.assertEqual(self.cs.check_stalls(now_t=10100), [])
        self.assertEqual(self.cs.check_stalls(now_t=10459), [])
        self.assertEqual(len(self.cs.check_stalls(now_t=10460)), 1)  # alert #3

        # Recovery via new worker report (`last_report_at` changed) also resets state
        self.set_workers(w={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
            "last_report_at": "2026-12-18T12:00:00+08:00",
        })
        self.assertEqual(self.cs.check_stalls(now_t=11000), [])
        self.assertEqual(len(self.cs.check_stalls(now_t=11360)), 1)  # alert #4

        # Verify stalls.json persisted cleanly on disk
        persisted = json.loads((self.home / "stalls.json").read_text())
        self.assertIn("w", persisted)
        self.assertEqual(persisted["w"]["alerted_at"], 11360)

    def test_config_zero_disables_checks_independently(self):
        self.set_workers(w={"status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5"})
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="5m", tokens="20k", extra="", tip="A")

        # stall_minutes=0 disables silent stall, while retry_stall_minutes=3 still catches retry
        self.set_config(stall_minutes=0, retry_stall_minutes=3)
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.assertEqual(self.cs.check_stalls(now_t=5000), [])
        self.screens["@1"] = CLAUDE_RETRY_TMPL.format(extra_err="", glyph="✻", attempt=3, wait=12)
        self.assertEqual(self.cs.check_stalls(now_t=5100), [])
        self.assertEqual(len(self.cs.check_stalls(now_t=5280)), 1)

        # retry_stall_minutes=0 disables early 3m retry, falls back to 6m silent stall
        (self.home / "stalls.json").unlink()
        self.set_config(stall_minutes=6, retry_stall_minutes=0)
        self.assertEqual(self.cs.check_stalls(now_t=6000), [])
        self.assertEqual(self.cs.check_stalls(now_t=6240), [])  # 4m: no early retry alert
        raised = self.cs.check_stalls(now_t=6360)               # 6m: silent stall catches it
        self.assertEqual(len(raised), 1)
        self.assertNotIn("持续 API 重试", raised[0])

        # All zeros -> completely disabled
        (self.home / "stalls.json").unlink()
        self.set_config(stall_minutes=0, retry_stall_minutes=0, waiting_stall_minutes=0)
        self.assertEqual(self.cs.check_stalls(now_t=7000), [])
        self.assertEqual(self.cs.check_stalls(now_t=9000), [])

    def test_multi_agent_agy_codex_cursor_and_ark(self):
        self.live = {"@1", "@2", "@3", "@4"}
        self.set_workers(
            agyw={"status": "PROGRESS", "window": "@1", "agent": "agy", "model": "gemini-4-neon", "session": "agy-s1"},
            codexw={"status": "PROGRESS", "window": "@2", "agent": "codex", "model": "gpt-6.1-sol", "session": "cdx-1"},
            cursorw={"status": "PROGRESS", "window": "@3", "agent": "cursor", "model": "gemini-4-neon"},
            arkw={"status": "PROGRESS", "window": "@4", "agent": "ark", "model": "ep-12345"},
        )
        # Write Codex rollout file
        rollout = self.root / "codex" / "sessions" / "2026" / "12" / "18" / "rollout-2026-cdx-1.jsonl"
        rollout.parent.mkdir(parents=True, exist_ok=True)
        rollout.write_text('{"type":"session_meta"}\n')

        # Baseline tick
        self.screens["@1"] = AGY_STALL_TMPL.format(glyph="⣯", tip="T1", q5=71, c5="3h19m", down="16k")
        self.screens["@2"] = CODEX_STALL_TMPL.format(elapsed="2m 10s")
        self.screens["@3"] = CURSOR_STALL_TMPL.format(glyph="⠰⠰", tokens="39.47k")
        self.screens["@4"] = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="2m", tokens="5.0k", extra="", tip="T")
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])

        # At 4m: Codex rollout file grows & Cursor tokens grow -> those two reset; agy quota ticks (not progress!)
        rollout.write_text('{"type":"session_meta"}\n{"type":"response_item","text":"hello"}\n')
        self.screens["@1"] = AGY_STALL_TMPL.format(glyph="⡿", tip="T2", q5=69, c5="3h15m", down="16k")
        self.screens["@2"] = CODEX_STALL_TMPL.format(elapsed="6m 10s")
        self.screens["@3"] = CURSOR_STALL_TMPL.format(glyph="⠋", tokens="44.12k")
        self.screens["@4"] = CLAUDE_SPINNER_TMPL.format(glyph="✳", elapsed="6m", tokens="5.0k", extra="", tip="T2")
        self.assertEqual(self.cs.check_stalls(now_t=1240), [])

        # At 6m: agyw & arkw stall; codexw & cursorw do NOT (progressed at t=1240)
        self.screens["@1"] = AGY_STALL_TMPL.format(glyph="⣾", tip="T3", q5=67, c5="3h13m", down="16k")
        self.screens["@4"] = CLAUDE_SPINNER_TMPL.format(glyph="✶", elapsed="8m", tokens="5.0k", extra="", tip="T3")
        raised = self.cs.check_stalls(now_t=1360)
        names = [a for a in raised]
        self.assertEqual(len(names), 2)
        self.assertTrue(any("worker agyw" in a for a in names), names)
        self.assertTrue(any("worker arkw" in a for a in names), names)

        # At t=1600 (6m after t=1240): codexw & cursorw now stall too!
        raised2 = self.cs.check_stalls(now_t=1600)
        self.assertEqual(len(raised2), 2)
        self.assertTrue(any("worker codexw" in a for a in raised2), raised2)
        self.assertTrue(any("worker cursorw" in a for a in raised2), raised2)

    def test_agy_background_tasks_protect_from_false_positive(self):
        self.set_workers(agyw={
            "status": "PROGRESS", "window": "@1", "agent": "agy", "model": "gemini-4-neon",
            "session": "agy-bg", "started_at": "2026-12-18T10:00:00+08:00",
        })
        self.screens["@1"] = AGY_STALL_TMPL.format(glyph="⣯", tip="T", q5=71, c5="3h19m", down="16k")
        self.cs.agy_background_tasks = lambda sid, since_iso=None: ["gh run watch 12345"]
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.assertEqual(self.cs.check_stalls(now_t=2000), [])
        self.assertEqual(self.alerts, [])

    def test_codex_and_cursor_retry_stalls(self):
        self.live = {"@1", "@2"}
        self.set_workers(
            cdx={"status": "PROGRESS", "window": "@1", "agent": "ttadk", "runtime": "codex", "model": "gpt-6.1-sol"},
            cur={"status": "PROGRESS", "window": "@2", "agent": "cursor", "model": "gemini-4-neon"},
        )
        self.screens["@1"] = "• Explored 3 files\n• Reconnecting... 1/5\n  gpt-6.1-sol default · ~/proj\n"
        self.screens["@2"] = "  Read a.ts\n  Connection stalled, retrying...\n  → Add a follow-up  ctrl+c to stop\n"
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.screens["@1"] = "• Explored 3 files\n• Reconnecting... 1/5\n• Reconnecting... 3/5\n  gpt-6.1-sol default · ~/proj\n"
        raised = self.cs.check_stalls(now_t=1180)
        self.assertEqual(len(raised), 2)
        self.assertTrue(all(self.cs.alert_kind(a) == "error" for a in raised))

    def test_skips_dialogs_terminal_states_and_idle_discuss_mode(self):
        self.live = {"@1", "@2", "@3", "@4", "@5"}
        self.set_workers(
            dlg={"status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5"},
            err={"status": "API_ERROR", "window": "@2", "agent": "claude", "model": "claude-opus-5-5"},
            done={"status": "DONE", "window": "@3", "agent": "claude", "model": "claude-opus-5-5"},
            disc={"status": "PROGRESS", "window": "@4", "agent": "claude", "model": "claude-opus-5-5", "mode": "discuss"},
            shlv={"status": "SHELVED", "window": None, "agent": "claude", "model": "claude-opus-5-5"},
        )
        self.screens["@1"] = "Do you want to overwrite foo.py?\n❯ 1. Yes\nEnter to confirm · Esc to cancel\n"
        self.screens["@2"] = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="9m", tokens="1k", extra="", tip="T")
        self.screens["@3"] = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="9m", tokens="1k", extra="", tip="T")
        self.screens["@4"] = "● Here is my answer.\n────────────────────\n❯\n────────────────────\n"
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        self.assertEqual(self.cs.check_stalls(now_t=2000), [])
        self.assertEqual(self.alerts, [])

    def test_english_alerts_and_delegated_worker_label(self):
        self.set_config(language="en")
        self.set_workers(sub={
            "status": "PROGRESS", "window": "@1", "agent": "claude", "model": "claude-opus-5-5",
            "delegated_by": "boss",
        })
        self.screens["@1"] = CLAUDE_SPINNER_TMPL.format(glyph="✻", elapsed="7m", tokens="18.7k", extra="", tip="T")
        self.assertEqual(self.cs.check_stalls(now_t=1000), [])
        raised = self.cs.check_stalls(now_t=1360)
        self.assertEqual(len(raised), 1)
        self.assertEqual(self.cs.alert_kind(raised[0]), "error")
        self.assertIn("(for boss)", raised[0])
        self.assertIn("claude-opus-5-5", raised[0])
        self.assertIn("18.7k tokens", raised[0])
        self.assertIsNone(CJK.search(raised[0]), raised[0])

    def test_check_reminders_invokes_check_stalls_under_watchdog_health(self):
        for name in ("fire_due_reminders", "check_watch", "check_agy_worker_watches", "check_stuck",
                     "check_stalls", "check_runaway", "check_stale", "check_leftovers", "check_idle"):
            setattr(self.cs, name, mock.Mock(return_value=None))
        self.cs.current_run = mock.Mock(side_effect=[42, 42, None])
        with mock.patch.object(self.cs.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            self.cs.check_reminders(42)
        self.assertEqual(self.cs.check_stalls.call_count, 2)


if __name__ == "__main__":
    unittest.main()
