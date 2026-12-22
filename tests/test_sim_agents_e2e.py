"""Zero-subscription real-tmux + Daemon v1 end-to-end tests for `core.sim_agents`.

Runs completely offline with zero real CLI binaries, zero network requests, and
zero API/subscription credentials, using an isolated temporary tmux server
(`tmux -L agentsec-sim-test-<pid>-<rand>`).

Covers:
1. `claude` `claude_permission_gui_approve`: real-time `waiting_permission` +
   `prompt_dialog` detection -> `POST /api/sessions/<name>/tui-action` (`"1"`) ->
   unlock & lossless Markdown + `tool_group` results via `GET /api/sessions/<name>/turns`
   (plus `Escape` cancel path).
2. `agy` `agy_trust_dialog` (launched via PATH shim `agy`): `trust` modal detection,
   draft-guard verification that `\\x1b[90m` / `\\x1b[2m` ghost placeholders are NOT
   misclassified as user drafts, `Enter` unlock, `transcript_full.jsonl` hydration,
   `live_steps`, and `reports/<worker>.log` emission.
3. `claude` `inline_batch_review_roundtrip`: initial proposal turn ->
   `POST /api/reviews/submit` with 3 inline annotations -> `TmuxControlBridge.inject_text`
   bracketed paste delivery -> single new `TurnCard` containing `#1`/`#2`/`#3` revisions
   (plus parser coverage for `[agentsec 划词批注回复 · 共 N 处]`).
4. `cursor` `normal_lifecycle` (launched via PATH shim `agent`, no JSONL):
   `capture-pane -p -e -J` -> `TuiStateProjector.extract_clean_body_blocks` fallback
   extraction through `GET /api/sessions/<name>/turns`.
5. `codex` `normal_lifecycle` (`rollout-*.jsonl`) and `api_retry_recovery`
   (`429 Too Many Requests - retrying in 2s...` -> auto-recovery).
6. 100% deterministic `tearDown` killing temporary tmux server & socket with zero leftovers.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
import urllib.error
import urllib.request
from typing import Any, Callable, Optional

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.daemon import AgentSecDaemon
from core.sim_agents import (
    SimHarness,
    format_batch_review_reply,
    install_sim_shims,
    parse_batch_review_message,
    sanitize_sim_env,
)
from core.transcript_streamer import TranscriptStreamer
from core.tui_projector import TuiStateProjector, extract_clean_body_blocks


HAS_TMUX = bool(shutil.which("tmux"))


def _http_json(
    url: str,
    *,
    method: str = "GET",
    token: str,
    body: Optional[dict[str, Any]] = None,
) -> tuple[int, Any]:
    headers: dict[str, str] = {
        "Accept": "application/json",
        "Authorization": f"Bearer {token}",
    }
    data: Optional[bytes] = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=10.0) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw.strip() else {}
            except ValueError:
                parsed = {"raw": raw}
            return exc.code, parsed
        finally:
            exc.close()


def _wait_until(
    predicate: Callable[[], Any],
    *,
    timeout: float = 12.0,
    interval: float = 0.08,
    desc: str = "condition",
) -> Any:
    deadline = time.monotonic() + timeout
    last_val: Any = None
    last_exc: Optional[BaseException] = None
    while time.monotonic() < deadline:
        try:
            val = predicate()
            if val:
                return val
            last_val = val
            last_exc = None
        except Exception as exc:
            last_exc = exc
        time.sleep(interval)
    raise AssertionError(f"timed out after {timeout}s waiting for {desc}; last_val={last_val!r}, last_exc={last_exc!r}")


class TestSimAgentsUnitAndShims(unittest.TestCase):
    """Fast non-tmux unit checks for review parsing, env scrubbing, and PATH shims."""

    def test_parse_both_batch_review_formats(self) -> None:
        agentsec_fmt = (
            "[agentsec 划词批注回复 · 共 3 处]\n\n"
            "### 批注 #1 · 节「1. Control Plane」\n"
            "> Single-connection tmux -CC bridge\n"
            "请补充断线重连策略\n\n"
            "### 批注 #2 · 节「2. Transcript Pipeline」\n"
            "> Incremental byte-offset JSONL reader\n"
            "明确半行保护机制\n\n"
            "### 批注 #3 · 节「3. Security Model」\n"
            "> Loopback-only HTTP/WS daemon\n"
            "列出 Origin 校验规则\n"
        )
        parsed = parse_batch_review_message(agentsec_fmt)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual([it.index for it in parsed.items], [1, 2, 3])
        self.assertIn("Single-connection tmux -CC bridge", parsed.items[0].quote)
        self.assertIn("断线重连", parsed.items[0].comment)
        reply = format_batch_review_reply(parsed)
        for marker in ("#1", "#2", "#3", "断线重连", "半行保护", "Origin"):
            self.assertIn(marker, reply)

    def test_install_sim_shims_and_cli_passthrough(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agentsec-sim-shims-") as td:
            root = Path(td)
            bin_dir = root / "bin"
            shims = install_sim_shims(bin_dir)
            self.assertEqual(set(shims.keys()), {"claude", "agy", "codex", "cursor"})
            for name in ("claude", "agy", "codex", "agent"):
                p = bin_dir / name
                self.assertTrue(p.is_file(), f"missing shim {name}")
                self.assertTrue(os.access(p, os.X_OK), f"shim {name} not executable")

            # Invoke the `claude` shim directly via PATH with real passthrough flags
            env = sanitize_sim_env(
                overrides={
                    "PATH": f"{bin_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                    "AGENTSEC_SIM_SCENARIO": "normal_lifecycle",
                    "AGENTSEC_SIM_SESSION_ID": "shim-cc-1",
                    "AGENTSEC_SIM_CLAUDE_DIR": str(root / "claude"),
                    "AGENTSEC_SIM_WORK_DIR": str(root / "work"),
                    "AGENTSEC_SIM_STEP_DELAY": "0",
                    "AGENTSEC_SIM_NON_INTERACTIVE": "1",
                }
            )
            (root / "work").mkdir(parents=True, exist_ok=True)
            proc = subprocess.run(
                ["claude", "--dangerously-skip-permissions", "--model", "claude-opus-4-7-sim"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15.0,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            self.assertIn("Claude Code v2.1.0", proc.stdout)
            self.assertIn("\x1b[2m", proc.stdout)

            streamer = TranscriptStreamer(claude_dir=root / "claude")
            res = streamer.read_turns("claude", "shim-cc-1")
            self.assertEqual(res["total_turns"], 2)
            asst_md = "\n".join(b["raw_markdown"] for b in res["turns"][1]["blocks"])
            self.assertIn("| Module | Engine Role | Verification |", asst_md)
            self.assertIn("```python", asst_md)

    def test_install_sim_shims_rejects_malicious_default_env_keys(self) -> None:
        bad_keys = [
            "",
            "1BAD",
            "FOO;touch /tmp/pwn",
            "FOO=BAR",
            "FOO BAR",
            "FOO\nBAR",
            "$(id)",
            "A-B",
            "FOO`id`",
        ]
        with tempfile.TemporaryDirectory(prefix="agentsec-sim-badkeys-") as td:
            bin_dir = Path(td) / "bin"
            for bad in bad_keys:
                with self.subTest(bad_key=bad):
                    with self.assertRaises(ValueError):
                        install_sim_shims(bin_dir, default_env={bad: "val"})
                    self.assertFalse(bin_dir.exists(), f"bin_dir should not be created for bad key {bad!r}")

    def test_install_sim_shims_quotes_malicious_default_env_values(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agentsec-sim-quote-") as td:
            root = Path(td)
            bin_dir = root / "bin"
            pwn_sub = root / "pwn_sub"
            pwn_bt = root / "pwn_bt"
            malicious_val = f"$(touch {pwn_sub}) `touch {pwn_bt}` $HOME 'sq' \"dq\""

            shims = install_sim_shims(
                bin_dir,
                default_env={
                    "AGENTSEC_SIM_TASK": malicious_val,
                    "AGENTSEC_SIM_MODEL": "default-model-sim",
                },
            )
            script_text = shims["claude"].read_text(encoding="utf-8")
            self.assertIn('if [ -z "${AGENTSEC_SIM_TASK:-}" ]; then export AGENTSEC_SIM_TASK=', script_text)

            (root / "work").mkdir(parents=True, exist_ok=True)
            env = sanitize_sim_env(
                overrides={
                    "PATH": f"{bin_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
                    "AGENTSEC_SIM_SCENARIO": "normal_lifecycle",
                    "AGENTSEC_SIM_SESSION_ID": "shim-quote-1",
                    "AGENTSEC_SIM_CLAUDE_DIR": str(root / "claude"),
                    "AGENTSEC_SIM_WORK_DIR": str(root / "work"),
                    "AGENTSEC_SIM_STEP_DELAY": "0",
                    "AGENTSEC_SIM_NON_INTERACTIVE": "1",
                    # Verify caller-provided env still takes precedence over default_env
                    "AGENTSEC_SIM_MODEL": "caller-override-model",
                }
            )
            proc = subprocess.run(
                ["claude"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15.0,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            self.assertFalse(pwn_sub.exists(), "command substitution $(...) must not execute")
            self.assertFalse(pwn_bt.exists(), "backtick command substitution must not execute")
            self.assertIn("caller-override-model", proc.stdout)

            streamer = TranscriptStreamer(claude_dir=root / "claude")
            res = streamer.read_turns("claude", "shim-quote-1")
            user_md = "\n".join(b["raw_markdown"] for b in res["turns"][0]["blocks"])
            self.assertIn(malicious_val, user_md)

    def test_sanitize_sim_env_preserves_tmux_tmpdir_and_scrubs_tmux(self) -> None:
        sample_env = {
            "PATH": "/usr/bin:/bin",
            "TMUX": "/tmp/tmux-1000/default,1234,0",
            "TMUX_PANE": "%1",
            "TMUX_TMPDIR": "/tmp/custom-tmux-tmpdir",
            "ANTIGRAVITY_CONVERSATION_ID": "conv-1",
            "AGENTSEC_HOME": "/tmp/agentsec",
            "AGY_DATA_DIR": "/tmp/agy",
            "CODEX_HOME": "/tmp/codex",
        }
        cleaned = sanitize_sim_env(sample_env)
        self.assertEqual(cleaned.get("TMUX_TMPDIR"), "/tmp/custom-tmux-tmpdir")
        self.assertEqual(cleaned.get("PATH"), "/usr/bin:/bin")
        for scrubbed in ("TMUX", "TMUX_PANE", "ANTIGRAVITY_CONVERSATION_ID", "AGENTSEC_HOME", "AGY_DATA_DIR", "CODEX_HOME"):
            self.assertNotIn(scrubbed, cleaned)

    def test_sim_harness_rejects_invalid_socket_names(self) -> None:
        bad_names = [
            "",
            "../escape",
            "../../etc/passwd",
            "foo/bar",
            "a..b",
            "-leading-dash",
            ".leading-dot",
            "valid\n",
            "has space",
            "semi;colon",
            "a" * 129,
        ]
        for bad in bad_names:
            with self.subTest(socket_name=bad):
                with self.assertRaises(ValueError):
                    SimHarness(socket_name=bad)

        # Valid boundary names should succeed
        for good in ("a", "sim_sock-1.0", "a" * 128):
            with self.subTest(valid_socket_name=good):
                h = SimHarness(socket_name=good)
                try:
                    self.assertEqual(h.socket_name, good)
                finally:
                    h.cleanup()

    def test_sim_harness_cleanup_only_unlinks_unix_sockets(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agentsec-sim-non-sock-") as td:
            custom_tmp = Path(td)
            sock_dir = custom_tmp / f"tmux-{os.getuid()}"
            sock_dir.mkdir(parents=True, exist_ok=True)

            # 1. Regular file at socket path must NOT be unlinked
            reg_name = f"reg-file-{os.getpid()}-{secrets.token_hex(2)}"
            reg_path = sock_dir / reg_name
            reg_path.write_text("keep me", encoding="utf-8")

            # 2. Symlink at socket path must NOT be unlinked (nor its target)
            target_file = custom_tmp / "victim.txt"
            target_file.write_text("do not delete", encoding="utf-8")
            link_name = f"sym-file-{os.getpid()}-{secrets.token_hex(2)}"
            link_path = sock_dir / link_name
            link_path.symlink_to(target_file)

            with mock.patch.dict(os.environ, {"TMUX_TMPDIR": str(custom_tmp)}):
                h1 = SimHarness(socket_name=reg_name)
                h1.cleanup()
                self.assertTrue(reg_path.is_file(), "cleanup must not delete a regular file")
                self.assertEqual(reg_path.read_text(encoding="utf-8"), "keep me")

                h2 = SimHarness(socket_name=link_name)
                h2.cleanup()
                self.assertTrue(link_path.is_symlink(), "cleanup must not delete a symlink")
                self.assertTrue(target_file.is_file(), "cleanup must not delete symlink target")


@unittest.skipUnless(HAS_TMUX, "tmux binary is required for real tmux E2E tests")
class TestSimAgentsTmuxDaemonE2E(unittest.TestCase):
    """Full end-to-end integration tests wiring SimHarness + real tmux + TmuxControlBridge + Daemon v1."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-sim-e2e-")
        self.root = Path(self.tmp.name)
        self.home = self.root / "state"
        self.home.mkdir(parents=True, exist_ok=True)
        self.socket_name = f"agentsec-sim-test-{os.getpid()}-{secrets.token_hex(3)}"

        self.harness = SimHarness(
            socket_name=self.socket_name,
            session_name="agentsec-sim",
            state_dir=self.home,
            claude_dir=self.root / "claude",
            agy_dir=self.root / "agy",
            codex_dir=self.root / "codex",
            work_dir=self.root / "workspace",
            bin_dir=self.root / "sim-bin",
        )
        self.harness.install_shims()
        self.bridge = None
        self.daemon: Optional[AgentSecDaemon] = None

    def tearDown(self) -> None:
        try:
            if self.daemon is not None:
                self.daemon.stop()
        finally:
            try:
                self.harness.cleanup()
            finally:
                # Guarantee zero tmux server/socket leftovers
                subprocess.run(
                    ["tmux", "-L", self.socket_name, "kill-server"],
                    capture_output=True,
                    env=sanitize_sim_env(),
                    timeout=5.0,
                    check=False,
                )
                sock_file = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / f"tmux-{os.getuid()}" / self.socket_name
                if sock_file.exists():
                    sock_file.unlink(missing_ok=True)
                self.tmp.cleanup()

    def _start_daemon_with_bridge(self) -> tuple[AgentSecDaemon, str, str]:
        self.bridge = self.harness.connect_bridge()
        streamer = TranscriptStreamer(
            state_dir=self.home,
            claude_dir=self.harness.claude_dir,
            agy_dir=self.harness.agy_dir,
            codex_dir=self.harness.codex_dir,
        )
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=streamer,
            tmux_bridge=self.bridge,
            enable_event_poller=False,
        )
        info = self.daemon.start(background=True)
        return self.daemon, info["url"], self.daemon.token

    # ----- E2E 1: Claude GUI Permission Approve & Cancel -----

    def test_claude_permission_gui_approve_full_chain(self) -> None:
        sim = self.harness.launch_in_tmux(
            "cc-perm",
            engine="claude",
            scenario="claude_permission_gui_approve",
            state_dir=self.home,
            step_delay=0.05,
            use_shim=True,
        )
        _, base_url, token = self._start_daemon_with_bridge()

        # 1. Real-time detection of waiting_permission + prompt_dialog options
        def _wait_dialog() -> Optional[dict[str, Any]]:
            code, data = _http_json(f"{base_url}/api/sessions/cc-perm/turns", token=token)
            if code != 200:
                return None
            tui = data.get("tui_state") or {}
            dlg = tui.get("prompt_dialog")
            if tui.get("status") == "waiting_permission" and isinstance(dlg, dict) and dlg.get("kind") == "permission":
                return data
            return None

        before = _wait_until(_wait_dialog, desc="claude permission dialog")
        dlg = before["tui_state"]["prompt_dialog"]
        self.assertEqual(dlg["kind"], "permission")
        self.assertIn("Do you want to proceed?", dlg["title"])
        self.assertEqual([opt["keys"] for opt in dlg["options"]], [["1"], ["2"], ["3"]])
        self.assertFalse(before["tui_state"]["has_user_draft"])

        # 2. Approve via Daemon v1 POST /api/sessions/<name>/tui-action with "1"
        code, act = _http_json(
            f"{base_url}/api/sessions/cc-perm/tui-action",
            method="POST",
            token=token,
            body={"keys": ["1"]},
        )
        self.assertEqual(code, 200)
        self.assertTrue(act["ok"])
        self.assertEqual(act["via"], "tmux_cc")

        # 3. Wait for simulator to unlock, finish Bash command, and settle on idle
        def _wait_completed() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/cc-perm/turns", token=token)
            if c != 200:
                return None
            tui = d.get("tui_state") or {}
            turns = d.get("turns") or []
            if tui.get("status") != "idle" or len(turns) < 2:
                return None
            asst_blocks = turns[-1].get("blocks") or []
            has_md = any("Approved Bash command executed cleanly" in b.get("raw_markdown", "") for b in asst_blocks)
            return d if has_md else None

        after = _wait_until(_wait_completed, desc="claude post-approve idle + transcript")
        self.assertIsNone(after["tui_state"]["prompt_dialog"])
        # Dim \x1b[2m placeholder in idle Claude input box must NOT trigger user draft
        self.assertFalse(after["tui_state"]["has_user_draft"])
        self.assertEqual(after["tui_state"]["user_draft_text"], "")

        # Verify lossless Markdown (GFM table + fenced bash code) & tool_group results
        asst_turn = after["turns"][-1]
        self.assertEqual(asst_turn["role"], "assistant")
        blocks = asst_turn["blocks"]
        tool_groups = [b for b in blocks if b["type"] == "tool_group"]
        self.assertTrue(tool_groups, f"expected tool_group in {blocks!r}")
        tool_calls = tool_groups[0]["tool_calls"]
        tool_names = [tc["name"] for tc in tool_calls]
        self.assertIn("Read", tool_names)
        self.assertIn("Bash", tool_names)
        bash_tc = next(tc for tc in tool_calls if tc["name"] == "Bash")
        self.assertEqual(bash_tc["status"], "done")
        self.assertFalse(bash_tc["is_error"])
        self.assertIn("12 passed in 0.14s", bash_tc.get("result_preview", ""))

        all_md = "\n".join(b["raw_markdown"] for b in blocks if b["type"] in ("markdown", "code"))
        self.assertIn("| Suite | Passed | Failed |", all_md)
        self.assertTrue(any(b["type"] == "code" and b.get("language") == "bash" for b in blocks))

        # Verify raw pane capture really contains ANSI dim \x1b[2m (not just plain empty prompt)
        raw_screen = self.bridge.capture_pane(sim.pane_id, join_wrapped=True, keep_ansi=True)
        self.assertIn("\x1b[2m", raw_screen)

    def test_claude_permission_escape_cancels(self) -> None:
        self.harness.launch_in_tmux(
            "cc-cancel",
            engine="claude",
            scenario="claude_permission_gui_approve",
            state_dir=self.home,
            step_delay=0.04,
        )
        _, base_url, token = self._start_daemon_with_bridge()

        _wait_until(
            lambda: (
                (res := _http_json(f"{base_url}/api/sessions/cc-cancel/turns", token=token)[1])
                and (res.get("tui_state") or {}).get("status") == "waiting_permission"
            ),
            desc="claude permission dialog before Escape",
        )
        code, _ = _http_json(
            f"{base_url}/api/sessions/cc-cancel/tui-action",
            method="POST",
            token=token,
            body={"keys": ["Escape"]},
        )
        self.assertEqual(code, 200)

        def _wait_cancelled() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/cc-cancel/turns", token=token)
            if c != 200:
                return None
            tui = d.get("tui_state") or {}
            if tui.get("raw_status") != "interrupted":
                return None
            return d

        cancelled = _wait_until(_wait_cancelled, desc="claude interrupted after Escape")
        tgs = [b for b in cancelled["turns"][-1]["blocks"] if b["type"] == "tool_group"]
        bash_tc = next(tc for tc in tgs[0]["tool_calls"] if tc["name"] == "Bash")
        self.assertTrue(bash_tc["is_error"])
        self.assertIn("Permission denied", bash_tc.get("result_preview", ""))

    # ----- E2E 2: Agy Trust Dialog + Gray Ghost Draft Protection + Full Transcript Hydration -----

    def test_agy_trust_dialog_draft_guard_and_enter_unlock(self) -> None:
        sim = self.harness.launch_in_tmux(
            "agy-trust",
            engine="agy",
            scenario="agy_trust_dialog",
            state_dir=self.home,
            step_delay=0.05,
            use_shim=True,
            emit_reports=True,
        )
        _, base_url, token = self._start_daemon_with_bridge()

        # 1. Detect trust dialog
        def _wait_trust() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/agy-trust/turns", token=token)
            if c != 200:
                return None
            tui = d.get("tui_state") or {}
            dlg = tui.get("prompt_dialog")
            if tui.get("status") == "waiting_permission" and isinstance(dlg, dict) and dlg.get("kind") == "trust":
                return d
            return None

        trust_snap = _wait_until(_wait_trust, desc="agy trust dialog")
        dlg = trust_snap["tui_state"]["prompt_dialog"]
        self.assertEqual(dlg["kind"], "trust")
        self.assertIn("Do you trust the contents of this project?", dlg["title"])
        self.assertEqual(dlg["options"][0]["keys"], ["Enter"])
        self.assertIn("Yes, I trust this folder", dlg["options"][0]["label"])
        self.assertFalse(trust_snap["tui_state"]["has_user_draft"])

        # 2. Unlock by sending Enter via Daemon v1 tui-action
        code, act = _http_json(
            f"{base_url}/api/sessions/agy-trust/tui-action",
            method="POST",
            token=token,
            body={"keys": ["Enter"]},
        )
        self.assertEqual(code, 200)
        self.assertTrue(act["ok"])

        # 3. Wait for agy to finish initial turn and settle on idle with \x1b[90m gray placeholder
        def _wait_agy_idle() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/agy-trust/turns", token=token)
            if c != 200:
                return None
            tui = d.get("tui_state") or {}
            turns = d.get("turns") or []
            if tui.get("status") == "idle" and tui.get("prompt_dialog") is None and len(turns) >= 2:
                return d
            return None

        idle_data = _wait_until(_wait_agy_idle, desc="agy unlocked idle state")

        # Verify raw screen contains \x1b[90m gray placeholder AND draft protection does NOT false-positive!
        raw_screen = self.bridge.capture_pane(sim.pane_id, join_wrapped=True, keep_ansi=True)
        self.assertIn("\x1b[90m", raw_screen)
        self.assertIn("Ask Antigravity anything", raw_screen)
        self.assertFalse(idle_data["tui_state"]["has_user_draft"])
        self.assertEqual(idle_data["tui_state"]["user_draft_text"], "")

        # Verify truncated_fields hydration from transcript_full.jsonl worked end-to-end
        full_md = "\n".join(b["raw_markdown"] for b in idle_data["turns"][-1]["blocks"])
        self.assertIn("| Module | Engine Role | Verification |", full_md)
        self.assertIn("TuiStateProjector", full_md)
        # Verify live_steps from agy update_steps tool call
        self.assertTrue(idle_data.get("live_steps"))
        self.assertEqual(idle_data["live_steps"][0]["title"], "Inspect core modules")
        # Verify report log emitted
        rep_log = self.home / "reports" / "agy-trust.log"
        self.assertTrue(rep_log.is_file())
        self.assertIn("TYPE: DONE", rep_log.read_text(encoding="utf-8"))

        # Verify sending a follow-up message passes draft guard (not rejected as user_draft_present)
        code, sent = _http_json(
            f"{base_url}/api/sessions/agy-trust/send",
            method="POST",
            token=token,
            body={"text": "Follow-up check after unlock"},
        )
        self.assertEqual(code, 200)
        self.assertTrue(sent["ok"], msg=f"expected draft guard to allow send: {sent!r}")
        self.assertEqual(sent["via"], "tmux_cc")

        # Wait until follow-up finishes and returns to idle, then type an unsent user draft
        # (non-gray text) and confirm draft guard DOES block send when a real draft exists.
        _wait_until(
            lambda: (
                (d := _http_json(f"{base_url}/api/sessions/agy-trust/turns", token=token)[1])
                and (d.get("tui_state") or {}).get("status") == "idle"
                and len(d.get("turns") or []) >= 4
            ),
            desc="agy follow-up idle before real draft test",
        )
        self.bridge.send_keys(sim.pane_id, "h", "i")
        draft_data = _wait_until(
            lambda: (
                (d := _http_json(f"{base_url}/api/sessions/agy-trust/turns", token=token)[1])
                and (d.get("tui_state") or {}).get("has_user_draft") is True
                and d
            ),
            desc="real user draft detected in agy input box",
        )
        self.assertEqual(draft_data["tui_state"]["user_draft_text"], "hi")
        code_blk, blocked = _http_json(
            f"{base_url}/api/sessions/agy-trust/send",
            method="POST",
            token=token,
            body={"text": "Should be blocked by draft guard"},
        )
        self.assertEqual(code_blk, 409)
        self.assertFalse(blocked.get("ok", True))
        self.assertEqual(blocked.get("reason"), "user_draft_present")

    def test_agy_trust_dialog_reject_exits(self) -> None:
        sim = self.harness.launch_in_tmux(
            "agy-deny",
            engine="agy",
            scenario="agy_trust_dialog",
            state_dir=self.home,
            step_delay=0.04,
        )
        _, base_url, token = self._start_daemon_with_bridge()
        _wait_until(
            lambda: (
                (d := _http_json(f"{base_url}/api/sessions/agy-deny/turns", token=token)[1])
                and ((d.get("tui_state") or {}).get("prompt_dialog") or {}).get("kind") == "trust"
            ),
            desc="agy trust dialog before reject",
        )
        # Choose "No, exit" via Down + Enter -> simulator exits (window closes)
        code, _ = _http_json(
            f"{base_url}/api/sessions/agy-deny/tui-action",
            method="POST",
            token=token,
            body={"keys": ["Down", "Enter"]},
        )
        self.assertEqual(code, 200)
        _wait_until(
            lambda: sim.pane_id not in subprocess.run(
                ["tmux", "-L", self.socket_name, "list-panes", "-a", "-F", "#{pane_id}"],
                capture_output=True,
                text=True,
                env=sanitize_sim_env(),
                check=False,
            ).stdout.splitlines(),
            timeout=6.0,
            desc="agy-deny pane exited after choosing No",
        )

    # ----- E2E 3: Inline Batch Review Roundtrip (3 annotations -> single TurnCard with #1/#2/#3) -----

    def test_inline_batch_review_roundtrip_via_daemon(self) -> None:
        self.harness.launch_in_tmux(
            "cc-review",
            engine="claude",
            scenario="inline_batch_review_roundtrip",
            state_dir=self.home,
            step_delay=0.05,
        )
        _, base_url, token = self._start_daemon_with_bridge()

        # 1. Wait for initial architecture proposal turn & idle state
        def _wait_proposal() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/cc-review/turns", token=token)
            if c != 200:
                return None
            tui = d.get("tui_state") or {}
            turns = d.get("turns") or []
            if tui.get("status") == "idle" and len(turns) >= 2:
                return d
            return None

        initial = _wait_until(_wait_proposal, desc="initial architecture proposal turn")
        initial_turn_count = len(initial["turns"])
        proposal_turn_id = initial["turns"][-1]["turn_id"]
        proposal_md = "\n".join(b["raw_markdown"] for b in initial["turns"][-1]["blocks"])
        self.assertIn("AgentSec Desktop Architecture Proposal", proposal_md)

        # 2. Submit 3 inline annotations via Daemon v1 POST /api/reviews/submit
        review_payload = {
            "target_session": "cc-review",
            "route_mode": "direct",
            "summary_note": "请在一轮内合并落实这 3 处修改。",
            "items": [
                {
                    "comment": "补充 tmux -CC 断线自动重连指数退避上限",
                    "anchor": {
                        "source_type": "turn",
                        "source_id": "cc-review",
                        "turn_id": proposal_turn_id,
                        "block_index": 2,
                        "section_heading": "1. Control Plane",
                        "quote": {"exact": "Single-connection `tmux -CC -u` control bridge"},
                    },
                },
                {
                    "comment": "明确 JSONL 半行未落换行符时的不撕裂等待语义",
                    "anchor": {
                        "source_type": "turn",
                        "source_id": "cc-review",
                        "turn_id": proposal_turn_id,
                        "block_index": 4,
                        "section_heading": "2. Transcript Pipeline",
                        "quote": {"exact": "Incremental byte-offset JSONL reader"},
                    },
                },
                {
                    "comment": "补充 CSWSH 非 loopback Origin 返回 403 的细节",
                    "anchor": {
                        "source_type": "turn",
                        "source_id": "cc-review",
                        "turn_id": proposal_turn_id,
                        "block_index": 6,
                        "section_heading": "3. Security Model",
                        "quote": {"exact": "Loopback-only HTTP/WS daemon (`127.0.0.1`)"},
                    },
                },
            ],
        }
        code, submit_res = _http_json(
            f"{base_url}/api/reviews/submit",
            method="POST",
            token=token,
            body=review_payload,
        )
        self.assertEqual(code, 200, msg=f"review submit failed: {submit_res!r}")
        self.assertTrue(submit_res["ok"])
        self.assertEqual(submit_res["item_count"], 3)
        self.assertEqual(submit_res["deliver_result"]["via"], "tmux_cc")

        # 3. Wait for simulator to produce ONE new assistant TurnCard containing #1, #2, #3 responses
        def _wait_review_reply() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/cc-review/turns", token=token)
            if c != 200:
                return None
            turns = d.get("turns") or []
            if len(turns) >= initial_turn_count + 2 and turns[-1]["role"] == "assistant":
                return d
            return None

        replied = _wait_until(_wait_review_reply, desc="single-turn batch review reply")
        new_turns = replied["turns"][initial_turn_count:]
        # Exactly 1 user turn (the injected BatchReview) + 1 assistant TurnCard
        self.assertEqual([t["role"] for t in new_turns], ["user", "assistant"])
        reply_turn = new_turns[1]
        reply_md = "\n".join(b["raw_markdown"] for b in reply_turn["blocks"])
        for expected in (
            "#1",
            "#2",
            "#3",
            "指数退避上限",
            "不撕裂等待语义",
            "Origin 返回 403",
            "APPLIED_REVIEW_ITEMS = [1, 2, 3]",
        ):
            self.assertIn(expected, reply_md)

    # ----- E2E 4: Cursor Pane Capture Fallback (No JSONL) -----

    def test_cursor_normal_lifecycle_capture_fallback_no_jsonl(self) -> None:
        sim = self.harness.launch_in_tmux(
            "cur-fallback",
            engine="cursor",
            scenario="normal_lifecycle",
            state_dir=self.home,
            step_delay=0.05,
            use_shim=True,
        )
        self.assertEqual(sim.transcript_path, "")
        _, base_url, token = self._start_daemon_with_bridge()

        # Wait until cursor finishes and settles on idle
        def _wait_cursor_idle() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/cur-fallback/turns", token=token)
            if c != 200:
                return None
            tui = d.get("tui_state") or {}
            turns = d.get("turns") or []
            if tui.get("status") == "idle" and turns:
                return d
            return None

        data = _wait_until(_wait_cursor_idle, desc="cursor idle capture fallback")
        self.assertFalse(data["tui_state"]["has_user_draft"])

        # Confirm capture-pane fallback extracted structured turns without JSONL
        turns = data["turns"]
        self.assertTrue(all(t["turn_id"].startswith("capture-") for t in turns))
        roles = [t["role"] for t in turns]
        self.assertIn("user", roles)
        self.assertIn("assistant", roles)

        tool_blocks = [b for t in turns for b in t["blocks"] if b["type"] == "tool_group"]
        self.assertTrue(tool_blocks, f"expected extracted cursor tools in {turns!r}")
        tool_names = [tc["name"] for b in tool_blocks for tc in b["tool_calls"]]
        self.assertIn("Read", tool_names)
        self.assertIn("Edit", tool_names)

        asst_text = "\n".join(
            b["raw_markdown"]
            for t in turns
            if t["role"] == "assistant"
            for b in t["blocks"]
            if b["type"] == "markdown"
        )
        self.assertIn("Completed inspection of core/daemon.py", asst_text)
        self.assertIn("Control Mode bridge", asst_text)
        # Ensure TUI chrome/banner was stripped cleanly
        self.assertNotIn("Cursor Agent v1.2", asst_text)
        self.assertNotIn("Add a follow-up", asst_text)

        # Cross-check direct TuiStateProjector.extract_clean_body_blocks call
        raw_pane = self.bridge.capture_pane(sim.pane_id, join_wrapped=True, keep_ansi=True)
        clean_blocks = extract_clean_body_blocks(raw_pane, engine="cursor")
        self.assertTrue(any(b["role"] == "assistant" and "Control Mode bridge" in b["text"] for b in clean_blocks))

    # ----- E2E 5: Codex rollout JSONL & API 429 Retry Auto-Recovery -----

    def test_codex_rollout_and_api_retry_recovery(self) -> None:
        # Launch both codex normal_lifecycle and claude api_retry_recovery in the same tmux server
        self.harness.launch_in_tmux(
            "cdx-norm",
            engine="codex",
            scenario="normal_lifecycle",
            state_dir=self.home,
            step_delay=0.05,
            use_shim=True,
        )
        retry_sim = self.harness.launch_in_tmux(
            "cc-retry",
            engine="claude",
            scenario="api_retry_recovery",
            state_dir=self.home,
            step_delay=0.05,
            retry_delay=0.9,
        )
        _, base_url, token = self._start_daemon_with_bridge()

        # 1. Observe api_retry status line on cc-retry before automatic recovery
        proj = TuiStateProjector()
        retry_state = _wait_until(
            lambda: (
                (st := proj.project(self.bridge.capture_pane(retry_sim.pane_id, join_wrapped=True, keep_ansi=True), engine="claude"))
                and st["status"] == "api_retry"
                and st
            ),
            timeout=6.0,
            interval=0.04,
            desc="429 api_retry status",
        )
        self.assertIn("429 Too Many Requests", retry_state["spinner_text"])

        # 2. Observe automatic recovery to idle + completed recovery report in transcript
        def _wait_recovered() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/cc-retry/turns", token=token)
            if c != 200:
                return None
            tui = d.get("tui_state") or {}
            turns = d.get("turns") or []
            if tui.get("status") == "idle" and len(turns) >= 2:
                md = "\n".join(b["raw_markdown"] for b in turns[-1]["blocks"])
                if "Retry Recovery Report" in md:
                    return d
            return None

        recovered = _wait_until(_wait_recovered, timeout=10.0, desc="429 auto-recovery")
        self.assertEqual(recovered["tui_state"]["status"], "idle")

        # 3. Verify codex rollout-*.jsonl streamed cleanly through Daemon v1
        def _wait_codex() -> Optional[dict[str, Any]]:
            c, d = _http_json(f"{base_url}/api/sessions/cdx-norm/turns", token=token)
            if c != 200:
                return None
            if (d.get("tui_state") or {}).get("status") == "idle" and len(d.get("turns") or []) >= 2:
                return d
            return None

        cdx_data = _wait_until(_wait_codex, timeout=10.0, desc="codex rollout turns")
        rollout_files = list((self.harness.codex_dir / "sessions").rglob("rollout-*.jsonl"))
        self.assertEqual(len(rollout_files), 1)
        cdx_md = "\n".join(b["raw_markdown"] for b in cdx_data["turns"][-1]["blocks"])
        self.assertIn("Architecture & Verification Summary", cdx_md)

    # ----- E2E 6: Clean Teardown Leaves Zero Tmux Server / Socket Leftovers -----

    def test_harness_cleanup_leaves_zero_tmux_leftovers(self) -> None:
        sock = f"agentsec-sim-cleanup-{os.getpid()}-{secrets.token_hex(3)}"
        h = SimHarness(socket_name=sock, session_name="cleanup-check")
        try:
            sim = h.launch_in_tmux("tmp-cc", engine="claude", scenario="normal_lifecycle", step_delay=0.02)
            self.assertTrue(sim.pane_id.startswith("%"))
            # Server is alive before cleanup
            alive_check = subprocess.run(
                ["tmux", "-L", sock, "has-session", "-t", "cleanup-check"],
                capture_output=True,
                env=sanitize_sim_env(),
                check=False,
            )
            self.assertEqual(alive_check.returncode, 0)
        finally:
            h.cleanup()

        # Server must be dead and socket removed after cleanup
        after_check = subprocess.run(
            ["tmux", "-L", sock, "list-sessions"],
            capture_output=True,
            env=sanitize_sim_env(),
            check=False,
        )
        self.assertNotEqual(after_check.returncode, 0)
        sock_file = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / f"tmux-{os.getuid()}" / sock
        self.assertFalse(sock_file.exists())

    def test_custom_tmux_tmpdir_connect_bridge_and_zero_leftover_cleanup(self) -> None:
        sock = f"agentsec-sim-tmpdir-{os.getpid()}-{secrets.token_hex(3)}"
        with tempfile.TemporaryDirectory(prefix="agentsec-custom-tmux-tmp-") as custom_td:
            custom_tmp = Path(custom_td)
            expected_sock = custom_tmp / f"tmux-{os.getuid()}" / sock
            default_tmp_sock = Path("/tmp") / f"tmux-{os.getuid()}" / sock

            with mock.patch.dict(os.environ, {"TMUX_TMPDIR": str(custom_tmp)}):
                h = SimHarness(socket_name=sock, session_name="tmpdir-check")
                try:
                    sim = h.launch_in_tmux("tmp-cc", engine="claude", scenario="normal_lifecycle", step_delay=0.02)
                    self.assertTrue(sim.pane_id.startswith("%"))
                    # Socket must live under custom TMUX_TMPDIR, not /tmp
                    self.assertTrue(expected_sock.exists(), f"expected socket at {expected_sock}")
                    self.assertTrue(stat.S_ISSOCK(expected_sock.lstat().st_mode))
                    self.assertFalse(default_tmp_sock.exists(), f"unexpected socket under /tmp: {default_tmp_sock}")

                    # connect_bridge must connect to the same server under custom TMUX_TMPDIR
                    bridge = h.connect_bridge()
                    pane_out = _wait_until(
                        lambda: bridge.capture_pane(sim.pane_id, join_wrapped=True, keep_ansi=False).strip(),
                        timeout=6.0,
                        desc="capture_pane over bridge with custom TMUX_TMPDIR",
                    )
                    self.assertTrue(pane_out)
                finally:
                    h.cleanup()

                after_check = subprocess.run(
                    ["tmux", "-L", sock, "list-sessions"],
                    capture_output=True,
                    env=sanitize_sim_env(),
                    check=False,
                )
                self.assertNotEqual(after_check.returncode, 0)
                self.assertFalse(expected_sock.exists(), f"socket leftover in custom TMUX_TMPDIR: {expected_sock}")
                self.assertFalse(default_tmp_sock.exists(), f"socket leftover in /tmp: {default_tmp_sock}")


if __name__ == "__main__":
    unittest.main()
