"""Regression tests for Desktop secretary chat delivery, image preview endpoint,
and `/ws/pty/<name>` local & remote `--host` mirror streaming without `tmux_bridge`."""
from __future__ import annotations

import base64
import fcntl
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Optional

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.attachments import AttachmentService
from core.daemon import AgentSecDaemon
from core.transcript_streamer import TranscriptStreamer

_MINIMAL_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
)
_MINIMAL_GIF = b"GIF89a\x01\x00\x01\x00\x00\x00\x00;"


def _http_raw(
    url: str,
    *,
    method: str = "GET",
    token: Optional[str] = None,
    body: Optional[dict[str, Any]] = None,
) -> tuple[int, dict[str, str], bytes]:
    headers: dict[str, str] = {}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    data: Optional[bytes] = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, hdrs, resp.read()
    except urllib.error.HTTPError as exc:
        hdrs = {k.lower(): v for k, v in exc.headers.items()}
        return exc.code, hdrs, exc.read()


def _http_json(
    url: str,
    *,
    method: str = "GET",
    token: Optional[str] = None,
    body: Optional[dict[str, Any]] = None,
) -> tuple[int, dict[str, Any]]:
    code, _, raw = _http_raw(url, method=method, token=token, body=body)
    parsed = json.loads(raw.decode("utf-8")) if raw else {}
    return code, parsed


class _MiniWs:
    def __init__(self, host: str, port: int, path_with_query: str):
        self.sock = socket.create_connection((host, port), timeout=5.0)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path_with_query} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise AssertionError("EOF during WS handshake")
            buf += chunk
        head, self._rem = buf.split(b"\r\n\r\n", 1)
        status_line = head.splitlines()[0].decode("ascii", errors="replace")
        if " 101 " not in status_line:
            raise AssertionError(f"WS upgrade failed: {status_line} body={self._rem!r}")

    def _recv_exact(self, n: int) -> bytes:
        out = bytearray()
        if self._rem:
            take = self._rem[:n]
            out.extend(take)
            self._rem = self._rem[len(take):]
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise EOFError("WS EOF")
            out.extend(chunk)
        return bytes(out)

    def recv_json(self, timeout: float = 3.0) -> dict[str, Any]:
        self.sock.settimeout(timeout)
        b1, b2 = self._recv_exact(2)
        length = b2 & 0x7F
        if length == 126:
            (length,) = struct.unpack("!H", self._recv_exact(2))
        elif length == 127:
            (length,) = struct.unpack("!Q", self._recv_exact(8))
        masked = bool(b2 & 0x80)
        mask = self._recv_exact(4) if masked else b""
        payload = self._recv_exact(length)
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return json.loads(payload.decode("utf-8"))

    def send_json(self, obj: Any) -> None:
        raw = json.dumps(obj).encode("utf-8")
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(raw))
        hdr = bytearray([0x81])
        n = len(raw)
        if n < 126:
            hdr.append(0x80 | n)
        else:
            hdr.append(0x80 | 126)
            hdr.extend(struct.pack("!H", n))
        self.sock.sendall(bytes(hdr) + mask + masked)

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


