"""End-to-end tests for standalone interactive OS shell PTYs (`/api/shells`, `/ws/shell/<id>`)."""
from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import socket
import struct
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

from core.daemon import AgentSecDaemon
from core.pty_host import (
    build_clean_shell_env,
    resolve_default_shell,
    resolve_local_cwd,
)


def _http_json(
    url: str,
    *,
    method: str = "GET",
    token: Optional[str] = None,
    body: Optional[dict[str, Any]] = None,
) -> tuple[int, dict[str, Any]]:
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
            raw = resp.read()
            return resp.status, json.loads(raw.decode("utf-8")) if raw else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else {}
        except ValueError:
            parsed = {"raw": raw.decode("utf-8", errors="replace")}
        return exc.code, parsed


class _RawWsClient:
    """Minimal RFC 6455 client supporting both text (0x1) and binary (0x2) frames."""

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

    def recv_frame(self, timeout: float = 3.0) -> tuple[int, bytes]:
        self.sock.settimeout(timeout)
        b1, b2 = self._recv_exact(2)
        opcode = b1 & 0x0F
        length = b2 & 0x7F
        if length == 126:
            (length,) = struct.unpack("!H", self._recv_exact(2))
        elif length == 127:
            (length,) = struct.unpack("!Q", self._recv_exact(8))
        masked = bool(b2 & 0x80)
        mask = self._recv_exact(4) if masked else b""
        payload = self._recv_exact(length) if length else b""
        if masked and payload:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return opcode, payload

    def send_frame(self, payload: bytes, *, opcode: int = 0x1) -> None:
        mask = os.urandom(4)
        header = bytearray([0x80 | (opcode & 0x0F)])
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
        masked_payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked_payload)

    def send_json(self, obj: Any) -> None:
        self.send_frame(json.dumps(obj).encode("utf-8"), opcode=0x1)

    def send_bytes(self, data: bytes) -> None:
        self.send_frame(data, opcode=0x2)

    def collect_output_until(self, needle: str, *, timeout: float = 5.0) -> str:
        deadline = time.monotonic() + timeout
        buf = bytearray()
        while time.monotonic() < deadline:
            rem = max(0.05, deadline - time.monotonic())
            try:
                opcode, payload = self.recv_frame(timeout=min(0.4, rem))
            except socket.timeout:
                continue
            if opcode == 0x2:
                buf.extend(payload)
            elif opcode == 0x1:
                try:
                    msg = json.loads(payload.decode("utf-8", errors="replace"))
                    if isinstance(msg, dict) and msg.get("type") in ("output", "snapshot"):
                        buf.extend(str(msg.get("data") or "").encode("utf-8"))
                except ValueError:
                    buf.extend(payload)
            text = buf.decode("utf-8", errors="replace")
            if needle in text:
                return text
        return buf.decode("utf-8", errors="replace")

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


