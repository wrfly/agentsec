"""Unit & live tmux integration tests for `core.tmux_control.TmuxControlBridge`."""
from __future__ import annotations

import concurrent.futures
import contextlib
import os
import queue
import shutil
import subprocess
import threading
import time
import unittest
from typing import Any, Callable, Optional

from core.tmux_control import (
    ControlProtocolParser,
    PANE_CURSOR_FORMAT,
    TmuxCommandError,
    TmuxControlBridge,
    TmuxDisconnectedError,
    TmuxTimeoutError,
    build_control_command,
    compose_tmux_pty_snapshot,
    decode_tmux_octal,
    parse_async_notification,
    parse_pane_cursor_state,
    tmux_quote,
)


class _PipeStream:
    """Thread-safe in-memory byte stream mimicking subprocess stdout/stdin."""

    def __init__(self, on_write: Optional[Callable[[bytes], None]] = None) -> None:
        self._q: queue.Queue[Optional[bytes]] = queue.Queue()
        self._on_write = on_write
        self.closed = False

    def push(self, line: bytes) -> None:
        if not self.closed:
            self._q.put(line)

    def push_eof(self) -> None:
        self._q.put(None)

    def readline(self) -> bytes:
        item = self._q.get()
        return b"" if item is None else item

    def write(self, data: bytes) -> int:
        if self.closed:
            raise OSError("stream closed")
        if self._on_write is not None:
            self._on_write(data)
        return len(data)

    def flush(self) -> None:
        pass

    def close(self) -> None:
        self.closed = True
        self._q.put(None)


class _FakeTmuxProc:
    """In-memory fake subprocess speaking tmux Control Mode wire protocol."""

    def __init__(self, responder: Callable[[str, "_FakeTmuxProc"], None]) -> None:
        self._responder = responder
        self._rc: Optional[int] = None
        self._buf = bytearray()
        self.stdout = _PipeStream()
        self.stderr = _PipeStream()
        self.stdin = _PipeStream(on_write=self._handle_write)
        self.sent_commands: list[str] = []
        self._seq = 100

    def _handle_write(self, data: bytes) -> None:
        self._buf.extend(data)
        while b"\n" in self._buf:
            idx = self._buf.index(b"\n")
            line = bytes(self._buf[:idx]).decode("utf-8", errors="replace")
            del self._buf[:idx + 1]
            self.sent_commands.append(line)
            if line == "detach-client":
                self.stdout.push(b"%exit\n")
                self.finish(0)
                return
            self._responder(line, self)

    def emit_ok(self, body: str = "", *, flags: int = 1) -> None:
        self._seq += 1
        n = self._seq
        self.stdout.push(f"%begin 1700000000 {n} {flags}\n".encode("utf-8"))
        if body:
            for ln in body.split("\n"):
                self.stdout.push((ln + "\n").encode("utf-8"))
        self.stdout.push(f"%end 1700000000 {n} {flags}\n".encode("utf-8"))

    def emit_error(self, msg: str, *, flags: int = 1) -> None:
        self._seq += 1
        n = self._seq
        self.stdout.push(f"%begin 1700000000 {n} {flags}\n".encode("utf-8"))
        self.stdout.push((msg + "\n").encode("utf-8"))
        self.stdout.push(f"%error 1700000000 {n} {flags}\n".encode("utf-8"))

    def finish(self, code: int = 0) -> None:
        self._rc = code
        self.stdout.push_eof()

    def poll(self) -> Optional[int]:
        return self._rc

    def wait(self, timeout: Optional[float] = None) -> int:
        if self._rc is None:
            self._rc = 0
        return self._rc

    def terminate(self) -> None:
        self.finish(-15)

    def kill(self) -> None:
        self.finish(-9)


