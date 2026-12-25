"""Tests for suppressing own-workspace startup trust dialog escalations while
preserving alerts for unexpected directories, Hooks need review, Bash permission
approvals, ask_question dialogs, and explicit agy_trust_dialog simulations.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from core.daemon import AgentSecDaemon
from core.tui_projector import (
    TuiStateProjector,
    classify_workspace_trust_dialog,
    extract_workspace_trust_path,
    is_own_workspace_path,
    is_workspace_trust_dialog,
)


def _agy_trust_screen(path_text: str, *, single_line: bool = False) -> str:
    if single_line:
        header = f"Accessing workspace: {path_text}"
    else:
        header = f"Accessing workspace:\n{path_text}"
    return (
        f"{header}\n"
        "Do you trust the contents of this project?\n"
        "Antigravity CLI requires permission to read, edit, and execute files here.\n"
        "> Yes, I trust this folder\n"
        "  No, exit\n"
        "  ↑/↓ Navigate · enter Confirm\n"
        "Gemini Neon (High)\n"
        "5h ▰▰▰▰▰▰▰▱ 92% ⟳4h08m │ 7d ▰▰▰▰▰▰▰▰ 95% ⟳6d22h\n"
    )


CLAUDE_TRUST_SCREEN = (
    "Do you trust the files in this folder?\n\n"
    "{path}\n\n"
    "Claude Code may read, write, or execute files contained in this directory.\n"
    "❯ 1. Yes, proceed\n"
    "  2. No, exit\n"
    "Enter to confirm · Esc to cancel\n"
)

HOOKS_REVIEW_SCREEN = (
    "Accessing workspace:\n"
    "/home/mr/.agentsec/work/c1aud3-launch-check\n"
    "Hooks need review before enabling\n"
    "> 1. Review hooks\n"
    "  2. Exit\n"
    "Enter to confirm · Esc to cancel\n"
)

CLAUDE_BASH_PERMISSION_SCREEN = (
    "● Bash(rm -rf /tmp/build-cache)\n\n"
    " Bash command\n"
    "   rm -rf /tmp/build-cache\n"
    " Do you want to proceed?\n"
    " ❯ 1. Yes\n"
    "   2. Yes, and don't ask again\n"
    "   3. No\n\n"
    " Esc to cancel · Tab to amend\n"
)

AGY_ASK_QUESTION_SCREEN = (
    "Question\n"
    "────────────────────────────────────────────────────────────\n"
    "Question 1/1: Proceed with database migration?\n\n"
    "> 1. (Recommended) Run dry-run first\n"
    "  2. Apply immediately\n"
    "  3. Write-in...\n\n"
    "  ↑/↓ Navigate · enter Select · esc Skip\n"
)


class WorkspaceTrustProjectorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.proj = TuiStateProjector()

    def test_extract_workspace_trust_path_variants(self) -> None:
        self.assertEqual(
            extract_workspace_trust_path("Accessing workspace:\n/home/mr/.agentsec/work/c1aud3-launch-check"),
            "/home/mr/.agentsec/work/c1aud3-launch-check",
        )
        self.assertEqual(
            extract_workspace_trust_path("Accessing workspace: /home/mr/.agentsec/work/c1aud3-launch-ch..."),
            "/home/mr/.agentsec/work/c1aud3-launch-ch...",
        )
        self.assertEqual(
            extract_workspace_trust_path("│ Accessing workspace: ~/github/claudesec │"),
            "~/github/claudesec",
        )
        self.assertEqual(
            extract_workspace_trust_path("Do you trust the files in this folder?\n/etc\n"),
            "/etc",
        )

    def test_projector_sets_workspace_trust_and_trust_path_while_keeping_kind(self) -> None:
        st = self.proj.project(
            _agy_trust_screen("/home/mr/.agentsec/work/c1aud3-launch-check"),
            engine="agy",
        )
        self.assertEqual(st["status"], "waiting_permission")
        dlg = st["prompt_dialog"]
        assert dlg is not None
        self.assertEqual(dlg["kind"], "trust")
        self.assertTrue(dlg.get("workspace_trust"))
        self.assertEqual(dlg.get("trust_path"), "/home/mr/.agentsec/work/c1aud3-launch-check")

    def test_hooks_need_review_is_never_classified_as_workspace_trust(self) -> None:
        st = self.proj.project(HOOKS_REVIEW_SCREEN, engine="agy")
        dlg = st["prompt_dialog"]
        assert dlg is not None
        self.assertFalse(is_workspace_trust_dialog(dlg))
        classified = classify_workspace_trust_dialog(
            dlg,
            session_name="c1aud3-launch-check",
            registered_dir="/home/mr/.agentsec/work/c1aud3-launch-check",
        )
        self.assertFalse(classified.get("auto_handled", False))

    def test_is_own_workspace_path_matching_and_security_boundaries(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agentsec-trust-path-") as td:
            real_repo = Path(td) / "real-repo"
            real_repo.mkdir()
            link_repo = Path(td) / "link-repo"
            os.symlink(real_repo, link_repo)
            state_home = Path(td) / "state"
            (state_home / "work" / "c1aud3-launch-check").mkdir(parents=True)

            # Own standard work dirs (.agentsec, .claudesec, custom state_home, truncated)
            self.assertTrue(
                is_own_workspace_path(
                    "/home/mr/.agentsec/work/c1aud3-launch-check",
                    session_name="c1aud3-launch-check",
                )
            )
            self.assertTrue(
                is_own_workspace_path(
                    "/home/mr/.claudesec/work/c1aud3-launch-check",
                    session_name="c1aud3-launch-check",
                )
            )
            self.assertTrue(
                is_own_workspace_path(
                    "~/.agentsec/work/c1aud3-launch-check",
                    session_name="c1aud3-launch-check",
                )
            )
            self.assertTrue(
                is_own_workspace_path(
                    "/home/mr/.agentsec/work/c1aud3-launch-ch...",
                    session_name="c1aud3-launch-check",
                )
            )
            self.assertTrue(
                is_own_workspace_path(
                    str(state_home / "work" / "c1aud3-launch-check"),
                    session_name="c1aud3-launch-check",
                    state_home=state_home,
                )
            )

            # Registered --dir: exact, symlink realpath, ~ expansion, subdirectory
            self.assertTrue(
                is_own_workspace_path(
                    str(link_repo),
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            self.assertTrue(
                is_own_workspace_path(
                    str(real_repo / "subpkg"),
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            self.assertTrue(
                is_own_workspace_path(
                    str(Path.home() / "github" / "claudesec"),
                    session_name="worker-a",
                    registered_dir="~/github/claudesec",
                )
            )

            # Unexpected / dangerous directories MUST return False
            self.assertFalse(
                is_own_workspace_path(
                    "/etc",
                    session_name="c1aud3-launch-check",
                    registered_dir=str(real_repo),
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    "/home/mr/.agentsec/work/other-worker",
                    session_name="c1aud3-launch-check",
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    str(Path(td)),  # parent of real_repo
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    f"{real_repo}-evil",  # sibling prefix trick
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    "/home/mr/.agentsec/work/c1aud3-launch-check/../../etc",
                    session_name="c1aud3-launch-check",
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    "/home/mr/.ssh",
                    session_name="worker-a",
                    registered_dir="/home/mr",
                )
            )
            # Prefix collision: foo-bar / foo... / single-char c... must NOT match
            self.assertFalse(
                is_own_workspace_path(
                    "/home/mr/.agentsec/work/foo-bar",
                    session_name="foo",
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    "/home/mr/.agentsec/work/foo...",
                    session_name="foo",
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    "/home/mr/.agentsec/work/c...",
                    session_name="c1aud3-launch-check",
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    f"{real_repo}...",
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    f"{Path(td)}/r...",
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            # Any `..` traversal segment is rejected even if lexically staying inside
            self.assertFalse(
                is_own_workspace_path(
                    f"{real_repo}/sub/..",
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            # Symlink escape inside registered_dir or work dir MUST return False
            escape_in_repo = real_repo / "escape-etc"
            os.symlink("/etc", escape_in_repo)
            self.assertFalse(
                is_own_workspace_path(
                    str(escape_in_repo),
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    str(escape_in_repo / "sub"),
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    f"{escape_in_repo}/sub...",
                    session_name="worker-a",
                    registered_dir=str(real_repo),
                )
            )
            escape_in_work = state_home / "work" / "c1aud3-launch-check" / "escape-etc"
            os.symlink("/etc", escape_in_work)
            self.assertFalse(
                is_own_workspace_path(
                    str(escape_in_work),
                    session_name="c1aud3-launch-check",
                    state_home=state_home,
                )
            )
            # Secretary must never auto-trust /root or another user's home dir
            self.assertFalse(
                is_own_workspace_path(
                    "/root",
                    session_name="secretary",
                    state_home=state_home,
                    is_secretary=True,
                )
            )
            self.assertFalse(
                is_own_workspace_path(
                    "/home/some-other-user-never-exists",
                    session_name="secretary",
                    state_home=state_home,
                    is_secretary=True,
                )
            )

    def test_starting_worker_permission_with_trust_text_is_never_muted(self) -> None:
        bash_quoting_trust = (
            "● Bash(grep 'Do you trust this folder' /etc/passwd)\n\n"
            " Bash command\n"
            "   grep 'Do you trust this folder' /etc/passwd\n"
            " Do you want to proceed?\n"
            " ❯ 1. Yes\n"
            "   2. Yes, and don't ask again\n"
            "   3. No\n\n"
            " Esc to cancel · Tab to amend\n"
        )
        st = self.proj.project(bash_quoting_trust, engine="claude")
        dlg = st["prompt_dialog"]
        assert dlg is not None
        self.assertEqual(dlg["kind"], "permission")
        self.assertFalse(is_workspace_trust_dialog(dlg))
        classified = classify_workspace_trust_dialog(
            dlg,
            session_name="c1aud3-launch-check",
            raw_status="STARTING",
        )
        self.assertFalse(classified.get("auto_handled", False))


class DaemonOwnWorkspaceTrustSuppressionTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="agentsec-daemon-trust-")
        self.home = Path(self._tmp.name) / "state"
        self.home.mkdir(parents=True)
        self.repo_dir = Path(self._tmp.name) / "my-repo"
        self.repo_dir.mkdir(parents=True)

        (self.home / "config.json").write_text(
            json.dumps({"secretary_agent": "agy", "tmux_session": "agentsec-test"}),
            encoding="utf-8",
        )
        (self.home / "registry.json").write_text(
            json.dumps({
                "secretary": {"engine": "agy", "dir": str(self.home)},
                "workers": {
                    "c1aud3-launch-check": {
                        "agent": "agy",
                        "engine": "agy",
                        "dir": "",
                        "status": "STARTING",
                        "window": "@1",
                    },
                    "repo-worker": {
                        "agent": "claude",
                        "engine": "claude",
                        "dir": str(self.repo_dir),
                        "status": "WORKING",
                        "window": "@2",
                    },
                    "sim-trust-demo": {
                        "agent": "agy",
                        "engine": "agy",
                        "dir": str(self.repo_dir),
                        "status": "WORKING",
                        "simulated": True,
                        "sim_scenario": "agy_trust_dialog",
                        "window": "@3",
                    },
                },
            }),
            encoding="utf-8",
        )
        self.daemon = AgentSecDaemon(home=self.home)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _poll_with_screens(self, screens: dict[str, str]) -> list[tuple[str, dict[str, Any]]]:
        events: list[tuple[str, dict[str, Any]]] = []

        def _capture(name: str) -> str:
            return screens.get(name, "")

        def _broadcast(ev_type: str, payload: dict[str, Any], *, session: str | None = None) -> None:
            events.append((ev_type, payload))

        dummy_client = object()
        self.daemon._event_clients.append(dummy_client)  # type: ignore[arg-type]
        try:
            with (
                mock.patch.object(self.daemon, "_capture_session_screen", side_effect=_capture),
                mock.patch.object(self.daemon, "broadcast_event", side_effect=_broadcast),
                mock.patch("shutil.which", return_value="/usr/bin/tmux"),
            ):
                self.daemon._poll_once({})
        finally:
            if dummy_client in self.daemon._event_clients:
                self.daemon._event_clients.remove(dummy_client)  # type: ignore[arg-type]
        return events

    def test_own_work_dir_trust_dialog_is_auto_handled_and_never_broadcasts_tui_dialog(self) -> None:
        events = self._poll_with_screens({
            "c1aud3-launch-check": _agy_trust_screen(
                "/home/mr/.agentsec/work/c1aud3-launch-check",
                single_line=True,
            ),
        })
        dialog_events = [e for e in events if e[0] == "tui.dialog"]
        self.assertEqual(dialog_events, [])

        tui = self.daemon._last_tui_states["c1aud3-launch-check"]
        dlg = tui["prompt_dialog"]
        assert dlg is not None
        self.assertEqual(dlg["kind"], "trust")
        self.assertTrue(dlg["auto_handled"])
        self.assertTrue(dlg["workspace_trust"])

        sessions = {s["name"]: s for s in self.daemon.list_sessions()}
        w = sessions["c1aud3-launch-check"]
        self.assertFalse(w["pending_dialog"])
        self.assertFalse(w.get("needs_user", False))
        self.assertEqual(w["status"], "running")

    def test_registered_dir_claude_trust_dialog_is_auto_handled(self) -> None:
        events = self._poll_with_screens({
            "repo-worker": CLAUDE_TRUST_SCREEN.format(path=str(self.repo_dir)),
        })
        dialog_events = [e for e in events if e[0] == "tui.dialog"]
        self.assertEqual(dialog_events, [])

        sessions = {s["name"]: s for s in self.daemon.list_sessions()}
        w = sessions["repo-worker"]
        self.assertFalse(w["pending_dialog"])
        self.assertFalse(w.get("needs_user", False))
        self.assertEqual(w["status"], "running")

    def test_unexpected_etc_trust_dialog_still_escalates_and_broadcasts_tui_dialog(self) -> None:
        events = self._poll_with_screens({
            "c1aud3-launch-check": _agy_trust_screen("/etc"),
        })
        dialog_events = [e for e in events if e[0] == "tui.dialog"]
        self.assertEqual(len(dialog_events), 1)
        self.assertEqual(dialog_events[0][1]["session"], "c1aud3-launch-check")
        self.assertFalse(dialog_events[0][1]["dialog"].get("auto_handled", False))

        sessions = {s["name"]: s for s in self.daemon.list_sessions()}
        w = sessions["c1aud3-launch-check"]
        self.assertTrue(w["pending_dialog"])
        self.assertTrue(w["needs_user"])
        self.assertEqual(w["status"], "needs_attention")

    def test_real_bash_permission_and_ask_question_still_escalate_normally(self) -> None:
        events = self._poll_with_screens({
            "repo-worker": CLAUDE_BASH_PERMISSION_SCREEN,
            "c1aud3-launch-check": AGY_ASK_QUESTION_SCREEN,
        })
        dialog_sessions = {e[1]["session"]: e[1]["dialog"] for e in events if e[0] == "tui.dialog"}
        self.assertIn("repo-worker", dialog_sessions)
        self.assertEqual(dialog_sessions["repo-worker"]["kind"], "permission")
        self.assertFalse(dialog_sessions["repo-worker"].get("auto_handled", False))

        self.assertIn("c1aud3-launch-check", dialog_sessions)
        self.assertEqual(dialog_sessions["c1aud3-launch-check"]["kind"], "question")
        self.assertFalse(dialog_sessions["c1aud3-launch-check"].get("auto_handled", False))

        sessions = {s["name"]: s for s in self.daemon.list_sessions()}
        self.assertTrue(sessions["repo-worker"]["pending_dialog"])
        self.assertTrue(sessions["repo-worker"]["needs_user"])
        self.assertTrue(sessions["c1aud3-launch-check"]["pending_dialog"])
        self.assertTrue(sessions["c1aud3-launch-check"]["needs_user"])

    def test_starting_vs_working_pathless_trust_dialog(self) -> None:
        pathless_trust = (
            "Do you trust the contents of this project?\n"
            "> Yes, I trust this folder\n"
            "  No, exit\n"
            "  ↑/↓ Navigate · enter Confirm\n"
        )
        events = self._poll_with_screens({
            "c1aud3-launch-check": pathless_trust,  # status: STARTING -> muted
            "repo-worker": pathless_trust,          # status: WORKING -> escalates
        })
        dialog_sessions = [e[1]["session"] for e in events if e[0] == "tui.dialog"]
        self.assertEqual(dialog_sessions, ["repo-worker"])

        sessions = {s["name"]: s for s in self.daemon.list_sessions()}
        self.assertFalse(sessions["c1aud3-launch-check"]["pending_dialog"])
        self.assertTrue(sessions["repo-worker"]["pending_dialog"])

    def test_starting_worker_real_permission_and_hooks_review_still_escalate(self) -> None:
        events = self._poll_with_screens({
            "c1aud3-launch-check": CLAUDE_BASH_PERMISSION_SCREEN,
        })
        dialog_events = [e for e in events if e[0] == "tui.dialog"]
        self.assertEqual(len(dialog_events), 1)
        self.assertEqual(dialog_events[0][1]["dialog"]["kind"], "permission")
        self.assertFalse(dialog_events[0][1]["dialog"].get("auto_handled", False))

        # Hooks need review during STARTING must also escalate
        events2 = self._poll_with_screens({
            "c1aud3-launch-check": HOOKS_REVIEW_SCREEN,
        })
        dialog_events2 = [e for e in events2 if e[0] == "tui.dialog"]
        self.assertEqual(len(dialog_events2), 1)
        self.assertFalse(dialog_events2[0][1]["dialog"].get("auto_handled", False))

    def test_simulated_agy_trust_dialog_scenario_stays_interactive(self) -> None:
        events = self._poll_with_screens({
            "sim-trust-demo": _agy_trust_screen(str(self.repo_dir)),
        })
        dialog_events = [e for e in events if e[0] == "tui.dialog"]
        self.assertEqual(len(dialog_events), 1)
        self.assertFalse(dialog_events[0][1]["dialog"].get("auto_handled", False))

        sessions = {s["name"]: s for s in self.daemon.list_sessions()}
        self.assertTrue(sessions["sim-trust-demo"]["pending_dialog"])
        self.assertTrue(sessions["sim-trust-demo"]["needs_user"])


if __name__ == "__main__":
    unittest.main()