class TestSecretaryChatAndPtyFixes(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-sec-chat-")
        self.home = Path(self.tmp.name) / "agentsec-home"
        self.agy_dir = Path(self.tmp.name) / "agy-data"
        self.home.mkdir(parents=True, exist_ok=True)
        self.agy_dir.mkdir(parents=True, exist_ok=True)

        (self.home / "config.json").write_text(
            json.dumps({
                "secretary_name": "secretary",
                "secretary_agent": "agy",
                "agy_secretary_model": "gemini-4-neon-high",
                "tmux_session": "agentsec",
            }),
            encoding="utf-8",
        )
        self.conv_id = "7e1ffc88-4285-46ef-b087-4acc6a97a1f0"
        (self.home / "agy-secretary-state.json").write_text(
            json.dumps({
                "pid": os.getpid(),
                "session_id": self.conv_id,
                "status": "idle",
                "pane": "%0",
            }),
            encoding="utf-8",
        )
        (self.home / "registry.json").write_text(
            json.dumps({
                "focus": None,
                "secretary": None,
                "workers": {
                    "rv-al802": {
                        "agent": "agy",
                        "dir": str(self.home),
                        "window": "@69",
                        "local_window": "@169",
                        "host": "dev@51.161.160.169",
                        "host_alias": "syd",
                        "remote_session": "agentsec-remote",
                        "status": "WAITING",
                    },
                    "my-agy-worker": {
                        "agent": "agy",
                        "dir": str(self.home),
                        "window": "@171",
                        "status": "PROGRESS",
                    },
                },
            }),
            encoding="utf-8",
        )
        (self.home / "workers" / "my-agy-worker").mkdir(parents=True, exist_ok=True)

        self.streamer = TranscriptStreamer(state_dir=self.home, agy_dir=self.agy_dir)
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=self.streamer,
            attachment_service=AttachmentService(self.home),
            tmux_bridge=None,  # Exact production `agentsec daemon start` setup!
            enable_event_poller=False,
        )
        info = self.daemon.start(background=True)
        self.base = info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_secretary_send_without_tmux_bridge_delivers_via_local_tmux_cli_and_skips_dashboard_panes(self) -> None:
        cli_calls: list[tuple[Optional[str], tuple[str, ...], Optional[str]]] = []

        def _fake_tmux_cli(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cli_calls.append((sock, args, input_text))
            cmd = args[0] if args else ""
            if cmd == "display-message" and "%0" in args:
                out = f"agentsec\t%0\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "list-panes":
                out = (
                    f"agentsec\t%1\t@0\tnotices\t{self.home}\tAGENTSEC_HOME={self.home} agentsec dashboard\n"
                    f"agentsec\t%0\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                )
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "capture-pane":
                return subprocess.CompletedProcess(["tmux", *args], 0, "────────\n> \n────────\n", "")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        b64_png = base64.b64encode(_MINIMAL_PNG).decode("ascii")
        code, att = _http_json(
            f"{self.base}/api/attachments",
            method="POST",
            token=self.token,
            body={"filename": "ui.png", "mime_type": "image/png", "data_base64": b64_png},
        )
        self.assertEqual(code, 201)

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_fake_tmux_cli
        ):
            code, sent = _http_json(
                f"{self.base}/api/sessions/secretary/send",
                method="POST",
                token=self.token,
                body={"text": "新建提醒用自然语言描述", "attachment_ids": [att["id"]]},
            )

        self.assertEqual(code, 200)
        self.assertTrue(sent["ok"])
        self.assertEqual(sent["via"], "tmux_cli")
        self.assertEqual(sent["target"], "%0")
        self.assertEqual(sent["attachments"], [att["path"]])

        load_calls = [c for c in cli_calls if c[1] and c[1][0] == "load-buffer"]
        paste_calls = [c for c in cli_calls if c[1] and c[1][0] == "paste-buffer"]
        enter_calls = [c for c in cli_calls if c[1] and c[1][0] == "send-keys" and "Enter" in c[1]]
        self.assertEqual(len(load_calls), 1)
        self.assertIn("新建提醒用自然语言描述", load_calls[0][2] or "")
        self.assertIn(att["path"], load_calls[0][2] or "")
        self.assertTrue(any("%0" in c[1] for c in paste_calls))
        self.assertEqual(len(enter_calls), 1)

    def test_agy_secretary_with_unsent_terminal_draft_queues_watch_event_and_renders_as_user_turn(self) -> None:
        def _fake_tmux_with_draft(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "display-message":
                out = f"agentsec\t%0\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "capture-pane":
                # Active user draft sitting in terminal!
                return subprocess.CompletedProcess(
                    ["tmux", *args],
                    0,
                    "────────────────────\n> 也许可以允许用户自定义i18n\n────────────────────\n",
                    "",
                )
            if cmd in ("load-buffer", "paste-buffer"):
                raise AssertionError(f"must never overwrite terminal draft via {cmd}")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        # Simulate an active `agentsec watch` holding `events-watch.lock` for this conversation
        watch_lock_path = self.home / "events-watch.lock"
        with open(watch_lock_path, "w", encoding="utf-8") as watch_fh:
            watch_fh.write(json.dumps({"pid": os.getpid(), "conv": self.conv_id}) + "\n")
            watch_fh.flush()
            fcntl.flock(watch_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
                    "core.daemon._tmux_cli_run", side_effect=_fake_tmux_with_draft
                ):
                    code, sent = _http_json(
                        f"{self.base}/api/sessions/secretary/send",
                        method="POST",
                        token=self.token,
                        body={"text": "秘书永远放在最上面"},
                    )
            finally:
                fcntl.flock(watch_fh.fileno(), fcntl.LOCK_UN)

        self.assertEqual(code, 200)
        self.assertTrue(sent["ok"])
        self.assertEqual(sent["via"], "watch_queue")

        ev_file = self.home / "events" / "000001.json"
        self.assertTrue(ev_file.is_file())
        ev_data = json.loads(ev_file.read_text(encoding="utf-8"))
        self.assertEqual(ev_data["kind"], "message")
        self.assertIn("[agentsec] 用户从桌面端发来的消息：\n秘书永远放在最上面", ev_data["text"])

        # state_snapshot() runs sync_from_legacy_events -> must NOT duplicate row in umb.db
        snap = self.daemon.state_snapshot()
        sec_events = [e for e in snap["recent_events"] if "秘书永远放在最上面" in e.get("text", "")]
        self.assertEqual(len(sec_events), 1)

        # Simulate agy waking from `agentsec watch` and writing SYSTEM_MESSAGE + PLANNER_RESPONSE
        tx_dir = self.agy_dir / "brain" / self.conv_id / ".system_generated" / "logs"
        tx_dir.mkdir(parents=True, exist_ok=True)
        tx_path = tx_dir / "transcript.jsonl"
        entries = [
            {
                "type": "SYSTEM_MESSAGE",
                "step_index": 10,
                "created_at": "2026-12-23T15:30:00Z",
                "content": (
                    '[Message] sender=task-1 content=Task id "t1" finished with result:\n'
                    f"Command output:\n{ev_data['text']}\nLog: file:///tmp/t1.log"
                ),
            },
            {
                "type": "PLANNER_RESPONSE",
                "step_index": 11,
                "created_at": "2026-12-23T15:30:03Z",
                "model": "gemini-4-neon-high",
                "content": "收到，已将秘书固定在左侧栏顶部。",
                "tool_calls": [],
            },
        ]
        tx_path.write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in entries) + "\n", encoding="utf-8")

        with mock.patch("core.daemon.shutil.which", return_value=None):
            code, turns_resp = _http_json(
                f"{self.base}/api/sessions/secretary/turns",
                token=self.token,
            )
        self.assertEqual(code, 200)
        self.assertEqual(len(turns_resp["turns"]), 2)
        self.assertEqual(turns_resp["turns"][0]["role"], "user")
        self.assertEqual(turns_resp["turns"][0]["blocks"][0]["raw_markdown"], "秘书永远放在最上面")
        self.assertEqual(turns_resp["turns"][1]["role"], "assistant")
        self.assertIn("已将秘书固定", turns_resp["turns"][1]["blocks"][0]["raw_markdown"])

    def test_agy_without_active_watch_preserves_409_draft_conflict(self) -> None:
        # Even if a stale unlocked events-watch.lock exists, without an active flock holder
        # draft guard MUST return 409 user_draft_present and not enqueue silently.
        (self.home / "events-watch.lock").write_text(json.dumps({"pid": 999999, "conv": self.conv_id}), encoding="utf-8")

        def _fake_tmux_with_draft(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "display-message":
                out = f"agentsec\t%0\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "capture-pane":
                return subprocess.CompletedProcess(
                    ["tmux", *args],
                    0,
                    "────────────────────\n> 正在编辑中的草稿\n────────────────────\n",
                    "",
                )
            if cmd in ("load-buffer", "paste-buffer"):
                raise AssertionError(f"must never overwrite terminal draft via {cmd}")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_fake_tmux_with_draft
        ):
            code, blocked = _http_json(
                f"{self.base}/api/sessions/secretary/send",
                method="POST",
                token=self.token,
                body={"text": "不应静默吞掉"},
            )

        self.assertEqual(code, 409)
        self.assertFalse(blocked.get("ok", True))
        self.assertEqual(blocked.get("reason"), "user_draft_present")
        self.assertFalse((self.home / "events" / "000001.json").exists())

    def test_cross_session_and_auxiliary_direct_pane_rejected_on_default_socket(self) -> None:
        # 1. Stale direct_pane %0 and stale window @171 belonging to an unrelated tmux session "work"
        # must NEVER be targeted even when daemon home matches default ~/.agentsec!
        def _unrelated_session_tmux(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "display-message":
                return subprocess.CompletedProcess(["tmux", *args], 0, "work\t%0\t@0\t\t/home/user\t-bash\n", "")
            if cmd == "list-panes":
                target = args[args.index("-t") + 1] if "-t" in args else ""
                if target == "@171":
                    return subprocess.CompletedProcess(["tmux", *args], 0, "work\t%9\t@171\t\t/home/user\t-bash\n", "")
                return subprocess.CompletedProcess(["tmux", *args], 1, "", "can't find session")
            if cmd in ("load-buffer", "paste-buffer"):
                raise AssertionError(f"must never inject into foreign tmux session via {cmd}")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_unrelated_session_tmux
        ), mock.patch.object(self.daemon, "_default_tmux_matches_home", return_value=True):
            # Even when `_default_tmux_matches_home` returns True (as for real ~/.agentsec),
            # foreign tmux session "work" MUST be rejected for both direct_pane and window candidates.
            pane_sec, _, _ = self.daemon._resolve_cli_tmux_target("secretary", self.daemon._session_meta("secretary"))
            pane_w, _, _ = self.daemon._resolve_cli_tmux_target("my-agy-worker", self.daemon._session_meta("my-agy-worker"))
        self.assertIsNone(pane_sec)
        self.assertIsNone(pane_w)

        # 2. Stale direct_pane pointing to auxiliary dashboard/notices pane in "agentsec" falls through
        # to list-panes + _pick_agent_pane and picks the real secretary pane (%5), never %0 (notices).
        def _aux_direct_pane_tmux(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "display-message":
                out = f"agentsec\t%0\t@0\tnotices\t{self.home}\tAGENTSEC_HOME={self.home} agentsec dashboard\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "list-panes":
                out = (
                    f"agentsec\t%0\t@0\tnotices\t{self.home}\tAGENTSEC_HOME={self.home} agentsec dashboard\n"
                    f"agentsec\t%5\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                )
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_aux_direct_pane_tmux
        ):
            pane_id, _, _ = self.daemon._resolve_cli_tmux_target("secretary", self.daemon._session_meta("secretary"))
        self.assertEqual(pane_id, "%5")

        # 3. Window containing ONLY auxiliary panes returns None (never injects into sidebar/dashboard)
        def _only_aux_tmux(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "list-panes":
                out = f"agentsec\t%8\t@171\tworker-sidebar\t{self.home}\tAGENTSEC_HOME={self.home} sidebar\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            return subprocess.CompletedProcess(["tmux", *args], 1, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_only_aux_tmux
        ):
            pane_only_aux, _, _ = self.daemon._resolve_cli_tmux_target(
                "my-agy-worker", self.daemon._session_meta("my-agy-worker")
            )
        self.assertIsNone(pane_only_aux)

    def test_foreign_default_tmux_session_is_never_touched_by_isolated_home_daemon(self) -> None:
        def _foreign_tmux(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd in ("display-message", "list-panes"):
                out = "agentsec\t%0\t@0\tsecretary\t/other/real/home\tAGENTSEC_HOME=/other/real/home agentsec run\n"
                if cmd == "list-panes":
                    out = "%0\t@0\tsecretary\t/other/real/home\tAGENTSEC_HOME=/other/real/home agentsec run\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd in ("load-buffer", "paste-buffer"):
                raise AssertionError("isolated home daemon must never paste into foreign AGENTSEC_HOME tmux")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_foreign_tmux
        ):
            code, sent = _http_json(
                f"{self.base}/api/sessions/my-agy-worker/send",
                method="POST",
                token=self.token,
                body={"text": "隔离校验"},
            )
        self.assertEqual(code, 200)
        self.assertEqual(sent["via"], "umb")
        self.assertTrue((self.home / "workers" / "my-agy-worker" / "events" / "000001.json").is_file())

    def test_safe_image_preview_endpoint_whitelist_magic_bytes_and_security(self) -> None:
        uploaded_dir = self.agy_dir / "brain" / self.conv_id / ".user_uploaded"
        uploaded_dir.mkdir(parents=True, exist_ok=True)
        valid_png = uploaded_dir / "uploaded_media_1.png"
        valid_png.write_bytes(_MINIMAL_PNG)

        att_dir = self.home / "attachments" / "2026-12"
        att_dir.mkdir(parents=True, exist_ok=True)
        valid_gif = att_dir / "anim.gif"
        valid_gif.write_bytes(_MINIMAL_GIF)

        # 1. Authorized GET via ?token= query (used by <img src=...>) returns exact PNG bytes & headers
        qs = urllib.parse.urlencode({"path": str(valid_png), "token": self.token})
        code, hdrs, raw = _http_raw(f"{self.base}/api/files/image?{qs}")
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("content-type"), "image/png")
        self.assertEqual(hdrs.get("x-content-type-options"), "nosniff")
        self.assertEqual(raw, _MINIMAL_PNG)

        # 2. Authorized GET via Bearer header for GIF in ~/.agentsec/attachments
        qs_gif = urllib.parse.urlencode({"path": str(valid_gif)})
        code, hdrs, raw_gif = _http_raw(f"{self.base}/api/files/image?{qs_gif}", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("content-type"), "image/gif")
        self.assertEqual(raw_gif, _MINIMAL_GIF)

        # 3. Missing token -> 401
        code, _, _ = _http_raw(f"{self.base}/api/files/image?{qs_gif}")
        self.assertEqual(code, 401)

        # 4. Path traversal `..` -> 403
        trav = str(uploaded_dir / ".." / ".user_uploaded" / "uploaded_media_1.png")
        code, _, _ = _http_raw(
            f"{self.base}/api/files/image?{urllib.parse.urlencode({'path': trav})}",
            token=self.token,
        )
        self.assertEqual(code, 403)

        # 5. SVG (XSS vector) & daemon.token & fake PNG with text bytes -> 403
        svg_file = uploaded_dir / "xss.svg"
        svg_file.write_text("<svg onload=alert(1)></svg>", encoding="utf-8")
        fake_png = uploaded_dir / "not_an_image.png"
        fake_png.write_bytes(b"secret plaintext pretending to be png")
        outside_png = Path(self.tmp.name) / "outside.png"
        outside_png.write_bytes(_MINIMAL_PNG)
        symlink_png = uploaded_dir / "escape_link.png"
        symlink_png.symlink_to(outside_png)

        for forbidden in (svg_file, fake_png, outside_png, symlink_png, self.home / "daemon.token"):
            code, _, _ = _http_raw(
                f"{self.base}/api/files/image?{urllib.parse.urlencode({'path': str(forbidden)})}",
                token=self.token,
            )
            self.assertEqual(code, 403, f"expected 403 for {forbidden}")

    def test_ws_pty_without_tmux_bridge_streams_remote_worker_local_window_mirror(self) -> None:
        pane_state = {"screen": "● Ran gh run watch\n> \nGemini Neon (High) │ ctx 21%\n"}
        received_inputs: list[tuple[str, ...]] = []

        def _fake_tmux_pty(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "list-panes":
                target = args[args.index("-t") + 1] if "-t" in args else ""
                if "@169" in target or "rv-al802@syd" in target:
                    out = (
                        f"agentsec\t%338\t@169\tworker-sidebar\t{self.home}\tAGENTSEC_HOME={self.home} sidebar\n"
                        f"agentsec\t%337\t@169\tworker\t{self.home}\tAGENTSEC_HOME={self.home} agentsec remote-view rv-al802\n"
                    )
                    return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
                return subprocess.CompletedProcess(["tmux", *args], 1, "", "can't find window")
            if cmd == "capture-pane" and "%337" in args:
                return subprocess.CompletedProcess(["tmux", *args], 0, pane_state["screen"], "")
            if cmd == "send-keys":
                received_inputs.append(args)
                pane_state["screen"] += "echo ok\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, "", "")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_fake_tmux_pty
        ):
            ws = _MiniWs("127.0.0.1", self.daemon.port, f"/ws/pty/rv-al802?cols=110&rows=24&token={self.token}")
            try:
                snap = ws.recv_json(timeout=3.0)
                self.assertEqual(snap["type"], "snapshot")
                self.assertEqual(snap["session"]["pane_id"], "%337")
                self.assertIn("Gemini Neon (High)", snap["data"])

                ws.send_json({"type": "input", "data": "status\r"})
                updated = ws.recv_json(timeout=3.0)
                self.assertEqual(updated["type"], "snapshot")
                self.assertIn("echo ok", updated["data"])
                self.assertTrue(any("%337" in call for call in received_inputs))
            finally:
                ws.close()

    def test_ws_pty_falls_back_to_remote_session_host_capture_and_input(self) -> None:
        from core.host import RemoteSessionHost

        remote_state = {"screen": "\x1b[32mremote-worker-live\x1b[0m\n> \n"}
        captured_targets: list[tuple[str, ...]] = []
        sent_inputs: list[tuple[str, str, bool]] = []

        rhost = RemoteSessionHost("dev@51.161.160.169", remote_session="agentsec-remote", control_dir=self.home / "ssh")

        def _fake_remote_tmux(*args: str, check: bool = True, timeout: Optional[float] = None, **kwargs: Any) -> str:
            captured_targets.append(args)
            if args and args[0] == "capture-pane":
                return remote_state["screen"]
            return ""

        def _fake_send_input(handle: Any, text: str, bracketed_paste: bool = True, submit: bool = True, submit_delay: float = 0.5) -> None:
            sent_inputs.append((str(handle), text, submit))
            remote_state["screen"] += f"ran:{text}\n"

        with mock.patch("core.daemon.shutil.which", side_effect=lambda b: "/usr/bin/ssh" if b == "ssh" else None), mock.patch.object(
            self.daemon, "_build_remote_host", return_value=(rhost, "@69")
        ), mock.patch.object(rhost, "is_alive", return_value=True), mock.patch.object(
            rhost, "resolve_worker_pane", return_value="%99"
        ), mock.patch.object(rhost, "_remote_tmux", side_effect=_fake_remote_tmux), mock.patch.object(
            rhost, "send_input", side_effect=_fake_send_input
        ):
            ws = _MiniWs("127.0.0.1", self.daemon.port, f"/ws/pty/rv-al802?cols=110&rows=24&token={self.token}")
            try:
                snap = ws.recv_json(timeout=3.0)
                self.assertEqual(snap["type"], "snapshot")
                self.assertEqual(snap["session"]["pane_id"], "%99")
                self.assertEqual(snap["session"]["window_id"], "@69")
                self.assertIn("remote-worker-live", snap["data"])
                self.assertTrue(any("capture-pane" in c and "%99" in c for c in captured_targets))

                ws.send_json({"type": "input", "data": "pwd\r"})
                updated = ws.recv_json(timeout=3.0)
                self.assertEqual(updated["type"], "snapshot")
                self.assertIn("ran:pwd", updated["data"])
                self.assertEqual(sent_inputs, [("%99", "pwd", True)])
            finally:
                ws.close()

    def test_ws_pty_cli_and_remote_sync_cursor_flag_position_and_resize(self) -> None:
        from core.host import RemoteSessionHost

        # 1. Local tmux CLI mirror: cursor_flag=0 -> \x1b[?25l, cursor-only update -> CUP+\x1b[?25h, resize -> re-sync
        cli_state = {
            "screen": "● Done\n> \nGemini Neon (High) │ $17.21\n",
            "cursor_line": "0\t27\t2\t1\t110\t24\n",
        }

        def _fake_cli_tmux(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "list-panes":
                out = (
                    f"agentsec\t%337\t@169\tworker\t{self.home}\tAGENTSEC_HOME={self.home} agentsec remote-view rv-al802\n"
                )
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "capture-pane" and "%337" in args:
                return subprocess.CompletedProcess(["tmux", *args], 0, cli_state["screen"], "")
            if cmd == "display-message" and "%337" in args:
                return subprocess.CompletedProcess(["tmux", *args], 0, cli_state["cursor_line"], "")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_fake_cli_tmux
        ):
            ws = _MiniWs("127.0.0.1", self.daemon.port, f"/ws/pty/rv-al802?cols=110&rows=24&token={self.token}")
            try:
                snap1 = ws.recv_json(timeout=3.0)
                self.assertEqual(snap1["type"], "snapshot")
                self.assertEqual(snap1["cursor"]["cursor_flag"], 0)
                self.assertFalse(snap1["cursor"]["visible"])
                self.assertIn("\x1b[?25l", snap1["data"])

                # Cursor becomes visible and moves to `> ` (row 1, col 2) WITHOUT screen text changing
                cli_state["cursor_line"] = "1\t2\t1\t1\t110\t24\n"
                snap2 = ws.recv_json(timeout=3.0)
                self.assertEqual(snap2["type"], "snapshot")
                self.assertEqual(snap2["cursor"]["cursor_flag"], 1)
                self.assertTrue(snap2["cursor"]["visible"])
                self.assertTrue(snap2["data"].endswith("\x1b[2;3H\x1b[?25h"))

                # Client resize forces immediate snapshot re-sync even when text & cursor are unchanged
                ws.send_json({"type": "resize", "cols": 90, "rows": 16})
                snap3 = ws.recv_json(timeout=3.0)
                self.assertEqual(snap3["type"], "snapshot")
                self.assertEqual(snap3["cursor"]["x"], 2)
                self.assertEqual(snap3["cursor"]["y"], 1)

                # Transient display-message failure preserves last known cursor state instead of clobbering it
                cli_state["cursor_line"] = "0\t27\t2\t1\t110\t24\n"
                snap4 = ws.recv_json(timeout=3.0)
                self.assertFalse(snap4["cursor"]["visible"])
                cli_state["cursor_line"] = ""
                cli_state["screen"] = "● Done 2\n> \nGemini Neon (High) │ $17.22\n"
                snap5 = ws.recv_json(timeout=3.0)
                self.assertEqual(snap5["type"], "snapshot")
                self.assertFalse(snap5["cursor"]["visible"])
                self.assertIn("\x1b[?25l", snap5["data"])
            finally:
                ws.close()

        # 2. Remote --host worker fallback: syncs remote cursor_flag=0 (\x1b[?25l) & cursor_flag=1 (CUP + \x1b[?25h)
        remote_state = {
            "screen": "● Remote TUI\n> \nstatus $17.21\n",
            "cursor_line": "0\t13\t2\t1\t110\t24\n",
        }
        rhost = RemoteSessionHost("dev@51.161.160.169", remote_session="agentsec-remote", control_dir=self.home / "ssh")

        def _fake_remote_tmux(*args: str, check: bool = True, timeout: Optional[float] = None, **kwargs: Any) -> str:
            if args and args[0] == "capture-pane":
                return remote_state["screen"]
            if args and args[0] == "display-message":
                return remote_state["cursor_line"]
            return ""

        with mock.patch("core.daemon.shutil.which", side_effect=lambda b: "/usr/bin/ssh" if b == "ssh" else None), mock.patch.object(
            self.daemon, "_build_remote_host", return_value=(rhost, "@69")
        ), mock.patch.object(rhost, "is_alive", return_value=True), mock.patch.object(
            rhost, "resolve_worker_pane", return_value="%99"
        ), mock.patch.object(rhost, "_remote_tmux", side_effect=_fake_remote_tmux):
            ws_r = _MiniWs("127.0.0.1", self.daemon.port, f"/ws/pty/rv-al802?cols=110&rows=24&token={self.token}")
            try:
                rsnap = ws_r.recv_json(timeout=3.0)
                self.assertEqual(rsnap["type"], "snapshot")
                self.assertEqual(rsnap["cursor"]["cursor_flag"], 0)
                self.assertFalse(rsnap["cursor"]["visible"])
                self.assertIn("\x1b[?25l", rsnap["data"])

                remote_state["cursor_line"] = "1\t2\t1\t0\t110\t24\n"
                ws_r.send_json({"type": "resize", "cols": 100, "rows": 20})
                rsnap2 = ws_r.recv_json(timeout=3.0)
                self.assertEqual(rsnap2["type"], "snapshot")
                self.assertEqual(rsnap2["cursor"]["cursor_flag"], 1)
                self.assertTrue(rsnap2["cursor"]["visible"])
                self.assertTrue(rsnap2["data"].endswith("\x1b[2;3H\x1b[?25h"))
            finally:
                ws_r.close()

    def test_enqueue_watch_event_atomic_legacy_link_and_umb_status_sync(self) -> None:
        # 1. Enqueue two distinct desktop messages via _enqueue_watch_event
        ev1 = self.daemon._enqueue_watch_event("secretary", "问题", source="user:desktop")
        ev2 = self.daemon._enqueue_watch_event("secretary", "没对齐", source="user:desktop")
        self.assertEqual(ev1.get("legacy_file_id"), 1)
        self.assertEqual(ev2.get("legacy_file_id"), 2)

        # 2. Repeated state_snapshot() (sync_from_legacy_events) must never duplicate rows in umb.db
        snap1 = self.daemon.state_snapshot()
        snap2 = self.daemon.state_snapshot()
        all_sec = [e for e in snap2["recent_events"] if e.get("to") == "secretary"]
        self.assertEqual(len(all_sec), 2)
        self.assertEqual([e["status"] for e in all_sec], ["new", "new"])

        # 3. Even if sync_from_legacy_events races BEFORE publish(), atomic legacy_file_id dedups cleanly
        legacy_id3 = self.daemon._write_legacy_watch_event_file(
            "secretary",
            "[agentsec] 用户从桌面端发来的消息：\n竞态测试",
            watch_kind="message",
            source="user:desktop",
            target_addr="secretary",
        )
        self.assertEqual(legacy_id3, 3)
        self.daemon.umb.sync_from_legacy_events(self.home, target="secretary")
        ev3 = self.daemon.umb.publish(
            "竞态测试",
            source="user:desktop",
            target="secretary",
            kind="user_message",
            wake_policy="immediate",
            enforce_acl=False,
            ring=False,
            legacy_file_id=legacy_id3,
        )
        self.assertEqual(ev3.get("legacy_file_id"), 3)
        self.assertEqual(len([e for e in self.daemon.umb.list_events(target="secretary")]), 3)

        # 4. When legacy events/NNNNNN.json files transition delivered -> acked, sync_from_legacy_events
        #    propagates acked status back to umb.db so umb.db never drifts stale as `new`.
        for idx in (1, 2, 3):
            p = self.home / "events" / f"{idx:06d}.json"
            rec = json.loads(p.read_text(encoding="utf-8"))
            rec["status"] = "acked"
            rec["delivered_at"] = "2026-12-24T12:05:00+08:00"
            rec["acked_at"] = "2026-12-24T12:05:30+08:00"
            rec["conv"] = self.conv_id
            p.write_text(json.dumps(rec, ensure_ascii=False), encoding="utf-8")

        snap3 = self.daemon.state_snapshot()
        synced = [e for e in snap3["recent_events"] if e.get("to") == "secretary"]
        self.assertEqual(len(synced), 3)
        self.assertTrue(all(e["status"] == "acked" for e in synced))
        self.assertTrue(all(e.get("acked_at") == "2026-12-24T12:05:30+08:00" for e in synced))

    def test_slash_commands_bypass_watch_queue_and_deliver_literally_to_tmux(self) -> None:
        cli_calls: list[tuple[Optional[str], tuple[str, ...], Optional[str]]] = []

        def _fake_tmux_cli(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cli_calls.append((sock, args, input_text))
            cmd = args[0] if args else ""
            if cmd == "display-message":
                out = f"agentsec\t%0\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "capture-pane":
                return subprocess.CompletedProcess(["tmux", *args], 0, "────────\n> \n────────\n", "")
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        # Active watch lock MUST NOT divert `/compact` into watch_queue
        watch_lock_path = self.home / "events-watch.lock"
        with open(watch_lock_path, "w", encoding="utf-8") as watch_fh:
            watch_fh.write(json.dumps({"pid": os.getpid(), "conv": self.conv_id}) + "\n")
            watch_fh.flush()
            fcntl.flock(watch_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
                    "core.daemon._tmux_cli_run", side_effect=_fake_tmux_cli
                ):
                    code, sent = _http_json(
                        f"{self.base}/api/sessions/secretary/send",
                        method="POST",
                        token=self.token,
                        body={"text": "/compact"},
                    )
            finally:
                fcntl.flock(watch_fh.fileno(), fcntl.LOCK_UN)

        self.assertEqual(code, 200)
        self.assertTrue(sent["ok"])
        self.assertEqual(sent["delivery"], "tmux_slash")
        self.assertEqual(sent["via"], "tmux_cli")
        self.assertEqual(sent["slash_command"], "/compact")

        # Must use `send-keys -l` + `Enter`, NEVER paste-buffer or watch_queue events file
        lit_calls = [c for c in cli_calls if c[1][:2] == ("send-keys", "-l")]
        enter_calls = [c for c in cli_calls if c[1][0] == "send-keys" and "Enter" in c[1]]
        paste_calls = [c for c in cli_calls if c[1][0] in ("load-buffer", "paste-buffer")]
        self.assertEqual(len(lit_calls), 1)
        self.assertIn("/compact", lit_calls[0][1])
        self.assertEqual(len(enter_calls), 1)
        self.assertEqual(len(paste_calls), 0)
        self.assertFalse((self.home / "events" / "000001.json").exists())

    def test_slash_command_blocks_on_draft_or_dialog_and_never_falls_back_to_watch_queue(self) -> None:
        def _fake_tmux_draft(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "display-message":
                out = f"agentsec\t%0\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "capture-pane":
                return subprocess.CompletedProcess(
                    ["tmux", *args],
                    0,
                    "────────────────────\n> unsent draft text\n────────────────────\n",
                    "",
                )
            raise AssertionError(f"must not send keys when draft present: {args}")

        watch_lock_path = self.home / "events-watch.lock"
        with open(watch_lock_path, "w", encoding="utf-8") as watch_fh:
            watch_fh.write(json.dumps({"pid": os.getpid(), "conv": self.conv_id}) + "\n")
            watch_fh.flush()
            fcntl.flock(watch_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
                    "core.daemon._tmux_cli_run", side_effect=_fake_tmux_draft
                ):
                    code, resp = _http_json(
                        f"{self.base}/api/sessions/secretary/send",
                        method="POST",
                        token=self.token,
                        body={"text": "/clear"},
                    )
            finally:
                fcntl.flock(watch_fh.fileno(), fcntl.LOCK_UN)

        self.assertEqual(code, 409)
        self.assertFalse(resp["ok"])
        self.assertEqual(resp["delivery"], "tmux_slash")
        self.assertEqual(resp["reason"], "user_draft_present")
        self.assertFalse((self.home / "events" / "000001.json").exists())

    def test_slash_model_reuses_control_and_file_paths_stay_normal_messages(self) -> None:
        with mock.patch("core.daemon.shutil.which", return_value=None):
            code, resp = _http_json(
                f"{self.base}/api/sessions/secretary/send",
                method="POST",
                token=self.token,
                body={"text": "/model gemini-4-carbon-high"},
            )
        self.assertEqual(code, 200)
        self.assertTrue(resp["ok"])
        self.assertEqual(resp["delivery"], "model_control")
        self.assertEqual(resp["raw_model"], "gemini-4-carbon-high")

        # File path starting with `/` must NOT be misclassified as a slash command
        with mock.patch("core.daemon.shutil.which", return_value=None):
            code2, resp2 = _http_json(
                f"{self.base}/api/sessions/secretary/send",
                method="POST",
                token=self.token,
                body={"text": "/home/dev/github/claudesec/core/daemon.py"},
            )
        self.assertEqual(code2, 200)
        self.assertTrue(resp2["ok"])
        self.assertNotEqual(resp2.get("delivery"), "tmux_slash")

    def test_session_commands_catalog_and_native_voice_start_stop_and_validation(self) -> None:
        # 1. GET /api/sessions/secretary/commands returns agy slash catalog & voice_supported=True
        code, cmds = _http_json(f"{self.base}/api/sessions/secretary/commands", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(cmds["engine"], "agy")
        self.assertTrue(cmds["voice_supported"])
        self.assertFalse(cmds["voice_active"])
        cmd_names = [c["command"] for c in cmds["commands"]]
        self.assertIn("/compact", cmd_names)
        self.assertIn("/voice", cmd_names)
        self.assertIn("/voice stop", cmd_names)

        # Remote `--host` worker reports voice_supported=False and omits voice commands
        code_r, cmds_r = _http_json(f"{self.base}/api/sessions/rv-al802/commands", token=self.token)
        self.assertEqual(code_r, 200)
        self.assertFalse(cmds_r["voice_supported"])
        self.assertNotIn("/voice", [c["command"] for c in cmds_r["commands"]])

        # 2. POST /api/sessions/secretary/voice starts (`/voice`) and stops (`/voice stop`) cleanly
        sent_literals: list[str] = []

        def _fake_tmux_voice(sock: Optional[str], *args: str, timeout: float = 5.0, input_text: Optional[str] = None):
            cmd = args[0] if args else ""
            if cmd == "display-message":
                out = f"agentsec\t%0\t@0\tsecretary\t{self.home}\tAGENTSEC_HOME={self.home} agentsec run\n"
                return subprocess.CompletedProcess(["tmux", *args], 0, out, "")
            if cmd == "capture-pane":
                return subprocess.CompletedProcess(["tmux", *args], 0, "────────\n> \n────────\n", "")
            if args[:2] == ("send-keys", "-l"):
                sent_literals.append(args[-1])
            return subprocess.CompletedProcess(["tmux", *args], 0, "", "")

        with mock.patch("core.daemon.shutil.which", return_value="/usr/bin/tmux"), mock.patch(
            "core.daemon._tmux_cli_run", side_effect=_fake_tmux_voice
        ):
            code_start, v_start = _http_json(
                f"{self.base}/api/sessions/secretary/voice",
                method="POST",
                token=self.token,
                body={"action": "start"},
            )
            code_stop, v_stop = _http_json(
                f"{self.base}/api/sessions/secretary/voice",
                method="POST",
                token=self.token,
                body={"action": "stop"},
            )

        self.assertEqual(code_start, 200)
        self.assertTrue(v_start["ok"])
        self.assertTrue(v_start["active"])
        self.assertEqual(v_start["command"], "/voice")
        self.assertEqual(v_start["delivery"], "tmux_slash")

        self.assertEqual(code_stop, 200)
        self.assertTrue(v_stop["ok"])
        self.assertFalse(v_stop["active"])
        self.assertEqual(v_stop["command"], "/voice stop")
        self.assertEqual(sent_literals, ["/voice", "/voice stop"])

        # 3. Remote `--host` session rejects native CLI `/voice` with HTTP 400
        code_err, err_body = _http_json(
            f"{self.base}/api/sessions/rv-al802/voice",
            method="POST",
            token=self.token,
            body={"action": "start"},
        )
        self.assertEqual(code_err, 400)
        self.assertIn("local", err_body.get("error", "").lower())

    def test_slash_command_security_blocks_control_chars_multiline_injection_and_remote_voice(self) -> None:
        from core.tmux_control import TmuxControlBridge

        # 1. TmuxControlBridge.send_literal rejects newlines and ASCII control chars
        bridge = TmuxControlBridge(session="test")
        for bad in ("/compact\n/clear", "/status\r", "/help\x03", "/plan \x1b[A"):
            with self.assertRaises(ValueError):
                bridge.send_literal("%0", bad)

        # 2. Control characters in slash commands via HTTP API return HTTP 400
        for bad_cmd in ("/compact \x03rm -rf /", "/status \x1b[2J", "/help\x00"):
            code_bad, resp_bad = _http_json(
                f"{self.base}/api/sessions/secretary/send",
                method="POST",
                token=self.token,
                body={"text": bad_cmd},
            )
            self.assertEqual(code_bad, 400)
            self.assertIn("control", resp_bad.get("error", "").lower())

        # 3. Multi-line `/compact\nrm -rf /` must NEVER route to unbracketed tmux_slash
        with mock.patch("core.daemon.shutil.which", return_value=None):
            code_ml, resp_ml = _http_json(
                f"{self.base}/api/sessions/secretary/send",
                method="POST",
                token=self.token,
                body={"text": "/compact\nrm -rf /"},
            )
        self.assertEqual(code_ml, 200)
        self.assertNotEqual(resp_ml.get("delivery"), "tmux_slash")

        # 4. `/voice` via `/send` is blocked on remote `--host` sessions regardless of transport
        code_rv, resp_rv = _http_json(
            f"{self.base}/api/sessions/rv-al802/send",
            method="POST",
            token=self.token,
            body={"text": "/voice"},
        )
        self.assertEqual(code_rv, 400)
        self.assertIn("local", resp_rv.get("error", "").lower())


if __name__ == "__main__":
    unittest.main()