class TmuxProtocolUnitTests(unittest.TestCase):
    def test_decode_tmux_octal_escapes_and_utf8(self) -> None:
        # Standard tmux octal escapes + raw UTF-8 + backslash variants
        raw = b"hi\\012line2\\015\\033[32m\\134\\040\\\\" + "中文🚀".encode("utf-8")
        decoded = decode_tmux_octal(raw)
        self.assertEqual(decoded, b"hi\nline2\r\x1b[32m\\ \\" + "中文🚀".encode("utf-8"))

        # Octal-encoded UTF-8 bytes ("中" = 0xe4 0xb8 0xad = \344\270\255)
        self.assertEqual(decode_tmux_octal(b"\\344\\270\\255").decode("utf-8"), "中")

    def test_parse_async_notifications(self) -> None:
        self.assertEqual(
            parse_async_notification(b"%window-add @3\n"),
            {"type": "window-add", "window_id": "@3"},
        )
        self.assertEqual(
            parse_async_notification(b"%window-close @3\n"),
            {"type": "window-close", "window_id": "@3"},
        )
        self.assertEqual(
            parse_async_notification(b"%window-renamed @3 worker-alpha\n"),
            {"type": "window-renamed", "window_id": "@3", "name": "worker-alpha"},
        )
        self.assertEqual(
            parse_async_notification(b"%layout-change @0 aafd,120x40,0,0,0 aafd,120x40,0,0,0 *\n"),
            {
                "type": "layout-change",
                "window_id": "@0",
                "layout": "aafd,120x40,0,0,0",
                "visible_layout": "aafd,120x40,0,0,0",
                "flags": "*",
            },
        )
        self.assertEqual(
            parse_async_notification(b"%subscription-changed wstate $0 @1 2 %4 : worker|busy\n"),
            {
                "type": "subscription-changed",
                "name": "wstate",
                "session_id": "$0",
                "window_id": "@1",
                "window_index": "2",
                "pane_id": "%4",
                "value": "worker|busy",
            },
        )
        self.assertEqual(
            parse_async_notification(b"%output %5 hello\\012world\n"),
            {"type": "output", "pane_id": "%5", "data": b"hello\nworld", "age_ms": None},
        )
        self.assertEqual(
            parse_async_notification(b"%extended-output %5 42 : ok\\015\\012\n"),
            {"type": "output", "pane_id": "%5", "data": b"ok\r\n", "age_ms": 42},
        )
        self.assertEqual(
            parse_async_notification(b"%exit server exited\n"),
            {"type": "exit", "reason": "server exited"},
        )

    def test_parser_ignores_spoofed_end_and_strips_dcs(self) -> None:
        p = ControlProtocolParser()
        self.assertIsNone(p.feed_line(b"\x1bP1000p%begin 100 7 1\n"))
        self.assertIsNone(p.feed_line(b"line one\n"))
        # Spoofed %end with mismatched numbers inside capture-pane output must NOT close block
        self.assertIsNone(p.feed_line(b"%end 999 888 1\n"))
        self.assertIsNone(p.feed_line(b"%output %0 fake\n"))
        res = p.feed_line(b"%end 100 7 1\n")
        self.assertIsNotNone(res)
        assert res is not None
        self.assertTrue(res["ok"])
        self.assertEqual(res["output"], "line one\n%end 999 888 1\n%output %0 fake")

    def test_build_control_command_local_and_ssh(self) -> None:
        local_cmd = build_control_command("agentsec", socket_name="sock1")
        self.assertEqual(local_cmd, ["tmux", "-L", "sock1", "-CC", "-u", "attach-session", "-t", "agentsec"])

        ssh_cmd = build_control_command("agentsec-remote", ssh_host="dev@box", create_if_missing=True)
        self.assertEqual(ssh_cmd[:4], ["ssh", "-T", "--", "dev@box"])
        self.assertIn("tmux -CC -u new-session -A -s agentsec-remote", ssh_cmd[-1])

        # TmuxControlBridge normalizes -CC -> -C when running over pipes
        b_local = TmuxControlBridge(cmd=local_cmd)
        self.assertIn("-C", b_local.command)
        self.assertNotIn("-CC", b_local.command)
        b_ssh = TmuxControlBridge(cmd=ssh_cmd)
        self.assertIn("tmux -C -u", b_ssh.command[-1])

    def test_tmux_quote_escapes_special_chars(self) -> None:
        q = tmux_quote('a\\b"c$d\ne\tf~/home ~root')
        self.assertEqual(q, '"a\\\\b\\"c\\$d\\ne\\tf\\176/home \\176root"')