def _is_pid_alive_and_not_zombie(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            content = stat_path.read_text(encoding="utf-8", errors="replace")
            rparen = content.rfind(")")
            if rparen != -1:
                state = content[rparen + 2 : rparen + 3]
                if state == "Z":
                    return False
        except OSError:
            return False
    return True


def _pid_exists_at_all(pid: int) -> bool:
    """Return True if pid is still running OR lingering as a zombie in process table."""
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


class TestShellEnvAndPathHelpers(unittest.TestCase):
    def test_build_clean_shell_env_strips_internal_vars_and_sets_terminal_colors(self):
        dirty = {
            "HOME": "/home/tester",
            "PATH": "/usr/bin:/bin",
            "USER": "tester",
            "AGENTSEC_WORKER": "w1",
            "AGENTSEC_HOME": "/tmp/agentsec",
            "AGENTSEC_CUSTOM": "secret",
            "ANTIGRAVITY_CONVERSATION_ID": "abc-123",
            "ANTIGRAVITY_CLI_TOKEN": "tok",
            "CLAUDECODE": "1",
            "CLAUDE_CODE_ENTRYPOINT": "cli",
            "TMUX": "/tmp/tmux-1000/default,123,0",
            "TMUX_PANE": "%4",
            "TMUX_TMPDIR": "/tmp/tmux-custom",
            "TMUX_CUSTOM_FLAG": "1",
            "TERM": "dumb",
        }
        clean = build_clean_shell_env(dirty, cwd="/tmp")
        for forbidden in (
            "AGENTSEC_WORKER",
            "AGENTSEC_HOME",
            "AGENTSEC_CUSTOM",
            "ANTIGRAVITY_CONVERSATION_ID",
            "ANTIGRAVITY_CLI_TOKEN",
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "TMUX",
            "TMUX_PANE",
            "TMUX_TMPDIR",
            "TMUX_CUSTOM_FLAG",
        ):
            self.assertNotIn(forbidden, clean)
        self.assertEqual(clean["TERM"], "xterm-256color")
        self.assertEqual(clean["COLORTERM"], "truecolor")
        self.assertEqual(clean["HOME"], "/home/tester")
        self.assertEqual(clean["PWD"], "/tmp")

    def test_resolve_local_cwd_validates_existence_and_falls_back_to_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            fake_home.mkdir()
            valid_dir = Path(tmp) / "proj"
            valid_dir.mkdir()
            env = {"HOME": str(fake_home)}

            self.assertEqual(resolve_local_cwd(str(valid_dir), base_env=env), str(valid_dir.resolve()))
            self.assertEqual(resolve_local_cwd(str(Path(tmp) / "does-not-exist"), base_env=env), str(fake_home.resolve()))
            self.assertEqual(resolve_local_cwd("~/nonexistent", base_env=env), str(fake_home.resolve()))
            self.assertEqual(resolve_local_cwd("/tmp/\x00bad", base_env=env), str(fake_home.resolve()))
            self.assertEqual(resolve_local_cwd(".", base_env=env), str(fake_home.resolve()))
            self.assertEqual(resolve_local_cwd("../etc", base_env=env), str(fake_home.resolve()))
            self.assertEqual(resolve_local_cwd("", base_env=env), str(fake_home.resolve()))

    def test_resolve_default_shell_uses_valid_env_shell_and_falls_back_safely(self):
        argv = resolve_default_shell({"SHELL": "/bin/bash"})
        self.assertEqual(argv, ["/bin/bash", "-l"])
        argv_bad = resolve_default_shell({"SHELL": "/nonexistent/fake-shell"})
        self.assertTrue(os.path.isfile(argv_bad[0]) and os.access(argv_bad[0], os.X_OK))


class TestInteractiveShellDaemonEndToEnd(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name) / "agentsec_home"
        self.home.mkdir()
        self.work_dir = Path(self._tmp.name) / "my_project"
        self.work_dir.mkdir()
        (self.home / "config.json").write_text(
            json.dumps({
                "hosts": {
                    "syd": "ubuntu@51.161.160.169",
                    "gpu-box": {
                        "target": "dev@10.0.0.42",
                        "port": 2222,
                        "identity_file": "/tmp/id_test_ed25519",
                        "ssh_options": ["StrictHostKeyChecking=accept-new"],
                    },
                }
            }),
            encoding="utf-8",
        )
        (self.home / "registry.json").write_text(
            json.dumps({
                "workers": {
                    "rw-1": {
                        "name": "rw-1",
                        "host": "ops@10.0.0.99",
                        "host_alias": "ops-edge",
                        "dir": "/srv/app",
                        "status": "running",
                    },
                    "rw-2": {
                        "name": "rw-2",
                        "host": "plain@10.0.0.100",
                        "dir": "/srv/plain",
                        "status": "running",
                    },
                }
            }),
            encoding="utf-8",
        )
        self.daemon = AgentSecDaemon(
            home=self.home,
            port=0,
            token="test-shell-secret-token-123456",
            enable_event_poller=False,
        )
        info = self.daemon.start(background=True)
        self.base_url = info["url"]
        self.port = info["port"]
        self.token = self.daemon.token

    def tearDown(self):
        self.daemon.stop()
        self._tmp.cleanup()

    def test_auth_required_on_shell_endpoints(self):
        code_get, _ = _http_json(f"{self.base_url}/api/shells")
        self.assertEqual(code_get, 401)
        # Query-string token must be rejected on REST /api/shells (Bearer header required)
        code_get_q, _ = _http_json(f"{self.base_url}/api/shells?token={self.token}")
        self.assertEqual(code_get_q, 401)
        code_post, _ = _http_json(f"{self.base_url}/api/shells", method="POST", body={})
        self.assertEqual(code_post, 401)
        code_del, _ = _http_json(f"{self.base_url}/api/shells/sh-12345678", method="DELETE")
        self.assertEqual(code_del, 401)
        # WebSocket /ws/shell/<id> without token must be rejected with 401
        code_ws, _ = _http_json(f"{self.base_url}/ws/shell/sh-12345678")
        self.assertEqual(code_ws, 401)

    def test_real_shell_pty_env_stripping_cwd_utf8_resize_keepalive_and_cleanup(self):
        injected_env = {
            "AGENTSEC_WORKER": "leaked-worker",
            "AGENTSEC_HOME": "/tmp/leaked-home",
            "ANTIGRAVITY_CONVERSATION_ID": "leaked-conv",
            "ANTIGRAVITY_SECRET": "leaked-secret",
            "CLAUDECODE": "1",
            "CLAUDE_CODE_ENTRYPOINT": "leaked",
            "TMUX": "/tmp/tmux/fake,1,0",
            "TMUX_PANE": "%99",
            "SHELL": "/bin/bash",
        }
        with mock.patch.dict(os.environ, injected_env, clear=False):
            code, created = _http_json(
                f"{self.base_url}/api/shells",
                method="POST",
                token=self.token,
                body={"cwd": str(self.work_dir), "cols": 100, "rows": 30},
            )
        self.assertEqual(code, 201, created)
        shell_info = created["shell"]
        shell_id = shell_info["id"]
        shell_pid = shell_info["pid"]
        self.assertTrue(shell_info["alive"])
        self.assertEqual(shell_info["cwd"], str(self.work_dir.resolve()))
        self.assertFalse(shell_info["remote"])
        self.assertIn("my_project", shell_info["title"])

        # Listed in GET /api/shells and completely isolated from /api/workers (pty_host)
        code_list, listed = _http_json(f"{self.base_url}/api/shells", token=self.token)
        self.assertEqual(code_list, 200)
        self.assertTrue(any(s["id"] == shell_id for s in listed["shells"]))
        self.assertIsNone(self.daemon.pty_host.get_session(shell_id))

        # Connect WebSocket, verify ready frame, env stripping, cwd, UTF-8 binary passthrough, and resize
        ws = _RawWsClient("127.0.0.1", self.port, f"/ws/shell/{shell_id}?token={self.token}")
        try:
            op, payload = ws.recv_frame(timeout=3.0)
            self.assertEqual(op, 0x1)
            ready = json.loads(payload.decode("utf-8"))
            self.assertEqual(ready["type"], "ready")
            self.assertEqual(ready["shell"]["id"], shell_id)

            # Verify stripped env, TERM/COLORTERM, cwd, and UTF-8 binary roundtrip
            probe = (
                "export SHELL_KEEPALIVE_TOKEN=alive_9876; "
                "printf 'CWD=%s|TERM=%s|CT=%s|BAD=%s:%s:%s:%s:%s|UTF8=%s|PROBE_%s\\n' "
                "\"$PWD\" \"$TERM\" \"$COLORTERM\" "
                "\"$AGENTSEC_WORKER\" \"$ANTIGRAVITY_CONVERSATION_ID\" \"$CLAUDECODE\" \"$TMUX\" \"$TMUX_PANE\" "
                "\"你好终端\" \"DONE\"\r"
            )
            ws.send_bytes(probe.encode("utf-8"))
            out = ws.collect_output_until("PROBE_DONE", timeout=5.0)
            self.assertIn(f"CWD={self.work_dir.resolve()}", out)
            self.assertIn("TERM=xterm-256color", out)
            self.assertIn("CT=truecolor", out)
            self.assertIn("BAD=::::", out)
            self.assertIn("UTF8=你好终端", out)

            # Verify TIOCSWINSZ resize propagates to real OS PTY (`stty size` -> rows cols)
            ws.send_json({"type": "resize", "cols": 137, "rows": 41})
            time.sleep(0.1)
            ws.send_json({"type": "input", "data": "printf 'WINSZ=%s\\n' \"$(stty size)\"\r"})
            out_sz = ws.collect_output_until("WINSZ=41 137", timeout=4.0)
            self.assertIn("WINSZ=41 137", out_sz)

            # Spawn a child background sleep process to verify process-group cleanup on DELETE
            ws.send_json({"type": "input", "data": "sleep 60 & printf 'CHILD_PID=%s CHILD_%s\\n' \"$!\" \"READY\"\r"})
            out_child = ws.collect_output_until("CHILD_READY", timeout=4.0)
            child_pid = 0
            for line in out_child.replace("\r", "\n").splitlines():
                if "CHILD_PID=" in line and "CHILD_READY" in line:
                    tail = line.split("CHILD_PID=", 1)[1].split()[0].strip()
                    if tail.isdigit():
                        child_pid = int(tail)
            self.assertGreater(child_pid, 0, f"failed to parse CHILD_PID from {out_child!r}")
        finally:
            # Close WS (simulating hiding panel / network blip) -> shell MUST remain alive!
            ws.close()

        time.sleep(0.2)
        self.assertTrue(_is_pid_alive_and_not_zombie(shell_pid))
        code_list2, listed2 = _http_json(f"{self.base_url}/api/shells", token=self.token)
        self.assertEqual(code_list2, 200)
        self.assertTrue(any(s["id"] == shell_id and s["alive"] for s in listed2["shells"]))

        # Reconnect WS -> replays snapshot AND preserves shell session variable!
        ws2 = _RawWsClient("127.0.0.1", self.port, f"/ws/shell/{shell_id}?token={self.token}")
        try:
            op2, payload2 = ws2.recv_frame(timeout=3.0)
            self.assertEqual(op2, 0x1)
            ready2 = json.loads(payload2.decode("utf-8"))
            self.assertEqual(ready2["type"], "ready")
            self.assertGreater(ready2["snapshot_bytes"], 0)
            snap_op, snap_bytes = ws2.recv_frame(timeout=3.0)
            self.assertEqual(snap_op, 0x2)
            self.assertIn("UTF8=你好终端", snap_bytes.decode("utf-8", errors="replace"))

            ws2.send_json({"type": "input", "data": "echo RECONNECT_VAL=$SHELL_KEEPALIVE_TOKEN\r"})
            out_rec = ws2.collect_output_until("RECONNECT_VAL=alive_9876", timeout=4.0)
            self.assertIn("RECONNECT_VAL=alive_9876", out_rec)
        finally:
            ws2.close()

        # DELETE /api/shells/<id> -> kills entire process group cleanly with zero zombie/leftover!
        code_del, del_resp = _http_json(
            f"{self.base_url}/api/shells/{shell_id}",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code_del, 200, del_resp)
        self.assertEqual(del_resp, {"ok": True, "id": shell_id})

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and (_pid_exists_at_all(shell_pid) or _pid_exists_at_all(child_pid)):
            time.sleep(0.05)
        self.assertFalse(_pid_exists_at_all(shell_pid), f"shell pid {shell_pid} lingered or zombied")
        self.assertFalse(_pid_exists_at_all(child_pid), f"child pid {child_pid} lingered after DELETE")

        # Deleting again returns 404
        code_del2, _ = _http_json(
            f"{self.base_url}/api/shells/{shell_id}",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code_del2, 404)

    def test_nonexistent_cwd_falls_back_to_home(self):
        code, created = _http_json(
            f"{self.base_url}/api/shells",
            method="POST",
            token=self.token,
            body={"cwd": "/nonexistent/agentsec/dir/xyz"},
        )
        self.assertEqual(code, 201, created)
        shell_info = created["shell"]
        self.assertEqual(shell_info["cwd"], os.path.abspath(os.path.expanduser("~")))
        code_del, _ = _http_json(
            f"{self.base_url}/api/shells/{shell_info['id']}",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code_del, 200)

    def test_remote_host_whitelist_and_injection_defense(self):
        # 1. Option / shell-metacharacter injection -> 400 Bad Request
        for bad_host in (
            "-oProxyCommand=id",
            "-Jevil@host",
            "--version",
            "user@-evil",
            "ubuntu@host;id",
            "ubuntu@host\nid",
            "ubuntu@host /bin/sh",
        ):
            code, resp = _http_json(
                f"{self.base_url}/api/shells",
                method="POST",
                token=self.token,
                body={"host": bad_host, "cwd": "/tmp"},
            )
            self.assertEqual(code, 400, f"expected 400 for {bad_host!r}, got {code}: {resp}")

        # 2. Unregistered host -> 403 Forbidden
        code_unreg, _ = _http_json(
            f"{self.base_url}/api/shells",
            method="POST",
            token=self.token,
            body={"host": "attacker@evil.example.com", "cwd": "/tmp"},
        )
        self.assertEqual(code_unreg, 403)

        # 3. Registered host with newline in remote cwd -> 400 Bad Request
        code_bad_cwd, _ = _http_json(
            f"{self.base_url}/api/shells",
            method="POST",
            token=self.token,
            body={"host": "syd", "cwd": "/tmp\nrm -rf /"},
        )
        self.assertEqual(code_bad_cwd, 400)

        # 4. Registered hosts (string config, dict config, registry worker) build hardened `ssh -tt ... -- <target>`
        captured_calls: list[dict[str, Any]] = []

        def _fake_create_remote_shell(**kwargs: Any):
            captured_calls.append(kwargs)
            return self.daemon.shell_manager.create_local_shell(
                cwd=str(self.work_dir),
                cols=kwargs.get("cols", 120),
                rows=kwargs.get("rows", 36),
                shell_argv=["/bin/bash", "-l"],
                title=f"ssh · {kwargs.get('host_alias') or kwargs.get('host')}",
            )

        with (
            mock.patch("shutil.which", return_value="/usr/bin/ssh"),
            mock.patch.object(
                self.daemon.shell_manager,
                "create_remote_shell",
                side_effect=_fake_create_remote_shell,
            ),
        ):
            # Alias lookup with dangerous-looking cwd (must be strictly shlex.quote-escaped with `cd --`)
            code_ok1, r1 = _http_json(
                f"{self.base_url}/api/shells",
                method="POST",
                token=self.token,
                body={"host": "gpu-box", "cwd": "-rf $(id); touch /tmp/pwn"},
            )
            self.assertEqual(code_ok1, 201, r1)
            # Worker-registered host lookup by alias
            code_ok2, r2 = _http_json(
                f"{self.base_url}/api/shells",
                method="POST",
                token=self.token,
                body={"host": "ops-edge", "cwd": "/srv/app"},
            )
            self.assertEqual(code_ok2, 201, r2)
            # Caller-supplied host_alias must NOT hijack another configured host's SSH options/identity_file
            code_ok3, r3 = _http_json(
                f"{self.base_url}/api/shells",
                method="POST",
                token=self.token,
                body={"host": "plain@10.0.0.100", "host_alias": "gpu-box", "cwd": "/srv/plain"},
            )
            self.assertEqual(code_ok3, 201, r3)

        self.assertEqual(len(captured_calls), 3)
        c1 = captured_calls[0]
        self.assertEqual(c1["host"], "dev@10.0.0.42")
        self.assertEqual(c1["host_alias"], "gpu-box")
        argv1 = c1["argv"]
        self.assertIn("-tt", argv1)
        self.assertIn("-p", argv1)
        self.assertIn("2222", argv1)
        self.assertIn("-i", argv1)
        sep_idx = argv1.index("--")
        self.assertEqual(argv1[sep_idx + 1], "dev@10.0.0.42")
        remote_cmd1 = argv1[sep_idx + 2]
        self.assertIn("cd -- '-rf $(id); touch /tmp/pwn'", remote_cmd1)
        self.assertIn('exec "${SHELL:-/bin/bash}" -l', remote_cmd1)

        c2 = captured_calls[1]
        self.assertEqual(c2["host"], "ops@10.0.0.99")
        self.assertEqual(c2["host_alias"], "ops-edge")
        argv2 = c2["argv"]
        sep_idx2 = argv2.index("--")
        self.assertEqual(argv2[sep_idx2 + 1], "ops@10.0.0.99")
        self.assertIn("cd -- /srv/app", argv2[sep_idx2 + 2])

        c3 = captured_calls[2]
        self.assertEqual(c3["host"], "plain@10.0.0.100")
        self.assertEqual(c3["host_alias"], "")
        self.assertNotIn("-i", c3["argv"])
        self.assertNotIn("2222", c3["argv"])

        # Clean up spawned dummy local shells
        for resp in (r1, r2, r3):
            _http_json(
                f"{self.base_url}/api/shells/{resp['shell']['id']}",
                method="DELETE",
                token=self.token,
            )

    def test_delete_shell_sigkills_stubborn_pgid_child_ignoring_hup_and_term(self):
        # Launch a shell with a child process in the same process group that ignores SIGHUP & SIGTERM.
        stubborn_script = (
            "python3 -c 'import os, signal, time; "
            "signal.signal(signal.SIGHUP, signal.SIG_IGN); "
            "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
            "print(f\"STUBBORN_PID={os.getpid()} STUBBORN_READY\", flush=True); "
            "time.sleep(60)' & wait"
        )
        sh = self.daemon.shell_manager.create_local_shell(
            cwd=str(self.work_dir),
            shell_argv=["/bin/sh", "-c", stubborn_script],
        )
        shell_pid = sh.pty.pid
        ws = _RawWsClient("127.0.0.1", self.port, f"/ws/shell/{sh.id}?token={self.token}")
        try:
            out = ws.collect_output_until("STUBBORN_READY", timeout=5.0)
        finally:
            ws.close()
        stubborn_pid = 0
        for line in out.replace("\r", "\n").splitlines():
            if "STUBBORN_PID=" in line and "STUBBORN_READY" in line:
                tail = line.split("STUBBORN_PID=", 1)[1].split()[0].strip()
                if tail.isdigit():
                    stubborn_pid = int(tail)
        self.assertGreater(stubborn_pid, 0, f"failed to parse STUBBORN_PID from {out!r}")
        self.assertTrue(_is_pid_alive_and_not_zombie(stubborn_pid))

        code_del, _ = _http_json(
            f"{self.base_url}/api/shells/{sh.id}",
            method="DELETE",
            token=self.token,
        )
        self.assertEqual(code_del, 200)
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and (
            _pid_exists_at_all(shell_pid) or _pid_exists_at_all(stubborn_pid)
        ):
            time.sleep(0.05)
        self.assertFalse(_pid_exists_at_all(shell_pid), f"shell pid {shell_pid} lingered")
        self.assertFalse(_pid_exists_at_all(stubborn_pid), f"stubborn child {stubborn_pid} survived SIGKILL")

    def test_daemon_stop_cleans_up_all_running_shells(self):
        code, created = _http_json(
            f"{self.base_url}/api/shells",
            method="POST",
            token=self.token,
            body={"cwd": str(self.work_dir)},
        )
        self.assertEqual(code, 201)
        pid = created["shell"]["pid"]
        self.assertTrue(_is_pid_alive_and_not_zombie(pid))
        self.daemon.stop()
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and _pid_exists_at_all(pid):
            time.sleep(0.05)
        self.assertFalse(_pid_exists_at_all(pid), f"shell pid {pid} survived daemon.stop()")


if __name__ == "__main__":
    unittest.main()
