"""Integration tests for Unified Daemon v1 HTTP & WebSocket API (Battlefront D).

Covers all endpoints wired into `core/daemon.py`:
- Auth, loopback CORS OPTIONS preflight & non-loopback Origin rejection
- `GET /api/server/info` & `GET /api/state` (registry + QueueStore + notices + reminders + cost/agy quota)
- `POST /api/queue/<num>/decide` & `POST /api/notices/<num>/done` on real checkbox-free markdown
- `GET /api/sessions/<name>/turns` (`agy`, `claude`, `codex`, `reports/<name>.log`, Cursor capture fallback)
  with `TuiStateProjector` permission dialog projection & `POST /api/sessions/<name>/tui-action`
- `GET /api/sessions/<name>/inspector` (real git diff, reports, children, steps, leftovers)
  & `GET /api/files/content` whitelist + 403 secret/traversal blocking
- `POST /api/sessions/<name>/send` (attachments local/remote sync, tmux draft guard, UMB fallback)
- `POST /api/sessions/<name>/control` & `POST /api/sessions/spawn`
- `GET/PUT /api/reviews/drafts` persistence & `POST /api/reviews/submit` (`direct` + `via_secretary`)
- `POST /api/attachments` local upload & remote `sync_to_remote`
- `WS /ws/events?since_id=` monotonic seq resume & live file/transcript/dialog push
- `WS /ws/pty/<name>?cols=&rows=` on-demand `set_pane_output(pane, True/False)` gating with refcount
"""
from __future__ import annotations

import base64
import fcntl
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Optional

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.attachments import AttachmentService
from core.daemon import AgentSecDaemon, RegistryCorruptedError, launch_simulated_worker
from core.queue_store import QueueStore
from core.tmux_control import TmuxControlError
from core.transcript_streamer import TranscriptStreamer


# Valid minimal 1x1 PNG bytes
_MINIMAL_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


def _http_req(
    url: str,
    *,
    method: str = "GET",
    token: Optional[str] = None,
    body: Optional[dict[str, Any]] = None,
    extra_headers: Optional[dict[str, str]] = None,
    raw_body: Optional[bytes] = None,
) -> tuple[int, dict[str, str], Any]:
    headers: dict[str, str] = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = raw_body
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            parsed = json.loads(raw) if raw.strip() else {}
            return resp.status, resp_headers, parsed
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace")
            resp_headers = {k.lower(): v for k, v in exc.headers.items()}
            try:
                parsed = json.loads(raw) if raw.strip() else {}
            except ValueError:
                parsed = {"raw": raw}
            return exc.code, resp_headers, parsed
        finally:
            exc.close()