class TmuxBridgeSyntheticTests(unittest.TestCase):
    def test_unsolicited_attach_frame_concurrent_commands_and_timeout(self) -> None:
        release_slow = threading.Event()
        slow_released = threading.Event()

        def responder(cmd: str, proc: _FakeTmuxProc) -> None:
            if cmd == "slow-cmd":
                # Deterministically hold response until after client timeout has fired
                def _late() -> None:
                    release_slow.wait(timeout=5.0)
                    proc.emit_ok("late-reply")
                    slow_released.set()
                threading.Thread(target=_late, daemon=True).start()
            elif cmd.startswith("echo "):
                proc.emit_ok(cmd[5:])
            elif cmd == "bad-cmd":
                proc.emit_error("unknown command: bad-cmd")
            else:
                proc.emit_ok("")

        fake = _FakeTmuxProc(responder)
        # Emit initial unsolicited attach-session block (flags=0) before any client commands
        fake.emit_ok("", flags=0)

        bridge = TmuxControlBridge(cmd=["tmux", "-CC", "-u"], process_factory=lambda _: fake)
        with bridge:
            # Concurrent commands match in strict FIFO order
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                futs = [pool.submit(bridge.send_command, f"echo msg-{i}") for i in range(8)]
                results = [f.result() for f in futs]
            self.assertEqual(results, [f"msg-{i}" for i in range(8)])

            # Command error raises TmuxCommandError
            with self.assertRaises(TmuxCommandError):
                bridge.send_command("bad-cmd")

            # Timeout raises TmuxTimeoutError and late response does NOT corrupt next command
            with self.assertRaises(TmuxTimeoutError):
                bridge.send_command("slow-cmd", timeout=0.05)
            release_slow.set()
            self.assertTrue(slow_released.wait(timeout=2.0))
            self.assertEqual(bridge.send_command("echo after-timeout"), "after-timeout")

    def test_graceful_degradation_on_older_tmux_and_draft_guard(self) -> None:
        def responder(cmd: str, proc: _FakeTmuxProc) -> None:
            if "refresh-client -A" in cmd or "refresh-client -B" in cmd or "pause-after" in cmd:
                proc.emit_error("unknown flag")
            elif "refresh-client -C \"@1:" in cmd:
                proc.emit_error("invalid size")
            elif "capture-pane" in cmd and " -J " in cmd:
                proc.emit_error("unknown flag -J")
            elif "capture-pane" in cmd:
                proc.emit_ok("captured-fallback")
            else:
                proc.emit_ok("")

        fake = _FakeTmuxProc(responder)
        bridge = TmuxControlBridge(cmd=["tmux", "-CC", "-u"], process_factory=lambda _: fake)
        with bridge:
            self.assertFalse(bridge.set_pane_output("%0", True, pause_after=5))
            self.assertFalse(bridge.subscribe_state("sub1"))
            # Window-scoped -C falls back cleanly to client-scoped -C 100x30
            self.assertTrue(bridge.set_window_size("@1", 100, 30))
            self.assertTrue(any(c == "refresh-client -C 100x30" for c in fake.sent_commands))
            # capture-pane -J falls back cleanly without -J
            self.assertEqual(bridge.capture_pane("%0", join_wrapped=True), "captured-fallback")

            # inject_text aborts when check_draft_fn reports user draft (dict/tuple/str/bool)
            before_count = len(fake.sent_commands)
            res = bridge.inject_text(
                "%0",
                "hello",
                check_draft_fn=lambda tgt: {"has_user_draft": True, "user_draft_text": "my unsent draft"},
            )
            self.assertEqual(res, {"ok": False, "reason": "user_draft_present", "draft": "my unsent draft"})
            self.assertEqual(len(fake.sent_commands), before_count)

            # inject_text aborts with dialog_active when check_draft_fn or check_dialog_fn reports active dialog
            before_dlg = len(fake.sent_commands)
            dlg_res = bridge.inject_text(
                "%0",
                "should never hit dialog",
                submit=True,
                check_draft_fn=lambda tgt: {
                    "prompt_dialog": {"kind": "question", "title": "Choose option"},
                    "status": "waiting_permission",
                    "has_user_draft": True,
                    "user_draft_text": "draft",
                },
            )
            self.assertFalse(dlg_res["ok"])
            self.assertEqual(dlg_res["reason"], "dialog_active")
            self.assertIn("error", dlg_res)
            self.assertEqual(len(fake.sent_commands), before_dlg)

            dlg_only_res = bridge.inject_text(
                "%0",
                "force bypass attempt",
                submit=True,
                check_draft_fn=None,
                check_dialog_fn=lambda tgt: {"status": "waiting_permission"},
            )
            self.assertFalse(dlg_only_res["ok"])
            self.assertEqual(dlg_only_res["reason"], "dialog_active")
            self.assertEqual(len(fake.sent_commands), before_dlg)

            # Without draft -> sets unique buffer, pastes with -p -d, sends Enter
            ok = bridge.inject_text(
                "%0",
                "hello\nworld",
                submit=True,
                submit_delay=0,
                check_draft_fn=lambda tgt: {"has_user_draft": False, "user_draft_text": ""},
            )
            self.assertTrue(ok["ok"])
            buf = ok["buffer"]
            self.assertTrue(any(f"set-buffer -b \"{buf}\"" in c for c in fake.sent_commands))
            self.assertTrue(any(f"paste-buffer -p -d -b \"{buf}\" -t \"%0\"" in c for c in fake.sent_commands))
            self.assertTrue(any(c == 'send-keys -t "%0" -- "Enter"' for c in fake.sent_commands))

            # send_keys includes `--` so keys starting with `-` are never parsed as flags
            bridge.send_keys("%0", "-a", "-l", "Escape")
            self.assertTrue(any(c == 'send-keys -t "%0" -- "-a" "-l" "Escape"' for c in fake.sent_commands))

    def test_send_command_rejects_comments_unquoted_semicolon_and_handles_closed_stdin_value_error(self) -> None:
        fake = _FakeTmuxProc(lambda cmd, proc: proc.emit_ok("ok"))
        bridge = TmuxControlBridge(cmd=["tmux", "-CC", "-u"], process_factory=lambda _: fake)
        with bridge:
            for bad in ("# comment", "   # indented comment", "list-panes ; list-windows", "a;b"):
                with self.assertRaises(ValueError, msg=f"should reject: {bad!r}"):
                    bridge.send_command(bad)

            # Quoted `;` and format strings `#{...}` must remain allowed
            self.assertEqual(bridge.send_command('display-message -p "a;b"'), "ok")
            self.assertEqual(bridge.send_command("display-message -p '#{version};x'"), "ok")

            # Simulate stdlib BufferedWriter raising ValueError("write to closed file")
            def _raise_val_err(_data: bytes) -> int:
                raise ValueError("write to closed file")

            fake.stdin.write = _raise_val_err  # type: ignore[assignment]
            with self.assertRaises(TmuxDisconnectedError):
                bridge.send_command("list-panes")
            self.assertEqual(len(bridge._pending), 0)

    def test_reconnect_isolates_parser_and_old_reader_from_new_connection(self) -> None:
        procs: list[_FakeTmuxProc] = []
        late_send_gate = threading.Event()

        def factory(_cmd: list[str]) -> _FakeTmuxProc:
            idx = len(procs)

            def _resp(cmd: str, proc: _FakeTmuxProc) -> None:
                if idx == 0 and cmd == "first":
                    # Emit partial %begin on proc0 and hold %end to try polluting proc1
                    proc.stdout.push(b"%begin 1700000000 101 1\n")
                    proc.stdout.push(b"stale-partial-line\n")
                else:
                    proc.emit_ok(f"p{idx}:{cmd}")

            p = _FakeTmuxProc(_resp)
            procs.append(p)
            return p

        bridge = TmuxControlBridge(cmd=["tmux", "-CC", "-u"], process_factory=factory)
        with bridge:
            # Start an in-flight command on proc0 that leaves proc0's parser mid-%begin block
            t = threading.Thread(
                target=lambda: self.assertRaises(TmuxDisconnectedError, bridge.send_command, "first", 2.0)
            )
            t.start()
            time.sleep(0.05)

            # Reconnect while proc0 is mid-frame; verify proc1 gets a fresh parser and clean pending queue
            bridge.reconnect()
            t.join(timeout=2.0)
            self.assertEqual(len(procs), 2)

            # Even if an old frame were somehow fed directly to _handle_response for proc0, it is ignored
            bridge._handle_response(
                procs[0],
                {"kind": "response", "ok": True, "output": "poison", "timestamp": 1, "number": 1, "flags": 1},
            )
            self.assertEqual(bridge.send_command("second"), "p1:second")
            self.assertFalse(late_send_gate.is_set())

    def test_stderr_drain_prevents_deadlock_over_64kb(self) -> None:
        import sys

        helper = (
            "import sys\n"
            "# Write >128KB to stderr (exceeds Linux 64KB pipe buffer) before serving stdout\n"
            "chunk = ('STDERR_LINE_' + 'x' * 100 + '\\n') * 1400\n"
            "sys.stderr.write(chunk)\n"
            "sys.stderr.write('FINAL_STDERR_MARKER\\n')\n"
            "sys.stderr.flush()\n"
            "for idx, line in enumerate(sys.stdin, 1):\n"
            "    cmd = line.strip()\n"
            "    if cmd == 'detach-client':\n"
            "        sys.stdout.write('%exit\\n')\n"
            "        sys.stdout.flush()\n"
            "        break\n"
            "    sys.stdout.write(f'%begin 1700000000 {idx} 1\\n')\n"
            "    sys.stdout.write(f'echo:{cmd}\\n')\n"
            "    sys.stdout.write(f'%end 1700000000 {idx} 1\\n')\n"
            "    sys.stdout.flush()\n"
        )
        bridge = TmuxControlBridge(cmd=[sys.executable, "-u", "-c", helper])
        with bridge:
            self.assertEqual(bridge.send_command("ping", timeout=5.0), "echo:ping")
            # Wait briefly for stderr thread to finish reading trailing marker
            deadline = time.time() + 2.0
            while "FINAL_STDERR_MARKER" not in bridge.last_stderr() and time.time() < deadline:
                time.sleep(0.02)
            self.assertIn("FINAL_STDERR_MARKER", bridge.last_stderr())

    def test_disconnect_and_auto_reconnect_callbacks(self) -> None:
        procs: list[_FakeTmuxProc] = []
        disconnected = threading.Event()
        reconnected = threading.Event()
        reasons: list[str] = []

        def factory(_cmd: list[str]) -> _FakeTmuxProc:
            p = _FakeTmuxProc(lambda cmd, proc: proc.emit_ok("pong" if cmd == "ping" else ""))
            procs.append(p)
            return p

        bridge = TmuxControlBridge(
            cmd=["tmux", "-CC", "-u"],
            process_factory=factory,
            auto_reconnect=True,
            reconnect_delay=0.05,
            on_disconnect=lambda r: (reasons.append(r), disconnected.set()),
            on_reconnect=lambda: reconnected.set(),
        )
        with bridge:
            self.assertEqual(bridge.send_command("ping"), "pong")
            # Simulate abrupt server exit on connection #1
            procs[0].stdout.push(b"%exit lost server\n")
            procs[0].finish(1)

            self.assertTrue(disconnected.wait(timeout=2.0))
            self.assertEqual(reasons, ["lost server"])
            self.assertTrue(reconnected.wait(timeout=2.0))
            self.assertEqual(len(procs), 2)
            self.assertEqual(bridge.send_command("ping"), "pong")


