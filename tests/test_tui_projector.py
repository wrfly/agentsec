"""Unit tests for `core.tui_projector.TuiStateProjector` across all 4 CLI engines."""
from __future__ import annotations

import unittest

from core.tui_projector import (
    TuiStateProjector,
    analyze_stall_screen,
    dim_runs,
    extract_clean_body_blocks,
    extract_pane_tokens,
)


class DimRunsAndTokensTests(unittest.TestCase):
    def test_dim_runs_tracks_sgr2_and_ignores_extended_colors(self) -> None:
        line = "❯ \x1b[38;5;2mnormal-green\x1b[0m \x1b[2mghost suggestion\x1b[22m typed"
        runs = dim_runs(line)
        # `38;5;2` is 256-color green (NOT dim attribute `2`!)
        self.assertEqual(
            runs,
            [("❯ ", False), ("normal-green", False), (" ", False), ("ghost suggestion", True), (" typed", False)],
        )

    def test_extract_pane_tokens_explicit_and_agy_statusbar(self) -> None:
        counts, label = extract_pane_tokens(["✻ Cerebrating… (12m 05s · ↓ 73.6k tokens)"])
        self.assertEqual(counts, [73600])
        self.assertIn("↓ 73.6k tokens", label)

        counts2, label2 = extract_pane_tokens(
            ["⣯ Generating..."],
            ["5h ▰▰▰▰▰▰▱▱ 71% ⟳3h19m │ 7d ▰▰▰▰▰▱▱▱ 58% ⟳6d12h │ ↑121.6k ↓18.4k ⛁677.3k │ $0.71"],
        )
        self.assertEqual(counts2, [121600, 18400, 677300])
        self.assertIn("↓18.4k", label2)


class TuiStateProjectorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.proj = TuiStateProjector()

    def test_claude_thinking_with_dim_suggestion_not_misclassified_as_draft(self) -> None:
        screen = (
            "● Read(core/queue_store.py)\n"
            "  ⎿  Read 210 lines\n"
            "✻ Cerebrating… (4m 12s · ↓ 18.4k tokens)\n"
            "  └ Tip: Use /compact to free context\n"
            "────────────────────────────────────────\n"
            "❯ \x1b[2mTry \"run the unit tests\"\x1b[0m\n"
            "────────────────────────────────────────\n"
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)\n"
        )
        state = self.proj.project(screen, engine="claude")
        self.assertEqual(state["status"], "thinking")
        self.assertIn("Cerebrating", state["spinner_text"])
        self.assertEqual(state["active_tool"], "")
        self.assertEqual(state["stream_tokens"], "18.4k")
        self.assertFalse(state["has_user_draft"])
        self.assertEqual(state["user_draft_text"], "")
        self.assertIsNone(state["prompt_dialog"])

    def test_claude_idle_user_draft_vs_partial_dim_autocomplete(self) -> None:
        screen_draft = (
            "● Done refactoring queue_store.\n"
            "────────────────────────────────────────\n"
            "❯ please also check \x1b[2mnotices.md format\x1b[0m\n"
            "────────────────────────────────────────\n"
            "  ⏵⏵ auto mode on (shift+tab to cycle)\n"
        )
        state = self.proj.project(screen_draft, engine="claude")
        self.assertEqual(state["status"], "idle")
        self.assertTrue(state["has_user_draft"])
        self.assertEqual(state["user_draft_text"], "please also check")
        self.assertIsNone(state["prompt_dialog"])

    def test_extended_sgr38_truecolor_and_256color_gray_vs_user_draft(self) -> None:
        # Truecolor white after bright-black prompt MUST clear gray and preserve user draft
        for prompt_line, expected_draft in [
            ("\x1b[90m❯ \x1b[38;2;255;255;255mplease fix\x1b[0m", "please fix"),
            ("\x1b[90m❯ \x1b[38:2::255:255:255mcolon truecolor\x1b[0m", "colon truecolor"),
            ("\x1b[90m❯ \x1b[38;5;15mbright white 256\x1b[0m", "bright white 256"),
            ("\x1b[90m❯ \x1b[38;5;39mcolored text\x1b[0m", "colored text"),
            ("\x1b[90m❯ \x1b[38;2;255;255;255mfix bug \x1b[38;2;136;136;136min auth.py\x1b[0m", "fix bug"),
        ]:
            screen = (
                "● Ready.\n"
                "────────────────────────────────────────\n"
                f"{prompt_line}\n"
                "────────────────────────────────────────\n"
            )
            st = self.proj.project(screen, engine="claude")
            self.assertTrue(st["has_user_draft"], f"expected draft for: {prompt_line!r}")
            self.assertEqual(st["user_draft_text"], expected_draft)

        # Extended muted grays (256-color 244, RGB 136/136/136, colon forms) MUST be stripped as placeholders
        for ghost_line in [
            "❯ \x1b[38;5;244mTry \"run tests\"\x1b[0m",
            "❯ \x1b[38;2;136;136;136mgray rgb placeholder\x1b[0m",
            "❯ \x1b[38:5:244mcolon 256 gray\x1b[0m",
            "❯ \x1b[38:2:0:128:128:128mcolon rgb gray\x1b[0m",
        ]:
            screen = (
                "● Ready.\n"
                "────────────────────────────────────────\n"
                f"{ghost_line}\n"
                "────────────────────────────────────────\n"
            )
            st = self.proj.project(screen, engine="claude")
            self.assertFalse(st["has_user_draft"], f"expected no draft for: {ghost_line!r}")
            self.assertEqual(st["user_draft_text"], "")

    def test_claude_tool_running_enriches_bash_header(self) -> None:
        screen = (
            "● Bash(python3 -m unittest discover -s tests)\n"
            "  ⎿  Running… (2m 10s)\n"
            "  ctrl+b to run in background\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
            "  esc to interrupt\n"
        )
        state = self.proj.project(screen, engine="claude")
        self.assertEqual(state["status"], "tool_running")
        self.assertEqual(state["active_tool"], "Bash(python3 -m unittest discover -s tests)")
        self.assertFalse(state["has_user_draft"])
        self.assertIsNone(state["prompt_dialog"])

    def test_claude_permission_dialog_and_anti_false_positive_quoted_dialog(self) -> None:
        perm_screen = (
            "● Write(core/queue_store.py)\n"
            "\n"
            " Overwrite file core/queue_store.py\n"
            " Do you want to overwrite core/queue_store.py?\n"
            " ❯ 1. Yes\n"
            "   2. Yes, allow all edits during this session (shift+tab)\n"
            "   3. No\n"
            "\n"
            " Esc to cancel · Tab to amend\n"
        )
        state = self.proj.project(perm_screen, engine="claude")
        self.assertEqual(state["status"], "waiting_permission")
        self.assertFalse(state["has_user_draft"])
        dlg = state["prompt_dialog"]
        self.assertIsNotNone(dlg)
        assert dlg is not None
        self.assertEqual(dlg["kind"], "permission")
        self.assertIn("Do you want to overwrite", dlg["title"])
        self.assertIn("Write(core/queue_store.py)", dlg["command_or_detail"])
        self.assertEqual([o["keys"] for o in dlg["options"]], ["1", "2", "3"])
        self.assertEqual(dlg["options"][0]["label"], "Yes")

        # Quoted dialog text in scrollback above an idle prompt must NOT trigger waiting_permission
        quoted_screen = (
            '● Done. The earlier dialog said "Enter to confirm · Esc to cancel".\n'
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
            "  ⏵⏵ auto mode on (shift+tab to cycle)\n"
        )
        idle_state = self.proj.project(quoted_screen, engine="claude")
        self.assertEqual(idle_state["status"], "idle")
        self.assertIsNone(idle_state["prompt_dialog"])

    def test_claude_usage_credits_choice_dialog(self) -> None:
        credits_screen = (
            " Fable 5.1 now uses usage credits\n"
            "\n"
            " Fable 5.1 runs on usage credits, purchased separately from your plan.\n"
            "\n"
            "   Switch to Opus 5.5 and continue\n"
            " ❯ Continue with Fable 5.1\n"
            "\n"
            " Enter to confirm · Esc to cancel\n"
        )
        state = self.proj.project(credits_screen, engine="claude")
        self.assertEqual(state["status"], "waiting_permission")
        dlg = state["prompt_dialog"]
        self.assertIsNotNone(dlg)
        assert dlg is not None
        self.assertEqual(dlg["kind"], "choice")
        self.assertEqual(len(dlg["options"]), 2)
        self.assertEqual(dlg["options"][0], {"label": "Switch to Opus 5.5 and continue", "keys": "Up Enter"})
        self.assertEqual(dlg["options"][1], {"label": "Continue with Fable 5.1", "keys": "Enter"})

    def test_claude_and_cursor_api_retry_429_and_524(self) -> None:
        retry_429 = (
            "● Edit(core/tmux_control.py)\n"
            "  ⎿  Updated 12 lines\n"
            "✻ API Error: 429 rate_limit_error · retrying… · attempt 3/10 (in 14s)\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
            "  esc to interrupt\n"
        )
        s429 = self.proj.project(retry_429, engine="claude")
        self.assertEqual(s429["status"], "api_retry")
        self.assertIn("429", s429["spinner_text"])

        retry_524 = (
            "  Read src/app.ts\n"
            "  API Error: 524 A Timeout Occurred · retrying in 12s (attempt 2/5)\n"
            "  → \x1b[2mAdd a follow-up\x1b[0m                                  ctrl+c to stop\n"
            "  Gemini 4 Neon 1M High · MAX · 42.0%\n"
        )
        s524 = self.proj.project(retry_524, engine="cursor")
        self.assertEqual(s524["status"], "api_retry")
        self.assertIn("524", s524["spinner_text"])
        self.assertFalse(s524["has_user_draft"])

    def test_agy_screens_thinking_tool_interrupted_trust_and_bg_watch(self) -> None:
        agy_thinking = (
            "● Read(src/app.py)\n"
            "└ 180 lines\n"
            "⣯  Generating...\n"
            "└ Tip: You can switch conversations with /resume.\n"
            "────────────────────────────────────────\n"
            "> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m\n"
            "────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (Medium) │ ctx 6% │ ⛁ 85%\n"
            "5h ▰▰▰▰▰▰▱▱ 71% ⟳3h19m │ 7d ▰▰▰▰▰▱▱▱ 58% ⟳6d12h │ ↑121.6k ↓18.4k ⛁677.3k │ $0.71\n"
        )
        st = self.proj.project(agy_thinking, engine="agy")
        self.assertEqual(st["status"], "thinking")
        self.assertEqual(st["stream_tokens"], "18.4k")
        self.assertFalse(st["has_user_draft"])

        # agy with agentsec watch in background strip is idle, not tool_running
        agy_watch_idle = (
            "● Finished all checks.\n"
            "────────────────────────────────────────\n"
            "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n"
            "────────────────────────────────────────\n"
            "  ● [22:56:16] agentsec watch running\n"
            "────────────────────────────────────────\n"
            "? for shortcuts\n"
        )
        st_idle = self.proj.project(agy_watch_idle, engine="agy")
        self.assertEqual(st_idle["status"], "idle")
        self.assertEqual(st_idle["active_tool"], "")
        self.assertFalse(st_idle["has_user_draft"])

        # agy interrupted state
        agy_interrupted = (
            "● Working on tests\n"
            "Interrupted · What should Antigravity CLI do instead?\n"
            "────────────────────────────────────────\n"
            "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n"
            "────────────────────────────────────────\n"
            "? for shortcuts\n"
        )
        st_int = self.proj.project(agy_interrupted, engine="agy")
        self.assertEqual(st_int["status"], "interrupted")
        self.assertFalse(st_int["has_user_draft"])

        # agy trust dialog
        agy_trust = (
            "Do you trust this workspace?\n"
            "  /home/dev/github/claudesec\n"
            "❯ 1. Yes, trust this folder\n"
            "  2. No, exit\n"
            "Enter to confirm · Esc to cancel\n"
        )
        st_trust = self.proj.project(agy_trust, engine="agy")
        self.assertEqual(st_trust["status"], "waiting_permission")
        assert st_trust["prompt_dialog"] is not None
        self.assertEqual(st_trust["prompt_dialog"]["kind"], "trust")
        self.assertEqual([o["keys"] for o in st_trust["prompt_dialog"]["options"]], ["1", "2"])

    def test_codex_and_cursor_screens_and_draft_detection(self) -> None:
        codex_thinking = (
            "• Explored 3 files\n"
            "• Working (1m 20s • esc to interrupt)\n"
            "› \x1b[2mAsk Codex to do anything\x1b[0m\n"
            "  gpt-6.1-sol default · ~/proj\n"
        )
        sc = self.proj.project(codex_thinking, engine="codex")
        self.assertEqual(sc["status"], "thinking")
        self.assertFalse(sc["has_user_draft"])

        codex_draft = (
            "• Done updating handlers.\n"
            "› run integration suite now\n"
            "  gpt-6.1-sol default · ~/proj\n"
        )
        sc_d = self.proj.project(codex_draft, engine="codex")
        self.assertEqual(sc_d["status"], "idle")
        self.assertTrue(sc_d["has_user_draft"])
        self.assertEqual(sc_d["user_draft_text"], "run integration suite now")

        codex_trust = (
            "Do you trust the contents of this directory?\n"
            "  /home/dev/github/claudesec\n"
            "  1. Yes, continue\n"
            "  2. No, quit\n"
            "Press enter to confirm or esc to go back\n"
        )
        sc_t = self.proj.project(codex_trust, engine="codex")
        self.assertEqual(sc_t["status"], "waiting_permission")
        assert sc_t["prompt_dialog"] is not None
        self.assertEqual(sc_t["prompt_dialog"]["kind"], "trust")

        cursor_thinking = (
            "  Read src/index.ts\n"
            " ⠋ Waiting  18.4k tokens\n"
            "  → \x1b[2mAdd a follow-up\x1b[0m                                  ctrl+c to stop\n"
            "  Gemini 4 Neon 1M High · MAX · 57.9%\n"
        )
        su = self.proj.project(cursor_thinking, engine="cursor")
        self.assertEqual(su["status"], "thinking")
        self.assertEqual(su["stream_tokens"], "18.4k")
        self.assertFalse(su["has_user_draft"])

        cursor_draft = (
            "  ● Done.\n"
            "  → fix the websocket reconnect   ctrl+c to stop\n"
            "  Gemini 4 Neon 1M High · MAX · 57.9%\n"
        )
        su_d = self.proj.project(cursor_draft, engine="cursor")
        self.assertTrue(su_d["has_user_draft"])
        self.assertEqual(su_d["user_draft_text"], "fix the websocket reconnect")

    def test_extract_clean_body_blocks_strips_tui_chrome_and_spinners(self) -> None:
        cursor_screen = (
            "╭────────────────────────────────────────╮\n"
            "│ Cursor Agent v1.2                      │\n"
            "╰────────────────────────────────────────╯\n"
            "  → fix the retry backoff in client.ts\n"
            "  Read src/client.ts\n"
            "  Edit src/client.ts\n"
            "  ● Updated retry backoff to exponential with jitter.\n"
            "  Added unit tests in tests/client.test.ts.\n"
            " ⠋ Waiting  18.4k tokens\n"
            "  → \x1b[2mAdd a follow-up\x1b[0m                                  ctrl+c to stop\n"
            "  Gemini 4 Neon 1M High · MAX · 57.9%\n"
        )
        blocks = extract_clean_body_blocks(cursor_screen, engine="cursor")
        self.assertEqual(
            blocks,
            [
                {"role": "user", "text": "fix the retry backoff in client.ts"},
                {"role": "tool", "tool": "Read", "text": "Read src/client.ts"},
                {"role": "tool", "tool": "Edit", "text": "Edit src/client.ts"},
                {
                    "role": "assistant",
                    "text": "Updated retry backoff to exponential with jitter.\nAdded unit tests in tests/client.test.ts.",
                },
            ],
        )

    def test_extract_clean_body_blocks_claude_tools_and_code_fence(self) -> None:
        claude_screen = (
            "Claude Code v2.1.0\n"
            "❯ check queue parser\n"
            "● Bash(python3 -m unittest tests/test_queue_store.py)\n"
            "  ⎿  Ran 11 tests in 0.4s\n"
            "     OK\n"
            "● All queue tests passed:\n"
            "```python\n"
            "store = QueueStore(home)\n"
            "```\n"
            "────────────────────────────────────────\n"
            "❯ \x1b[2mTry \"run all tests\"\x1b[0m\n"
            "────────────────────────────────────────\n"
            "  ⏵⏵ auto mode on (shift+tab to cycle)\n"
        )
        blocks = self.proj.extract_clean_body_blocks(claude_screen, engine="claude")
        self.assertEqual(blocks[0], {"role": "user", "text": "check queue parser"})
        self.assertEqual(blocks[1]["role"], "tool")
        self.assertEqual(blocks[1]["tool"], "Bash")
        self.assertIn("Ran 11 tests", blocks[1]["text"])
        self.assertEqual(blocks[2]["role"], "assistant")
        self.assertIn("store = QueueStore(home)", blocks[2]["text"])

    def test_cursor_permission_dialog(self) -> None:
        cursor_perm = (
            "  Run shell command?\n"
            "    git push origin feat/desktop-tmux-core\n"
            "  ❯ 1. Allow once\n"
            "    2. Always allow\n"
            "    3. Reject\n"
            "  Enter to confirm · Esc to cancel\n"
        )
        st = self.proj.project(cursor_perm, engine="cursor")
        self.assertEqual(st["status"], "waiting_permission")
        assert st["prompt_dialog"] is not None
        self.assertEqual(st["prompt_dialog"]["kind"], "permission")
        self.assertIn("git push", st["prompt_dialog"]["command_or_detail"])
        self.assertEqual([o["keys"] for o in st["prompt_dialog"]["options"]], ["1", "2", "3"])

    def test_analyze_stall_screen_stable_hash_across_spinner_noise(self) -> None:
        s1 = (
            "● Read(src/main.go)\n"
            "  ⎿  Read 240 lines\n"
            "✻ Cerebrating… (27m 05s · ↓ 73.6k tokens)\n"
            "  └ Tip: Use /compact\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
        )
        s2 = (
            "● Read(src/main.go)\n"
            "  ⎿  Read 240 lines\n"
            "✳ Cerebrating… (33m 40s · ↓ 73.6k tokens · thought for 6m 35s)\n"
            "  └ Tip: Press Esc twice\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
        )
        i1 = analyze_stall_screen(s1)
        i2 = analyze_stall_screen(s2)
        self.assertEqual(i1["body_hash"], i2["body_hash"])
        self.assertTrue(i1["llm_spinner"])
        self.assertEqual(i1["pane_tokens"], [73600])

    def test_agy_trust_dialog_with_custom_statusline_and_anti_false_positives(self) -> None:
        gvfs_trust = (
            "Accessing workspace:\n"
            "/home/mr/.agentsec/work/gvfs-gdrive-eval\n"
            "Do you trust the contents of this project?\n"
            "Antigravity CLI requires permission to read, edit, and execute files here.\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        st = self.proj.project(gvfs_trust, engine="agy")
        self.assertEqual(st["status"], "waiting_permission")
        dlg = st["prompt_dialog"]
        assert dlg is not None
        self.assertEqual(dlg["kind"], "trust")
        self.assertEqual(dlg["title"], "Do you trust the contents of this project?")
        self.assertEqual(
            dlg["options"],
            [
                {"label": "Yes, I trust this folder", "keys": "Enter"},
                {"label": "No, exit", "keys": "Down Enter"},
            ],
        )

        # Rule-framed trust dialog + 2-line statusline
        framed_trust = (
            "────────────────────────────────────────\n"
            "Accessing workspace:\n"
            "/home/mr/.agentsec/work/vultr-phase0\n"
            "Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
            "────────────────────────────────────────\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        st_framed = self.proj.project(framed_trust, engine="agy")
        self.assertEqual(st_framed["status"], "waiting_permission")
        assert st_framed["prompt_dialog"] is not None
        self.assertEqual(st_framed["prompt_dialog"]["kind"], "trust")
        self.assertEqual(len(st_framed["prompt_dialog"]["options"]), 2)

        # Quoted trust dialog above idle `─── > ───` + 2-line statusline must NOT trigger dialog
        quoted_idle = (
            "● Assistant:\n"
            + gvfs_trust[:gvfs_trust.index("Gemini Carbon")]
            + "────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        st_idle = self.proj.project(quoted_idle, engine="agy")
        self.assertEqual(st_idle["status"], "idle")
        self.assertIsNone(st_idle["prompt_dialog"])

        # Huge multi-line `>` draft whose top rule scrolled off-screen above bottom rule + statusline
        scrolled_draft = (
            "> Draft quoting dialog:\n"
            + gvfs_trust[:gvfs_trust.index("Gemini Carbon")]
            + "────────────────────────────────────────\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        st_draft = self.proj.project(scrolled_draft, engine="agy")
        self.assertIsNone(st_draft["prompt_dialog"])

        # Non-input markdown rule-framed table below quoted trust scrollback + statusline
        quoted_above_table = (
            "● Assistant:\n"
            + gvfs_trust[:gvfs_trust.index("Gemini Carbon")]
            + "────────────────────────────────────────\n"
            "  Summary row: all checks green\n"
            "────────────────────────────────────────\n"
            "Gemini Carbon (High)\n"
            "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
        )
        st_table = self.proj.project(quoted_above_table, engine="agy")
        self.assertIsNone(st_table["prompt_dialog"])

    def test_agy_ask_question_real_screenshot_wrapped_options_and_statusbars(self) -> None:
        real_agy_q1 = (
            "? #119 定时任务自然语言解析：是否接入轻量模型兜底？\n"
            "\n"
            "Question\n"
            "────────────────────────────────────────────────────────────\n"
            "Question 1/1: #119 定时任务自然语言解析：是否接入轻量模型兜底？\n"
            "\n"
            "> 1. (Recommended) 轻量模型兜底 + 底层补齐 cron\n"
            "循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）\n"
            "  2. 只做轻量模型兜底（仅覆盖复杂单次时间与现有固定周期，不改底层调度格式）\n"
            "  3. 先不做，继续用现有本地规则 + 复杂提醒直接跟秘书说\n"
            "  4. Write-in...\n"
            "\n"
            "  ↑/↓ Navigate · enter Select · esc Skip · ctrl+r Review\n"
            "esc to cancel                  Gemini Neon · high · ⚑ 1 needs you · alt+[ agents\n"
            "auto · Gemini 4 Neon (High) │ ctx 34%\n"
            "5h ▰▰▰▰▰▰▱▱ 71% ⟳3h19m │ 7d ▰▰▰▰▰▱▱▱ 58% ⟳6d12h\n"
        )
        st = self.proj.project(real_agy_q1, engine="agy")
        self.assertEqual(st["status"], "waiting_permission")
        self.assertFalse(st["has_user_draft"])
        dlg = st["prompt_dialog"]
        self.assertIsNotNone(dlg)
        assert dlg is not None
        self.assertEqual(dlg["kind"], "question")
        self.assertEqual(dlg["title"], "#119 定时任务自然语言解析：是否接入轻量模型兜底？")
        self.assertEqual(dlg["command_or_detail"], "")
        self.assertEqual(dlg["question_index"], 1)
        self.assertEqual(dlg["question_total"], 1)
        self.assertEqual(dlg["selected_index"], 0)
        self.assertFalse(dlg["is_multi_select"])
        self.assertTrue(dlg["has_write_in"])
        self.assertEqual(dlg["write_in_index"], 3)
        self.assertFalse(dlg["write_in_active"])
        self.assertTrue(dlg["can_skip"])
        self.assertTrue(dlg["can_review"])
        self.assertEqual(len(dlg["options"]), 4)
        self.assertIn("轻量模型兜底 + 底层补齐 cron", dlg["options"][0]["label"])
        self.assertIn("循环（中英文复杂口语、工作日、每周一三五、每月底全覆盖）", dlg["options"][0]["label"])
        self.assertTrue(dlg["options"][0]["recommended"])
        self.assertEqual(dlg["options"][0]["keys"], "Enter")
        self.assertEqual(dlg["options"][1]["keys"], "Down Enter")
        self.assertEqual(dlg["options"][2]["keys"], "Down Down Enter")
        self.assertTrue(dlg["options"][3]["is_write_in"])
        self.assertEqual(dlg["options"][3]["keys"], "Down Down Down Enter")

    def test_agy_ask_question_multi_question_multiselect_and_write_in_mode(self) -> None:
        # Q1/2 with wrapped English option + bg watch strip + esc to cancel
        q1_screen = (
            "Question\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "\n"
            "Question 1/2: Which caching layer should we enable for the API?\n"
            "\n"
            "  1. (Recommended) Redis cluster with automatic failover and write-through\n"
            "invalidation across all edge nodes\n"
            "> 2. ✓ In-memory LRU only\n"
            "  3. Write-in...\n"
            "\n"
            "  ↑/↓ Navigate · → Next · enter Select · esc Skip\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "  ● [15:40:01] agentsec watch running\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "esc to cancel                  Gemini Neon · high · ⚑ 1 needs you · alt+[ agents\n"
        )
        st1 = self.proj.project(q1_screen, engine="agy")
        self.assertEqual(st1["status"], "waiting_permission")
        dlg1 = st1["prompt_dialog"]
        assert dlg1 is not None
        self.assertEqual(dlg1["kind"], "question")
        self.assertEqual(dlg1["question_index"], 1)
        self.assertEqual(dlg1["question_total"], 2)
        self.assertEqual(dlg1["selected_index"], 1)
        self.assertTrue(dlg1["can_next"])
        self.assertEqual(
            dlg1["options"][0]["label"],
            "(Recommended) Redis cluster with automatic failover and write-through invalidation across all edge nodes",
        )
        self.assertEqual(dlg1["options"][0]["keys"], "Up Enter")
        self.assertEqual(dlg1["options"][1]["label"], "In-memory LRU only")
        self.assertTrue(dlg1["options"][1]["checked"])
        self.assertEqual(dlg1["options"][1]["keys"], "Enter")
        self.assertEqual(dlg1["options"][2]["keys"], "Down Enter")

        # Q2/2 multi-select with checkboxes
        q2_screen = (
            "Question\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "\n"
            "Question 2/2: Select metrics to export\n"
            "\n"
            "  1. [x] Latency histogram\n"
            "> 2. [x] Cache hit ratio\n"
            "  3. [ ] Memory pressure\n"
            "  4. Write-in...\n"
            "\n"
            "  ↑/↓ Navigate · ← Back · space Toggle · enter Submit All · esc Skip\n"
            "esc to cancel                  Gemini Neon · high · ⚑ 1 needs you · alt+[ agents\n"
        )
        st2 = self.proj.project(q2_screen, engine="agy")
        self.assertEqual(st2["status"], "waiting_permission")
        dlg2 = st2["prompt_dialog"]
        assert dlg2 is not None
        self.assertEqual(dlg2["kind"], "question")
        self.assertTrue(dlg2["is_multi_select"])
        self.assertTrue(dlg2["can_back"])
        self.assertEqual(dlg2["question_index"], 2)
        self.assertEqual(dlg2["question_total"], 2)
        self.assertEqual([o["checked"] for o in dlg2["options"][:3]], [True, True, False])
        self.assertEqual(dlg2["options"][0]["keys"], "Up Enter")
        self.assertEqual(dlg2["options"][2]["keys"], "Down Enter")

        # Active Write-in input mode (`Your answer:`)
        wi_screen = (
            "Question 1/2: Which caching layer should we enable for the API?\n"
            "\n"
            "  1. (Recommended) Redis cluster\n"
            "  2. In-memory LRU only\n"
            "> 3. Write-in...\n"
            "\n"
            "  Your answer: Custom hybrid\n"
            "\n"
            "  enter Submit · esc Back\n"
            "esc to cancel                  Gemini Neon · high\n"
        )
        st_wi = self.proj.project(wi_screen, engine="agy")
        self.assertEqual(st_wi["status"], "waiting_permission")
        dlg_wi = st_wi["prompt_dialog"]
        assert dlg_wi is not None
        self.assertEqual(dlg_wi["kind"], "question")
        self.assertTrue(dlg_wi["write_in_active"])
        self.assertEqual(dlg_wi["write_in_draft"], "Custom hybrid")
        self.assertEqual(dlg_wi["write_in_index"], 2)

    def test_claude_ask_user_question_and_anti_false_positives(self) -> None:
        cc_ask = (
            "────────────────────────────────────────\n"
            "How should users authenticate?\n"
            "❯ 1. OAuth 2.0 (Recommended)\n"
            "     Standard OAuth flow with PKCE\n"
            "  2. API Key\n"
            "     Simple bearer token\n"
            "  3. Type something.\n"
            "Enter to select · ↑/↓ to navigate · Esc to cancel\n"
        )
        st_cc = self.proj.project(cc_ask, engine="claude")
        self.assertEqual(st_cc["status"], "waiting_permission")
        dlg_cc = st_cc["prompt_dialog"]
        assert dlg_cc is not None
        self.assertEqual(dlg_cc["kind"], "question")
        self.assertEqual(dlg_cc["title"], "How should users authenticate?")
        self.assertTrue(dlg_cc["options"][0]["recommended"])
        self.assertEqual(dlg_cc["options"][0]["description"], "Standard OAuth flow with PKCE")
        self.assertTrue(dlg_cc["options"][2]["is_write_in"])
        self.assertEqual(dlg_cc["options"][1]["keys"], "Down Enter")

        # Normal agy thinking screen with `esc to cancel` MUST NOT trigger ask_question dialog
        agy_busy = (
            "● Checking implementation...\n"
            "⣾ Working...\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            ">\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "esc to cancel                  Gemini Neon · high\n"
        )
        st_busy = self.proj.project(agy_busy, engine="agy")
        self.assertEqual(st_busy["status"], "thinking")
        self.assertIsNone(st_busy["prompt_dialog"])

        # Quoted Question 1/1 in scrollback above idle input box MUST NOT trigger dialog
        quoted_ask = (
            "● Earlier the terminal rendered:\n"
            "Question 1/1: Should we enable cron?\n"
            "> 1. Yes\n"
            "  2. Write-in...\n"
            "  ↑/↓ Navigate · enter Select · esc Skip\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 12%\n"
        )
        st_quoted = self.proj.project(quoted_ask, engine="agy")
        self.assertEqual(st_quoted["status"], "idle")
        self.assertIsNone(st_quoted["prompt_dialog"])

        # Normal chat numbered list output MUST NOT be misclassified as a selection dialog
        normal_list = (
            "● Here is the rollout checklist:\n"
            "  1. Run unit tests\n"
            "  2. Merge branch to main\n"
            "  3. Verify deployment health\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "auto · Gemini 4 Neon (High) │ ctx 12%\n"
        )
        st_list = self.proj.project(normal_list, engine="agy")
        self.assertEqual(st_list["status"], "idle")
        self.assertIsNone(st_list["prompt_dialog"])

    def test_agy_ask_question_with_permission_keywords_and_bg_strip_without_top_rule(self) -> None:
        # Question title containing "Do you want to" / "Approve" / "tool call" must stay kind="question"
        perm_worded_q = (
            "Question\n"
            "────────────────────────────────────────────────────────────\n"
            "Question 1/1: Do you want to approve the tool call cache policy?\n"
            "\n"
            "> 1. (Recommended) Enable cache and approve automatically\n"
            "  2. Keep manual approval\n"
            "  3. Write-in...\n"
            "\n"
            "  ↑/↓ Navigate · enter Select · esc Skip · ctrl+r Review\n"
            "esc to cancel                  Gemini Neon · high · ⚑ 1 needs you\n"
        )
        st = self.proj.project(perm_worded_q, engine="agy")
        self.assertEqual(st["status"], "waiting_permission")
        dlg = st["prompt_dialog"]
        assert dlg is not None
        self.assertEqual(dlg["kind"], "question")
        self.assertEqual(dlg["options"][0]["keys"], "Enter")
        self.assertEqual(dlg["options"][1]["keys"], "Down Enter")
        self.assertTrue(dlg["options"][0]["recommended"])

        # Scrolled-off top rule (only bg-task strip rules remain) with 2 bg tasks must NOT be swallowed
        bg_strip_only = (
            "Question 1/1: Select deployment window\n"
            "\n"
            "  1. Immediate canary\n"
            "> 2. Write-in...\n"
            "\n"
            "  Your answer: Friday 10:00\n"
            "UTC\n"
            "\n"
            "  enter Submit · esc Back\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "  ● [15:40:01] agentsec watch running\n"
            "  ● [15:41:05] gh run watch running\n"
            "────────────────────────────────────────────────────────────────────────────────\n"
            "esc to cancel                  Gemini Neon · high\n"
            "auto · Gemini 4 Neon (High) │ ctx 34%\n"
        )
        st_bg = self.proj.project(bg_strip_only, engine="agy")
        self.assertEqual(st_bg["status"], "waiting_permission")
        dlg_bg = st_bg["prompt_dialog"]
        assert dlg_bg is not None
        self.assertEqual(dlg_bg["kind"], "question")
        self.assertTrue(dlg_bg["write_in_active"])
        self.assertEqual(dlg_bg["write_in_draft"], "Friday 10:00 UTC")


if __name__ == "__main__":
    unittest.main()