class _MiniWsClient:
    """Minimal RFC 6455 WebSocket client for testing Daemon WS endpoints."""

    def __init__(self, host: str, port: int, path: str, *, origin: Optional[str] = None):
        self.sock = socket.create_connection((host, port), timeout=5.0)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        origin_hdr = f"Origin: {origin}\r\n" if origin is not None else ""
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"{origin_hdr}"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = self.sock.recv(4096)
            if not chunk:
                break
            resp += chunk
        header_line = resp.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
        if "101" not in header_line:
            self.sock.close()
            raise RuntimeError(f"WS handshake failed: {header_line}")
        self._buf = bytearray(resp.split(b"\r\n\r\n", 1)[1])

    def _read_exact(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise EOFError("WS closed")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def send_frame(self, payload: bytes, *, opcode: int = 0x1, fin: bool = True) -> None:
        mask = os.urandom(4)
        first = (0x80 if fin else 0x00) | (opcode & 0x0F)
        header = bytearray([first])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def send_text(self, text: str) -> None:
        self.send_frame(text.encode("utf-8"), opcode=0x1, fin=True)

    def send_json(self, obj: Any) -> None:
        self.send_text(json.dumps(obj))

    def recv_json(self, timeout: float = 5.0) -> dict[str, Any]:
        self.sock.settimeout(timeout)
        while True:
            b1, b2 = self._read_exact(2)
            opcode = b1 & 0x0F
            length = b2 & 0x7F
            if length == 126:
                (length,) = struct.unpack("!H", self._read_exact(2))
            elif length == 127:
                (length,) = struct.unpack("!Q", self._read_exact(8))
            payload = self._read_exact(length)
            if opcode == 0x8:
                raise EOFError("WS close frame")
            if opcode in (0x9, 0xA):
                continue
            return json.loads(payload.decode("utf-8"))

    def close(self) -> None:
        try:
            self.send_frame(b"", opcode=0x8)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


class _FakeTmuxBridge:
    """In-memory test double implementing the `TmuxControlBridge` contract."""

    def __init__(self, version: tuple[int, ...] = (3, 5)):
        self.connected = True
        self._version = version
        self.panes: dict[str, str] = {}
        self.pane_window_map: dict[str, tuple[str, str]] = {}
        self.output_calls: list[tuple[str, bool]] = []
        self.resize_calls: list[tuple[str, int, int]] = []
        self.send_keys_calls: list[tuple[str, tuple[str, ...]]] = []
        self.inject_calls: list[tuple[str, str, bool]] = []
        self.pane_cursors: dict[str, dict[str, Any]] = {}
        self._output_listeners: list[Callable[[str, bytes], Any]] = []
        self._event_listeners: dict[str, list[Callable[[dict[str, Any]], Any]]] = {}
        self._lock = threading.Lock()
        self.output_disabled_event = threading.Event()

    def server_version(self, timeout: float = 5.0) -> tuple[int, ...]:
        return self._version

    def on_event(self, event_type: str, cb: Callable[[dict[str, Any]], Any]) -> Callable[[], None]:
        with self._lock:
            self._event_listeners.setdefault(event_type, []).append(cb)

        def _unsub() -> None:
            with self._lock:
                lst = self._event_listeners.get(event_type)
                if lst and cb in lst:
                    lst.remove(cb)

        return _unsub

    def on_output(self, cb: Callable[[str, bytes], Any]) -> Callable[[], None]:
        with self._lock:
            self._output_listeners.append(cb)

        def _unsub() -> None:
            with self._lock:
                if cb in self._output_listeners:
                    self._output_listeners.remove(cb)

        return _unsub

    def emit_output(self, pane_id: str, data: bytes) -> None:
        with self._lock:
            listeners = list(self._output_listeners)
        for cb in listeners:
            cb(pane_id, data)

    def send_command(self, cmd: str, timeout: float = 5.0) -> str:
        if cmd.startswith("list-panes"):
            for key, (pid, wid) in self.pane_window_map.items():
                if f'"{key}"' in cmd:
                    return f"{pid} {wid}"
            raise TmuxControlError(f"unknown pane target in {cmd}")
        return ""

    def set_pane_output(self, pane_id: str, enabled: bool, pause_after: int = 5, *, timeout: float = 5.0) -> bool:
        with self._lock:
            self.output_calls.append((pane_id, bool(enabled)))
            if not enabled:
                self.output_disabled_event.set()
        return True

    def set_window_size(self, window_id: str, cols: int, rows: int, *, timeout: float = 5.0) -> bool:
        with self._lock:
            self.resize_calls.append((window_id, int(cols), int(rows)))
        return True

    def capture_pane(
        self,
        target: str,
        join_wrapped: bool = True,
        keep_ansi: bool = True,
        start_line: Optional[int] = None,
        *,
        timeout: float = 5.0,
    ) -> str:
        return self.panes.get(target, "")

    def get_pane_cursor_state(self, target: str, *, timeout: float = 5.0) -> Optional[dict[str, Any]]:
        cur = self.pane_cursors.get(target)
        return dict(cur) if cur is not None else None

    def send_keys(self, target: str, *keys: str, timeout: float = 5.0) -> None:
        with self._lock:
            self.send_keys_calls.append((target, tuple(keys)))

    def inject_text(
        self,
        target: str,
        text: str,
        submit: bool = True,
        check_draft_fn: Optional[Callable[[str], Any]] = None,
        *,
        submit_delay: float = 0.05,
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        if check_draft_fn is not None:
            chk = check_draft_fn(target)
            if isinstance(chk, dict) and chk.get("has_user_draft"):
                return {
                    "ok": False,
                    "reason": "user_draft_present",
                    "draft": chk.get("user_draft_text", ""),
                }
        with self._lock:
            self.inject_calls.append((target, text, bool(submit)))
        return {"ok": True, "target": target, "submitted": bool(submit)}


class TestDaemonV1AuthAndCors(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-cors-")
        self.home = Path(self.tmp.name)
        self.daemon = AgentSecDaemon(self.home, host="127.0.0.1", port=0, enable_event_poller=False)
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_cors_options_preflight_loopback_allowed_and_evil_rejected(self) -> None:
        for ok_origin in (
            "http://127.0.0.1:5173",
            "http://localhost:5173",
            "http://[::1]:17830",
            f"http://127.0.0.1:{self.daemon.port}",
        ):
            code, hdrs, _ = _http_req(
                f"{self.base}/api/state",
                method="OPTIONS",
                extra_headers={
                    "Origin": ok_origin,
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "Authorization, Content-Type",
                },
            )
            self.assertEqual(code, 204, f"expected 204 for {ok_origin}")
            self.assertEqual(hdrs.get("access-control-allow-origin"), ok_origin)
            self.assertIn("Authorization", hdrs.get("access-control-allow-headers", ""))
            self.assertIn("Content-Type", hdrs.get("access-control-allow-headers", ""))
            self.assertIn("PUT", hdrs.get("access-control-allow-methods", ""))

        # Authenticated GET with loopback Origin includes CORS header
        code, hdrs, info = _http_req(
            f"{self.base}/api/server/info",
            token=self.token,
            extra_headers={"Origin": "http://localhost:5173"},
        )
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("access-control-allow-origin"), "http://localhost:5173")
        self.assertEqual(info["version"], "v1")
        self.assertEqual(
            info["capabilities"],
            [
                "tmux_cc",
                "transcript_stream",
                "batch_review",
                "attachments",
                "memory_v2",
                "user_insights",
                "sim_harness",
            ],
        )

        # Non-loopback and spoofed origins strictly rejected with 403
        for bad_origin in (
            "https://evil.example",
            "http://evil.example:5173",
            "http://127.0.0.1.evil.com:5173",
            "http://localhost.evil.com",
            "https://127.0.0.1:5173",
            "http://user@127.0.0.1:5173",
        ):
            code, hdrs, _ = _http_req(
                f"{self.base}/api/state",
                method="OPTIONS",
                extra_headers={"Origin": bad_origin},
            )
            self.assertEqual(code, 403, f"expected 403 OPTIONS for {bad_origin}")
            self.assertIsNone(hdrs.get("access-control-allow-origin"))

            code_g, _, _ = _http_req(
                f"{self.base}/api/server/info",
                token=self.token,
                extra_headers={"Origin": bad_origin},
            )
            self.assertEqual(code_g, 403, f"expected 403 GET for {bad_origin}")

    def test_put_auth_and_content_type_guards(self) -> None:
        # Missing Bearer token (even with query ?token=) -> 401
        code, _, _ = _http_req(
            f"{self.base}/api/reviews/drafts/w1?token={self.token}",
            method="PUT",
            body={"summary_note": "hi", "items": []},
        )
        self.assertEqual(code, 401)

        # Wrong Content-Type -> 415
        code, _, _ = _http_req(
            f"{self.base}/api/reviews/drafts/w1",
            method="PUT",
            token=self.token,
            raw_body=b"{}",
            extra_headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(code, 415)

    def test_invalid_content_length_returns_400_on_post_and_put(self) -> None:
        for method, path, bad_cl in (
            ("POST", "/api/reminders", "not-a-number"),
            ("POST", "/api/reminders", "-12"),
            ("PUT", "/api/reviews/drafts/w1", "abc"),
            ("PUT", "/api/reviews/drafts/w1", "-1"),
        ):
            with socket.create_connection(("127.0.0.1", self.daemon.port), timeout=5.0) as s:
                raw_req = (
                    f"{method} {path} HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{self.daemon.port}\r\n"
                    f"Authorization: Bearer {self.token}\r\n"
                    "Content-Type: application/json\r\n"
                    f"Content-Length: {bad_cl}\r\n"
                    "Connection: close\r\n\r\n"
                ).encode("ascii")
                s.sendall(raw_req)
                chunks: list[bytes] = []
                while True:
                    c = s.recv(4096)
                    if not c:
                        break
                    chunks.append(c)
                resp = b"".join(chunks).decode("utf-8", errors="replace")
            status_line = resp.split("\r\n", 1)[0]
            self.assertIn("400", status_line, f"expected 400 for {method} Content-Length={bad_cl}, got {status_line!r}")
            body_txt = resp.split("\r\n\r\n", 1)[1]
            parsed = json.loads(body_txt)
            self.assertIn("Content-Length", parsed.get("error", ""))


class TestDaemonV1QueueStateAndDecisions(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-queue-")
        self.home = Path(self.tmp.name)
        self.fake_tmux = _FakeTmuxBridge(version=(3, 6))

        # Seed config, registry (active + shelved + remote), real checkbox-free queue.md & notices.md,
        # reminders.json, budget.json, agy-quota.json
        (self.home / "config.json").write_text(
            json.dumps({
                "tmux_session": "agentsec-prod",
                "secretary_agent": "agy",
                "secretary_model": "Gemini 2.5 Pro",
            }),
            encoding="utf-8",
        )
        (self.home / "registry.json").write_text(
            json.dumps({
                "focus": "w-core",
                "workers": {
                    "w-core": {
                        "window": "@1",
                        "pane_id": "%11",
                        "dir": str(self.home / "work" / "repo-wt-core"),
                        "agent": "claude",
                        "model": "claude-sonnet-4-5",
                        "status": "WORKING",
                        "mode": "task",
                        "last_summary": "Wiring daemon v1",
                    },
                    "w-sub": {
                        "window": "@2",
                        "dir": str(self.home / "work" / "repo-wt-core"),
                        "agent": "codex",
                        "status": "WORKING",
                        "delegated_by": "w-core",
                        "host": "tokyo-gpu-01",
                    },
                    "w-shelved": {
                        "window": "@3",
                        "dir": str(self.home / "work" / "old"),
                        "agent": "claude",
                        "status": "SHELVED",
                        "shelved_note": "Waiting for review",
                    },
                },
            }),
            encoding="utf-8",
        )
        qs = QueueStore(self.home)
        qs.add_queue_item("选择缓存失效策略", worker="w-core", section="doing", priority="high")
        qs.add_queue_item("下周再定文档结构", worker="w-shelved", section="later", priority="low")
        qs.add_queue_item("支持深色主题快捷键", section="ideas")
        qs.add_notice("去 GitHub 复核 PR #40 https://github.com/wrfly/agentsec/pull/40", worker="w-core")

        (self.home / "reminders.json").write_text(
            json.dumps([{"id": "rem-9", "at": "18:30", "text": "Check nightly run"}]),
            encoding="utf-8",
        )
        (self.home / "budget.json").write_text(
            json.dumps({"usd": 50.0, "spent_usd": 12.34}),
            encoding="utf-8",
        )
        (self.home / "agy-quota.json").write_text(
            json.dumps({
                "fetched_at": time.time(),
                "buckets": [
                    {"group": "pro", "window": "5h", "remaining": 0.72, "reset_time": "2026-12-22T18:00:00Z"},
                    {"group": "pro", "window": "weekly", "remaining": 0.55, "reset_time": "2026-12-28T00:00:00Z"},
                ],
            }),
            encoding="utf-8",
        )

        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            tmux_bridge=self.fake_tmux,
            enable_event_poller=False,
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_server_info_and_unified_state_snapshot(self) -> None:
        code, _, sinfo = _http_req(f"{self.base}/api/server/info", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(sinfo["session_name"], "agentsec-prod")
        self.assertEqual(sinfo["tmux_version"], "3.6")
        self.assertEqual(
            sinfo["capabilities"],
            [
                "tmux_cc",
                "transcript_stream",
                "batch_review",
                "attachments",
                "memory_v2",
                "user_insights",
                "sim_harness",
            ],
        )

        code, _, state = _http_req(f"{self.base}/api/state", token=self.token)
        self.assertEqual(code, 200)

        # Sessions include secretary + active + delegated + shelved
        by_name = {s["name"]: s for s in state["sessions"]}
        self.assertIn("secretary", by_name)
        self.assertEqual(by_name["secretary"]["engine"], "agy")
        self.assertEqual(by_name["w-core"]["status"], "running")
        self.assertEqual(by_name["w-core"]["children"], ["w-sub"])
        self.assertEqual(by_name["w-core"]["worktree_name"], "wt-core")
        self.assertEqual(by_name["w-sub"]["host"], "tokyo-gpu-01")
        self.assertEqual(by_name["w-shelved"]["status"], "shelved")
        self.assertEqual(len(state["remote_hosts"]), 1)
        self.assertEqual(state["remote_hosts"][0]["host"], "tokyo-gpu-01")

        # Real checkbox-free queue.md & notices.md loaded via QueueStore (NOT empty!)
        self.assertEqual(len(state["queue"]["doing"]), 1)
        self.assertEqual(len(state["queue"]["later"]), 1)
        self.assertEqual(len(state["queue"]["ideas"]), 1)
        self.assertEqual(len(state["decisions"]), 1)
        self.assertEqual(state["decisions"][0]["number"], 1)
        self.assertEqual(state["decisions"][0]["worker"], "w-core")

        self.assertEqual(len(state["notices"]["open"]), 1)
        self.assertEqual(len(state["todos"]), 1)
        self.assertEqual(state["todos"][0]["number"], 4)
        self.assertIn("https://github.com/wrfly/agentsec/pull/40", state["todos"][0].get("url", ""))

        # Reminders + Cost & agy quota
        self.assertEqual(len(state["reminders"]), 1)
        self.assertEqual(state["reminders"][0]["when"], "18:30")
        self.assertAlmostEqual(state["cost"]["today_usd"], 12.34, places=2)
        self.assertAlmostEqual(state["cost"]["daily_budget_usd"], 50.0, places=2)
        self.assertAlmostEqual(state["cost"]["agy_5h_used_pct"], 28.0, places=1)
        self.assertAlmostEqual(state["cost"]["agy_7d_used_pct"], 45.0, places=1)

    def test_queue_decide_forwards_to_worker_and_broadcasts_ws_events(self) -> None:
        ws = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/events?token={self.token}")
        try:
            hello = ws.recv_json(timeout=3.0)
            self.assertEqual(hello["type"], "hello")

            code, _, res = _http_req(
                f"{self.base}/api/queue/1/decide",
                method="POST",
                token=self.token,
                body={"answer": "采用 TTL + LRU 双策略"},
            )
            self.assertEqual(code, 200)
            self.assertTrue(res["ok"])
            self.assertEqual(res["decision"]["worker"], "w-core")

            # Verify tmux injection delivered `用户决策：...` to w-core's pane `%11`
            self.assertTrue(
                any(tgt == "%11" and "用户决策：采用 TTL + LRU 双策略" in txt for tgt, txt, _ in self.fake_tmux.inject_calls),
                f"expected tmux inject to %11, got {self.fake_tmux.inject_calls}",
            )

            # Verify queue.md updated via QueueStore (moved to 已处理)
            loaded = QueueStore(self.home).load_queue()
            self.assertEqual(loaded["doing"], [])
            self.assertEqual(len(loaded["done"]), 1)
            self.assertIn("采用 TTL + LRU 双策略", loaded["done"][0]["text"])

            # Verify WS broadcast received queue.updated & state.updated with increasing seq
            seen_types: list[str] = []
            seqs: list[int] = []
            for _ in range(10):
                ev = ws.recv_json(timeout=2.0)
                seen_types.append(ev["type"])
                if "seq" in ev:
                    seqs.append(ev["seq"])
                if "queue.updated" in seen_types and "state.updated" in seen_types:
                    break
            self.assertIn("queue.updated", seen_types)
            self.assertIn("state.updated", seen_types)
            self.assertEqual(seqs, sorted(seqs))

            # Complete notice #4 via POST /api/notices/4/done
            code, _, nres = _http_req(
                f"{self.base}/api/notices/4/done",
                method="POST",
                token=self.token,
                body={},
            )
            self.assertEqual(code, 200)
            self.assertTrue(nres["ok"])
            nloaded = QueueStore(self.home).load_notices()
            self.assertEqual(nloaded["open"], [])
            self.assertEqual(len(nloaded["done"]), 1)
        finally:
            ws.close()


class TestDaemonV1TurnsTuiActionAndInspector(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-turns-")
        self.home = Path(self.tmp.name)
        self.agy_dir = self.home / "mock_agy"
        self.claude_dir = self.home / "mock_claude"
        self.codex_dir = self.home / "mock_codex"
        self.repo_dir = self.home / "repo-w1"
        self.repo_dir.mkdir(parents=True, exist_ok=True)
        (self.home / "reports").mkdir(parents=True, exist_ok=True)
        (self.home / "work").mkdir(parents=True, exist_ok=True)

        # Initialize a real git repo with an uncommitted change for SessionInspector
        subprocess.run(["git", "-C", str(self.repo_dir), "init", "-q"], check=True)
        subprocess.run(["git", "-C", str(self.repo_dir), "config", "user.email", "test@example.com"], check=True)
        subprocess.run(["git", "-C", str(self.repo_dir), "config", "user.name", "Test"], check=True)
        (self.repo_dir / "app.py").write_text("print('v1')\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.repo_dir), "add", "app.py"], check=True)
        subprocess.run(["git", "-C", str(self.repo_dir), "commit", "-q", "-m", "init"], check=True)
        (self.repo_dir / "app.py").write_text("print('v2')\n# updated\n", encoding="utf-8")
        # Seed owned reports, unrelated global/other-worker reports, and secrets for ownership & security checks
        (self.home / "reports" / "w-claude-report-1001.md").write_text(
            "# Claude Worker Report\n\nOwned by w-claude.\n",
            encoding="utf-8",
        )
        (self.home / "reports" / "w-claude-sub-report-1002.md").write_text(
            "# Prefix Collision Report\n\nOwned by w-claude-sub, not w-claude.\n",
            encoding="utf-8",
        )
        (self.home / "reports" / "other-worker-report-1003.md").write_text(
            "# Other Worker Report\n\nMust never leak into w-claude or secretary.\n",
            encoding="utf-8",
        )
        (self.home / "reports" / "user-communication-and-attention.md").write_text(
            "# User Insights\n\nGlobal insights file.\n",
            encoding="utf-8",
        )
        (self.home / "reports" / "arch.md").write_text("# Architecture Notes\n\nDetails here.\n", encoding="utf-8")
        (self.home / "work" / "other-worker").mkdir(parents=True, exist_ok=True)
        (self.home / "work" / "other-worker" / "scratch.md").write_text(
            "# Other Workdir Report\n\nNot for w-claude.\n",
            encoding="utf-8",
        )
        (self.repo_dir / "worker-notes.md").write_text(
            "# Repo Local Notes\n\nInside w-claude workdir.\n",
            encoding="utf-8",
        )
        (self.home / "queue.md").write_text("## 待决定\n", encoding="utf-8")
        (self.repo_dir / ".env").write_text("API_KEY=super-secret\n", encoding="utf-8")
        (self.repo_dir / "secrets").mkdir(exist_ok=True)
        (self.repo_dir / "secrets" / "cred.txt").write_text("top-secret\n", encoding="utf-8")

        # 1. Seed Claude JSONL transcript
        cproj = self.claude_dir / "projects" / "test-proj"
        cproj.mkdir(parents=True, exist_ok=True)
        (cproj / "sess-claude-1.jsonl").write_text(
            "\n".join([
                json.dumps({
                    "type": "user", "uuid": "cu-1", "timestamp": "2026-12-22T10:00:00Z",
                    "message": {"content": "Fix the login bug"},
                }),
                json.dumps({
                    "type": "assistant", "uuid": "ca-1", "timestamp": "2026-12-22T10:00:05Z",
                    "message": {
                        "id": "msg-1",
                        "model": "claude-sonnet-4-5",
                        "content": [
                            {"type": "text", "text": "## Root Cause\n\nFound a null check bug."},
                            {"type": "tool_use", "id": "tu-1", "name": "Bash", "input": {"command": "pytest -q"}},
                        ],
                    },
                }),
                json.dumps({
                    "type": "user", "uuid": "cu-2", "timestamp": "2026-12-22T10:00:06Z",
                    "message": {
                        "content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": "3 passed"}],
                    },
                }),
            ]) + "\n",
            encoding="utf-8",
        )

        # 2. Seed Agy JSONL transcript with update_steps
        agy_logs = self.agy_dir / "brain" / "conv-agy-1" / ".system_generated" / "logs"
        agy_logs.mkdir(parents=True, exist_ok=True)
        (agy_logs / "transcript.jsonl").write_text(
            "\n".join([
                json.dumps({
                    "step_index": 0, "type": "USER_INPUT", "created_at": "2026-12-22T11:00:00Z",
                    "content": "<USER_REQUEST>Build v1 API</USER_REQUEST>",
                }),
                json.dumps({
                    "step_index": 1, "type": "PLANNER_RESPONSE", "created_at": "2026-12-22T11:00:02Z",
                    "model": "gemini-2.5-pro",
                    "content": "Starting implementation.",
                    "tool_calls": [{
                        "id": "tc-1",
                        "name": "update_steps",
                        "args": {"steps": [{"title": "Wire routes", "status": "in_progress"}]},
                    }],
                }),
            ]) + "\n",
            encoding="utf-8",
        )

        # 3. Seed Codex JSONL transcript + agentsec reports/<name>.log
        codex_sess = self.codex_dir / "sessions" / "2026" / "12" / "22"
        codex_sess.mkdir(parents=True, exist_ok=True)
        (codex_sess / "rollout-2026-12-22-codex-1.jsonl").write_text(
            "\n".join([
                json.dumps({
                    "type": "response_item", "timestamp": "2026-12-22T12:00:00Z",
                    "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Audit diff"}]},
                }),
                json.dumps({
                    "type": "response_item", "timestamp": "2026-12-22T12:00:03Z",
                    "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Diff looks clean."}]},
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        (self.home / "reports" / "w-report.log").write_text(
            "=== 2026-12-22T12:10:00Z task\nRun full regression suite\n"
            "=== 2026-12-22T12:11:00Z w-report→secretary\nTYPE: DONE\nDID: All tests green\n",
            encoding="utf-8",
        )

        # 4. Registry with Claude, Agy, Codex, Report-only, Cursor, and delegated child
        (self.home / "registry.json").write_text(
            json.dumps({
                "workers": {
                    "w-claude": {
                        "pane_id": "%21",
                        "window": "@21",
                        "dir": str(self.repo_dir),
                        "agent": "claude",
                        "session": "sess-claude-1",
                        "status": "WORKING",
                    },
                    "w-child": {
                        "dir": str(self.repo_dir),
                        "agent": "codex",
                        "delegated_by": "w-claude",
                        "status": "WORKING",
                        "last_summary": "Running sub-tests",
                    },
                    "w-agy": {
                        "pane_id": "%22",
                        "dir": str(self.repo_dir),
                        "agent": "agy",
                        "session": "conv-agy-1",
                        "status": "WORKING",
                    },
                    "w-codex": {
                        "dir": str(self.repo_dir),
                        "agent": "codex",
                        "session": "codex-1",
                        "status": "WORKING",
                    },
                    "w-report": {
                        "dir": str(self.repo_dir),
                        "agent": "claude",
                        "status": "DONE",
                    },
                    "w-cursor": {
                        "pane_id": "%23",
                        "dir": str(self.repo_dir),
                        "agent": "cursor",
                        "status": "WORKING",
                    },
                },
            }),
            encoding="utf-8",
        )

        self.fake_tmux = _FakeTmuxBridge()
        # Permission dialog on w-claude pane
        self.fake_tmux.panes["%21"] = (
            "Bash command\n"
            "  pytest tests/test_daemon_v1.py\n"
            "Do you want to proceed?\n"
            "❯ 1. Yes\n"
            "  2. Yes, and don't ask again\n"
            "  3. No\n"
            "Enter to confirm · Esc to cancel\n"
        )
        # Cursor pane output (no JSONL -> extract_clean_body_blocks fallback)
        self.fake_tmux.panes["%23"] = (
            "Cursor Agent v1.0\n"
            "→ Inspect core/daemon.py\n"
            "  Read core/daemon.py\n"
            "● Checked all routes and found no issues.\n"
            "→ Add a follow-up\n"
        )

        self.streamer = TranscriptStreamer(
            state_dir=self.home,
            agy_dir=self.agy_dir,
            claude_dir=self.claude_dir,
            codex_dir=self.codex_dir,
        )
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=self.streamer,
            tmux_bridge=self.fake_tmux,
            enable_event_poller=False,
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_turns_claude_with_permission_dialog_and_tui_action(self) -> None:
        code, _, data = _http_req(f"{self.base}/api/sessions/w-claude/turns", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(data["session"], "w-claude")
        self.assertEqual(data["engine"], "claude")
        self.assertEqual(len(data["turns"]), 2)
        asst = data["turns"][1]
        tool_blks = [b for b in asst["blocks"] if b["type"] == "tool_group"]
        self.assertEqual(len(tool_blks), 1)
        tc = tool_blks[0]["tool_calls"][0]
        self.assertEqual(tc["name"], "Bash")
        self.assertEqual(tc["status"], "done")
        self.assertIn("pytest", tc["summary"])

        # Permission dialog projected & keys normalized to list[str]
        tui = data["tui_state"]
        self.assertEqual(tui["status"], "waiting_permission")
        dlg = tui["prompt_dialog"]
        self.assertIsNotNone(dlg)
        self.assertEqual(dlg["kind"], "permission")
        self.assertEqual(dlg["options"][0]["keys"], ["1"])
        self.assertEqual(dlg["options"][1]["keys"], ["2"])

        # Pagination via `after`
        first_id = data["turns"][0]["turn_id"]
        code, _, after_data = _http_req(
            f"{self.base}/api/sessions/w-claude/turns?after={urllib.parse.quote(first_id)}&limit=10",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertEqual(len(after_data["turns"]), 1)
        self.assertEqual(after_data["turns"][0]["role"], "assistant")

        # Send TUI action "1" via POST /api/sessions/w-claude/tui-action
        code, _, act = _http_req(
            f"{self.base}/api/sessions/w-claude/tui-action",
            method="POST",
            token=self.token,
            body={"keys": ["1"]},
        )
        self.assertEqual(code, 200)
        self.assertTrue(act["ok"])
        self.assertEqual(act["via"], "tmux_cc")
        self.assertIn(("%21", ("1",)), self.fake_tmux.send_keys_calls)

    def test_turns_agy_and_cursor_capture_fallback(self) -> None:
        # Agy JSONL with live_steps
        code, _, agy_data = _http_req(f"{self.base}/api/sessions/w-agy/turns", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(len(agy_data["turns"]), 2)
        self.assertEqual(agy_data["live_steps"], [{"status": "in_progress", "title": "Wire routes"}])

        # Codex JSONL
        code, _, codex_data = _http_req(f"{self.base}/api/sessions/w-codex/turns", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(len(codex_data["turns"]), 2)
        self.assertIn("Diff looks clean.", codex_data["turns"][1]["blocks"][0]["raw_markdown"])

        # agentsec reports/<name>.log fallback
        code, _, rep_data = _http_req(f"{self.base}/api/sessions/w-report/turns", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(len(rep_data["turns"]), 2)
        self.assertEqual(rep_data["turns"][1]["blocks"][0]["type"], "report")
        self.assertEqual(rep_data["turns"][1]["blocks"][0]["report_type"], "DONE")

        # Cursor pane capture fallback via extract_clean_body_blocks
        code, _, cur_data = _http_req(f"{self.base}/api/sessions/w-cursor/turns", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(cur_data["engine"], "cursor")
        self.assertGreaterEqual(len(cur_data["turns"]), 2)
        all_text = "\n".join(b["raw_markdown"] for t in cur_data["turns"] for b in t["blocks"])
        self.assertIn("Checked all routes", all_text)

    def test_inspector_and_files_content_security_guards(self) -> None:
        code, _, insp = _http_req(f"{self.base}/api/sessions/w-claude/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(insp["session"], "w-claude")
        self.assertEqual(insp["worker_meta"]["engine"], "claude")
        self.assertEqual(len(insp["children"]), 1)
        self.assertEqual(insp["children"][0]["name"], "w-child")
        self.assertTrue(insp["git_diff"]["is_git_repo"])
        self.assertEqual(len(insp["git_diff"]["files"]), 1)
        self.assertEqual(insp["git_diff"]["files"][0]["path"], "app.py")

        # Worker inspector returns ONLY reports owned by w-claude (its own report file + own workdir .md),
        # strictly excluding unowned global reports, prefix-colliding workers, and other workers' reports.
        w_report_titles = {r["title"] for r in insp["reports"]}
        self.assertEqual(w_report_titles, {"Claude Worker Report", "Repo Local Notes"})

        # Secretary has written NO reports of its own -> MUST return empty [] (never dumps historical worker reports or queue.md!)
        code, _, sec_insp = _http_req(f"{self.base}/api/sessions/secretary/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(sec_insp["reports"], [])

        # If secretary explicitly writes its own report under reports/secretary-report-*.md, ONLY that report appears
        sec_rep = self.home / "reports" / "secretary-report-2001.md"
        sec_rep.write_text("# Secretary Daily Brief\n\nWritten by secretary.\n", encoding="utf-8")
        try:
            code, _, sec_insp2 = _http_req(f"{self.base}/api/sessions/secretary/inspector", token=self.token)
            self.assertEqual(code, 200)
            self.assertEqual([r["title"] for r in sec_insp2["reports"]], ["Secretary Daily Brief"])
        finally:
            sec_rep.unlink(missing_ok=True)

        # Verify _flat_report_belongs_to_session edge cases: worker names containing -report / -report-,
        # special chars (._-), case sensitivity, uppercase .MD, empty suffixes, and prefix collisions.
        belongs = AgentSecDaemon._flat_report_belongs_to_session
        self.assertTrue(belongs("fix-report-bug.md", "fix-report-bug"))
        self.assertTrue(belongs("fix-report-bug-report.md", "fix-report-bug"))
        self.assertTrue(belongs("fix-report-bug-report-1001.md", "fix-report-bug"))
        self.assertFalse(belongs("fix-report-bug-report-1001.md", "fix"))
        self.assertTrue(belongs("my-report.md", "my-report"))
        self.assertTrue(belongs("my-report-report.md", "my-report"))
        self.assertTrue(belongs("my-report-report-2002.md", "my-report"))
        self.assertFalse(belongs("my-report-report-2002.md", "my"))
        self.assertTrue(belongs("v1.2_worker-a-report-9.MD", "v1.2_worker-a"))
        self.assertFalse(belongs("V1.2_worker-a-report-9.md", "v1.2_worker-a"))
        self.assertFalse(belongs("w-claude-report-.md", "w-claude"))
        self.assertFalse(belongs("w-claude-sub-report-1.md", "w-claude"))

        # Worker sees its own per-session reports/<name>/ and work/<name>/ subdirs, while symlinks
        # targeting other workers' directories/files or outside allowed roots are strictly blocked.
        w_rep_dir = self.home / "reports" / "w-claude"
        w_work_dir = self.home / "work" / "w-claude"
        w_rep_dir.mkdir(parents=True, exist_ok=True)
        w_work_dir.mkdir(parents=True, exist_ok=True)
        (w_rep_dir / "nested.md").write_text("# Nested Report\n", encoding="utf-8")
        (w_work_dir / "workplan.md").write_text("# Workplan\n", encoding="utf-8")
        flat_symlink = self.home / "reports" / "w-claude-report-symlink.md"
        nested_symlink = w_rep_dir / "escaped.md"
        sec_dir_symlink = self.home / "reports" / "secretary"
        try:
            flat_symlink.symlink_to(self.home / "reports" / "other-worker-report-1003.md")
            nested_symlink.symlink_to(self.home / "work" / "other-worker" / "scratch.md")
            sec_dir_symlink.symlink_to(self.home / "work" / "other-worker")

            code, _, w_insp_scoped = _http_req(f"{self.base}/api/sessions/w-claude/inspector", token=self.token)
            self.assertEqual(code, 200)
            self.assertEqual(
                {r["title"] for r in w_insp_scoped["reports"]},
                {"Claude Worker Report", "Repo Local Notes", "Nested Report", "Workplan"},
            )

            # Secretary reports/secretary symlink pointing to other-worker MUST be ignored
            code, _, sec_insp_sym = _http_req(f"{self.base}/api/sessions/secretary/inspector", token=self.token)
            self.assertEqual(code, 200)
            self.assertEqual(sec_insp_sym["reports"], [])

            # max_files cap on _collect_session_report_files returns bounded newest entries
            capped = self.daemon._collect_session_report_files(
                "w-claude",
                workdir=str(self.repo_dir),
                is_secretary=False,
                allowed_roots=self.daemon._allowed_file_roots(),
                max_files=2,
            )
            self.assertEqual(len(capped), 2)
        finally:
            flat_symlink.unlink(missing_ok=True)
            nested_symlink.unlink(missing_ok=True)
            sec_dir_symlink.unlink(missing_ok=True)
            shutil.rmtree(w_rep_dir, ignore_errors=True)
            shutil.rmtree(w_work_dir, ignore_errors=True)

        # Allowed read under <home>/reports (direct file endpoint stays allowlisted)
        rep_path = str(self.home / "reports" / "arch.md")
        code, _, fdata = _http_req(
            f"{self.base}/api/files/content?path={urllib.parse.quote(rep_path)}",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertIn("Architecture Notes", fdata["content"])

        # Allowed read inside registered worker directory
        app_path = str(self.repo_dir / "app.py")
        code, _, fdata2 = _http_req(
            f"{self.base}/api/files/content?path={urllib.parse.quote(app_path)}",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertIn("print('v2')", fdata2["content"])

        # Missing file inside allowed root -> 404
        missing_path = str(self.home / "reports" / "nonexistent.md")
        code, _, _ = _http_req(
            f"{self.base}/api/files/content?path={urllib.parse.quote(missing_path)}",
            token=self.token,
        )
        self.assertEqual(code, 404)

        # Sensitive credentials & out-of-root paths -> strictly 403
        symlink_escape = self.home / "reports" / "escape.txt"
        symlink_escape.symlink_to("/etc/passwd")
        for forbidden in (
            "/etc/passwd",
            str(self.home / "daemon.token"),
            str(self.home / "reports" / ".." / "daemon.token"),
            str(self.repo_dir / ".env"),
            str(self.repo_dir / "secrets" / "cred.txt"),
            str(symlink_escape),
        ):
            code, _, _ = _http_req(
                f"{self.base}/api/files/content?path={urllib.parse.quote(forbidden)}",
                token=self.token,
            )
            self.assertEqual(code, 403, f"expected 403 for forbidden path {forbidden}")


class TestDaemonV1SendControlSpawnReviewsAndAttachments(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-reviews-")
        self.home = Path(self.tmp.name)
        self.fake_tmux = _FakeTmuxBridge()

        # Fake CLI binary that records argv & stdin for control/spawn verification
        self.cli_log = self.home / "cli_calls.jsonl"
        self.fake_cli = self.home / "fake_agentsec.py"
        self.fake_cli.write_text(
            "import json, sys\n"
            f"log = {str(self.cli_log)!r}\n"
            "data = sys.stdin.read()\n"
            "with open(log, 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'argv': sys.argv[1:], 'stdin': data}) + '\\n')\n"
            "print('CLI_OK')\n",
            encoding="utf-8",
        )

        (self.home / "registry.json").write_text(
            json.dumps({
                "workers": {
                    "w-local": {"pane_id": "%31", "dir": str(self.home), "agent": "claude", "status": "WORKING"},
                    "w-remote": {
                        "pane_id": "%32",
                        "dir": "/srv/work/proj",
                        "agent": "claude",
                        "host": "gpu-box",
                        "status": "WORKING",
                    },
                }
            }),
            encoding="utf-8",
        )

        # Patch AttachmentService.sync_to_remote via mock subprocess runner on our instance
        self.sync_calls: list[tuple[str, str]] = []
        self.att_service = AttachmentService(self.home)
        orig_sync = self.att_service.sync_to_remote

        def _mock_sync(attachment_id: str, ssh_host: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
            self.sync_calls.append((attachment_id, ssh_host))

            def _fake_runner(argv: list[str], **rkw: Any):
                class _Res:
                    returncode = 0
                    stdout = "/remote/home/.agentsec/attachments/2026-12\n"
                    stderr = ""
                return _Res()

            return orig_sync(attachment_id, ssh_host, runner=_fake_runner)

        self.att_service.sync_to_remote = _mock_sync  # type: ignore[method-assign]

        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            attachment_service=self.att_service,
            tmux_bridge=self.fake_tmux,
            agentsec_bin=self.fake_cli,
            enable_event_poller=False,
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_attachments_upload_and_send_with_draft_guard(self) -> None:
        b64_png = base64.b64encode(_MINIMAL_PNG).decode("ascii")

        # 1. Local upload
        code, _, att_local = _http_req(
            f"{self.base}/api/attachments",
            method="POST",
            token=self.token,
            body={"filename": "shot.png", "mime_type": "image/png", "data_base64": b64_png},
        )
        self.assertEqual(code, 201)
        self.assertTrue(att_local["id"].startswith("att-"))
        self.assertEqual(att_local["mime_type"], "image/png")
        self.assertTrue(Path(att_local["path"]).is_file())

        # 2. Upload with target_host -> auto sync_to_remote
        code, _, att_remote = _http_req(
            f"{self.base}/api/attachments",
            method="POST",
            token=self.token,
            body={
                "filename": "remote.png",
                "mime_type": "image/png",
                "data_base64": b64_png,
                "target_host": "gpu-box",
            },
        )
        self.assertEqual(code, 201)
        self.assertIn("/remote/home/.agentsec/attachments/2026-12/", att_remote["remote_path"])
        self.assertEqual(len(self.sync_calls), 1)

        # 3. Executable ELF payload rejected with 400
        code, _, _ = _http_req(
            f"{self.base}/api/attachments",
            method="POST",
            token=self.token,
            body={
                "filename": "evil.png",
                "mime_type": "image/png",
                "data_base64": base64.b64encode(b"\x7fELF\x02\x01\x01\x00").decode("ascii"),
            },
        )
        self.assertEqual(code, 400)

        # 4. Draft protection on POST /api/sessions/w-local/send
        self.fake_tmux.panes["%31"] = "────────\n❯ user is still typing\n────────\n"
        code, _, conflict = _http_req(
            f"{self.base}/api/sessions/w-local/send",
            method="POST",
            token=self.token,
            body={"text": "Please run tests", "attachment_ids": [att_local["id"]]},
        )
        self.assertEqual(code, 409)
        self.assertEqual(conflict["reason"], "user_draft_present")

        # Clear draft (dimmed placeholder only) -> send succeeds with local path attached
        self.fake_tmux.panes["%31"] = "────────\n❯ \x1b[2mTry asking something\x1b[0m\n────────\n"
        code, _, sent = _http_req(
            f"{self.base}/api/sessions/w-local/send",
            method="POST",
            token=self.token,
            body={"text": "Please inspect screenshot", "attachment_ids": [att_local["id"]]},
        )
        self.assertEqual(code, 200)
        self.assertTrue(sent["ok"])
        self.assertEqual(sent["via"], "tmux_cc")
        self.assertTrue(
            any(tgt == "%31" and att_local["path"] in txt for tgt, txt, _ in self.fake_tmux.inject_calls)
        )

        # Send to remote worker maps attachment to synced remote_path
        self.fake_tmux.panes["%32"] = "────────\n❯ \n────────\n"
        code, _, rsent = _http_req(
            f"{self.base}/api/sessions/w-remote/send",
            method="POST",
            token=self.token,
            body={"text": "Check remote image", "attachment_ids": [att_remote["id"]]},
        )
        self.assertEqual(code, 200)
        self.assertTrue(
            any(tgt == "%32" and att_remote["remote_path"] in txt for tgt, txt, _ in self.fake_tmux.inject_calls)
        )

    def test_review_drafts_persistence_and_dual_route_submit(self) -> None:
        ws = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/events?token={self.token}")
        try:
            self.assertEqual(ws.recv_json(timeout=3.0)["type"], "hello")

            items = [
                {
                    "id": "ri-1",
                    "anchor": {
                        "source_type": "report_file",
                        "file_path": "/tmp/arch.md",
                        "line_start": 10,
                        "line_end": 12,
                        "quote": {"exact": "Use polling", "prefix": "", "suffix": ""},
                    },
                    "comment": "Switch to event-driven push",
                },
                {
                    "id": "ri-2",
                    "anchor": {
                        "source_type": "turn",
                        "turn_id": "t-2",
                        "block_index": 0,
                        "quote": {"exact": "timeout=30", "prefix": "", "suffix": ""},
                    },
                    "comment": "Make timeout configurable",
                },
            ]

            # Save draft via PUT /api/reviews/drafts/w-local
            code, _, saved = _http_req(
                f"{self.base}/api/reviews/drafts/w-local",
                method="PUT",
                token=self.token,
                body={"route_mode": "direct", "summary_note": "Two quick fixes", "items": items},
            )
            self.assertEqual(code, 200)
            self.assertTrue(saved["ok"])
            self.assertEqual(len(saved["draft"]["items"]), 2)

            # Read back via GET /api/reviews/drafts?target=w-local
            code, _, loaded = _http_req(
                f"{self.base}/api/reviews/drafts?target=w-local",
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertEqual(loaded["draft"]["summary_note"], "Two quick fixes")
            self.assertEqual(len(loaded["draft"]["items"]), 2)

            # 1. Submit direct -> delivered to w-local (%31), clears draft, broadcasts review.submitted
            self.fake_tmux.panes["%31"] = "────────\n❯ \n────────\n"
            code, _, sub1 = _http_req(
                f"{self.base}/api/reviews/submit",
                method="POST",
                token=self.token,
                body={
                    "target_session": "w-local",
                    "route_mode": "direct",
                    "summary_note": "Two quick fixes",
                    "items": items,
                },
            )
            self.assertEqual(code, 200)
            self.assertTrue(sub1["ok"])
            self.assertEqual(sub1["routed_to"], "w-local")
            self.assertTrue(sub1["draft_cleared"])
            self.assertTrue(Path(sub1["archive_json_path"]).is_file())
            self.assertTrue(
                any(tgt == "%31" and "Switch to event-driven push" in txt for tgt, txt, _ in self.fake_tmux.inject_calls)
            )

            ev1 = ws.recv_json(timeout=3.0)
            self.assertEqual(ev1["type"], "review.submitted")
            self.assertEqual(ev1["payload"]["routed_to"], "w-local")
            self.assertEqual(ev1["payload"]["count"], 2)

            # Draft is now empty
            code, _, after_clear = _http_req(
                f"{self.base}/api/reviews/drafts?target=w-local",
                token=self.token,
            )
            self.assertEqual(code, 200)
            self.assertEqual(after_clear["draft"]["items"], [])

            # 2. Submit via_secretary -> routed to secretary (via UMB since secretary has no pane)
            code, _, sub2 = _http_req(
                f"{self.base}/api/reviews/submit",
                method="POST",
                token=self.token,
                body={
                    "target_session": "w-local",
                    "origin_session": "w-local",
                    "route_mode": "via_secretary",
                    "summary_note": "Please coordinate a follow-up worker",
                    "items": [items[0]],
                },
            )
            self.assertEqual(code, 200)
            self.assertTrue(sub2["ok"])
            self.assertEqual(sub2["routed_to"], "secretary")
            sec_events = self.daemon.umb.list_events(target="secretary")
            self.assertTrue(any("转交秘书统筹" in e["text"] and "/tmp/arch.md" in e["text"] for e in sec_events))
        finally:
            ws.close()

    def test_control_and_spawn_routes(self) -> None:
        # Invalid action -> 400
        code, _, _ = _http_req(
            f"{self.base}/api/sessions/w-local/control",
            method="POST",
            token=self.token,
            body={"action": "rm_rf"},
        )
        self.assertEqual(code, 400)

        # Wake branch rejects leading '-' option injection in model / dir -> 400
        for bad_wake in (
            {"action": "wake", "model": "--force"},
            {"action": "wake", "dir": "-bad"},
        ):
            code, _, _ = _http_req(
                f"{self.base}/api/sessions/w-local/control",
                method="POST",
                token=self.token,
                body=bad_wake,
            )
            self.assertEqual(code, 400, f"expected 400 for {bad_wake}")

        # Interrupt goes through tmux_bridge.send_keys
        code, _, res = _http_req(
            f"{self.base}/api/sessions/w-local/control",
            method="POST",
            token=self.token,
            body={"action": "interrupt"},
        )
        self.assertEqual(code, 200)
        self.assertIn(("%31", ("Escape",)), self.fake_tmux.send_keys_calls)

        # CLI-backed actions: discuss_on, discuss_off, model, shelve, wake, close
        for body, expected_args in (
            ({"action": "discuss_on"}, ["discuss", "w-local", "on"]),
            ({"action": "discuss_off"}, ["discuss", "w-local", "off"]),
            ({"action": "model", "model": "opus"}, ["model", "w-local", "opus"]),
            ({"action": "shelve", "note": "paused"}, ["shelve", "w-local", "--note", "paused"]),
            ({"action": "wake"}, ["wake", "w-local"]),
            ({"action": "close"}, ["close", "w-local"]),
        ):
            code, _, res = _http_req(
                f"{self.base}/api/sessions/w-local/control",
                method="POST",
                token=self.token,
                body=body,
            )
            self.assertEqual(code, 200, f"failed for {body}: {res}")
            self.assertTrue(res["ok"])

        # Rejects empty / option-injection / shell-injection model names -> 400
        for bad_model in ("", "--force", "-m", "opus;rm -rf /", "opus\nwhoami", "$(id)"):
            code, _, _ = _http_req(
                f"{self.base}/api/sessions/secretary/control",
                method="POST",
                token=self.token,
                body={"action": "model", "model": bad_model},
            )
            self.assertEqual(code, 400, f"expected 400 for model={bad_model!r}")

        # Secretary model switch works safely for agy secretary (writes agy_secretary_model & updates state)
        cfg_path = self.home / "config.json"
        orig_cfg = cfg_path.read_text(encoding="utf-8") if cfg_path.exists() else None
        try:
            cfg_path.write_text(json.dumps({"secretary_agent": "agy"}) + "\n", encoding="utf-8")
            code, _, sec_res = _http_req(
                f"{self.base}/api/sessions/secretary/control",
                method="POST",
                token=self.token,
                body={"action": "model", "model": "gemini-4-carbon-high"},
            )
            self.assertEqual(code, 200, f"agy secretary model switch failed: {sec_res}")
            self.assertTrue(sec_res["ok"])
            self.assertEqual(sec_res["model"], "Gemini Carbon (High)")
            saved_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertEqual(saved_cfg.get("agy_secretary_model"), "gemini-4-carbon-high")

            # And works for claude secretary too (writes secretary_model & injects /model via tmux_cc)
            cfg_path.write_text(json.dumps({"secretary_agent": "claude"}) + "\n", encoding="utf-8")
            code, _, sec_claude_res = _http_req(
                f"{self.base}/api/sessions/secretary/control",
                method="POST",
                token=self.token,
                body={"action": "model", "model": "opus"},
            )
            self.assertEqual(code, 200, f"claude secretary model switch failed: {sec_claude_res}")
            self.assertTrue(sec_claude_res["ok"])
            self.assertEqual(sec_claude_res["model"], "opus")
            saved_cfg2 = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertEqual(saved_cfg2.get("secretary_model"), "opus")
        finally:
            if orig_cfg is not None:
                cfg_path.write_text(orig_cfg, encoding="utf-8")
            elif cfg_path.exists():
                cfg_path.unlink()

        # Spawn session
        code, _, sp = _http_req(
            f"{self.base}/api/sessions/spawn",
            method="POST",
            token=self.token,
            body={
                "name": "w-new",
                "dir": "/tmp/proj",
                "engine": "claude",
                "model": "sonnet",
                "discuss": True,
                "delegated_by": "w-local",
                "task": "Implement feature X",
            },
        )
        self.assertEqual(code, 201)
        self.assertTrue(sp["ok"])
        self.assertEqual(sp["session"], "w-new")

        calls = [json.loads(ln) for ln in self.cli_log.read_text(encoding="utf-8").splitlines() if ln.strip()]
        spawn_call = calls[-1]
        self.assertEqual(
            spawn_call["argv"],
            ["spawn", "w-new", "--dir", "/tmp/proj", "--agent", "claude", "--model", "sonnet", "--discuss", "--for", "w-local", "--no-wait"],
        )
        self.assertIn("Implement feature X", spawn_call["stdin"])


class TestDaemonV1WebSockets(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-ws-")
        self.home = Path(self.tmp.name)
        self.fake_tmux = _FakeTmuxBridge()
        self.fake_tmux.panes["%41"] = "initial snapshot line\r\n"
        self.fake_tmux.pane_window_map["@41"] = ("%41", "@41")

        (self.home / "registry.json").write_text(
            json.dumps({
                "workers": {
                    "w-stream": {"window": "@41", "pane_id": "%41", "dir": str(self.home), "agent": "claude", "status": "WORKING"},
                }
            }),
            encoding="utf-8",
        )
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            tmux_bridge=self.fake_tmux,
            enable_event_poller=True,
            poll_interval=0.1,
        )
        self.info = self.daemon.start(background=True)
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_ws_events_since_id_resume_and_poller_push(self) -> None:
        ev1 = self.daemon.broadcast_event("state.updated", {"seq_marker": "one"})
        ev2 = self.daemon.broadcast_event("queue.updated", {"seq_marker": "two"})
        ev3 = self.daemon.broadcast_event("review.submitted", {"seq_marker": "three"})

        # Connect with since_id=ev1["seq"] -> must replay ev2 and ev3 in order (not ev1!)
        ws = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/events?token={self.token}&since_id={ev1['seq']}")
        try:
            hello = ws.recv_json(timeout=3.0)
            self.assertEqual(hello["type"], "hello")
            r1 = ws.recv_json(timeout=3.0)
            r2 = ws.recv_json(timeout=3.0)
            self.assertEqual(r1["seq"], ev2["seq"])
            self.assertEqual(r1["payload"]["seq_marker"], "two")
            self.assertEqual(r2["seq"], ev3["seq"])
            self.assertEqual(r2["payload"]["seq_marker"], "three")

            # Mutate queue.md on disk + trigger permission dialog + append report turn -> poller pushes all
            QueueStore(self.home).add_queue_item("Poller test question", worker="w-stream", section="doing")
            (self.home / "reports").mkdir(parents=True, exist_ok=True)
            (self.home / "reports" / "w-stream.log").write_text(
                "=== 2026-12-22T13:00:00Z w-stream→secretary\nTYPE: PROGRESS\nDID: Polled turn\n",
                encoding="utf-8",
            )
            self.fake_tmux.panes["%41"] = (
                "Bash command\n"
                "  rm -rf /tmp/demo\n"
                "Do you want to proceed?\n"
                "❯ 1. Yes\n"
                "  2. No\n"
                "Enter to confirm · Esc to cancel\n"
            )
            got_types: set[str] = set()
            deadline = time.monotonic() + 3.0
            want = {"queue.updated", "state.updated", "turn.appended", "tui.state", "tui.dialog"}
            while time.monotonic() < deadline and not want.issubset(got_types):
                msg = ws.recv_json(timeout=1.5)
                got_types.add(msg["type"])
            for expected_t in want:
                self.assertIn(expected_t, got_types)
        finally:
            ws.close()

    def test_ws_pty_on_demand_output_gating_refcount_and_io(self) -> None:
        # Connect client 1 with cols/rows -> turns %output ON, resizes window, receives snapshot & live output
        ws1 = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/pty/w-stream?token={self.token}&cols=140&rows=40")
        ws2 = None
        try:
            snap = ws1.recv_json(timeout=3.0)
            self.assertEqual(snap["type"], "snapshot")
            self.assertIn("initial snapshot line", snap["data"])
            self.assertIn(("%41", True), self.fake_tmux.output_calls)
            self.assertIn(("@41", 140, 40), self.fake_tmux.resize_calls)

            # Live %output push reaches ws1
            self.fake_tmux.emit_output("%41", b"LIVE_BYTES_1\r\n")
            pkt = ws1.recv_json(timeout=3.0)
            self.assertEqual(pkt["type"], "output")
            self.assertEqual(pkt["data"], "LIVE_BYTES_1\r\n")

            # JSON resize & keyboard input passthrough
            ws1.send_json({"type": "resize", "cols": 100, "rows": 30})
            ws1.send_json({"type": "input", "data": "ls -la\r"})
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and ("@41", 100, 30) not in self.fake_tmux.resize_calls:
                time.sleep(0.02)
            self.assertIn(("@41", 100, 30), self.fake_tmux.resize_calls)
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and not any(t == "%41" and "ls -la" in d for t, d, _ in self.fake_tmux.inject_calls):
                time.sleep(0.02)
            self.assertTrue(any(t == "%41" and "ls -la" in d for t, d, _ in self.fake_tmux.inject_calls))

            # Connect second subscriber to same pane -> closing ws1 must NOT turn %output OFF yet!
            ws2 = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/pty/w-stream?token={self.token}")
            self.assertEqual(ws2.recv_json(timeout=3.0)["type"], "snapshot")
            ws1.close()
            time.sleep(0.2)
            self.assertFalse(self.fake_tmux.output_disabled_event.is_set(), "%output disabled while 2nd client active")

            # Closing last subscriber (ws2) MUST disable %output in finally!
            ws2.close()
            ws2 = None
            self.assertTrue(
                self.fake_tmux.output_disabled_event.wait(timeout=3.0),
                f"expected set_pane_output('%41', False) on last disconnect; calls={self.fake_tmux.output_calls}",
            )
            self.assertEqual(self.fake_tmux.output_calls[-1], ("%41", False))
        finally:
            ws1.close()
            if ws2 is not None:
                ws2.close()

    def test_ws_pty_invalid_percent_pane_id_returns_400(self) -> None:
        for bad_ref in ("%abc", "%-1", "%41;rm", "%"):
            with self.assertRaises(RuntimeError) as cm:
                _MiniWsClient(
                    "127.0.0.1",
                    self.daemon.port,
                    f"/ws/pty/{urllib.parse.quote(bad_ref)}?token={self.token}",
                )
            self.assertIn("400", str(cm.exception), f"expected 400 for {bad_ref}, got {cm.exception}")

        # Valid %41 pane id still connects cleanly
        ws = _MiniWsClient(
            "127.0.0.1",
            self.daemon.port,
            f"/ws/pty/{urllib.parse.quote('%41')}?token={self.token}",
        )
        try:
            snap = ws.recv_json(timeout=3.0)
            self.assertEqual(snap["type"], "snapshot")
            self.assertEqual(snap["session"]["pane_id"], "%41")
        finally:
            ws.close()

    def test_ws_pty_syncs_tmux_cursor_visibility_and_position(self) -> None:
        # 1. TUI pane with cursor_flag=0 (DECTCEM hidden) + alternate_on=1 -> snapshot emits \x1b[?25l
        self.fake_tmux.panes["%41"] = "● Ran check\n> \nGemini Neon (High)\nstatus $17.21\n"
        self.fake_tmux.pane_cursors["%41"] = {
            "visible": False,
            "cursor_flag": 0,
            "x": 13,
            "y": 3,
            "alternate_on": True,
            "pane_width": 110,
            "pane_height": 24,
        }
        ws_hidden = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/pty/w-stream?token={self.token}&cols=110&rows=24")
        try:
            snap = ws_hidden.recv_json(timeout=3.0)
            self.assertEqual(snap["type"], "snapshot")
            self.assertEqual(snap["cursor"]["cursor_flag"], 0)
            self.assertFalse(snap["cursor"]["visible"])
            self.assertTrue(snap["cursor"]["alternate_on"])
            self.assertTrue(snap["data"].startswith("\x1b[?1049h"))
            self.assertIn("\x1b[?25l", snap["data"])
            self.assertNotIn("\x1b[?25h", snap["data"])
        finally:
            ws_hidden.close()

        # 2. Visible cursor (cursor_flag=1) at `> ` above bottom status bar -> emits CUP + \x1b[?25h
        self.fake_tmux.pane_cursors["%41"] = {
            "visible": True,
            "cursor_flag": 1,
            "x": 2,
            "y": 1,
            "alternate_on": True,
            "pane_width": 110,
            "pane_height": 24,
        }
        ws_vis = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/pty/w-stream?token={self.token}&cols=110&rows=24")
        try:
            snap2 = ws_vis.recv_json(timeout=3.0)
            self.assertEqual(snap2["type"], "snapshot")
            self.assertEqual(snap2["cursor"]["cursor_flag"], 1)
            self.assertTrue(snap2["cursor"]["visible"])
            self.assertTrue(snap2["data"].endswith("\x1b[2;3H\x1b[?25h"))
        finally:
            ws_vis.close()

        # 3. Normal shell prompt (cursor_flag=1, alternate_on=0) -> keeps cursor visible at prompt
        self.fake_tmux.panes["%41"] = "dev@host:~/repo$ \n\n\n"
        self.fake_tmux.pane_cursors["%41"] = {
            "visible": True,
            "cursor_flag": 1,
            "x": 17,
            "y": 0,
            "alternate_on": False,
            "pane_width": 110,
            "pane_height": 24,
        }
        ws_sh = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/pty/w-stream?token={self.token}&cols=110&rows=24")
        try:
            snap3 = ws_sh.recv_json(timeout=3.0)
            self.assertEqual(snap3["type"], "snapshot")
            self.assertFalse(snap3["cursor"]["alternate_on"])
            self.assertTrue(snap3["cursor"]["visible"])
            self.assertEqual(snap3["data"], "dev@host:~/repo$ \x1b[1;18H\x1b[?25h")
        finally:
            ws_sh.close()

    def test_ws_pty_graceful_404_without_tmux(self) -> None:
        d_notmux = AgentSecDaemon(self.home, host="127.0.0.1", port=0, tmux_bridge=None, enable_event_poller=False)
        d_notmux.start(background=True)
        try:
            with self.assertRaises(RuntimeError) as cm:
                _MiniWsClient("127.0.0.1", d_notmux.port, f"/ws/pty/nonexistent?token={d_notmux.token}")
            self.assertIn("404", str(cm.exception))
        finally:
            d_notmux.stop()


class TestDaemonV1RemindersApi(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-reminders-")
        self.home = Path(self.tmp.name)
        (self.home / "config.json").write_text(json.dumps({"lang": "zh"}), encoding="utf-8")
        # Uses real bin/agentsec so remind creation/cancellation & reminders.json schema are verified end-to-end
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            enable_event_poller=False,
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_canonical_reminders_state_create_cancel_and_ws_broadcast(self) -> None:
        # Seed canonical reminders.json with pending, fired, and cancelled items (mixed TZ offsets)
        (self.home / "reminders.json").write_text(
            json.dumps({
                "next_id": 149,
                "items": [
                    {
                        "id": "r146",
                        "due": "2026-12-22T09:00:00+00:00",
                        "target": "secretary",
                        "text": "Already fired",
                        "every": None,
                        "status": "fired",
                    },
                    {
                        "id": "r148",
                        "due": "2026-12-23T12:00:00+08:00",
                        "target": "w-core",
                        "text": "Later task",
                        "every": 1800,
                        "status": "pending",
                    },
                    {
                        "id": "r147",
                        "due": "2026-12-23T02:00:00+00:00",
                        "target": "secretary",
                        "text": "Earlier task (10:00+08)",
                        "every": 86400,
                        "status": "pending",
                    },
                    {
                        "id": "r145",
                        "due": "2026-12-23T01:00:00+00:00",
                        "target": "secretary",
                        "text": "Cancelled task",
                        "every": None,
                        "status": "cancelled",
                    },
                ],
                "outbox": [],
            }),
            encoding="utf-8",
        )

        # GET /api/state returns only pending items, sorted soonest-first, with formatted `every`
        code, _, state = _http_req(f"{self.base}/api/state", token=self.token)
        self.assertEqual(code, 200)
        rems = state["reminders"]
        self.assertEqual([r["id"] for r in rems], ["r147", "r148"])
        self.assertEqual(rems[0]["when"], "2026-12-23T02:00:00+00:00")
        self.assertEqual(rems[0]["every"], "1d")
        self.assertEqual(rems[0]["target"], "secretary")
        self.assertEqual(rems[0]["text"], "Earlier task (10:00+08)")
        self.assertEqual(rems[1]["every"], "30m")
        self.assertEqual(rems[1]["target"], "w-core")

        ws = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/events?token={self.token}")
        try:
            self.assertEqual(ws.recv_json(timeout=3.0)["type"], "hello")

            # POST /api/reminders -> creates r149 via real `agentsec remind` and broadcasts state.updated
            code, _, created = _http_req(
                f"{self.base}/api/reminders",
                method="POST",
                token=self.token,
                body={
                    "when": "+45m",
                    "target": "w-core",
                    "text": "检查桌面端单测结果",
                    "every": "12h",
                },
            )
            self.assertEqual(code, 201, f"create failed: {created}")
            self.assertTrue(created["ok"])
            self.assertEqual(created["id"], "r149")
            self.assertEqual(created["reminder"]["target"], "w-core")
            self.assertEqual(created["reminder"]["every"], "12h")
            self.assertEqual(created["reminder"]["text"], "检查桌面端单测结果")

            ev_create = ws.recv_json(timeout=3.0)
            self.assertEqual(ev_create["type"], "state.updated")
            self.assertTrue(
                any(r["id"] == "r149" for r in ev_create["payload"]["state"]["reminders"])
            )

            # DELETE /api/reminders/r149 -> cancels via `agentsec remind --cancel r149` and broadcasts state.updated
            code, _, del_res = _http_req(
                f"{self.base}/api/reminders/r149",
                method="DELETE",
                token=self.token,
            )
            self.assertEqual(code, 200, f"delete failed: {del_res}")
            self.assertTrue(del_res["ok"])
            self.assertEqual(del_res["id"], "r149")
            self.assertFalse(any(r["id"] == "r149" for r in del_res["reminders"]))

            seen_types: list[str] = []
            for _ in range(4):
                ev = ws.recv_json(timeout=3.0)
                seen_types.append(ev["type"])
                if "state.updated" in seen_types:
                    self.assertFalse(any(r["id"] == "r149" for r in ev["payload"]["state"]["reminders"]))
                    break
            self.assertIn("state.updated", seen_types)

            # POST /api/reminders/r148/cancel also works for canonical rN
            code, _, can_res = _http_req(
                f"{self.base}/api/reminders/r148/cancel",
                method="POST",
                token=self.token,
                body={},
            )
            self.assertEqual(code, 200)
            self.assertEqual([r["id"] for r in can_res["reminders"]], ["r147"])

            # Cancelling non-existent pending r999 -> 404
            code, _, _ = _http_req(
                f"{self.base}/api/reminders/r999",
                method="DELETE",
                token=self.token,
            )
            self.assertEqual(code, 404)
        finally:
            ws.close()

    def test_reminders_param_validation_and_option_injection_guards(self) -> None:
        # POST /api/reminders rejects leading '-' flag injection and invalid fields
        bad_payloads = [
            {"when": "--cancel", "target": "secretary", "text": "x"},
            {"when": "-30m", "target": "secretary", "text": "x"},
            {"when": "+30m", "target": "--all", "text": "x"},
            {"when": "+30m", "target": "../evil", "text": "x"},
            {"when": "+30m", "target": "secretary", "text": "--cancel r1"},
            {"when": "+30m", "target": "secretary", "text": ""},
            {"when": "", "target": "secretary", "text": "hello"},
            {"when": "+30m", "target": "secretary", "text": "hello", "every": "-1d"},
            {"when": "+30m", "target": "secretary", "text": "hello", "every": "0d"},
            {"when": "+30m", "target": "secretary", "text": "hello", "every": "1w"},
        ]
        for payload in bad_payloads:
            code, _, _ = _http_req(
                f"{self.base}/api/reminders",
                method="POST",
                token=self.token,
                body=payload,
            )
            self.assertEqual(code, 400, f"expected 400 for payload {payload}")

        # DELETE /api/reminders/<rid> strictly enforces ^r\d+$ and Bearer auth
        code, _, _ = _http_req(
            f"{self.base}/api/reminders/r1?token={self.token}",
            method="DELETE",
        )
        self.assertEqual(code, 401)

        for bad_rid in ("--all", "rem-1", "r", "r12;ls", "r-1"):
            code, _, _ = _http_req(
                f"{self.base}/api/reminders/{urllib.parse.quote(bad_rid)}",
                method="DELETE",
                token=self.token,
            )
            self.assertEqual(code, 400, f"expected 400 for DELETE rid={bad_rid!r}")


class TestDaemonV1MemoryAndInsightsApi(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-mem-ins-")
        self.home = Path(self.tmp.name)
        self.mem_dir = self.home / "memory"
        self.mem_dir.mkdir(parents=True, exist_ok=True)

        # Forbidden GEMINI.md at both root and memory_dir (must NEVER be exposed)
        (self.home / "GEMINI.md").write_text("TOP SECRET SYSTEM PREFIX\n", encoding="utf-8")
        (self.mem_dir / "GEMINI.md").write_text("FORBIDDEN MEMORY GEMINI\n", encoding="utf-8")

        # External secret outside memory_dir for symlink escape tests
        self.outside_secret = self.home / "outside_secret.txt"
        self.outside_secret.write_text("OUTSIDE_SECRET_DO_NOT_READ\n", encoding="utf-8")

        (self.mem_dir / "INDEX.md").write_text(
            "# Memory Index\n\n"
            "- [前缀缓存铁律](feedback_prefix_cache.md) — 禁止修改 GEMINI.md 以保持前缀缓存\n"
            "- [AgentSec 桌面端架构](arch_agentsec_desktop.md) — Daemon v1 与 Electron 桌面端通信设计\n"
            "- [XixiTV 发版规则](project_xixitv_deploy.md) — 仅用于 xixitv 项目的发版步骤\n"
            "- [已删除断链](missing_dead_note.md) — 测试断链检测\n",
            encoding="utf-8",
        )
        (self.mem_dir / "feedback_prefix_cache.md").write_text(
            "---\n"
            "name: feedback_prefix_cache\n"
            "title: 前缀缓存铁律\n"
            "description: 禁止修改 GEMINI.md 以保持系统前缀缓存命中\n"
            "type: feedback\n"
            "scope: global\n"
            "tags: [cache, agy, memory]\n"
            "---\n\n"
            "# 前缀缓存铁律\n\n"
            "绝对不要动态修改系统前缀缓存文件。关联设计见 [[arch_agentsec_desktop]]。\n",
            encoding="utf-8",
        )
        (self.mem_dir / "arch_agentsec_desktop.md").write_text(
            "---\n"
            "name: arch_agentsec_desktop\n"
            "title: AgentSec 桌面端架构\n"
            "description: Daemon v1 与 Electron 桌面端架构契约\n"
            "type: architecture\n"
            "scope: agentsec\n"
            "tags: [agentsec, daemon, desktop]\n"
            "---\n\n"
            "# AgentSec 桌面端架构\n\n"
            "所有 HTTP/WS 端点绑定 127.0.0.1 并强制 Bearer Token 鉴权。\n",
            encoding="utf-8",
        )
        (self.mem_dir / "project_xixitv_deploy.md").write_text(
            "---\n"
            "name: project_xixitv_deploy\n"
            "title: XixiTV 发版规则\n"
            "description: XixiTV 专用构建发布流程\n"
            "type: project\n"
            "scope: xixitv\n"
            "tags: [xixitv, deploy]\n"
            "---\n\n"
            "# XixiTV 发版规则\n\n"
            "发版前先运行 xixitv smoke check。\n",
            encoding="utf-8",
        )
        # Orphan file not in INDEX.md
        (self.mem_dir / "orphan_note.md").write_text(
            "---\nname: orphan_note\ntitle: 孤儿笔记\ntype: reference\n---\n这是一个未加入索引的参考笔记。\n",
            encoding="utf-8",
        )

        # Symlink attack fixtures inside memory_dir
        os.symlink(str(self.outside_secret), str(self.mem_dir / "evil_outside_link.md"))
        os.symlink(str(self.home / "GEMINI.md"), str(self.mem_dir / "evil_gemini_link.md"))
        os.symlink(str(self.home / "does_not_exist_target.md"), str(self.mem_dir / "evil_broken_link.md"))

        # Seed history, queue, lessons for UserInsightsAnalyzer
        h_month = self.home / "history" / "2026-12"
        h_month.mkdir(parents=True, exist_ok=True)
        (h_month / "2026-12-22-w1.md").write_text(
            "---\n"
            "date: \"2026-12-22\"\n"
            "archived: \"2026-12-22T14:30:00+08:00\"\n"
            "project: \"/home/dev/github/claudesec\"\n"
            "worker: \"w-api\"\n"
            "status: \"DONE\"\n"
            "tags: [\"daemon\", \"api\"]\n"
            "---\n\n"
            "## 任务\n把 MemoryEngine 接入 daemon API 并跑通 pytest 单测\n\n"
            "## 过程\n"
            "=== 2026-12-22T14:05:00+08:00 worker→secretary\nTYPE: PROGRESS\nDID: wired endpoints\n"
            "=== 2026-12-22T14:25:00+08:00 worker→secretary\nTYPE: DONE\nDID: all tests green\n",
            encoding="utf-8",
        )
        qs = QueueStore(self.home)
        qs.add_queue_item("合并 PR #45？", worker="w-api", section="doing")
        qs.decide_item(1, "按推荐直接合")
        (self.home / "lessons.md").write_text(
            "# Lessons\n\n"
            "## 待处理\n"
            "- 2026-12-22 · report · 汇报太啰嗦 · 「不要铺排查过程，结论先行」\n",
            encoding="utf-8",
        )

        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            enable_event_poller=False,
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_memory_catalog_query_and_auth_guards(self) -> None:
        # Unauthenticated & query-token-only -> 401
        code, _, _ = _http_req(f"{self.base}/api/memory")
        self.assertEqual(code, 401)
        code, _, _ = _http_req(f"{self.base}/api/memory?token={self.token}")
        self.assertEqual(code, 401)
        # Evil origin -> 403
        code, _, _ = _http_req(
            f"{self.base}/api/memory",
            token=self.token,
            extra_headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(code, 403)

        # Full catalog query
        code, _, data = _http_req(f"{self.base}/api/memory", token=self.token)
        self.assertEqual(code, 200)
        self.assertIn("items", data)
        self.assertIn("health", data)
        self.assertIn("categories", data)
        files = [it["file"] for it in data["items"]]
        self.assertIn("feedback_prefix_cache.md", files)
        self.assertIn("arch_agentsec_desktop.md", files)
        self.assertIn("orphan_note.md", files)
        self.assertNotIn("GEMINI.md", files)
        self.assertNotIn("evil_outside_link.md", files)
        self.assertIn("orphan_note.md", data["health"]["orphans"])
        self.assertTrue(any(b["target"] == "missing_dead_note.md" for b in data["health"]["broken_links"]))
        self.assertGreaterEqual(data["categories"].get("feedback", 0), 1)

        # Filtered query (?q=&project=&type=)
        q_qs = urllib.parse.urlencode({"q": "前缀缓存", "type": "feedback"})
        code, _, filtered = _http_req(f"{self.base}/api/memory?{q_qs}", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual([it["file"] for it in filtered["items"]], ["feedback_prefix_cache.md"])

        proj_qs = urllib.parse.urlencode({"project": "claudesec"})
        code, _, proj_res = _http_req(f"{self.base}/api/memory?{proj_qs}", token=self.token)
        self.assertEqual(code, 200)
        proj_files = [it["file"] for it in proj_res["items"]]
        self.assertIn("arch_agentsec_desktop.md", proj_files)
        self.assertNotIn("project_xixitv_deploy.md", proj_files)

    def test_memory_item_read_and_security_guards(self) -> None:
        # Unauthenticated & query-token-only -> 401
        code, _, _ = _http_req(f"{self.base}/api/memory/item?file=feedback_prefix_cache.md")
        self.assertEqual(code, 401)
        code, _, _ = _http_req(
            f"{self.base}/api/memory/item?file=feedback_prefix_cache.md&token={self.token}"
        )
        self.assertEqual(code, 401)

        # Valid memory item
        code, _, item = _http_req(
            f"{self.base}/api/memory/item?file=feedback_prefix_cache.md",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertEqual(item["file"], "feedback_prefix_cache.md")
        self.assertEqual(item["title"], "前缀缓存铁律")
        self.assertIn("绝对不要动态修改系统前缀缓存文件", item["content"])
        self.assertTrue(item["updated_at"].endswith("Z"))

        # Missing file query param -> 400
        code, _, _ = _http_req(f"{self.base}/api/memory/item", token=self.token)
        self.assertEqual(code, 400)

        # Non-existent valid .md -> 404
        code, _, _ = _http_req(
            f"{self.base}/api/memory/item?file=no_such_memory.md",
            token=self.token,
        )
        self.assertEqual(code, 404)

        # Forbidden GEMINI.md, traversal ../, subdirectories, non-.md, and symlinks -> 403/400
        for bad_file in (
            "GEMINI.md",
            "gemini.md",
            "GeMiNi.Md",
            "../GEMINI.md",
            "../outside_secret.txt",
            "../config.json",
            "sub/note.md",
            "..\\GEMINI.md",
            ".memory-engine.lock",
            "evil_outside_link.md",
            "evil_gemini_link.md",
            "evil_broken_link.md",
        ):
            qs = urllib.parse.urlencode({"file": bad_file})
            code, _, body = _http_req(f"{self.base}/api/memory/item?{qs}", token=self.token)
            self.assertIn(code, (400, 403), f"expected 400/403 for file={bad_file!r}, got {code}: {body}")
            self.assertNotIn("OUTSIDE_SECRET", json.dumps(body))
            self.assertNotIn("TOP SECRET", json.dumps(body))
            self.assertNotIn("FORBIDDEN MEMORY", json.dumps(body))

    def test_memory_brief_endpoint(self) -> None:
        # Auth guard
        code, _, _ = _http_req(
            f"{self.base}/api/memory/brief",
            method="POST",
            body={"project_dir": "/home/dev/github/claudesec"},
        )
        self.assertEqual(code, 401)

        # Validation guards
        for bad_body in (
            {},
            {"project_dir": ""},
            {"project_dir": "/home/dev/github/claudesec", "top_k": -1},
            {"project_dir": "/home/dev/github/claudesec", "top_k": True},
        ):
            code, _, _ = _http_req(
                f"{self.base}/api/memory/brief",
                method="POST",
                token=self.token,
                body=bad_body,
            )
            self.assertEqual(code, 400, f"expected 400 for {bad_body}")

        # Valid brief for claudesec (includes global feedback + agentsec arch, excludes xixitv)
        code, _, res = _http_req(
            f"{self.base}/api/memory/brief",
            method="POST",
            token=self.token,
            body={
                "project_dir": "/home/dev/github/claudesec-wt-e4-wire",
                "prompt": "Daemon v1 Bearer Token 鉴权",
                "top_k": 5,
            },
        )
        self.assertEqual(code, 200)
        self.assertEqual(res["project_dir"], "/home/dev/github/claudesec-wt-e4-wire")
        brief_files = [it["file"] for it in res["items"]]
        self.assertIn("feedback_prefix_cache.md", brief_files)
        self.assertIn("arch_agentsec_desktop.md", brief_files)
        self.assertNotIn("project_xixitv_deploy.md", brief_files)
        self.assertIn("Memory Brief", res["markdown_brief"])

    def test_insights_endpoint_cache_and_refresh(self) -> None:
        # Auth & origin guards
        code, _, _ = _http_req(f"{self.base}/api/insights")
        self.assertEqual(code, 401)
        code, _, _ = _http_req(f"{self.base}/api/insights?token={self.token}")
        self.assertEqual(code, 401)
        code, _, _ = _http_req(
            f"{self.base}/api/insights",
            token=self.token,
            extra_headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(code, 403)

        # Initial call analyzes live & persists profile + report
        code, _, first = _http_req(f"{self.base}/api/insights", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(first["activity"]["total_tasks"], 1)
        self.assertGreater(first["profile"]["recommend_adopt_rate"], 0.0)
        self.assertIn("communication_guide_markdown", first)
        self.assertTrue((self.home / "profile" / "communication_profile.json").is_file())
        self.assertTrue((self.home / "reports" / "user-communication-and-attention.md").is_file())

        # Second call without refresh returns fresh cached JSON immediately
        cached_path = self.home / "profile" / "communication_profile.json"
        cached_obj = json.loads(cached_path.read_text(encoding="utf-8"))
        cached_obj["generated_at"] = "2026-12-22T00:00:00Z"
        cached_path.write_text(json.dumps(cached_obj, ensure_ascii=False), encoding="utf-8")

        code, _, second = _http_req(f"{self.base}/api/insights", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(second["generated_at"], "2026-12-22T00:00:00Z")

        # Calling with ?refresh=1 bypasses cache and regenerates fresh timestamp
        code, _, refreshed = _http_req(f"{self.base}/api/insights?refresh=1", token=self.token)
        self.assertEqual(code, 200)
        self.assertNotEqual(refreshed["generated_at"], "2026-12-22T00:00:00Z")


class TestDaemonV1SimRunApi(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-sim-")
        self.home = Path(self.tmp.name)
        self.sim_socket = f"agentsec-test-sim-{os.getpid()}-{int(time.time() * 1000) % 100000}"
        (self.home / "config.json").write_text(
            json.dumps({"tmux_session": "agentsec-test-sim"}),
            encoding="utf-8",
        )
        (self.home / "registry.json").write_text(
            json.dumps({
                "workers": {
                    "w-active": {
                        "agent": "claude",
                        "dir": str(self.home),
                        "status": "WORKING",
                    },
                }
            }),
            encoding="utf-8",
        )
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            sim_tmux_socket=self.sim_socket,
            enable_event_poller=False,
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        subprocess.run(
            ["tmux", "-L", self.sim_socket, "kill-server"],
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
        )
        sock_file = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / f"tmux-{os.getuid()}" / self.sim_socket
        try:
            sock_file.unlink(missing_ok=True)
        except OSError:
            pass
        self.tmp.cleanup()

    def test_sim_run_auth_origin_validation_and_conflict_guards(self) -> None:
        # Unauthenticated & query-token-only -> 401
        code, _, _ = _http_req(
            f"{self.base}/api/sim/run",
            method="POST",
            body={"engine": "claude", "scenario": "normal_lifecycle"},
        )
        self.assertEqual(code, 401)
        code, _, _ = _http_req(
            f"{self.base}/api/sim/run?token={self.token}",
            method="POST",
            body={"engine": "claude", "scenario": "normal_lifecycle"},
        )
        self.assertEqual(code, 401)
        # Evil origin -> 403
        code, _, _ = _http_req(
            f"{self.base}/api/sim/run",
            method="POST",
            token=self.token,
            extra_headers={"Origin": "https://evil.example"},
            body={"engine": "claude", "scenario": "normal_lifecycle"},
        )
        self.assertEqual(code, 403)

        # Strict engine / scenario / name whitelist -> 400
        for bad_payload in (
            {"engine": "", "scenario": "normal_lifecycle"},
            {"engine": "agent", "scenario": "normal_lifecycle"},
            {"engine": "bash", "scenario": "normal_lifecycle"},
            {"engine": "claude;id", "scenario": "normal_lifecycle"},
            {"engine": "claude", "scenario": ""},
            {"engine": "claude", "scenario": "evil_scenario"},
            {"engine": "claude", "scenario": "normal_lifecycle", "name": "-badflag"},
            {"engine": "claude", "scenario": "normal_lifecycle", "name": "../escape"},
            {"engine": "claude", "scenario": "normal_lifecycle", "name": "bad/name"},
            {"engine": "claude", "scenario": "normal_lifecycle", "name": "bad name"},
            {"engine": "claude", "scenario": "normal_lifecycle", "name": "secretary"},
        ):
            code, _, _ = _http_req(
                f"{self.base}/api/sim/run",
                method="POST",
                token=self.token,
                body=bad_payload,
            )
            self.assertEqual(code, 400, f"expected 400 for payload {bad_payload}")

        # Must refuse overwriting an existing active session (409 Conflict)
        code, _, body = _http_req(
            f"{self.base}/api/sim/run",
            method="POST",
            token=self.token,
            body={"engine": "claude", "scenario": "normal_lifecycle", "name": "w-active"},
        )
        self.assertEqual(code, 409, f"expected 409 for active collision, got {code}: {body}")
        reg_after = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertFalse(reg_after["workers"]["w-active"].get("simulated", False))

    def test_sim_run_launches_in_tmux_registers_and_broadcasts_state(self) -> None:
        ws = _MiniWsClient("127.0.0.1", self.daemon.port, f"/ws/events?token={self.token}")
        try:
            self.assertEqual(ws.recv_json(timeout=3.0)["type"], "hello")

            code, _, res = _http_req(
                f"{self.base}/api/sim/run",
                method="POST",
                token=self.token,
                body={
                    "engine": "claude",
                    "scenario": "normal_lifecycle",
                    "name": "sim-e2e-1",
                },
            )
            self.assertEqual(code, 201, f"sim/run failed: {res}")
            self.assertTrue(res["ok"])
            self.assertEqual(res["session"], "sim-e2e-1")
            self.assertEqual(res["engine"], "claude")
            self.assertEqual(res["scenario"], "normal_lifecycle")
            self.assertTrue(res["simulated"])

            # Verify registry.json entry has simulated=True, tmux_socket, and tmux_session
            reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
            w_meta = reg["workers"]["sim-e2e-1"]
            self.assertTrue(w_meta["simulated"])
            self.assertEqual(w_meta["agent"], "claude")
            self.assertEqual(w_meta["sim_scenario"], "normal_lifecycle")
            self.assertEqual(w_meta["tmux_socket"], self.sim_socket)
            self.assertEqual(w_meta["tmux_session"], "agentsec-test-sim")

            # Verify WS state.updated broadcast includes the new simulated session
            ev = ws.recv_json(timeout=3.0)
            self.assertEqual(ev["type"], "state.updated")
            sessions = ev["payload"]["state"]["sessions"]
            sim_sess = next((s for s in sessions if s["name"] == "sim-e2e-1"), None)
            self.assertIsNotNone(sim_sess)
            self.assertTrue(sim_sess["simulated"])

            # Duplicate launch with same active sim name -> 409
            code_dup, _, _ = _http_req(
                f"{self.base}/api/sim/run",
                method="POST",
                token=self.token,
                body={
                    "engine": "claude",
                    "scenario": "normal_lifecycle",
                    "name": "sim-e2e-1",
                },
            )
            self.assertEqual(code_dup, 409)

            # Auto-generated name when omitted
            code2, _, res2 = _http_req(
                f"{self.base}/api/sim/run",
                method="POST",
                token=self.token,
                body={"engine": "agy", "scenario": "agy_trust_dialog"},
            )
            self.assertEqual(code2, 201, f"auto-name sim/run failed: {res2}")
            self.assertTrue(res2["session"].startswith("sim-agy-"))
            self.assertEqual(res2["engine"], "agy")
            self.assertEqual(res2["scenario"], "agy_trust_dialog")
        finally:
            ws.close()


class TestCliMemoryInsightsSim(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-cli-e4-")
        self.home = Path(self.tmp.name)
        self.sim_socket = f"agentsec-cli-sim-{os.getpid()}-{int(time.time() * 1000) % 100000}"
        (self.home / "config.json").write_text(
            json.dumps({
                "language": "zh",
                "secretary_agent": "agy",
                "tmux_session": "agentsec-cli-sim",
            }),
            encoding="utf-8",
        )
        mem = self.home / "memory"
        mem.mkdir(parents=True, exist_ok=True)
        (mem / "INDEX.md").write_text(
            "# Memory Index\n\n"
            "- [前缀缓存铁律](feedback_prefix.md) — 不要修改 GEMINI.md\n"
            "- [断链测试](broken_target.md) — 不存在的文件\n",
            encoding="utf-8",
        )
        (mem / "feedback_prefix.md").write_text(
            "---\nname: feedback_prefix\ntitle: 前缀缓存铁律\ntype: feedback\nscope: global\n"
            "description: 不要修改 GEMINI.md\ntags: [cache, agy]\n---\n\n"
            "# 前缀缓存铁律\n禁止修改 GEMINI.md 以保持前缀缓存命中。\n",
            encoding="utf-8",
        )
        (mem / "project_agentsec_wire.md").write_text(
            "---\nname: project_agentsec_wire\ntitle: AgentSec E4 合龙\ntype: project\nscope: agentsec\n"
            "description: Daemon 与 CLI 合龙记忆与洞察模块\ntags: [agentsec, daemon]\n---\n\n"
            "# AgentSec E4 合龙\n这是未入索引的孤儿项目记忆文件。\n",
            encoding="utf-8",
        )
        hdir = self.home / "history" / "2026-12"
        hdir.mkdir(parents=True, exist_ok=True)
        (hdir / "2026-12-22-demo.md").write_text(
            "---\ndate: \"2026-12-22\"\narchived: \"2026-12-22T15:00:00+08:00\"\n"
            "project: \"/home/dev/github/claudesec\"\nworker: \"w-demo\"\nstatus: \"DONE\"\n---\n\n"
            "## 任务\n跑通 agentsec insights 与 memory doctor\n",
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        subprocess.run(
            ["tmux", "-L", self.sim_socket, "kill-server"],
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
        )
        sock_file = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / f"tmux-{os.getuid()}" / self.sim_socket
        try:
            sock_file.unlink(missing_ok=True)
        except OSError:
            pass
        self.tmp.cleanup()

    def _run_cli(self, *cli_args: str) -> subprocess.CompletedProcess[str]:
        env: dict[str, str] = {}
        for k, v in os.environ.items():
            if k.startswith(("ANTIGRAVITY_", "AGENTSEC_")) or k in ("TMUX", "TMUX_PANE"):
                continue
            env[k] = v
        env["AGENTSEC_HOME"] = str(self.home)
        return subprocess.run(
            [sys.executable, str(REPO / "bin" / "agentsec"), *cli_args],
            capture_output=True,
            text=True,
            env=env,
            timeout=15.0,
            check=False,
        )

    def test_cli_memory_doctor_brief_rebuild_and_v2_search(self) -> None:
        # 1. memory doctor (JSON + text)
        r_doc = self._run_cli("memory", "doctor", "--json")
        self.assertEqual(r_doc.returncode, 0, r_doc.stderr)
        doc = json.loads(r_doc.stdout)
        self.assertEqual(doc["total"], 2)
        self.assertEqual(doc["indexed"], 1)
        self.assertEqual(doc["orphans"], ["project_agentsec_wire.md"])
        self.assertTrue(any(b["target"] == "broken_target.md" for b in doc["broken_links"]))

        r_doc_txt = self._run_cli("memory", "doctor")
        self.assertEqual(r_doc_txt.returncode, 0, r_doc_txt.stderr)
        self.assertIn("project_agentsec_wire.md", r_doc_txt.stdout)
        self.assertIn("broken_target.md", r_doc_txt.stdout)

        # 2. memory brief
        r_brief = self._run_cli("memory", "brief", "/home/dev/github/claudesec", "Daemon 合龙", "--json")
        self.assertEqual(r_brief.returncode, 0, r_brief.stderr)
        brief = json.loads(r_brief.stdout)
        brief_files = [it["file"] for it in brief["items"]]
        self.assertIn("feedback_prefix.md", brief_files)
        self.assertIn("project_agentsec_wire.md", brief_files)
        self.assertIn("Memory Brief", brief["markdown_brief"])

        r_brief_txt = self._run_cli("memory", "brief", "/home/dev/github/claudesec")
        self.assertEqual(r_brief_txt.returncode, 0, r_brief_txt.stderr)
        self.assertIn("Memory Brief", r_brief_txt.stdout)

        # 3. memory search --v2
        r_s2 = self._run_cli("memory", "search", "前缀缓存", "--v2", "--json")
        self.assertEqual(r_s2.returncode, 0, r_s2.stderr)
        s2 = json.loads(r_s2.stdout)
        self.assertEqual(s2["engine"], "v2")
        self.assertEqual(s2["items"][0]["file"], "feedback_prefix.md")

        # 4. memory rebuild --dry-run (no disk modification) then real rebuild
        idx_before = (self.home / "memory" / "INDEX.md").read_text(encoding="utf-8")
        r_dry = self._run_cli("memory", "rebuild", "--dry-run", "--json")
        self.assertEqual(r_dry.returncode, 0, r_dry.stderr)
        dry = json.loads(r_dry.stdout)
        self.assertTrue(dry["dry_run"])
        self.assertTrue(dry["changed"])
        self.assertEqual((self.home / "memory" / "INDEX.md").read_text(encoding="utf-8"), idx_before)

        r_reb = self._run_cli("memory", "rebuild", "--json")
        self.assertEqual(r_reb.returncode, 0, r_reb.stderr)
        reb = json.loads(r_reb.stdout)
        self.assertFalse(reb["dry_run"])
        self.assertEqual(reb["added_orphans"], ["project_agentsec_wire.md"])
        self.assertEqual(reb["removed_broken"], ["broken_target.md"])
        self.assertTrue(reb["backup_path"])

        # After rebuild, doctor reports 0 orphans and 0 broken links
        r_doc2 = self._run_cli("memory", "doctor", "--json")
        self.assertEqual(r_doc2.returncode, 0, r_doc2.stderr)
        doc2 = json.loads(r_doc2.stdout)
        self.assertEqual(doc2["orphans"], [])
        self.assertEqual(doc2["broken_links"], [])

    def test_cli_insights_and_sim(self) -> None:
        # insights (text + JSON)
        r_ins_txt = self._run_cli("insights")
        self.assertEqual(r_ins_txt.returncode, 0, r_ins_txt.stderr)
        self.assertIn("user-communication-and-attention.md", r_ins_txt.stdout)
        self.assertTrue((self.home / "reports" / "user-communication-and-attention.md").is_file())

        r_ins_json = self._run_cli("insights", "--json")
        self.assertEqual(r_ins_json.returncode, 0, r_ins_json.stderr)
        ins = json.loads(r_ins_json.stdout)
        self.assertEqual(ins["activity"]["total_tasks"], 1)
        self.assertIn("profile", ins)
        self.assertIn("recommendations", ins)

        # sim CLI launches simulated worker cleanly in isolated tmux socket
        r_sim = self._run_cli(
            "sim",
            "claude",
            "normal_lifecycle",
            "--name",
            "cli-sim-1",
            "--socket",
            self.sim_socket,
            "--json",
        )
        self.assertEqual(r_sim.returncode, 0, r_sim.stderr)
        sim_out = json.loads(r_sim.stdout)
        self.assertTrue(sim_out["ok"])
        self.assertEqual(sim_out["session"], "cli-sim-1")
        self.assertEqual(sim_out["engine"], "claude")
        self.assertEqual(sim_out["scenario"], "normal_lifecycle")
        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertTrue(reg["workers"]["cli-sim-1"]["simulated"])
        self.assertEqual(reg["workers"]["cli-sim-1"]["tmux_socket"], self.sim_socket)
        self.assertEqual(reg["workers"]["cli-sim-1"]["tmux_session"], "agentsec-cli-sim")


class TestDaemonV1RegistryLockSocketIsolationAndPtyClose(unittest.TestCase):
    """Regression tests for the 3 rv-as46 blocking defects:
    1. Cross-process `registry.lock` mutual exclusion & refusing to clobber corrupted `registry.json`.
    2. Isolated `tmux_socket` persistence & safe close/interrupt/turns/tui-action without touching
       the default tmux server's `@0` (secretary) window, plus default-mode `new-window -d -t =<sess>:`.
    3. PTY fallback `control_session('close')` removing `registry.json` entry, broadcasting
       `state.updated`, and allowing immediate relaunch with the same name (no 409).
    """

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-rv46-")
        self.root = Path(self.tmp.name)
        self.home = self.root / "state"
        self.home.mkdir(parents=True, exist_ok=True)
        self.tmux_tmpdir = self.root / "tmux-tmp"
        self.tmux_tmpdir.mkdir(parents=True, exist_ok=True)
        self._orig_tmux_tmpdir = os.environ.get("TMUX_TMPDIR")
        self._orig_tmux = os.environ.get("TMUX")
        self._orig_tmux_pane = os.environ.get("TMUX_PANE")
        self._sockets_to_clean: list[str] = []
        self._default_server_started = False

    def tearDown(self) -> None:
        clean_env = self._clean_env()
        for sock in self._sockets_to_clean:
            subprocess.run(
                ["tmux", "-L", sock, "kill-server"],
                capture_output=True,
                text=True,
                env=clean_env,
                timeout=5.0,
                check=False,
            )
            sock_file = self.tmux_tmpdir / f"tmux-{os.getuid()}" / sock
            try:
                sock_file.unlink(missing_ok=True)
            except OSError:
                pass
        if self._default_server_started:
            subprocess.run(
                ["tmux", "kill-server"],
                capture_output=True,
                text=True,
                env=clean_env,
                timeout=5.0,
                check=False,
            )
            def_sock = self.tmux_tmpdir / f"tmux-{os.getuid()}" / "default"
            try:
                def_sock.unlink(missing_ok=True)
            except OSError:
                pass
        if self._orig_tmux_tmpdir is None:
            os.environ.pop("TMUX_TMPDIR", None)
        else:
            os.environ["TMUX_TMPDIR"] = self._orig_tmux_tmpdir
        if self._orig_tmux is None:
            os.environ.pop("TMUX", None)
        else:
            os.environ["TMUX"] = self._orig_tmux
        if self._orig_tmux_pane is None:
            os.environ.pop("TMUX_PANE", None)
        else:
            os.environ["TMUX_PANE"] = self._orig_tmux_pane
        self.tmp.cleanup()

    def _clean_env(self) -> dict[str, str]:
        env: dict[str, str] = {}
        for k, v in os.environ.items():
            if k.startswith(("ANTIGRAVITY_", "AGENTSEC_")) or k in ("TMUX", "TMUX_PANE"):
                continue
            env[k] = v
        env["AGENTSEC_HOME"] = str(self.home)
        env["TMUX_TMPDIR"] = str(self.tmux_tmpdir)
        return env

    def test_cross_process_registry_lock_prevents_lost_updates(self) -> None:
        reg_path = self.home / "registry.json"
        reg_path.write_text(
            json.dumps({"focus": None, "workers": {"existing": {"agent": "claude", "status": "WORKING"}}}),
            encoding="utf-8",
        )
        lock_path = self.home / "registry.lock"
        ready_flag = self.root / "child-locked.flag"
        done_flag = self.root / "child-done.flag"

        # Spawn a separate OS process that holds fcntl.flock(LOCK_EX) on registry.lock,
        # sleeps 0.35s, adds a worker, and releases the lock.
        child_code = (
            "import fcntl, json, pathlib, time\n"
            f"lock_p = pathlib.Path({str(lock_path)!r})\n"
            f"reg_p = pathlib.Path({str(reg_path)!r})\n"
            f"ready_p = pathlib.Path({str(ready_flag)!r})\n"
            f"done_p = pathlib.Path({str(done_flag)!r})\n"
            "with open(lock_p, 'w') as fh:\n"
            "    fcntl.flock(fh, fcntl.LOCK_EX)\n"
            "    ready_p.write_text('locked')\n"
            "    time.sleep(0.35)\n"
            "    reg = json.loads(reg_p.read_text())\n"
            "    reg['workers']['child-worker'] = {'agent': 'claude', 'status': 'WORKING'}\n"
            "    tmp = reg_p.with_suffix('.child.tmp')\n"
            "    tmp.write_text(json.dumps(reg, indent=2) + '\\n')\n"
            "    tmp.replace(reg_p)\n"
            "    done_p.write_text(str(time.monotonic()))\n"
        )
        child = subprocess.Popen([sys.executable, "-c", child_code])
        try:
            deadline = time.monotonic() + 5.0
            while not ready_flag.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(ready_flag.exists(), "child process did not acquire registry.lock in time")

            t0 = time.monotonic()
            # Force PTY fallback so this test focuses purely on registry.lock cross-process exclusion
            daemon = AgentSecDaemon(self.home, host="127.0.0.1", port=0, enable_event_poller=False)
            try:
                with mock.patch("core.daemon.shutil.which", return_value=None):
                    res = launch_simulated_worker(
                        self.home,
                        engine="claude",
                        scenario="normal_lifecycle",
                        name="sim-locked-1",
                        pty_host=daemon.pty_host,
                    )
                elapsed = time.monotonic() - t0
                self.assertTrue(res["ok"])
                self.assertEqual(res["via"], "pty")
                # Must have blocked waiting for the child's flock to release
                self.assertTrue(done_flag.exists(), "launch_simulated_worker bypassed child's registry.lock")
                self.assertGreaterEqual(elapsed, 0.25)
            finally:
                daemon.stop()
        finally:
            child.wait(timeout=5.0)
        self.assertEqual(child.returncode, 0)

        final_reg = json.loads(reg_path.read_text(encoding="utf-8"))
        self.assertIn("existing", final_reg["workers"])
        self.assertIn("child-worker", final_reg["workers"])
        self.assertIn("sim-locked-1", final_reg["workers"])

    def test_corrupted_registry_json_refuses_overwrite_and_raises(self) -> None:
        reg_path = self.home / "registry.json"
        corrupted_payload = '{"focus": null, "workers": {"real-worker": {"status": "WORKING"'  # truncated JSON
        reg_path.write_text(corrupted_payload, encoding="utf-8")

        sim_sock = f"agentsec-corrupt-{os.getpid()}-{int(time.time() * 1000) % 100000}"
        self._sockets_to_clean.append(sim_sock)
        daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            sim_tmux_socket=sim_sock,
            enable_event_poller=False,
        )
        info = daemon.start(background=True)
        try:
            # 1. Direct helper raises RegistryCorruptedError and leaves corrupted file byte-for-byte intact
            with self.assertRaises(RegistryCorruptedError):
                launch_simulated_worker(
                    self.home,
                    engine="claude",
                    scenario="normal_lifecycle",
                    name="sim-corrupt-1",
                    tmux_socket=sim_sock,
                )
            self.assertEqual(reg_path.read_text(encoding="utf-8"), corrupted_payload)

            # 2. HTTP POST /api/sim/run returns 500 and NEVER degrades to `{}`
            code, _, body = _http_req(
                f"{info['url']}/api/sim/run",
                method="POST",
                token=daemon.token,
                body={"engine": "claude", "scenario": "normal_lifecycle", "name": "sim-corrupt-2"},
            )
            self.assertEqual(code, 500, f"expected 500 for corrupted registry, got {code}: {body}")
            self.assertIn("corrupted registry.json", body.get("error", ""))
            self.assertEqual(reg_path.read_text(encoding="utf-8"), corrupted_payload)

            # 3. Non-object JSON (e.g. list) is also rejected without overwriting
            list_payload = '["not-a-registry-dict"]'
            reg_path.write_text(list_payload, encoding="utf-8")
            with self.assertRaises(RegistryCorruptedError):
                launch_simulated_worker(
                    self.home,
                    engine="claude",
                    scenario="normal_lifecycle",
                    name="sim-corrupt-3",
                    tmux_socket=sim_sock,
                )
            self.assertEqual(reg_path.read_text(encoding="utf-8"), list_payload)
        finally:
            daemon.stop()

    def test_default_mode_launch_creates_window_in_existing_target_session(self) -> None:
        if not shutil.which("tmux"):
            self.skipTest("tmux binary is required")
        os.environ["TMUX_TMPDIR"] = str(self.tmux_tmpdir)
        os.environ.pop("TMUX", None)
        os.environ.pop("TMUX_PANE", None)
        env = self._clean_env()

        # Start a default-server tmux session `agentsec-main` with secretary at @0
        r_new = subprocess.run(
            ["tmux", "new-session", "-d", "-s", "agentsec-main", "-n", "secretary", "sleep 60"],
            capture_output=True,
            text=True,
            env=env,
            timeout=5.0,
            check=False,
        )
        self.assertEqual(r_new.returncode, 0, r_new.stderr)
        self._default_server_started = True

        (self.home / "config.json").write_text(
            json.dumps({"tmux_session": "agentsec-main"}),
            encoding="utf-8",
        )

        # Launch simulated worker in default mode (tmux_socket=None)
        res = launch_simulated_worker(
            self.home,
            engine="claude",
            scenario="claude_permission_gui_approve",
            name="sim-in-main",
            tmux_session="agentsec-main",
            tmux_socket=None,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["tmux_session"], "agentsec-main")
        self.assertEqual(res["tmux_socket"], "")
        self.assertNotEqual(res["window"], "@0")

        wins = subprocess.run(
            ["tmux", "list-windows", "-t", "=agentsec-main", "-F", "#{window_id} #{window_name}"],
            capture_output=True,
            text=True,
            env=env,
            timeout=5.0,
            check=False,
        ).stdout.splitlines()
        self.assertTrue(any(w == "@0 secretary" for w in wins), f"secretary @0 missing: {wins}")
        self.assertTrue(any(w == f"{res['window']} sim-in-main" for w in wins), f"sim window missing: {wins}")

        reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
        self.assertEqual(reg["workers"]["sim-in-main"]["tmux_session"], "agentsec-main")
        self.assertNotIn("tmux_socket", reg["workers"]["sim-in-main"])

        # Closing sim-in-main kills only its own window and leaves secretary @0 intact
        r_close = subprocess.run(
            [sys.executable, str(REPO / "bin" / "agentsec"), "close", "sim-in-main"],
            capture_output=True,
            text=True,
            env=env,
            timeout=15.0,
            check=False,
        )
        self.assertEqual(r_close.returncode, 0, r_close.stderr)
        wins_after = subprocess.run(
            ["tmux", "list-windows", "-t", "=agentsec-main", "-F", "#{window_id} #{window_name}"],
            capture_output=True,
            text=True,
            env=env,
            timeout=5.0,
            check=False,
        ).stdout.splitlines()
        self.assertEqual(wins_after, ["@0 secretary"])

    def test_isolated_tmux_socket_close_and_interrupt_never_kill_default_server_at0(self) -> None:
        if not shutil.which("tmux"):
            self.skipTest("tmux binary is required")
        os.environ["TMUX_TMPDIR"] = str(self.tmux_tmpdir)
        os.environ.pop("TMUX", None)
        os.environ.pop("TMUX_PANE", None)
        env = self._clean_env()

        # 1. Start a live DEFAULT tmux server (no -L) with secretary window @0
        r_def = subprocess.run(
            [
                "tmux", "new-session", "-d",
                "-s", "agentsec",
                "-n", "secretary",
                "-P", "-F", "#{window_id} #{pane_id} #{pane_pid}",
                "sleep 120",
            ],
            capture_output=True,
            text=True,
            env=env,
            timeout=5.0,
            check=False,
        )
        self.assertEqual(r_def.returncode, 0, r_def.stderr)
        self._default_server_started = True
        def_win, def_pane, def_pid = r_def.stdout.strip().split()
        self.assertEqual(def_win, "@0", f"expected default server window @0, got {def_win}")

        (self.home / "config.json").write_text(
            json.dumps({"tmux_session": "agentsec"}),
            encoding="utf-8",
        )

        # Attach a fake default-server bridge to verify daemon never routes isolated socket ops to it
        fake_default_bridge = _FakeTmuxBridge()
        fake_default_bridge.panes["%0"] = "SECRETARY_DEFAULT_PANE"

        sock1 = f"agentsec-iso1-{os.getpid()}-{int(time.time() * 1000) % 100000}"
        sock2 = f"agentsec-iso2-{os.getpid()}-{int(time.time() * 1000) % 100000}"
        self._sockets_to_clean.extend([sock1, sock2])

        daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            tmux_bridge=fake_default_bridge,
            sim_tmux_socket=sock1,
            enable_event_poller=False,
        )
        info = daemon.start(background=True)
        try:
            # 2. Launch sim worker #1 via Daemon POST /api/sim/run on isolated socket sock1 -> gets @0
            code, _, res1 = _http_req(
                f"{info['url']}/api/sim/run",
                method="POST",
                token=daemon.token,
                body={
                    "engine": "claude",
                    "scenario": "claude_permission_gui_approve",
                    "name": "sim-iso-daemon",
                },
            )
            self.assertEqual(code, 201, f"sim/run failed: {res1}")
            self.assertEqual(res1["window"], "@0")
            self.assertEqual(res1["tmux_socket"], sock1)

            reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
            self.assertEqual(reg["workers"]["sim-iso-daemon"]["tmux_socket"], sock1)
            self.assertEqual(reg["workers"]["sim-iso-daemon"]["tmux_session"], "agentsec")
            self.assertEqual(reg["workers"]["sim-iso-daemon"]["window"], "@0")

            # Verify daemon turns/interrupt/tui-action do NOT hit default-server bridge
            code_t, _, turns_res = _http_req(
                f"{info['url']}/api/sessions/sim-iso-daemon/turns",
                token=daemon.token,
            )
            self.assertEqual(code_t, 200)
            self.assertNotIn("SECRETARY_DEFAULT_PANE", json.dumps(turns_res))

            code_int, _, int_res = _http_req(
                f"{info['url']}/api/sessions/sim-iso-daemon/control",
                method="POST",
                token=daemon.token,
                body={"action": "interrupt"},
            )
            self.assertEqual(code_int, 200, int_res)
            self.assertEqual(fake_default_bridge.send_keys_calls, [])

            # 3. Close sim worker #1 via Daemon control_session('close')
            code_c1, _, close_res1 = _http_req(
                f"{info['url']}/api/sessions/sim-iso-daemon/control",
                method="POST",
                token=daemon.token,
                body={"action": "close"},
            )
            self.assertEqual(code_c1, 200, close_res1)
            self.assertTrue(close_res1["ok"], close_res1)

            # Assert sim-iso-daemon removed from registry and its isolated @0 window is gone
            reg_after1 = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
            self.assertNotIn("sim-iso-daemon", reg_after1["workers"])
            iso1_wins = subprocess.run(
                ["tmux", "-L", sock1, "list-windows", "-a", "-F", "#{window_id}"],
                capture_output=True,
                text=True,
                env=env,
                timeout=5.0,
                check=False,
            )
            self.assertNotIn("@0", iso1_wins.stdout.split())

            # Assert default server's @0 (secretary) is 100% ALIVE and UNTOUCHED!
            def_check1 = subprocess.run(
                ["tmux", "display-message", "-p", "-t", "=agentsec:@0", "#{window_id} #{window_name} #{pane_pid}"],
                capture_output=True,
                text=True,
                env=env,
                timeout=5.0,
                check=False,
            )
            self.assertEqual(def_check1.returncode, 0, f"DEFAULT SERVER @0 WAS KILLED! {def_check1.stderr}")
            self.assertEqual(def_check1.stdout.strip(), f"@0 secretary {def_pid}")

            # 4. Launch sim worker #2 via CLI `agentsec sim --socket sock2` -> gets @0 on sock2
            r_sim2 = subprocess.run(
                [
                    sys.executable, str(REPO / "bin" / "agentsec"),
                    "sim", "claude", "claude_permission_gui_approve",
                    "--name", "sim-iso-cli",
                    "--socket", sock2,
                    "--json",
                ],
                capture_output=True,
                text=True,
                env=env,
                timeout=15.0,
                check=False,
            )
            self.assertEqual(r_sim2.returncode, 0, r_sim2.stderr)
            sim2_out = json.loads(r_sim2.stdout)
            self.assertEqual(sim2_out["window"], "@0")
            self.assertEqual(sim2_out["tmux_socket"], sock2)

            # Test CLI `agentsec interrupt sim-iso-cli` targets sock2
            r_int2 = subprocess.run(
                [sys.executable, str(REPO / "bin" / "agentsec"), "interrupt", "sim-iso-cli"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15.0,
                check=False,
            )
            self.assertEqual(r_int2.returncode, 0, r_int2.stderr)

            # 5. Close sim worker #2 via CLI `agentsec close sim-iso-cli`
            r_close2 = subprocess.run(
                [sys.executable, str(REPO / "bin" / "agentsec"), "close", "sim-iso-cli"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15.0,
                check=False,
            )
            self.assertEqual(r_close2.returncode, 0, r_close2.stderr)

            reg_after2 = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
            self.assertNotIn("sim-iso-cli", reg_after2["workers"])
            iso2_wins = subprocess.run(
                ["tmux", "-L", sock2, "list-windows", "-a", "-F", "#{window_id}"],
                capture_output=True,
                text=True,
                env=env,
                timeout=5.0,
                check=False,
            )
            self.assertNotIn("@0", iso2_wins.stdout.split())

            # Assert default server's @0 (secretary) is STILL 100% ALIVE and UNTOUCHED!
            def_check2 = subprocess.run(
                ["tmux", "display-message", "-p", "-t", "=agentsec:@0", "#{window_id} #{window_name} #{pane_pid}"],
                capture_output=True,
                text=True,
                env=env,
                timeout=5.0,
                check=False,
            )
            self.assertEqual(def_check2.returncode, 0, f"DEFAULT SERVER @0 WAS KILLED BY CLI CLOSE! {def_check2.stderr}")
            self.assertEqual(def_check2.stdout.strip(), f"@0 secretary {def_pid}")
        finally:
            daemon.stop()

    def test_pty_fallback_close_removes_registry_broadcasts_and_allows_relaunch(self) -> None:
        daemon = AgentSecDaemon(self.home, host="127.0.0.1", port=0, enable_event_poller=False)
        info = daemon.start(background=True)
        ws = _MiniWsClient("127.0.0.1", daemon.port, f"/ws/events?token={daemon.token}")
        try:
            self.assertEqual(ws.recv_json(timeout=3.0)["type"], "hello")

            # Force PTY fallback by hiding tmux binary
            with mock.patch("core.daemon.shutil.which", return_value=None):
                code, _, res = _http_req(
                    f"{info['url']}/api/sim/run",
                    method="POST",
                    token=daemon.token,
                    body={
                        "engine": "claude",
                        "scenario": "claude_permission_gui_approve",
                        "name": "sim-pty-relaunch",
                    },
                )
                self.assertEqual(code, 201, f"PTY sim/run failed: {res}")
                self.assertEqual(res["via"], "pty")
                self.assertEqual(res["window"], "")

                seen_launched = False
                for _ in range(5):
                    ev_launch = ws.recv_json(timeout=3.0)
                    if ev_launch.get("type") == "state.updated":
                        seen_launched = True
                        break
                self.assertTrue(seen_launched, "expected state.updated WS event on PTY launch")

                reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
                self.assertIn("sim-pty-relaunch", reg["workers"])
                self.assertEqual(reg["workers"]["sim-pty-relaunch"]["via"], "pty")

                # While running, duplicate name must return 409 Conflict
                code_dup, _, _ = _http_req(
                    f"{info['url']}/api/sim/run",
                    method="POST",
                    token=daemon.token,
                    body={
                        "engine": "claude",
                        "scenario": "claude_permission_gui_approve",
                        "name": "sim-pty-relaunch",
                    },
                )
                self.assertEqual(code_dup, 409)

                # Close via control_session('close')
                code_c, _, close_res = _http_req(
                    f"{info['url']}/api/sessions/sim-pty-relaunch/control",
                    method="POST",
                    token=daemon.token,
                    body={"action": "close"},
                )
                self.assertEqual(code_c, 200, close_res)
                self.assertTrue(close_res["ok"])
                self.assertEqual(close_res["via"], "pty")

                # Registry entry must be synchronously deleted (no zombie entry)
                reg_after = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
                self.assertNotIn("sim-pty-relaunch", reg_after["workers"])
                self.assertIsNone(daemon.pty_host.get_session("sim-pty-relaunch"))

                # WS must receive state.updated with sim-pty-relaunch removed
                seen_removed = False
                for _ in range(10):
                    ev = ws.recv_json(timeout=3.0)
                    if ev.get("type") == "state.updated":
                        names = [s["name"] for s in ev["payload"]["state"]["sessions"]]
                        if "sim-pty-relaunch" not in names:
                            seen_removed = True
                            break
                self.assertTrue(seen_removed, "expected state.updated WS event without closed PTY worker")

                # Immediate relaunch with the exact same name must succeed (201, NOT 409!)
                code_re, _, res_re = _http_req(
                    f"{info['url']}/api/sim/run",
                    method="POST",
                    token=daemon.token,
                    body={
                        "engine": "claude",
                        "scenario": "claude_permission_gui_approve",
                        "name": "sim-pty-relaunch",
                    },
                )
                self.assertEqual(code_re, 201, f"relaunch after PTY close failed: {res_re}")
                self.assertEqual(res_re["via"], "pty")

                # Clean close again
                code_c2, _, _ = _http_req(
                    f"{info['url']}/api/sessions/sim-pty-relaunch/control",
                    method="POST",
                    token=daemon.token,
                    body={"action": "close"},
                )
                self.assertEqual(code_c2, 200)
        finally:
            ws.close()
            daemon.stop()


class TestDaemonV1SecretaryLiveAgyResolution(unittest.TestCase):
    """Regression tests for live `secretary` session/model/steps/pagination resolution:
    - Resolves `agy` secretary conversation via `agy-secretary-state.json` & `secretary.session`
      when `registry.json` has no `"secretary"` key, never falling back to stale `reports/secretary.log`.
    - Extracts real human-readable `agy` model (TUI status bar / transcript / `agy_secretary_model`),
      never displaying leftover Claude `deepseek-flash[1m]` from `config.json` (falls back to `default`).
    - `GET /api/sessions/secretary/turns?limit=N` returns `turns[-N:]` (latest N) without `after`,
      and forward delta after `after` when `after` is supplied.
    - `GET /api/sessions/secretary/inspector` never treats `=== <ts> reminder` in `reports/secretary.log` as `steps`.
    """

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="agentsec-v1-sec-live-")
        self.root = Path(self.tmp.name)
        self.home = self.root / "state"
        self.agy_dir = self.root / "agy"
        self.claude_custom_dir = self.root / "custom-claude"
        self.home.mkdir(parents=True, exist_ok=True)
        self.fake_tmux = _FakeTmuxBridge(version=(3, 6))

        self.conv_id = "05a90211-9980-45b5-a5ea-4ebfff5d0847"
        self.transcript_path = (
            self.agy_dir / "brain" / self.conv_id / ".system_generated" / "logs" / "transcript.jsonl"
        )
        self.transcript_path.parent.mkdir(parents=True, exist_ok=True)

        # Seed stale `reports/secretary.log` full of old reminders (must NEVER pollute turns or steps!)
        rep_dir = self.home / "reports"
        rep_dir.mkdir(parents=True, exist_ok=True)
        (rep_dir / "secretary.log").write_text(
            "=== 2026-11-28T18:19:31+08:00 shelved\n"
            "session a83154d1, old claude session\n"
            "=== 2026-12-01T10:00:09+08:00 reminder\n"
            "陈年定时提醒 1\n"
            "=== 2026-12-19T12:34:24+08:00 reminder\n"
            "陈年定时提醒 2\n",
            encoding="utf-8",
        )

        # Seed real config.json with leftover Claude `secretary_model: "deepseek-flash[1m]"`
        (self.home / "config.json").write_text(
            json.dumps({
                "secretary_name": "secretary",
                "secretary_agent": "agy",
                "secretary_model": "deepseek-flash[1m]",
                "agy_secretary_model": "gemini-4-neon-high",
                "claude_config_dir": str(self.claude_custom_dir),
            }),
            encoding="utf-8",
        )
        # Real registry.json only tracks workers, NOT secretary
        (self.home / "registry.json").write_text(
            json.dumps({"focus": None, "workers": {}}),
            encoding="utf-8",
        )
        (self.home / "agy-secretary-state.json").write_text(
            json.dumps({
                "pid": os.getpid(),
                "session_id": self.conv_id,
                "status": "idle",
                "pane": "%0",
            }),
            encoding="utf-8",
        )
        (self.home / "secretary.session").write_text(self.conv_id + "\n", encoding="utf-8")

        # Seed 4 conversation turns + 1 silent internal round + SessionStart hook in agy transcript.jsonl
        rows = [
            {
                "step_index": 0,
                "type": "USER_INPUT",
                "created_at": "2026-12-23T04:10:00Z",
                "content": "<USER_REQUEST>第一轮提问</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
            },
            {
                "step_index": 1,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-23T04:10:00Z",
                "content": (
                    "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n"
                    "<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\n"
                    "# 你是 AgentSec 秘书\n</SYSTEM_MESSAGE>"
                ),
            },
            {
                "step_index": 2,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:10:05Z",
                "model": "gemini-4-neon-high",
                "content": "第一轮回答",
            },
            # Silent internal background check -> must be filtered out
            {
                "step_index": 3,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-23T04:20:00Z",
                "content": (
                    "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n"
                    "<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n"
                    "[agentsec 进度] 仅同步进度\n</SYSTEM_MESSAGE>"
                ),
            },
            {
                "step_index": 4,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:20:02Z",
                "model": "gemini-4-carbon-high",
                "tool_calls": [
                    {"id": "tc-silent", "name": "run_command", "args": {"CommandLine": "agentsec silent"}},
                ],
            },
            {
                "step_index": 5,
                "type": "USER_INPUT",
                "created_at": "2026-12-23T04:30:51Z",
                "content": "<USER_REQUEST>我怎么找不到当前的对话</USER_REQUEST>",
            },
            {
                "step_index": 6,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-23T04:31:00Z",
                "model": "gemini-4-carbon-high",
                "content": "正在修复秘书实时对话流加载。",
            },
        ]
        with open(self.transcript_path, "w", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(r, ensure_ascii=False) + "\n")

        self.streamer = TranscriptStreamer(
            state_dir=self.home,
            agy_dir=self.agy_dir,
            claude_dir=self.root / "default-claude",
            codex_dir=self.root / "codex",
        )
        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=self.streamer,
            tmux_bridge=self.fake_tmux,
            enable_event_poller=False,
        )
        self.info = self.daemon.start(background=True)
        self.base = self.info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_secretary_agy_live_turns_model_pagination_and_clean_inspector_steps(self) -> None:
        # 1. Unified state resolves `Gemini Carbon (High)` from transcript, NOT `deepseek-flash[1m]`
        code, _, state = _http_req(f"{self.base}/api/state", token=self.token)
        self.assertEqual(code, 200)
        sec = next(s for s in state["sessions"] if s["name"] == "secretary")
        self.assertEqual(sec["engine"], "agy")
        self.assertEqual(sec["model"], "Gemini Carbon (High)")
        self.assertNotEqual(sec["model"], "deepseek-flash[1m]")

        # If TUI statusbar has an even newer live model, TUI statusbar wins
        self.fake_tmux.panes["%0"] = (
            "──────────────────────────────────────────────\n"
            "> \n"
            "──────────────────────────────────────────────\n"
            "Gemini Helium (XHigh) │ ctx 42% │ ⛁ 90%\n"
        )
        code, _, latest_two = _http_req(
            f"{self.base}/api/sessions/secretary/turns?limit=2",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertEqual(latest_two["live_model"], "Gemini Helium (XHigh)")
        # Returns LATEST 2 turns (`turns[-2:]`), NOT oldest 2 and NOT stale reports/secretary.log!
        self.assertEqual([t["turn_id"] for t in latest_two["turns"]], ["agy-step-5", "agy-step-6"])
        self.assertIn("我怎么找不到当前的对话", latest_two["turns"][0]["blocks"][0]["raw_markdown"])
        self.assertNotIn("陈年定时提醒", json.dumps(latest_two, ensure_ascii=False))

        # Forward incremental `after=agy-step-0` returns turns after step-0
        code, _, after_res = _http_req(
            f"{self.base}/api/sessions/secretary/turns?after=agy-step-0&limit=2",
            token=self.token,
        )
        self.assertEqual(code, 200)
        self.assertEqual([t["turn_id"] for t in after_res["turns"]], ["agy-step-2", "agy-step-5"])

        # Inspector steps must NOT synthesize fake `=== ... reminder` steps from reports/secretary.log
        code, _, insp = _http_req(f"{self.base}/api/sessions/secretary/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(insp["steps"], [])
        self.assertEqual(insp["worker_meta"]["model"], "Gemini Helium (XHigh)")

    def test_secretary_agy_falls_back_to_default_when_no_agy_model_and_claude_custom_dir(self) -> None:
        # Remove TUI screen, transcript, and agy_secretary_model while keeping Claude's deepseek-flash[1m]
        self.fake_tmux.panes.clear()
        self.daemon._last_tui_models.clear()
        self.transcript_path.unlink(missing_ok=True)
        (self.home / "config.json").write_text(
            json.dumps({
                "secretary_agent": "agy",
                "secretary_model": "deepseek-flash[1m]",
            }),
            encoding="utf-8",
        )
        code, _, state = _http_req(f"{self.base}/api/state", token=self.token)
        self.assertEqual(code, 200)
        sec = next(s for s in state["sessions"] if s["name"] == "secretary")
        self.assertEqual(sec["model"], "default")

        # Even when active agy transcript doesn't exist yet, turns returns [] rather than stale secretary.log
        code, _, turns_empty = _http_req(f"{self.base}/api/sessions/secretary/turns", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(turns_empty["turns"], [])

        # Switch config to Claude secretary with custom `claude_config_dir` + `secretary.session`
        claude_sid = "claude-sec-uuid-99"
        c_proj = self.claude_custom_dir / "projects" / "-home-mr--agentsec"
        c_proj.mkdir(parents=True, exist_ok=True)
        (c_proj / f"{claude_sid}.jsonl").write_text(
            json.dumps({"type": "user", "uuid": "u1", "message": {"content": "Claude 秘书你好"}}) + "\n"
            + json.dumps({"type": "assistant", "uuid": "a1", "message": {"model": "claude-opus-4-6", "content": "在的！"}}) + "\n",
            encoding="utf-8",
        )
        (self.home / "secretary.session").write_text(claude_sid + "\n", encoding="utf-8")
        (self.home / "config.json").write_text(
            json.dumps({
                "secretary_agent": "claude",
                "secretary_model": "claude-opus-4-6",
                "claude_config_dir": str(self.claude_custom_dir),
            }),
            encoding="utf-8",
        )
        code, _, c_turns = _http_req(f"{self.base}/api/sessions/secretary/turns", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(len(c_turns["turns"]), 2)
        self.assertIn("Claude 秘书你好", c_turns["turns"][0]["blocks"][0]["raw_markdown"])


class TestDaemonModelsEndpointAndValidation(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "agentsec_home"
        self.home.mkdir(parents=True, exist_ok=True)
        self.user_home = self.root / "user_home"
        self.user_home.mkdir(parents=True, exist_ok=True)
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir(parents=True, exist_ok=True)

        self._orig_env = os.environ.copy()
        os.environ["HOME"] = str(self.user_home)
        os.environ["PATH"] = str(self.bin_dir)
        os.environ.pop("CLAUDE_CONFIG_DIR", None)
        os.environ.pop("CODEX_HOME", None)

        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            enable_event_poller=False,
        )
        info = self.daemon.start(background=True)
        self.base = info["url"]
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        os.environ.clear()
        os.environ.update(self._orig_env)
        self.tmp.cleanup()

    def test_model_regex_accepts_display_names_and_parameterized_models_and_preserves_config_json(self) -> None:
        cfg_path = self.home / "config.json"
        initial_cfg = {
            "secretary_agent": "agy",
            "agy_max_running": 4,
            "worker_model": "deepseek-flash[1m]",
            "dashboard": True,
            "hosts": {"syd": {"ssh": "dev@51.161.160.169"}},
        }
        cfg_path.write_text(json.dumps(initial_cfg, indent=2) + "\n", encoding="utf-8")
        os.chmod(cfg_path, 0o600)

        valid_models = (
            "Gemini Carbon (High)",
            "Gemini Neon (High)",
            "claude-sonnet-4-5",
            "gpt-5.6-sol",
            "gemini-4-neon[context=1m,reasoning_effort=high]",
            "claude-sonnet-5-5-high",
            "default",
        )
        for valid_m in valid_models:
            code, _, res = _http_req(
                f"{self.base}/api/sessions/secretary/control",
                method="POST",
                token=self.token,
                body={"action": "model", "model": valid_m},
            )
            self.assertEqual(code, 200, f"expected 200 for valid model={valid_m!r}, got {code}: {res}")
            self.assertTrue(res["ok"])

        saved = json.loads(cfg_path.read_text(encoding="utf-8"))
        for k, v in initial_cfg.items():
            self.assertEqual(saved.get(k), v, f"config key {k!r} was not preserved")
        self.assertIsNone(saved.get("agy_secretary_model"))
        self.assertEqual(stat.S_IMODE(cfg_path.stat().st_mode), 0o600)

        for bad_m in ("", "   ", "--force", "-m", "opus;id", "opus|cat", "opus\nwhoami", "$(id)", "`id`"):
            code, _, _ = _http_req(
                f"{self.base}/api/sessions/secretary/control",
                method="POST",
                token=self.token,
                body={"action": "model", "model": bad_m},
            )
            self.assertEqual(code, 400, f"expected 400 for invalid model={bad_m!r}")

    def test_get_models_auth_validation_live_cli_probes_ttl_cache_and_offline_fallbacks(self) -> None:
        # 1. Auth required; query-string token rejected (`allow_query=False`)
        code_no_auth, _, _ = _http_req(f"{self.base}/api/models")
        self.assertEqual(code_no_auth, 401)
        code_q_tok, _, _ = _http_req(f"{self.base}/api/models?token={self.token}")
        self.assertEqual(code_q_tok, 401)

        # 2. Invalid ?engine=... rejected with 400
        code_bad_eng, _, _ = _http_req(f"{self.base}/api/models?engine=invalid_eng", token=self.token)
        self.assertEqual(code_bad_eng, 400)

        # 3. With no CLIs installed in isolated PATH/HOME, all 4 engines gracefully fall back
        code_fb, _, fb_res = _http_req(f"{self.base}/api/models", token=self.token)
        self.assertEqual(code_fb, 200)
        self.assertTrue(fb_res["ok"])
        for eng in ("agy", "claude", "codex", "cursor"):
            info = fb_res["engines"][eng]
            self.assertFalse(info["installed"], f"expected installed=False for {eng}")
            self.assertEqual(info["source"], "fallback")
            self.assertGreater(len(info["models"]), 2)
            self.assertTrue(any(m["id"] == "default" for m in info["models"]))

        # 4. Install deterministic non-LLM CLI shims & local metadata, then refresh
        agy_count_file = self.root / "agy_calls.txt"
        agy_extra_file = self.root / "agy_extra.txt"
        python_exe = sys.executable

        agy_shim = self.bin_dir / "agy"
        agy_shim.write_text(
            f"#!{python_exe}\n"
            "import pathlib, sys\n"
            "assert sys.argv[1:] == ['models'], f'unexpected args: {sys.argv}'\n"
            f"p = pathlib.Path({str(agy_count_file)!r})\n"
            "n = int(p.read_text()) if p.exists() else 0\n"
            "p.write_text(str(n + 1))\n"
            "sys.stderr.write('Fetching available models...\\n')\n"
            "print('gemini-4-neon-high\\tGemini Neon (High)')\n"
            "print('gemini-4-carbon-high\\tGemini Carbon (High)')\n"
            "print('gemini-helium-high\\tGemini Helium (High)')\n"
            "print('gemini-pro-orchestrator-neon\\tOrchestrator (Neon)')\n"
            f"ex = pathlib.Path({str(agy_extra_file)!r})\n"
            "if ex.exists():\n"
            "    print(ex.read_text().strip())\n",
            encoding="utf-8",
        )
        os.chmod(agy_shim, 0o755)

        agent_shim = self.bin_dir / "agent"
        agent_shim.write_text(
            f"#!{python_exe}\n"
            "import sys\n"
            "assert sys.argv[1:] == ['--list-models']\n"
            "print('Available models\\n')\n"
            "print('auto - Auto (default)')\n"
            "print('gpt-5.6-sol-high - GPT-5.6 Sol 1M High\\u200b\\u200b')\n"
            "print('gemini-4-neon-high - Gemini Neon High')\n",
            encoding="utf-8",
        )
        os.chmod(agent_shim, 0o755)

        claude_shim = self.bin_dir / "claude"
        claude_shim.write_text(
            f"#!{python_exe}\n"
            '# Embedded catalog fixture: [{id:"claude-sonnet-5-5",family:"sonnet",display_name:"Sonnet 5.5"},'
            '{id:"claude-opus-5-5",family:"opus",display_name:"Opus 5.5"},'
            '{id:"claude-fable-5-2",family:"fable",display_name:"Fable 5.2"},'
            '{id:"claude-haiku-5-5",family:"haiku",display_name:"Haiku 5.5"}],'
            'latest_per_family:{fable:"claude-fable-5-2",opus:"claude-opus-5-5",sonnet:"claude-sonnet-5-5",haiku:"claude-haiku-5-5"}\n',
            encoding="utf-8",
        )
        os.chmod(claude_shim, 0o755)

        claude_dir = self.user_home / ".claude"
        claude_dir.mkdir(parents=True, exist_ok=True)
        (claude_dir / "settings.json").write_text(
            json.dumps({"model": "deepseek-flash[1m]"}),
            encoding="utf-8",
        )

        codex_dir = self.user_home / ".codex"
        codex_dir.mkdir(parents=True, exist_ok=True)
        (codex_dir / "config.toml").write_text('model = "gpt-5.3-codex-high"\n', encoding="utf-8")
        (codex_dir / "models_cache.json").write_text(
            json.dumps({
                "models": [
                    {"slug": "gpt-5.3-codex-high", "display_name": "GPT-5.3 Codex High"},
                    {"slug": "gpt-6.1-sol", "display_name": "GPT-6.1 Sol"},
                ]
            }),
            encoding="utf-8",
        )

        (self.home / "config.json").write_text(
            json.dumps({
                "secretary_agent": "agy",
                "agy_secretary_model": "gemini-4-carbon-high",
                "cursor_worker_model": "gemini-4-neon[context=1m,reasoning_effort=high]",
            }),
            encoding="utf-8",
        )

        code_live, _, live_res = _http_req(f"{self.base}/api/models?refresh=1", token=self.token)
        self.assertEqual(code_live, 200)

        agy_info = live_res["engines"]["agy"]
        self.assertTrue(agy_info["installed"])
        self.assertEqual(agy_info["source"], "cli")
        self.assertEqual(agy_info["default_model"], "gemini-4-carbon-high")
        agy_by_id = {m["id"]: m for m in agy_info["models"]}
        self.assertEqual(agy_by_id["gemini-helium-high"]["label"], "Gemini Helium (High)")
        self.assertEqual(agy_by_id["gemini-pro-orchestrator-neon"]["label"], "Orchestrator (Neon)")
        self.assertTrue(agy_by_id["gemini-4-carbon-high"]["is_default"])
        self.assertEqual(int(agy_count_file.read_text()), 1)

        cur_info = live_res["engines"]["cursor"]
        self.assertTrue(cur_info["installed"])
        self.assertEqual(cur_info["source"], "cli")
        cur_by_id = {m["id"]: m for m in cur_info["models"]}
        # Zero-width spaces stripped and parameterized config default merged
        self.assertEqual(cur_by_id["gpt-5.6-sol-high"]["label"], "GPT-5.6 Sol 1M High")
        self.assertIn("gemini-4-neon[context=1m,reasoning_effort=high]", cur_by_id)
        self.assertTrue((self.home / "cursor-models.json").is_file())

        claude_info = live_res["engines"]["claude"]
        self.assertTrue(claude_info["installed"])
        self.assertEqual(claude_info["source"], "cli_catalog")
        claude_by_id = {m["id"]: m for m in claude_info["models"]}
        self.assertEqual(claude_by_id["opus"]["label"], "Claude Opus (Opus 5.5)")
        self.assertIn("claude-fable-5-2", claude_by_id)
        self.assertIn("deepseek-flash[1m]", claude_by_id)

        codex_info = live_res["engines"]["codex"]
        self.assertEqual(codex_info["source"], "cache")
        self.assertEqual(codex_info["default_model"], "gpt-5.3-codex-high")
        codex_by_id = {m["id"]: m for m in codex_info["models"]}
        self.assertEqual(codex_by_id["gpt-6.1-sol"]["label"], "GPT-6.1 Sol")

        # 5. Subsequent single-engine query hits in-memory TTL cache without spawning subprocess
        agy_extra_file.write_text("claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n", encoding="utf-8")
        code_cached, _, cached_agy = _http_req(f"{self.base}/api/models?engine=agy", token=self.token)
        self.assertEqual(code_cached, 200)
        self.assertEqual(cached_agy["engine"], "agy")
        self.assertEqual(int(agy_count_file.read_text()), 1)
        self.assertNotIn("claude-sonnet-5-5-high", {m["id"] for m in cached_agy["models"]})

        # 6. Explicit refresh=1 re-probes CLI and picks up the new model
        code_ref, _, refreshed_agy = _http_req(
            f"{self.base}/api/models?engine=agy&refresh=1",
            token=self.token,
        )
        self.assertEqual(code_ref, 200)
        self.assertEqual(int(agy_count_file.read_text()), 2)
        self.assertIn("claude-sonnet-5-5-high", {m["id"] for m in refreshed_agy["models"]})


class TestWorkerSubtasksInspectorAndPolling(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "agentsec"
        self.home.mkdir(parents=True, exist_ok=True)
        self.agy_dir = self.root / "agy"
        self.claude_dir = self.root / "claude"
        self.codex_dir = self.root / "codex"
        self.work_dir = self.root / "repo"
        self.work_dir.mkdir(parents=True, exist_ok=True)

        # 1. Claude worker transcript with TodoWrite + Agent + disk subagent
        self.claude_sid = "claude-w-sub-1"
        c_proj = self.claude_dir / "projects" / "repo"
        c_proj.mkdir(parents=True, exist_ok=True)
        self.claude_tpath = c_proj / f"{self.claude_sid}.jsonl"
        self.claude_tpath.write_text(
            "\n".join([
                json.dumps({
                    "type": "assistant",
                    "uuid": "ca1",
                    "timestamp": "2026-12-23T12:00:00Z",
                    "message": {
                        "content": [
                            {
                                "type": "tool_use",
                                "id": "tu-todo",
                                "name": "TodoWrite",
                                "input": {
                                    "todos": [
                                        {"content": "Audit inspector API", "status": "completed"},
                                        {"content": "Render subtasks panel", "status": "in_progress"},
                                    ]
                                },
                            },
                            {
                                "type": "tool_use",
                                "id": "tu-sub",
                                "name": "Agent",
                                "input": {
                                    "description": "Verify UI hierarchy",
                                    "subagent_type": "Explore",
                                    "prompt": "Check SessionSidebar",
                                },
                            },
                        ]
                    },
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        disk_sub_dir = c_proj / self.claude_sid / "subagents"
        disk_sub_dir.mkdir(parents=True, exist_ok=True)
        (disk_sub_dir / "agent-disk99.jsonl").write_text('{"type":"assistant"}\n', encoding="utf-8")

        # 2. Agy worker transcript with update_steps + invoke_subagent
        self.agy_sid = "agy-w-sub-2"
        a_log = self.agy_dir / "brain" / self.agy_sid / ".system_generated" / "logs"
        a_log.mkdir(parents=True, exist_ok=True)
        self.agy_tpath = a_log / "transcript.jsonl"
        self.agy_tpath.write_text(
            "\n".join([
                json.dumps({
                    "step_index": 0,
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-23T12:05:00Z",
                    "content": "Dispatching researcher.",
                    "tool_calls": [
                        {
                            "id": "ag-st",
                            "name": "update_steps",
                            "args": {
                                "steps": [
                                    {"title": "Trace daemon", "status": "done"},
                                    {"title": "Patch React UI", "status": "in_progress"},
                                ]
                            },
                        },
                        {
                            "id": "ag-sub",
                            "name": "invoke_subagent",
                            "args": {
                                "TypeName": "research",
                                "Role": "Frontend Auditor",
                                "Prompt": "Audit ComposerBar",
                            },
                        },
                    ],
                }),
            ]) + "\n",
            encoding="utf-8",
        )

        # 3. Registry with parent -> child -> grandchild delegation chain
        (self.home / "registry.json").write_text(
            json.dumps({
                "workers": {
                    "w-claude": {
                        "agent": "claude",
                        "dir": str(self.work_dir),
                        "status": "PROGRESS",
                        "session": self.claude_sid,
                    },
                    "w-child": {
                        "agent": "codex",
                        "dir": str(self.work_dir),
                        "status": "PROGRESS",
                        "delegated_by": "w-claude",
                        "task": "Parse sub-frames",
                    },
                    "w-grandchild": {
                        "agent": "claude",
                        "dir": str(self.work_dir),
                        "status": "PROGRESS",
                        "delegated_by": "w-child",
                        "task": "Check leaf edge case",
                    },
                    "w-agy": {
                        "agent": "agy",
                        "dir": str(self.work_dir),
                        "status": "PROGRESS",
                        "session": self.agy_sid,
                    },
                }
            }),
            encoding="utf-8",
        )

        self.daemon = AgentSecDaemon(
            self.home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=TranscriptStreamer(
                state_dir=self.home,
                agy_dir=self.agy_dir,
                claude_dir=self.claude_dir,
                codex_dir=self.codex_dir,
            ),
            enable_event_poller=False,
        )
        self.daemon.start()
        self.base = self.daemon.url
        self.token = self.daemon.token

    def tearDown(self) -> None:
        self.daemon.stop()
        self.tmp.cleanup()

    def test_claude_and_agy_worker_inspectors_expose_steps_subtasks_and_children_and_poll_broadcasts(self) -> None:
        # 1. Claude worker inspector exposes TodoWrite steps, Agent + disk subagents, AND delegated child with grandchild count
        code, _, c_insp = _http_req(f"{self.base}/api/sessions/w-claude/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(
            [(s["title"], s["status"]) for s in c_insp["steps"]],
            [("Audit inspector API", "done"), ("Render subtasks panel", "in_progress")],
        )
        sub_titles = {s["title"] for s in c_insp["subtasks"]}
        self.assertIn("Verify UI hierarchy", sub_titles)
        self.assertTrue(any("disk99" in s["id"] for s in c_insp["subtasks"]))
        self.assertEqual(len(c_insp["children"]), 1)
        self.assertEqual(c_insp["children"][0]["name"], "w-child")
        self.assertEqual(c_insp["children"][0]["children_count"], 1)

        # 2. Agy worker inspector exposes update_steps + invoke_subagent subtasks
        code, _, a_insp = _http_req(f"{self.base}/api/sessions/w-agy/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(
            [(s["title"], s["status"]) for s in a_insp["steps"]],
            [("Trace daemon", "done"), ("Patch React UI", "in_progress")],
        )
        self.assertEqual(len(a_insp["subtasks"]), 1)
        self.assertEqual(a_insp["subtasks"][0]["title"], "Frontend Auditor")
        self.assertEqual(a_insp["subtasks"][0]["status"], "running")

        # 3. /api/state exposes cached subtask_count / active_subtask_count for sidebar badges
        code, _, state = _http_req(f"{self.base}/api/state", token=self.token)
        self.assertEqual(code, 200)
        by_name = {s["name"]: s for s in state["sessions"]}
        self.assertGreaterEqual(by_name["w-claude"]["subtask_count"], 2)
        self.assertEqual(by_name["w-agy"]["subtask_count"], 1)
        self.assertEqual(by_name["w-agy"]["active_subtask_count"], 1)

        # 4. Poller broadcasts `inspector.updated` when a worker appends new steps/subtasks
        captured: list[dict[str, Any]] = []
        orig_broadcast = self.daemon.broadcast_event
        def _capture(ev_type: str, payload: Mapping[str, Any], *, session: Optional[str] = None) -> dict[str, Any]:
            ev = {"type": ev_type, "session": session, "payload": dict(payload)}
            captured.append(ev)
            return ev

        with self.daemon._ws_lock:
            self.daemon._event_clients.append(object())  # type: ignore[arg-type]
        try:
            self.daemon.broadcast_event = _capture  # type: ignore[method-assign]
            with open(self.agy_tpath, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-23T12:06:00Z",
                    "content": "Completed UI patch.",
                    "tool_calls": [
                        {
                            "id": "ag-st2",
                            "name": "update_steps",
                            "args": {
                                "steps": [
                                    {"title": "Trace daemon", "status": "done"},
                                    {"title": "Patch React UI", "status": "done"},
                                ]
                            },
                        }
                    ],
                }) + "\n")
            self.daemon._poll_once({})
        finally:
            self.daemon.broadcast_event = orig_broadcast  # type: ignore[method-assign]
            with self.daemon._ws_lock:
                self.daemon._event_clients.clear()

        insp_events = [e for e in captured if e["type"] == "inspector.updated" and e.get("session") == "w-agy"]
        self.assertTrue(insp_events)
        self.assertEqual(insp_events[-1]["payload"]["steps"][1]["status"], "done")

    def test_symlink_safety_turns_parity_and_poller_cache_hygiene(self) -> None:
        # 1. Symlink escape & broken symlink inside Claude subagents dir must be safely ignored
        outside = self.root / "secret.jsonl"
        outside.write_text('{"secret":true}\n', encoding="utf-8")
        disk_sub_dir = self.claude_dir / "projects" / "repo" / self.claude_sid / "subagents"
        (disk_sub_dir / "agent-escape.jsonl").symlink_to(outside)
        (disk_sub_dir / "agent-broken.jsonl").symlink_to(self.root / "does-not-exist.jsonl")
        (disk_sub_dir / "agent-dir.jsonl").mkdir(exist_ok=True)

        # Both /inspector AND /turns must include valid disk99 and exclude symlink/dir entries
        code, _, c_insp = _http_req(f"{self.base}/api/sessions/w-claude/inspector", token=self.token)
        self.assertEqual(code, 200)
        insp_ids = {s["id"] for s in c_insp["subtasks"]}
        self.assertIn("disk99", insp_ids)
        self.assertNotIn("escape", insp_ids)
        self.assertNotIn("broken", insp_ids)
        self.assertNotIn("dir", insp_ids)

        code, _, c_turns = _http_req(f"{self.base}/api/sessions/w-claude/turns", token=self.token)
        self.assertEqual(code, 200)
        turns_ids = {s["id"] for s in c_turns["live_subtasks"]}
        self.assertEqual(turns_ids, insp_ids)

        # 2. Symlink task.md escaping worker dir must NOT be read as steps
        wdir = self.home / "workers" / "w-child"
        wdir.mkdir(parents=True, exist_ok=True)
        outside_task = self.root / "outside_task.md"
        outside_task.write_text("- [ ] leaked secret step\n", encoding="utf-8")
        (wdir / "task.md").symlink_to(outside_task)
        code, _, ch_insp = _http_req(f"{self.base}/api/sessions/w-child/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(ch_insp["steps"], [])

        # Replace symlink with normal local task.md -> parsed properly
        (wdir / "task.md").unlink()
        (wdir / "task.md").write_text("- [x] Done step\n- [ ] Pending step\n", encoding="utf-8")
        code, _, ch_insp2 = _http_req(f"{self.base}/api/sessions/w-child/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(
            [(s["title"], s["status"]) for s in ch_insp2["steps"]],
            [("Done step", "done"), ("Pending step", "pending")],
        )

        # 3. Poller must prune stale deleted sessions from _last_inspector_sigs & _last_subtask_counts
        self.daemon._last_inspector_sigs["deleted-worker"] = "deadbeef"
        self.daemon._last_subtask_counts["deleted-worker"] = (3, 1)
        with self.daemon._ws_lock:
            self.daemon._event_clients.append(object())  # type: ignore[arg-type]
        try:
            self.daemon._poll_once({})
        finally:
            with self.daemon._ws_lock:
                self.daemon._event_clients.clear()
        self.assertNotIn("deleted-worker", self.daemon._last_inspector_sigs)
        self.assertNotIn("deleted-worker", self.daemon._last_subtask_counts)

    def test_agy_watch_never_leaks_into_inspector_or_state_subtask_counts(self) -> None:
        # Append real-format agy transcript lines (no tool_call id / no GENERIC tool_call_id):
        # repeated agentsec watch cycles + 1 genuine background command.
        with open(self.agy_tpath, "a", encoding="utf-8") as fh:
            for item in [
                {
                    "step_index": 10,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-24T04:05:51Z",
                    "tool_calls": [
                        {
                            "name": "run_command",
                            "args": {
                                "CommandLine": '"/home/dev/.agentsec-remote/bin/agentsec watch"',
                                "toolSummary": '"Background agentsec watch listener"',
                            },
                        },
                        {
                            "name": "run_command",
                            "args": {
                                "CommandLine": '"npm run typecheck && npx vitest run"',
                                "toolSummary": '"Run desktop verification"',
                            },
                        },
                    ],
                },
                {
                    "step_index": 11,
                    "type": "GENERIC",
                    "status": "RUNNING",
                    "created_at": "2026-12-24T04:05:52Z",
                    "content": (
                        "Created At: 2026-12-24T04:05:52Z\n"
                        "Tool is running as a background task with task id: agy-conv-55/task-11\n"
                        "Task Description: /home/dev/.agentsec-remote/bin/agentsec watch\n"
                        "Task logs are available at: file:///tmp/task-11.log"
                    ),
                },
                {
                    "step_index": 12,
                    "type": "GENERIC",
                    "status": "RUNNING",
                    "created_at": "2026-12-24T04:05:52Z",
                    "content": (
                        "Created At: 2026-12-24T04:05:52Z\n"
                        "Tool is running as a background task with task id: agy-conv-55/task-12\n"
                        "Task Description: npm run typecheck && npx vitest run\n"
                        "Task logs are available at: file:///tmp/task-12.log"
                    ),
                },
                {
                    "step_index": 13,
                    "type": "SYSTEM_MESSAGE",
                    "status": "DONE",
                    "created_at": "2026-12-24T04:06:10Z",
                    "content": (
                        "<SYSTEM_MESSAGE>\n"
                        '[Message] sender=agy-conv-55/task-11 content=Task id "agy-conv-55/task-11" '
                        "finished with result:\nCommand exited with code 0.\n\n[agentsec] ping\n</SYSTEM_MESSAGE>"
                    ),
                },
            ]:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")

        code, _, insp = _http_req(f"{self.base}/api/sessions/w-agy/inspector", token=self.token)
        self.assertEqual(code, 200)
        titles = [s["title"] for s in insp["subtasks"]]
        self.assertIn("Frontend Auditor", titles)
        self.assertIn("Run desktop verification", titles)
        self.assertNotIn("Background command", titles)
        self.assertNotIn("Background agentsec watch listener", titles)
        self.assertEqual(len(insp["subtasks"]), 2)

        code, _, state = _http_req(f"{self.base}/api/state", token=self.token)
        self.assertEqual(code, 200)
        by_name = {s["name"]: s for s in state["sessions"]}
        self.assertEqual(by_name["w-agy"]["subtask_count"], 2)
        self.assertEqual(by_name["w-agy"]["active_subtask_count"], 2)

        # Complete the real background command -> active_subtask_count drops by 1 with no duplicate
        with open(self.agy_tpath, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({
                "step_index": 14,
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-24T04:06:30Z",
                "content": (
                    "<SYSTEM_MESSAGE>\n"
                    '[Message] sender=agy-conv-55/task-12 content=Task id "agy-conv-55/task-12" '
                    "finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>"
                ),
            }) + "\n")

        code, _, insp2 = _http_req(f"{self.base}/api/sessions/w-agy/inspector", token=self.token)
        self.assertEqual(code, 200)
        self.assertEqual(len(insp2["subtasks"]), 2)
        by_t = {s["title"]: s for s in insp2["subtasks"]}
        self.assertEqual(by_t["Run desktop verification"]["status"], "done")

        code, _, state2 = _http_req(f"{self.base}/api/state", token=self.token)
        self.assertEqual(code, 200)
        by_name2 = {s["name"]: s for s in state2["sessions"]}
        self.assertEqual(by_name2["w-agy"]["subtask_count"], 2)
        self.assertEqual(by_name2["w-agy"]["active_subtask_count"], 1)


class TestWorkerStatusMapping(unittest.TestCase):
    def test_waiting_maps_to_running_unless_dialog_or_needs_user(self) -> None:
        from core.daemon import _map_worker_status

        # Normal WAITING (waiting on background task / CI) is NOT needs_attention
        self.assertEqual(_map_worker_status({"status": "WAITING"}, alive=True), "running")
        self.assertEqual(_map_worker_status({"status": "WAITING"}, alive=False), "running")
        self.assertEqual(_map_worker_status({"status": "PROGRESS"}, alive=True), "running")

        # WAITING with an active permission/prompt dialog or explicit needs_user=True DOES need user attention
        self.assertEqual(
            _map_worker_status({"status": "WAITING"}, alive=True, has_dialog=True),
            "needs_attention",
        )
        self.assertEqual(
            _map_worker_status({"status": "WAITING", "needs_user": True}, alive=True),
            "needs_attention",
        )

        # Genuine user-intervention statuses remain in attention / waiting_permission
        self.assertEqual(
            _map_worker_status({"status": "WAITING_PERMISSION"}, alive=True),
            "waiting_permission",
        )
        for st in ("BLOCKED", "NEED_DECISION", "FAILED", "API_ERROR", "STUCK", "ERROR"):
            self.assertEqual(
                _map_worker_status({"status": st}, alive=True),
                "needs_attention",
                f"{st} should map to needs_attention",
            )

    def test_api_state_maps_registry_waiting_worker_to_running(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        (home / "registry.json").write_text(
            json.dumps({
                "focus": None,
                "secretary": None,
                "workers": {
                    "install-wowtype": {
                        "agent": "agy",
                        "dir": str(home),
                        "window": "@42",
                        "status": "WAITING",
                        "last_summary": "等待后台任务：TMPDIR=$(mktemp -d)",
                    },
                    "blocked-deploy": {
                        "agent": "claude",
                        "dir": str(home),
                        "window": "@43",
                        "status": "BLOCKED",
                        "last_summary": "需要确认生产凭据",
                    },
                },
            }),
            encoding="utf-8",
        )
        daemon = AgentSecDaemon(
            home,
            host="127.0.0.1",
            port=0,
            transcript_streamer=TranscriptStreamer(state_dir=home),
            attachment_service=AttachmentService(home),
            tmux_bridge=None,
            enable_event_poller=False,
        )
        info = daemon.start(background=True)
        self.addCleanup(daemon.stop)

        code, _, state = _http_req(f"{info['url']}/api/state", token=daemon.token)
        self.assertEqual(code, 200)
        by_name = {s["name"]: s for s in state["sessions"]}
        self.assertEqual(by_name["install-wowtype"]["status"], "running")
        self.assertEqual(by_name["install-wowtype"]["raw_state"], "WAITING")
        self.assertEqual(by_name["blocked-deploy"]["status"], "needs_attention")
        self.assertEqual(by_name["blocked-deploy"]["raw_state"], "BLOCKED")


class TestWsPtyLowLatencyStreaming(unittest.TestCase):
    def test_ws_pty_output_pump_preserves_split_utf8_and_snapshot_ordering(self) -> None:
        from core.daemon import _WsPtyOutputPump

        sent: list[dict[str, Any]] = []
        sent_ev = threading.Event()

        class _MockWs:
            def send_json(self, obj: Any) -> None:
                sent.append(obj)
                if "中" in str(obj.get("data") or ""):
                    sent_ev.set()

        pump = _WsPtyOutputPump(_MockWs(), name="test-pump")  # type: ignore[arg-type]
        try:
            # Pre-snapshot noise discarded by clear_pending()
            pump.push(b"STALE_PRE_SNAPSHOT")
            pump.clear_pending()
            # Split 3-byte UTF-8 "中" (e4 b8 ad) across two chunks while still pre-live
            pump.push(b"ok:\xe4\xb8")
            time.sleep(0.03)
            self.assertEqual(sent, [], "must not emit output before start_live()")

            pump.start_live()
            pump.push(b"\xad!")
            self.assertTrue(sent_ev.wait(timeout=2.0), f"expected decoded UTF-8 output; got={sent}")
            combined = "".join(str(m.get("data") or "") for m in sent)
            self.assertEqual(combined, "ok:中!")
            self.assertNotIn("\ufffd", combined)
            self.assertNotIn("STALE_PRE_SNAPSHOT", combined)
        finally:
            pump.close()

    @unittest.skipUnless(shutil.which("tmux"), "tmux binary not installed")
    def test_ws_pty_on_demand_local_tmux_bridge_realtime_echo_and_cleanup(self) -> None:
        import secrets

        sock_name = f"agentsec-pty-lat-{os.getpid()}-{secrets.token_hex(3)}"
        tmp = tempfile.TemporaryDirectory(prefix="agentsec-pty-lat-")
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)

        def _kill_tmux() -> None:
            subprocess.run(["tmux", "-L", sock_name, "kill-server"], stderr=subprocess.DEVNULL, check=False)

        self.addCleanup(_kill_tmux)

        # Spawn isolated tmux server with interactive `cat` secretary pane + noisy sibling worker pane
        subprocess.run(
            ["tmux", "-L", sock_name, "new-session", "-d", "-s", "agentsec", "-n", "secretary", "cat"],
            check=True,
        )
        sec_pane = subprocess.check_output(
            ["tmux", "-L", sock_name, "display-message", "-p", "-t", "agentsec:secretary", "#{pane_id}"],
            text=True,
        ).strip()
        subprocess.run(
            [
                "tmux",
                "-L",
                sock_name,
                "new-window",
                "-t",
                "agentsec",
                "-n",
                "noisy-worker",
                "sh -c 'while true; do echo SIBLING_NOISE_999; sleep 0.04; done'",
            ],
            check=True,
        )
        (home / "config.json").write_text(json.dumps({"tmux_session": "agentsec"}), encoding="utf-8")
        (home / "registry.json").write_text(
            json.dumps({
                "focus": None,
                "secretary": None,
                "workers": {
                    "w-pty-lat": {
                        "agent": "claude",
                        "dir": str(home),
                        "pane": sec_pane,
                        "window": "secretary",
                        "tmux_session": "agentsec",
                        "tmux_socket": sock_name,
                        "status": "RUNNING",
                    },
                },
            }),
            encoding="utf-8",
        )

        # Production local daemon config: tmux_bridge=None!
        daemon = AgentSecDaemon(
            home,
            host="127.0.0.1",
            port=0,
            tmux_bridge=None,
            sim_tmux_socket=sock_name,
            enable_event_poller=False,
        )
        daemon.start(background=True)
        self.addCleanup(daemon.stop)

        ws = _MiniWsClient(
            "127.0.0.1",
            daemon.port,
            f"/ws/pty/w-pty-lat?token={daemon.token}&cols=100&rows=24",
        )
        try:
            snap = ws.recv_json(timeout=3.0)
            self.assertEqual(snap["type"], "snapshot")

            # On-demand real-time Control Mode bridge is pooled while connected
            self.assertEqual(len(daemon._pty_tmux_bridges), 1)
            # Server WS socket enables TCP_NODELAY
            with daemon._ws_lock:
                srv_ws = daemon._pty_clients[-1]
            self.assertEqual(srv_ws.sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY), 1)

            # Interactive keystroke + Chinese IME echo arrives as incremental `output` (NOT full snapshot!)
            # well below the old 250ms polling floor
            t0 = time.monotonic()
            ws.send_json({"type": "input", "data": "ping你好\r"})
            collected = ""
            saw_output_type = False
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and "ping你好" not in collected:
                pkt = ws.recv_json(timeout=1.5)
                self.assertEqual(pkt["type"], "output", f"expected incremental output frame, got {pkt}")
                saw_output_type = True
                collected += str(pkt.get("data") or "")
            latency_ms = (time.monotonic() - t0) * 1000.0
            self.assertTrue(saw_output_type)
            self.assertIn("ping你好", collected)
            self.assertNotIn("SIBLING_NOISE_999", collected)
            self.assertLess(latency_ms, 500.0, f"expected low-latency echo, got {latency_ms:.1f}ms")
        finally:
            ws.close()

        # After last client disconnects, on-demand bridge is cleanly detached and removed from pool
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and daemon._pty_tmux_bridges:
            time.sleep(0.05)
        self.assertEqual(len(daemon._pty_tmux_bridges), 0)

    @unittest.skipUnless(shutil.which("tmux"), "tmux binary not installed")
    def test_ws_pty_handshake_failure_releases_on_demand_bridge(self) -> None:
        import secrets
        from unittest.mock import patch

        sock_name = f"agentsec-pty-leak-{os.getpid()}-{secrets.token_hex(3)}"
        tmp = tempfile.TemporaryDirectory(prefix="agentsec-pty-leak-")
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.addCleanup(
            lambda: subprocess.run(["tmux", "-L", sock_name, "kill-server"], stderr=subprocess.DEVNULL, check=False)
        )

        subprocess.run(
            ["tmux", "-L", sock_name, "new-session", "-d", "-s", "agentsec", "-n", "secretary", "cat"],
            check=True,
        )
        sec_pane = subprocess.check_output(
            ["tmux", "-L", sock_name, "display-message", "-p", "-t", "agentsec:secretary", "#{pane_id}"],
            text=True,
        ).strip()
        (home / "config.json").write_text(json.dumps({"tmux_session": "agentsec"}), encoding="utf-8")
        (home / "registry.json").write_text(
            json.dumps({
                "focus": None,
                "secretary": None,
                "workers": {
                    "w-leak": {
                        "agent": "claude",
                        "dir": str(home),
                        "pane": sec_pane,
                        "window": "secretary",
                        "tmux_session": "agentsec",
                        "tmux_socket": sock_name,
                        "status": "RUNNING",
                    },
                },
            }),
            encoding="utf-8",
        )

        daemon = AgentSecDaemon(
            home,
            host="127.0.0.1",
            port=0,
            tmux_bridge=None,
            sim_tmux_socket=sock_name,
            enable_event_poller=False,
        )
        daemon.start(background=True)
        self.addCleanup(daemon.stop)

        # Case 1: Missing Sec-WebSocket-Key (_upgrade_websocket returns None) -> bridge must be released
        status, _, _ = _http_req(f"{daemon.url}/ws/pty/w-leak", token=daemon.token)
        self.assertEqual(status, 400)
        self.assertEqual(len(daemon._pty_tmux_bridges), 0)

        # Case 2: Client disconnects mid-101 handshake (BrokenPipeError inside sendall) -> bridge must be released
        orig_build = daemon._build_handler_cls

        class _FakeBrokenUpgrade(Exception):
            pass

        def _send_raw_ws_upgrade_and_fail() -> None:
            s = socket.create_connection(("127.0.0.1", daemon.port), timeout=2.0)
            try:
                req = (
                    f"GET /ws/pty/w-leak?token={daemon.token} HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{daemon.port}\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
                    "Sec-WebSocket-Version: 13\r\n\r\n"
                ).encode("ascii")
                s.sendall(req)
                s.recv(1024)
            finally:
                s.close()

        # Patch WebSocketConnection.__init__ to simulate OSError right after 101 sendall
        with patch("core.daemon.WebSocketConnection", side_effect=BrokenPipeError("client reset during 101")):
            _send_raw_ws_upgrade_and_fail()
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and daemon._pty_tmux_bridges:
            time.sleep(0.02)
        self.assertEqual(len(daemon._pty_tmux_bridges), 0, "bridge leaked after handshake BrokenPipeError")
        _ = orig_build

    def test_ws_pty_pane_gate_lock_prevents_unsubscribe_and_async_mute_races(self) -> None:
        from core.daemon import _mute_pane_quiet

        # Force deterministic race between Client A unsubscribe and Client B subscribe on the same pane
        # AND verify `_mute_pane_quiet` re-checks `pane_subscribers` under `pane_gate_lock`.
        a_in_disable = threading.Event()
        allow_a_finish = threading.Event()
        gate_calls: list[tuple[str, bool]] = []
        gate_calls_lock = threading.Lock()

        class _RacingBridge(_FakeTmuxBridge):
            def __init__(self) -> None:
                super().__init__()
                self._disable_count = 0

            def set_pane_output(self, pane_id: str, enabled: bool, pause_after: int = 5, *, timeout: float = 5.0) -> bool:
                if not enabled and pane_id == "%41":
                    self._disable_count += 1
                    if self._disable_count == 1:
                        a_in_disable.set()
                        allow_a_finish.wait(timeout=2.0)
                with gate_calls_lock:
                    gate_calls.append((pane_id, bool(enabled)))
                return super().set_pane_output(pane_id, enabled, pause_after=pause_after, timeout=timeout)

        tmp = tempfile.TemporaryDirectory(prefix="agentsec-pty-race-")
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        (home / "registry.json").write_text(
            json.dumps({
                "focus": None,
                "secretary": None,
                "workers": {
                    "w-race": {"agent": "claude", "dir": str(home), "window": "@41", "pane": "%41"},
                },
            }),
            encoding="utf-8",
        )
        race_bridge = _RacingBridge()
        race_bridge.panes["%41"] = "race pane"
        daemon = AgentSecDaemon(
            home,
            host="127.0.0.1",
            port=0,
            tmux_bridge=race_bridge,
            enable_event_poller=False,
        )
        daemon.start(background=True)
        self.addCleanup(daemon.stop)

        # 1. Client A connects and then disconnects; pause A inside set_pane_output("%41", False)
        ws_a = _MiniWsClient("127.0.0.1", daemon.port, f"/ws/pty/w-race?token={daemon.token}")
        self.assertEqual(ws_a.recv_json(timeout=2.0)["type"], "snapshot")
        ws_a.close()
        self.assertTrue(a_in_disable.wait(timeout=2.0), "Client A did not reach set_pane_output(False)")

        # 2. While A is holding pane_gate_lock inside set_pane_output(False), Client B connects
        ws_b_holder: list[_MiniWsClient] = []

        def _connect_b() -> None:
            ws_b = _MiniWsClient("127.0.0.1", daemon.port, f"/ws/pty/w-race?token={daemon.token}")
            ws_b_holder.append(ws_b)
            self.assertEqual(ws_b.recv_json(timeout=3.0)["type"], "snapshot")

        t_b = threading.Thread(target=_connect_b, daemon=True)
        t_b.start()
        time.sleep(0.05)  # Let B block on pane_gate_lock behind A
        allow_a_finish.set()
        t_b.join(timeout=3.0)
        self.assertEqual(len(ws_b_holder), 1)
        try:
            # Because pane_gate_lock serialized A's False BEFORE B's True, final state MUST be True!
            with gate_calls_lock:
                calls_41 = [en for pid, en in gate_calls if pid == "%41"]
            self.assertEqual(calls_41[-1], True, f"active pane was muted by stale False: {calls_41}")

            # 3. Verify `_mute_pane_quiet` refuses to mute "%41" while Client B is subscribed
            muted_set: set[str] = {"%41"}
            _mute_pane_quiet(
                race_bridge,
                "%41",
                pane_sub_lock=daemon._pane_sub_lock,
                pane_gate_lock=daemon._pane_gate_lock,
                pane_subscribers=daemon._pane_subscribers,
                muted_panes=muted_set,
            )
            self.assertNotIn("%41", muted_set)
            with gate_calls_lock:
                calls_41_after = [en for pid, en in gate_calls if pid == "%41"]
            self.assertEqual(calls_41_after[-1], True, "async _mute_pane_quiet muted an active pane!")
        finally:
            ws_b_holder[0].close()

    def test_ws_pty_bridge_disconnect_never_blocks_when_ws_send_lock_held(self) -> None:
        from core.daemon import WebSocketConnection

        class _DisconnectBridge(_FakeTmuxBridge):
            def __init__(self) -> None:
                super().__init__()
                self._disc_cbs: list[Callable[[str], Any]] = []

            def on_disconnect(self, cb: Callable[[str], Any]) -> Callable[[], None]:
                self._disc_cbs.append(cb)

                def _unsub() -> None:
                    if cb in self._disc_cbs:
                        self._disc_cbs.remove(cb)

                return _unsub

            def fire_disconnect(self, reason: str = "eof") -> None:
                for cb in list(self._disc_cbs):
                    cb(reason)

        tmp = tempfile.TemporaryDirectory(prefix="agentsec-pty-disc-")
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        (home / "registry.json").write_text(
            json.dumps({
                "focus": None,
                "secretary": None,
                "workers": {
                    "w-disc": {"agent": "claude", "dir": str(home), "window": "@42", "pane": "%42"},
                },
            }),
            encoding="utf-8",
        )
        dbridge = _DisconnectBridge()
        dbridge.panes["%42"] = "disconnect test"
        daemon = AgentSecDaemon(
            home,
            host="127.0.0.1",
            port=0,
            tmux_bridge=dbridge,
            enable_event_poller=False,
        )
        daemon.start(background=True)
        self.addCleanup(daemon.stop)

        ws_cli = _MiniWsClient("127.0.0.1", daemon.port, f"/ws/pty/w-disc?token={daemon.token}")
        try:
            self.assertEqual(ws_cli.recv_json(timeout=2.0)["type"], "snapshot")
            with daemon._ws_lock:
                srv_ws: WebSocketConnection = daemon._pty_clients[-1]
            # Simulate a stalled client holding `srv_ws._send_lock` inside `sendall()`
            with srv_ws._send_lock:
                t0 = time.monotonic()
                dbridge.fire_disconnect("tmux-exited")
                elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 0.2, f"on_disconnect blocked on ws._send_lock ({elapsed:.2f}s)")
            self.assertTrue(srv_ws.closed)
        finally:
            ws_cli.close()

    def test_ws_pty_output_pump_frame_slicing_and_backpressure_utf8_recovery(self) -> None:
        from core.daemon import _WS_PTY_MAX_FRAME_BYTES, _WS_PTY_MAX_PENDING_BYTES, _WsPtyOutputPump

        frames: list[str] = []
        done_ev = threading.Event()
        target_len = 160 * 1024

        class _CaptureWs:
            def send_json(self, obj: Any) -> None:
                data = str(obj.get("data") or "")
                frames.append(data)
                if sum(len(f.encode("utf-8")) for f in frames) >= target_len:
                    done_ev.set()

        pump = _WsPtyOutputPump(_CaptureWs(), name="test-slice")  # type: ignore[arg-type]
        try:
            pump.push(b"A" * target_len)
            pump.start_live()
            self.assertTrue(done_ev.wait(timeout=2.0))
            self.assertGreaterEqual(len(frames), 3, "expected 160 KiB payload sliced into >=3 frames")
            for f in frames:
                self.assertLessEqual(len(f.encode("utf-8")), _WS_PTY_MAX_FRAME_BYTES)
            self.assertEqual(sum(len(f) for f in frames), target_len)
        finally:
            pump.close()

        # Backpressure overflow with 3-byte UTF-8 ("中" = e4 b8 ad): dropping oldest bytes mid-rune
        # must skip orphaned continuation bytes (0x80..0xBF) and reset decoder cleanly.
        bp_frames: list[str] = []
        bp_ev = threading.Event()

        class _BpWs:
            def send_json(self, obj: Any) -> None:
                bp_frames.append(str(obj.get("data") or ""))
                if bp_frames[-1].endswith("END"):
                    bp_ev.set()

        pump2 = _WsPtyOutputPump(_BpWs(), name="test-bp")  # type: ignore[arg-type]
        try:
            # 2 MiB is NOT divisible by 3 -> truncating a stream of "中" lands mid-character!
            unit = "中".encode("utf-8")
            big = unit * ((_WS_PTY_MAX_PENDING_BYTES // 3) + 100)
            pump2.push(b"X")  # offset by 1 byte so cut hits continuation byte 0x80..0xBF
            pump2.push(big)
            pump2.push(b"END")
            pump2.start_live()
            self.assertTrue(bp_ev.wait(timeout=3.0))
            full_text = "".join(bp_frames)
            self.assertTrue(full_text.startswith("中"), f"expected clean UTF-8 start, got {full_text[:10]!r}")
            self.assertNotIn("\ufffd", full_text[:32])
            self.assertTrue(full_text.endswith("END"))
        finally:
            pump2.close()

    def test_acquire_pty_bridge_guards_shutdown_and_cli_input_handles_surrogates(self) -> None:
        from unittest.mock import patch

        tmp = tempfile.TemporaryDirectory(prefix="agentsec-pty-stop-")
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        daemon = AgentSecDaemon(home, host="127.0.0.1", port=0, enable_event_poller=False)
        daemon._stop_event.set()
        with patch("core.daemon._tmux_cli_run") as mock_cli:
            self.assertIsNone(daemon._acquire_pty_tmux_bridge(None, "%0"))
            mock_cli.assert_not_called()

        # Lone UTF-16 surrogate in `_send_cli_tmux_pty_input` must encode safely without UnicodeEncodeError
        recorded_args: list[tuple[Any, ...]] = []

        class _OkRes:
            returncode = 0
            stdout = ""

        def _fake_cli(*args: Any, **kwargs: Any) -> _OkRes:
            recorded_args.append(args)
            return _OkRes()

        with patch("core.daemon._tmux_cli_run", side_effect=_fake_cli), patch("shutil.which", return_value="/usr/bin/tmux"):
            daemon._send_cli_tmux_pty_input(None, "%0", "x\ud800y")
        self.assertEqual(len(recorded_args), 1)
        self.assertEqual(recorded_args[0][1:6], ("send-keys", "-H", "-t", "%0", "--"))
        self.assertEqual(recorded_args[0][6:], ("78", "3f", "79"))


if __name__ == "__main__":
    unittest.main()