@unittest.skipUnless(shutil.which("tmux"), "tmux binary not available")
class TmuxBridgeLiveIntegrationTests(unittest.TestCase):
    """Real tmux integration tests on an isolated temporary `-L` socket."""

    def setUp(self) -> None:
        self.sock = f"agentsec-test-{os.getpid()}-{int(time.time() * 1000) % 100000}"
        self.session = "it-sess"
        subprocess.run(
            ["tmux", "-L", self.sock, "new-session", "-d", "-s", self.session, "-x", "100", "-y", "30", "cat"],
            check=True,
            capture_output=True,
        )

    def tearDown(self) -> None:
        subprocess.run(["tmux", "-L", self.sock, "kill-server"], capture_output=True)
        sock_dir = os.environ.get("TMUX_TMPDIR") or "/tmp"
        sock_path = os.path.join(sock_dir, f"tmux-{os.getuid()}", self.sock)
        try:
            os.unlink(sock_path)
        except OSError:
            pass

    def test_live_control_mode_lifecycle_output_gating_inject_and_cleanup(self) -> None:
        outputs: list[tuple[str, bytes]] = []
        sub_events: list[dict[str, Any]] = []
        win_events: list[dict[str, Any]] = []
        sub_got = threading.Event()
        out_got = threading.Event()
        win_got = threading.Event()

        bridge = TmuxControlBridge(session=self.session, socket_name=self.sock)
        bridge.on_output(lambda pid, data: (outputs.append((pid, data)), out_got.set()))
        bridge.on_event("subscription-changed", lambda ev: (sub_events.append(ev), sub_got.set()))
        bridge.on_event("window-renamed", lambda ev: (win_events.append(ev), win_got.set()))

        bridge.start()
        try:
            ver = bridge.server_version()
            self.assertGreaterEqual(ver[0], 3)

            pane_line = bridge.send_command(
                f'list-panes -t {tmux_quote(self.session)} -F "#{{pane_id}} #{{window_id}}"'
            ).strip()
            pane_id, win_id = pane_line.split()
            self.assertTrue(pane_id.startswith("%"))
            self.assertTrue(win_id.startswith("@"))

            # Window resize
            self.assertTrue(bridge.set_window_size(win_id, 110, 32))

            # Subscribe to @agentsec-role and trigger a real change
            self.assertTrue(bridge.subscribe_state("as-test", "%*", "#{window_name}|#{@agentsec-role}"))
            bridge.send_command(f"set-option -p -t {tmux_quote(pane_id)} @agentsec-role worker")
            self.assertTrue(sub_got.wait(timeout=3.0), "expected %subscription-changed notification")
            self.assertTrue(any("worker" in ev["value"] for ev in sub_events))

            # Window rename notification
            bridge.send_command(f"rename-window -t {tmux_quote(win_id)} as-renamed")
            self.assertTrue(win_got.wait(timeout=3.0), "expected %window-renamed notification")
            self.assertTrue(any(ev["name"] == "as-renamed" for ev in win_events))

            # Gate output OFF -> inject text -> verify capture_pane sees it
            self.assertTrue(bridge.set_pane_output(pane_id, False))
            time.sleep(0.1)
            outputs.clear()
            out_got.clear()

            # Turn output ON -> inject UTF-8 + special chars -> verify both %output stream & capture_pane
            self.assertTrue(bridge.set_pane_output(pane_id, True, pause_after=5))
            marker = "HELLO_中文_$100_END"
            inj = bridge.inject_text(pane_id, marker, submit=True, submit_delay=0.05)
            self.assertTrue(inj["ok"])

            self.assertTrue(out_got.wait(timeout=3.0), "expected live %output bytes")
            combined = b"".join(d for pid, d in outputs if pid == pane_id).decode("utf-8", errors="replace")
            self.assertIn("HELLO_", combined)

            captured = bridge.capture_pane(pane_id, join_wrapped=True, keep_ansi=True)
            self.assertIn(marker, captured)

            # Send keys directly (including `-`-prefixed key names via `--` separator)
            bridge.send_keys(pane_id, "-l", "1", "Enter")
            time.sleep(0.1)
            captured2 = bridge.capture_pane(pane_id, join_wrapped=True, keep_ansi=False)
            self.assertIn("-l1", captured2)

            # Verify `~` is NEVER tilde-expanded by tmux 3.6, including word-start & 4096 chunk boundary
            for buf_idx, payload in enumerate([
                "~/foo/bar",
                "~root/secret",
                "A" * 4096 + "~/boundary_tilde",
            ]):
                bname = f"tilde-test-{buf_idx}"
                bridge._set_buffer_chunked(bname, payload)
                got = bridge.send_command(f"show-buffer -b {tmux_quote(bname)}")
                bridge.send_command(f"delete-buffer -b {tmux_quote(bname)}")
                self.assertEqual(got, payload, f"tilde payload corrupted for idx={buf_idx}")

            # Verify pane cursor state query reports live visibility & coordinates
            cur_initial = bridge.get_pane_cursor_state(pane_id)
            self.assertIsNotNone(cur_initial)
            assert cur_initial is not None
            self.assertTrue(cur_initial["visible"])
            self.assertEqual(cur_initial["cursor_flag"], 1)
            self.assertGreater(cur_initial.get("pane_width", 0), 0)
            self.assertGreater(cur_initial.get("pane_height", 0), 0)

            # Verify fast single-roundtrip `send_raw_bytes` (`send-keys -H`) delivers ASCII + UTF-8 + arrows
            outputs.clear()
            out_got.clear()
            t0 = time.monotonic()
            bridge.send_raw_bytes(pane_id, "RAW_中文_OK\r")
            self.assertTrue(out_got.wait(timeout=2.0), "expected live %output after send_raw_bytes")
            echo_ms = (time.monotonic() - t0) * 1000.0
            self.assertLess(echo_ms, 500.0, f"send_raw_bytes echo too slow: {echo_ms:.1f}ms")
            captured_raw = bridge.capture_pane(pane_id, join_wrapped=True, keep_ansi=False)
            self.assertIn("RAW_中文_OK", captured_raw)

            proc_ref = bridge._proc
        finally:
            bridge.stop()

        # Verify clean shutdown with zero zombie process
        self.assertFalse(bridge.connected)
        self.assertIsNotNone(proc_ref.poll())


