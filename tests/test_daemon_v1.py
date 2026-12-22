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
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Optional

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from core.attachments import AttachmentService
from core.daemon import AgentSecDaemon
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
        # Create a report .md and a secret .env inside repo_dir
        (self.home / "reports" / "arch.md").write_text("# Architecture Notes\n\nDetails here.\n", encoding="utf-8")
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
        self.assertTrue(any(r["title"] == "Architecture Notes" for r in insp["reports"]))

        # Allowed read under <home>/reports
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

            # Verify registry.json entry has simulated=True
            reg = json.loads((self.home / "registry.json").read_text(encoding="utf-8"))
            w_meta = reg["workers"]["sim-e2e-1"]
            self.assertTrue(w_meta["simulated"])
            self.assertEqual(w_meta["agent"], "claude")
            self.assertEqual(w_meta["sim_scenario"], "normal_lifecycle")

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


if __name__ == "__main__":
    unittest.main()