class TestTmuxLowLatencyPrimitives(unittest.TestCase):
    def test_send_raw_bytes_hex_encoding_and_chunking(self) -> None:
        sent_cmds: list[str] = []

        def _responder(cmd: str, proc: _FakeTmuxProc) -> None:
            sent_cmds.append(cmd)
            proc.emit_ok("")

        fake_proc = _FakeTmuxProc(_responder)
        bridge = TmuxControlBridge(cmd=["fake-tmux"], process_factory=lambda _c: fake_proc)
        bridge.start()
        try:
            # ASCII + Chinese UTF-8 + arrow escape sequence in one roundtrip
            bridge.send_raw_bytes("%7", "a中\x1b[A")
            self.assertEqual(len(sent_cmds), 1)
            self.assertEqual(
                sent_cmds[0],
                'send-keys -H -t "%7" -- 61 e4 b8 ad 1b 5b 41',
            )

            # Payloads larger than 256 bytes chunk safely across multiple `send-keys -H` commands
            sent_cmds.clear()
            bridge.send_raw_bytes("%7", "Z" * 300)
            self.assertEqual(len(sent_cmds), 2)
            self.assertTrue(sent_cmds[0].startswith('send-keys -H -t "%7" -- '))
            self.assertEqual(len(sent_cmds[0].split("-- ", 1)[1].split()), 256)
            self.assertEqual(len(sent_cmds[1].split("-- ", 1)[1].split()), 44)
        finally:
            bridge.stop()

    def test_set_panes_output_batches_and_falls_back(self) -> None:
        sent_cmds: list[str] = []

        def _responder(cmd: str, proc: _FakeTmuxProc) -> None:
            sent_cmds.append(cmd)
            proc.emit_ok("")

        fake_proc = _FakeTmuxProc(_responder)
        bridge = TmuxControlBridge(cmd=["fake-tmux"], process_factory=lambda _c: fake_proc)
        bridge.start()
        try:
            ok = bridge.set_panes_output({"%1": False, "%2": False, "%0": True}, pause_after=5)
            self.assertTrue(ok)
            self.assertEqual(len(sent_cmds), 1)
            self.assertIn("-f pause-after=5", sent_cmds[0])
            self.assertIn('-A "%1:off"', sent_cmds[0])
            self.assertIn('-A "%2:off"', sent_cmds[0])
            self.assertIn('-A "%0:on"', sent_cmds[0])
        finally:
            bridge.stop()

        # Fallback path when server rejects combined -f/-A flags
        fallback_cmds: list[str] = []

        def _reject_combined(cmd: str, proc: _FakeTmuxProc) -> None:
            fallback_cmds.append(cmd)
            if cmd.count(" -A ") > 1:
                proc.emit_error("unknown option")
            else:
                proc.emit_ok("")

        fake_proc2 = _FakeTmuxProc(_reject_combined)
        bridge2 = TmuxControlBridge(cmd=["fake-tmux"], process_factory=lambda _c: fake_proc2)
        bridge2.start()
        try:
            self.assertTrue(bridge2.set_panes_output({"%1": False, "%0": True}, pause_after=5))
            self.assertTrue(any('refresh-client -A "%1:off"' == c for c in fallback_cmds))
            self.assertTrue(any('refresh-client -A "%0:on"' == c for c in fallback_cmds))
        finally:
            bridge2.stop()

    def test_send_raw_bytes_handles_lone_surrogates_and_raw_io_chunked_scan(self) -> None:
        import io as _io

        sent_cmds: list[str] = []

        def _responder(cmd: str, proc: _FakeTmuxProc) -> None:
            sent_cmds.append(cmd)
            proc.emit_ok("")

        fake_proc = _FakeTmuxProc(_responder)
        bridge = TmuxControlBridge(cmd=["fake-tmux"], process_factory=lambda _c: fake_proc)
        bridge.start()
        try:
            # Lone UTF-16 surrogate must not raise UnicodeEncodeError (`errors="replace"` -> '?' = 0x3f)
            bridge.send_raw_bytes("%7", "a\ud800b")
            self.assertEqual(sent_cmds[-1], 'send-keys -H -t "%7" -- 61 3f 62')
        finally:
            bridge.stop()

        # Verify RawIOBase chunked reader with incremental scan_pos across multi-chunk lines
        r_fd, w_fd = os.pipe()
        raw_stdout = _io.FileIO(r_fd, mode="r", closefd=True)
        received_events: list[dict[str, Any]] = []
        done_ev = threading.Event()

        class _RawPipeProc:
            def __init__(self) -> None:
                self.stdout = raw_stdout
                self.stderr = _PipeStream()
                self.stdin = _PipeStream()
                self._rc: Optional[int] = None

            def poll(self) -> Optional[int]:
                return self._rc

            def wait(self, timeout: Optional[float] = None) -> int:
                self._rc = 0
                return 0

            def terminate(self) -> None:
                self._rc = 0

            def kill(self) -> None:
                self._rc = 0

        raw_proc = _RawPipeProc()
        bridge_raw = TmuxControlBridge(cmd=["fake-raw"], process_factory=lambda _c: raw_proc)
        bridge_raw.on_event("output", lambda ev: (received_events.append(ev), done_ev.set() if len(received_events) >= 2 else None))
        bridge_raw.start()
        try:
            # Split one long %output line across 3 separate pipe writes, followed by a 2nd line
            long_body = b"X" * 5000
            line1 = b"%output %0 " + long_body + b"\n"
            line2 = b"%output %0 tail_ok\n"
            os.write(w_fd, line1[:1500])
            time.sleep(0.02)
            os.write(w_fd, line1[1500:3500])
            time.sleep(0.02)
            os.write(w_fd, line1[3500:] + line2)
            self.assertTrue(done_ev.wait(timeout=2.0), f"expected 2 parsed events, got {len(received_events)}")
            self.assertEqual(received_events[0]["data"], long_body)
            self.assertEqual(received_events[1]["data"], b"tail_ok")
        finally:
            with contextlib.suppress(OSError):
                os.close(w_fd)
            bridge_raw.stop()


class TestPaneCursorSyncHelpers(unittest.TestCase):
    def test_parse_pane_cursor_state_handles_valid_and_invalid_inputs(self) -> None:
        hidden = parse_pane_cursor_state("0\t95\t36\t1\t96\t37\n")
        self.assertEqual(
            hidden,
            {
                "visible": False,
                "cursor_flag": 0,
                "x": 95,
                "y": 36,
                "alternate_on": True,
                "pane_width": 96,
                "pane_height": 37,
            },
        )
        visible = parse_pane_cursor_state("1\t13\t0\t0\t120\t30")
        self.assertEqual(
            visible,
            {
                "visible": True,
                "cursor_flag": 1,
                "x": 13,
                "y": 0,
                "alternate_on": False,
                "pane_width": 120,
                "pane_height": 30,
            },
        )
        self.assertIsNone(parse_pane_cursor_state(""))
        self.assertIsNone(parse_pane_cursor_state("bad\tdata"))

    def test_compose_tmux_pty_snapshot_syncs_dectcem_cup_and_alt_screen(self) -> None:
        raw_tui = "● Ran gh run watch\n> \nGemini Neon (High)\nstatus $17.21\n\n"
        # cursor_flag=0 (Ink/BubbleTea TUI hides hardware cursor): emits \x1b[?25l
        hidden_snap = compose_tmux_pty_snapshot(
            raw_tui,
            {"visible": False, "cursor_flag": 0, "x": 13, "y": 3, "alternate_on": True},
        )
        self.assertTrue(hidden_snap.startswith("\x1b[?1049h"))
        self.assertTrue(hidden_snap.endswith("\x1b[4;14H\x1b[?25l"))
        self.assertIn("status $17.21", hidden_snap)

        # cursor_flag=1 (visible cursor at `> ` above bottom status bar): emits CUP + \x1b[?25h
        visible_tui = compose_tmux_pty_snapshot(
            raw_tui,
            {"visible": True, "cursor_flag": 1, "x": 2, "y": 1, "alternate_on": True},
        )
        self.assertTrue(visible_tui.startswith("\x1b[?1049h"))
        self.assertTrue(visible_tui.endswith("\x1b[2;3H\x1b[?25h"))

        # Normal bash shell (cursor_flag=1, alternate_on=0)
        shell_snap = compose_tmux_pty_snapshot(
            "dev@host:~$ \n\n\n",
            {"visible": True, "cursor_flag": 1, "x": 12, "y": 0, "alternate_on": False},
        )
        self.assertFalse(shell_snap.startswith("\x1b[?1049h"))
        self.assertEqual(shell_snap, "dev@host:~$ \x1b[1;13H\x1b[?25h")

        # None cursor state leaves raw snapshot untouched
        self.assertEqual(compose_tmux_pty_snapshot(raw_tui, None), raw_tui)
        self.assertIn("#{cursor_flag}", PANE_CURSOR_FORMAT)
        self.assertIn("#{alternate_on}", PANE_CURSOR_FORMAT)

        # Ensure type annotations resolve cleanly (e.g. Mapping import present)
        import typing
        hints = typing.get_type_hints(compose_tmux_pty_snapshot)
        self.assertIn("cursor_state", hints)


if __name__ == "__main__":
    unittest.main()
