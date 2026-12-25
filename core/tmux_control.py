"""Persistent single-connection tmux Control Mode (`tmux -CC -u` / `-C -u`) bridge.

Pure Python standard-library implementation managing an entire local or SSH-remote
tmux session over a single stdin/stdout control stream:
- Parses `%begin` / `%end` / `%error` command response frames (distinguishing
  client-issued commands via `flags & 1` from unsolicited attach/keybinding blocks).
- Decodes asynchronous control notifications (`%window-add`, `%window-close`,
  `%window-renamed`, `%layout-change`, `%subscription-changed`, `%output`,
  `%extended-output`, `%pause`, `%continue`, `%session-changed`, `%exit`, etc.)
  with byte-accurate tmux octal unescaping (`\012`, `\134`, `\\`, raw & octal UTF-8).
- Provides safe, tmux 3.2~3.6 compatible control primitives with graceful
  degradation on older servers, draft-checked atomic text injection, disconnect /
  reconnect callbacks, and zombie-free shutdown.
"""
from __future__ import annotations

from collections import deque
import contextlib
from dataclasses import dataclass, field
import io
import re
import secrets
import shlex
import subprocess
import threading
import time
from typing import Any, Callable, Mapping, Optional, Sequence, Union


class TmuxControlError(Exception):
    """Base exception for tmux Control Mode bridge errors."""


class TmuxCommandError(TmuxControlError):
    """Raised when tmux responds with `%error` for a control command."""

    def __init__(self, command: str, message: str) -> None:
        self.command = command
        self.error_text = message
        super().__init__(f"tmux command failed ({command!r}): {message}")


class TmuxTimeoutError(TmuxControlError, TimeoutError):
    """Raised when a control command exceeds its response timeout."""


class TmuxDisconnectedError(TmuxControlError):
    """Raised when the tmux control connection is closed or disconnected."""


# DCS wrapper emitted by `tmux -CC` when attached to a TTY.
_DCS_START_RE = re.compile(rb"^\x1bP1000p")
_DCS_END_RE = re.compile(rb"\x1b\\$")

_BEGIN_RE = re.compile(r"^%begin\s+(\d+)\s+(\d+)\s+(\d+)\s*$")
_END_RE = re.compile(r"^%end\s+(\d+)\s+(\d+)\s+(\d+)\s*$")
_ERROR_RE = re.compile(r"^%error\s+(\d+)\s+(\d+)\s+(\d+)\s*$")

_OCTAL_ESCAPE_RE = re.compile(rb"\\([0-7]{3}|\\)")

_BUF_CHUNK_SIZE = 4096
_RAW_HEX_CHUNK_BYTES = 256
_READ_CHUNK_BYTES = 65536

PANE_CURSOR_FORMAT = "#{cursor_flag}\t#{cursor_x}\t#{cursor_y}\t#{alternate_on}\t#{pane_width}\t#{pane_height}"


def parse_pane_cursor_state(raw: str) -> Optional[dict[str, Any]]:
    """Parse tmux `display-message -p` cursor/screen state (`PANE_CURSOR_FORMAT`).

    Returns `None` if `raw` is empty or cannot be parsed (e.g. legacy mocks or
    disconnected panes), allowing graceful fallback.
    """
    text = str(raw or "").strip()
    if not text:
        return None
    first = text.splitlines()[0].strip()
    parts = first.split("\t")
    if len(parts) < 3:
        parts = first.split()
    if len(parts) < 3:
        return None
    try:
        cursor_flag = int(parts[0])
        cursor_x = max(0, int(parts[1]))
        cursor_y = max(0, int(parts[2]))
    except ValueError:
        return None

    alternate_on = False
    if len(parts) >= 4:
        with contextlib.suppress(ValueError):
            alternate_on = int(parts[3]) != 0

    state: dict[str, Any] = {
        "visible": cursor_flag != 0,
        "cursor_flag": 1 if cursor_flag != 0 else 0,
        "x": cursor_x,
        "y": cursor_y,
        "alternate_on": alternate_on,
    }
    if len(parts) >= 5:
        with contextlib.suppress(ValueError):
            pw = int(parts[4])
            if pw > 0:
                state["pane_width"] = pw
    if len(parts) >= 6:
        with contextlib.suppress(ValueError):
            ph = int(parts[5])
            if ph > 0:
                state["pane_height"] = ph
    return state


def compose_tmux_pty_snapshot(
    raw_screen: str,
    cursor_state: Optional[Mapping[str, Any]],
) -> str:
    """Attach tmux cursor positioning (CUP), DECTCEM visibility (`\\x1b[?25l`/`h`),
    and alternate-screen sync (`\\x1b[?1049h`) to a `capture-pane -p -e` snapshot."""
    if not cursor_state:
        return raw_screen

    visible = bool(
        cursor_state["visible"]
        if "visible" in cursor_state
        else int(cursor_state.get("cursor_flag", 1)) != 0
    )
    cur_x = max(0, int(cursor_state.get("x", 0) or 0))
    cur_y = max(0, int(cursor_state.get("y", 0) or 0))
    alt_on = bool(cursor_state.get("alternate_on", False))

    lines = raw_screen.splitlines()
    last_non_empty = -1
    for idx in range(len(lines) - 1, -1, -1):
        if lines[idx].strip():
            last_non_empty = idx
            break
    if visible:
        keep = max(last_non_empty + 1, min(len(lines), cur_y + 1))
    else:
        keep = last_non_empty + 1
    body = "\n".join(lines[:keep]) if keep > 0 else ""

    prefix = "\x1b[?1049h" if alt_on else ""
    vis_seq = "\x1b[?25h" if visible else "\x1b[?25l"
    suffix = f"\x1b[{cur_y + 1};{cur_x + 1}H{vis_seq}"
    return f"{prefix}{body}{suffix}"


def decode_tmux_octal(raw: Union[bytes, bytearray, str]) -> bytes:
    """Decode tmux `%output` / `%extended-output` octal-escaped payload to raw bytes.

    Handles both tmux's standard 3-digit octal escapes (e.g. `\\012`, `\\033`,
    `\\134`, `\\344\\270\\255`) and literal `\\\\` backslash escapes while
    preserving raw UTF-8 byte sequences emitted under `tmux -u`.
    """
    data = raw.encode("utf-8") if isinstance(raw, str) else bytes(raw)
    if b"\\" not in data:
        return data

    def _repl(m: re.Match[bytes]) -> bytes:
        tok = m.group(1)
        if tok == b"\\":
            return b"\\"
        return bytes([int(tok, 8) & 0xFF])

    return _OCTAL_ESCAPE_RE.sub(_repl, data)


def tmux_quote(text: str) -> str:
    """Quote an arbitrary UTF-8 string for tmux's double-quoted command parser."""
    out = ['"']
    for ch in text:
        code = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "$":
            out.append("\\$")
        elif ch == "~":
            # tmux expands leading `~`/`~user` even inside double quotes; octal \176 stays literal.
            out.append("\\176")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif code < 0x20 or code == 0x7F:
            out.append(f"\\{code:03o}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _validate_control_command(cmd_str: str) -> None:
    """Validate a single control-mode command to prevent FIFO response desynchronization.

    Rejects empty lines, multiline strings, `#` comments (tmux emits no `%begin`/`%end`
    frame for comments), and unquoted `;` separators (which split into multiple commands
    and emit extra `%begin`/`%end` frames).
    """
    if not cmd_str:
        raise ValueError("tmux command must not be empty")
    if "\n" in cmd_str or "\r" in cmd_str:
        raise ValueError("tmux control command must be a single line")
    if cmd_str.startswith("#"):
        raise ValueError("tmux control command must not start with '#' comment")

    in_single = False
    in_double = False
    brace_depth = 0
    escaped = False
    for ch in cmd_str:
        if escaped:
            escaped = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if in_double:
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if brace_depth > 0:
            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                brace_depth -= 1
            continue
        if ch == "\\":
            escaped = True
        elif ch == "'":
            in_single = True
        elif ch == '"':
            in_double = True
        elif ch == "{":
            brace_depth += 1
        elif ch == ";":
            raise ValueError("tmux control command must not contain unquoted ';' command separator")


def _normalize_pipe_command(cmd: Sequence[str]) -> list[str]:
    """Normalize `-CC` -> `-C` when spawning over non-TTY pipes.

    `tmux -CC` calls `tcgetattr(STDIN_FILENO)` to disable terminal echo and exits
    with `tcgetattr failed: Inappropriate ioctl for device` on pipes (`subprocess.PIPE`
    or `ssh -T`). `-C` provides the exact same control mode protocol without TTY ioctls.
    """
    args = [str(a) for a in cmd]
    if not args:
        return args
    out: list[str] = []
    for i, arg in enumerate(args):
        if arg == "-CC":
            out.append("-C")
        elif i == len(args) - 1 and "tmux" in arg and " -CC" in arg:
            out.append(re.sub(r"(?<!\S)-CC(?=\s|$)", "-C", arg))
        else:
            out.append(arg)
    return out


def build_control_command(
    session: str,
    *,
    socket_name: Optional[str] = None,
    socket_path: Optional[str] = None,
    ssh_host: Optional[str] = None,
    tmux_bin: str = "tmux",
    ssh_bin: str = "ssh",
    ssh_options: Sequence[str] = (),
    create_if_missing: bool = False,
) -> list[str]:
    """Build a local or SSH-remote `tmux -CC -u` control-mode command argv."""
    tmux_args: list[str] = [tmux_bin]
    if socket_name:
        tmux_args += ["-L", socket_name]
    if socket_path:
        tmux_args += ["-S", socket_path]
    tmux_args += ["-CC", "-u"]
    if create_if_missing:
        tmux_args += ["new-session", "-A", "-s", session]
    else:
        tmux_args += ["attach-session", "-t", session]

    if ssh_host:
        remote_cmd = " ".join(shlex.quote(a) for a in tmux_args)
        return [ssh_bin, "-T", *ssh_options, "--", ssh_host, remote_cmd]
    return tmux_args


def parse_async_notification(raw_line: bytes) -> Optional[dict[str, Any]]:
    """Parse a single tmux Control Mode asynchronous `%...` notification line.

    Returns a structured event dict or `None` if `raw_line` is not a recognized
    control-mode notification.
    """
    line = _DCS_END_RE.sub(b"", _DCS_START_RE.sub(b"", raw_line.rstrip(b"\r\n")))
    if not line.startswith(b"%"):
        return None

    # Handle binary-sensitive output notifications before UTF-8 decoding.
    if line.startswith(b"%output "):
        rest = line[len(b"%output "):]
        sep = rest.find(b" ")
        if sep <= 0:
            return None
        pane_id = rest[:sep].decode("ascii", errors="replace")
        payload = decode_tmux_octal(rest[sep + 1:])
        return {"type": "output", "pane_id": pane_id, "data": payload, "age_ms": None}

    if line.startswith(b"%extended-output "):
        rest = line[len(b"%extended-output "):]
        colon = rest.find(b" : ")
        if colon < 0:
            return None
        meta = rest[:colon].decode("ascii", errors="replace").split()
        if not meta:
            return None
        pane_id = meta[0]
        age_ms: Optional[int] = None
        if len(meta) >= 2:
            with contextlib.suppress(ValueError):
                age_ms = int(meta[1])
        payload = decode_tmux_octal(rest[colon + 3:])
        return {"type": "output", "pane_id": pane_id, "data": payload, "age_ms": age_ms}

    text = line.decode("utf-8", errors="replace")
    head, _, tail = text.partition(" ")

    if head == "%window-add" and tail:
        return {"type": "window-add", "window_id": tail.strip()}
    if head == "%window-close" and tail:
        return {"type": "window-close", "window_id": tail.strip()}
    if head == "%unlinked-window-add" and tail:
        return {"type": "unlinked-window-add", "window_id": tail.strip()}
    if head == "%unlinked-window-close" and tail:
        return {"type": "unlinked-window-close", "window_id": tail.strip()}
    if head in ("%window-renamed", "%unlinked-window-renamed"):
        win_id, _, name = tail.partition(" ")
        if win_id:
            return {"type": head[1:], "window_id": win_id, "name": name}
        return None
    if head == "%layout-change":
        parts = tail.split(" ", 3)
        if len(parts) >= 2:
            return {
                "type": "layout-change",
                "window_id": parts[0],
                "layout": parts[1],
                "visible_layout": parts[2] if len(parts) >= 3 else "",
                "flags": parts[3] if len(parts) >= 4 else "",
            }
        return None
    if head == "%subscription-changed":
        meta_part, sep, value = tail.partition(" : ")
        if not sep:
            return None
        parts = meta_part.split()
        if len(parts) < 5:
            return None
        return {
            "type": "subscription-changed",
            "name": parts[0],
            "session_id": parts[1],
            "window_id": parts[2],
            "window_index": parts[3],
            "pane_id": parts[4],
            "value": value,
        }
    if head == "%session-changed":
        sess_id, _, name = tail.partition(" ")
        if sess_id:
            return {"type": "session-changed", "session_id": sess_id, "name": name}
        return None
    if head == "%sessions-changed":
        return {"type": "sessions-changed"}
    if head in ("%pause", "%continue", "%pane-mode-changed") and tail:
        return {"type": head[1:], "pane_id": tail.strip()}
    if head == "%exit":
        return {"type": "exit", "reason": tail.strip()}
    if head in ("%paste-buffer-changed", "%paste-buffer-deleted") and tail:
        return {"type": head[1:], "buffer": tail.strip()}
    return {"type": head[1:], "raw": tail}


@dataclass
class _ActiveBlock:
    timestamp: int
    number: int
    flags: int
    lines: list[str] = field(default_factory=list)


@dataclass
class _PendingCommand:
    command: str
    event: threading.Event = field(default_factory=threading.Event)
    output: str = ""
    error: Optional[str] = None
    disconnected: Optional[str] = None
    timed_out: bool = False


class ControlProtocolParser:
    """Pure, stateful line-by-line parser for tmux Control Mode streams.

    Produces a sequence of parsed items:
    - `{"kind": "response", "ok": bool, "output": str, "timestamp": int, "number": int, "flags": int}`
    - `{"kind": "event", "event": dict}`
    """

    def __init__(self) -> None:
        self._block: Optional[_ActiveBlock] = None

    def reset(self) -> None:
        self._block = None

    def feed_line(self, raw_line: bytes) -> Optional[dict[str, Any]]:
        cleaned = _DCS_END_RE.sub(b"", _DCS_START_RE.sub(b"", raw_line.rstrip(b"\r\n")))

        if self._block is not None:
            text = cleaned.decode("utf-8", errors="replace")
            end_m = _END_RE.match(text)
            if end_m:
                t, num, flags = int(end_m.group(1)), int(end_m.group(2)), int(end_m.group(3))
                if (t, num, flags) == (self._block.timestamp, self._block.number, self._block.flags):
                    blk = self._block
                    self._block = None
                    return {
                        "kind": "response",
                        "ok": True,
                        "output": "\n".join(blk.lines),
                        "timestamp": blk.timestamp,
                        "number": blk.number,
                        "flags": blk.flags,
                    }
            err_m = _ERROR_RE.match(text)
            if err_m:
                t, num, flags = int(err_m.group(1)), int(err_m.group(2)), int(err_m.group(3))
                if (t, num, flags) == (self._block.timestamp, self._block.number, self._block.flags):
                    blk = self._block
                    self._block = None
                    return {
                        "kind": "response",
                        "ok": False,
                        "output": "\n".join(blk.lines),
                        "timestamp": blk.timestamp,
                        "number": blk.number,
                        "flags": blk.flags,
                    }
            self._block.lines.append(text)
            return None

        if not cleaned:
            return None

        if cleaned.startswith(b"%begin "):
            text = cleaned.decode("utf-8", errors="replace")
            m = _BEGIN_RE.match(text)
            if m:
                self._block = _ActiveBlock(
                    timestamp=int(m.group(1)),
                    number=int(m.group(2)),
                    flags=int(m.group(3)),
                )
                return None

        event = parse_async_notification(cleaned)
        if event is not None:
            return {"kind": "event", "event": event}
        return None


class TmuxControlBridge:
    """Single-connection tmux Control Mode bridge with command framing & async events."""

    def __init__(
        self,
        cmd: Optional[Sequence[str]] = None,
        *,
        session: Optional[str] = None,
        socket_name: Optional[str] = None,
        socket_path: Optional[str] = None,
        ssh_host: Optional[str] = None,
        tmux_bin: str = "tmux",
        ssh_bin: str = "ssh",
        ssh_options: Sequence[str] = (),
        create_if_missing: bool = False,
        on_disconnect: Optional[Callable[[str], Any]] = None,
        on_reconnect: Optional[Callable[[], Any]] = None,
        auto_reconnect: bool = False,
        reconnect_delay: float = 1.0,
        max_reconnect_delay: float = 15.0,
        process_factory: Optional[Callable[[list[str]], Any]] = None,
    ) -> None:
        if cmd is not None:
            self._raw_cmd = [str(a) for a in cmd]
        elif session:
            self._raw_cmd = build_control_command(
                session,
                socket_name=socket_name,
                socket_path=socket_path,
                ssh_host=ssh_host,
                tmux_bin=tmux_bin,
                ssh_bin=ssh_bin,
                ssh_options=ssh_options,
                create_if_missing=create_if_missing,
            )
        else:
            raise ValueError("either `cmd` or `session` must be provided")

        self.command: list[str] = _normalize_pipe_command(self._raw_cmd)
        self._process_factory = process_factory
        self._auto_reconnect = bool(auto_reconnect)
        self._reconnect_delay = max(0.05, float(reconnect_delay))
        self._max_reconnect_delay = max(self._reconnect_delay, float(max_reconnect_delay))

        self._lock = threading.RLock()
        self._write_lock = threading.Lock()
        self._proc: Any = None
        self._reader_thread: Optional[threading.Thread] = None
        self._stderr_thread: Optional[threading.Thread] = None
        self._reconnect_thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._connected = False
        self._pending: deque[_PendingCommand] = deque()
        self._stderr_tail: deque[str] = deque(maxlen=64)

        self._event_handlers: dict[str, list[Callable[[dict[str, Any]], Any]]] = {}
        self._disconnect_handlers: list[Callable[[str], Any]] = []
        self._reconnect_handlers: list[Callable[[], Any]] = []
        if on_disconnect is not None:
            self._disconnect_handlers.append(on_disconnect)
        if on_reconnect is not None:
            self._reconnect_handlers.append(on_reconnect)

        self._version_cache: Optional[tuple[int, ...]] = None

    @property
    def connected(self) -> bool:
        with self._lock:
            return self._connected and self._proc is not None and self._proc.poll() is None

    def last_stderr(self) -> str:
        """Return recent drained stderr lines from the control-mode subprocess."""
        with self._lock:
            return "\n".join(self._stderr_tail)

    def on_event(
        self,
        event_type: str,
        callback: Callable[[dict[str, Any]], Any],
    ) -> Callable[[], None]:
        """Subscribe to a notification type (`output`, `window-add`, ..., or `*`).

        Returns an unsubscribe callable.
        """
        with self._lock:
            handlers = self._event_handlers.setdefault(event_type, [])
            handlers.append(callback)

        def _unsubscribe() -> None:
            with self._lock:
                lst = self._event_handlers.get(event_type)
                if lst and callback in lst:
                    lst.remove(callback)

        return _unsubscribe

    def on_output(self, callback: Callable[[str, bytes], Any]) -> Callable[[], None]:
        """Convenience listener receiving `(pane_id, raw_bytes)` for `%output` events."""
        return self.on_event("output", lambda ev: callback(ev["pane_id"], ev["data"]))

    def on_disconnect(self, callback: Callable[[str], Any]) -> Callable[[], None]:
        with self._lock:
            self._disconnect_handlers.append(callback)

        def _unsubscribe() -> None:
            with self._lock:
                if callback in self._disconnect_handlers:
                    self._disconnect_handlers.remove(callback)

        return _unsubscribe

    def on_reconnect(self, callback: Callable[[], Any]) -> Callable[[], None]:
        with self._lock:
            self._reconnect_handlers.append(callback)

        def _unsubscribe() -> None:
            with self._lock:
                if callback in self._reconnect_handlers:
                    self._reconnect_handlers.remove(callback)

        return _unsubscribe

    def start(self) -> "TmuxControlBridge":
        """Spawn the control-mode process and start the protocol reader thread."""
        with self._lock:
            if self._connected and self._proc is not None and self._proc.poll() is None:
                return self
            self._stop_event.clear()
            self._spawn_locked()
        return self

    def _spawn_locked(self) -> None:
        self._version_cache = None
        self._stderr_tail.clear()
        if self._process_factory is not None:
            proc = self._process_factory(list(self.command))
        else:
            proc = subprocess.Popen(
                self.command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
            )
        self._proc = proc
        self._connected = True
        stderr_thread = threading.Thread(
            target=self._stderr_loop,
            args=(proc,),
            name="tmux-cc-stderr",
            daemon=True,
        )
        self._stderr_thread = stderr_thread
        stderr_thread.start()

        reader = threading.Thread(
            target=self._reader_loop,
            args=(proc,),
            name="tmux-cc-reader",
            daemon=True,
        )
        self._reader_thread = reader
        reader.start()

    def reconnect(self, timeout: float = 1.5) -> "TmuxControlBridge":
        """Cleanly terminate any stale connection, isolate old threads, and open a fresh stream."""
        with self._lock:
            old_proc = self._proc
            old_reader = self._reader_thread
            old_stderr = self._stderr_thread
            self._proc = None
            self._connected = False
            self._reader_thread = None
            self._stderr_thread = None
            self._fail_all_pending_locked("reconnecting")
        if old_proc is not None:
            self._reap_process(old_proc, timeout=timeout)
        current = threading.current_thread()
        if old_reader is not None and old_reader is not current:
            old_reader.join(timeout=timeout)
        if old_stderr is not None and old_stderr is not current:
            old_stderr.join(timeout=timeout)
        with self._lock:
            if self._stop_event.is_set():
                raise TmuxDisconnectedError("bridge has been stopped")
            self._spawn_locked()
        self._fire_reconnect_handlers()
        return self

    def stop(self, timeout: float = 1.5) -> None:
        """Detach cleanly, terminate subprocess, join threads, and leave zero zombies."""
        self._stop_event.set()
        with self._lock:
            proc = self._proc
            self._proc = None
            self._connected = False
            self._fail_all_pending_locked("bridge stopped")
            reader = self._reader_thread
            stderr_t = self._stderr_thread
            reconnector = self._reconnect_thread
            self._reader_thread = None
            self._stderr_thread = None
            self._reconnect_thread = None

        if proc is not None:
            with contextlib.suppress(Exception):
                if proc.stdin and not proc.stdin.closed:
                    with self._write_lock:
                        proc.stdin.write(b"detach-client\n")
                        proc.stdin.flush()
            self._reap_process(proc, timeout=timeout)

        current = threading.current_thread()
        if reader is not None and reader is not current:
            reader.join(timeout=timeout)
        if stderr_t is not None and stderr_t is not current:
            stderr_t.join(timeout=timeout)
        if reconnector is not None and reconnector is not current:
            reconnector.join(timeout=timeout)

    def __enter__(self) -> "TmuxControlBridge":
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()

    @staticmethod
    def _reap_process(proc: Any, *, timeout: float = 1.0) -> None:
        for stream_name in ("stdin", "stdout", "stderr"):
            stream = getattr(proc, stream_name, None)
            if stream is not None:
                with contextlib.suppress(Exception):
                    stream.close()
        if proc.poll() is not None:
            with contextlib.suppress(Exception):
                proc.wait(timeout=0.2)
            return
        with contextlib.suppress(Exception):
            proc.wait(timeout=min(0.4, timeout))
            return
        with contextlib.suppress(Exception):
            proc.terminate()
        try:
            proc.wait(timeout=max(0.2, timeout * 0.5))
            return
        except Exception:
            pass
        with contextlib.suppress(Exception):
            proc.kill()
        with contextlib.suppress(Exception):
            proc.wait(timeout=1.0)

    def _fail_all_pending_locked(self, reason: str) -> None:
        while self._pending:
            item = self._pending.popleft()
            item.disconnected = reason
            item.event.set()

    def _emit_event(self, event: dict[str, Any]) -> None:
        with self._lock:
            specific = list(self._event_handlers.get(event.get("type", ""), ()))
            wildcard = list(self._event_handlers.get("*", ()))
        for cb in (*specific, *wildcard):
            with contextlib.suppress(Exception):
                cb(event)

    def _fire_disconnect_handlers(self, reason: str) -> None:
        with self._lock:
            handlers = list(self._disconnect_handlers)
        for cb in handlers:
            with contextlib.suppress(Exception):
                cb(reason)

    def _fire_reconnect_handlers(self) -> None:
        with self._lock:
            handlers = list(self._reconnect_handlers)
        for cb in handlers:
            with contextlib.suppress(Exception):
                cb()

    def _stderr_loop(self, proc: Any) -> None:
        """Continuously drain `proc.stderr` in chunks to prevent >64KB pipe buffer deadlocks."""
        stderr = getattr(proc, "stderr", None)
        if stderr is None:
            return
        read_fn = getattr(stderr, "read1", None) or getattr(stderr, "read", None)
        buf = bytearray()
        try:
            while True:
                chunk = read_fn(4096) if callable(read_fn) else stderr.readline()
                if not chunk:
                    break
                buf.extend(chunk)
                lines: list[str] = []
                while b"\n" in buf:
                    nl = buf.index(b"\n")
                    line = bytes(buf[:nl]).decode("utf-8", errors="replace").rstrip("\r")
                    del buf[:nl + 1]
                    if line:
                        lines.append(line[:512])
                if len(buf) > 8192:
                    lines.append(bytes(buf[-512:]).decode("utf-8", errors="replace"))
                    buf.clear()
                if lines:
                    with self._lock:
                        if self._proc is proc:
                            self._stderr_tail.extend(lines[-64:])
            if buf:
                tail = bytes(buf).decode("utf-8", errors="replace").rstrip("\r")
                if tail:
                    with self._lock:
                        if self._proc is proc:
                            self._stderr_tail.append(tail[:512])
        except Exception:
            pass

    def _reader_loop(self, proc: Any) -> None:
        exit_reason = "eof"
        stdout = getattr(proc, "stdout", None)
        parser = ControlProtocolParser()

        def _process_line(raw_line: bytes) -> None:
            nonlocal exit_reason
            parsed = parser.feed_line(raw_line)
            if parsed is None:
                return
            if parsed["kind"] == "response":
                self._handle_response(proc, parsed)
            elif parsed["kind"] == "event":
                with self._lock:
                    if self._proc is not proc:
                        return
                ev = parsed["event"]
                if ev.get("type") == "exit":
                    exit_reason = ev.get("reason") or "exit"
                self._emit_event(ev)

        try:
            if stdout is not None:
                if isinstance(stdout, io.RawIOBase):
                    # Unbuffered OS pipe (`bufsize=0`): read up to 64 KiB per syscall instead of
                    # `FileIO.readline()`'s 1-byte-per-syscall loop, returning immediately as soon
                    # as any bytes arrive while slashing kernel/CPU overhead during output bursts.
                    # Track `scan_pos` so multi-chunk lines without newlines stay O(N), not O(L^2).
                    buf = bytearray()
                    scan_pos = 0
                    while True:
                        chunk = stdout.read(_READ_CHUNK_BYTES)
                        if not chunk:
                            if buf:
                                _process_line(bytes(buf))
                                buf.clear()
                            break
                        buf.extend(chunk)
                        start = 0
                        search_from = scan_pos
                        while True:
                            nl = buf.find(b"\n", search_from)
                            if nl < 0:
                                break
                            _process_line(bytes(buf[start : nl + 1]))
                            start = nl + 1
                            search_from = start
                        if start:
                            del buf[:start]
                        scan_pos = len(buf)
                else:
                    while True:
                        raw_line = stdout.readline()
                        if not raw_line:
                            break
                        _process_line(raw_line)
        except Exception as exc:
            exit_reason = f"reader error: {exc}"
        finally:
            self._reap_process(proc, timeout=0.5)
            should_notify = False
            should_reconnect = False
            with self._lock:
                if self._proc is proc:
                    if exit_reason == "eof" and self._stderr_tail:
                        exit_reason = f"eof: {self._stderr_tail[-1]}"
                    self._proc = None
                    self._connected = False
                    self._fail_all_pending_locked(exit_reason)
                    if not self._stop_event.is_set():
                        should_notify = True
                        should_reconnect = self._auto_reconnect
            if should_notify:
                self._fire_disconnect_handlers(exit_reason)
            if should_reconnect:
                self._schedule_reconnect()

    def _handle_response(self, proc: Any, frame: dict[str, Any]) -> None:
        # In tmux Control Mode, flags & 1 marks responses to client stdin commands;
        # flags == 0 belongs to unsolicited attach-session or keybinding blocks.
        if (int(frame["flags"]) & 1) == 0:
            return
        with self._lock:
            if self._proc is not proc or not self._pending:
                return
            pending = self._pending.popleft()
            if pending.timed_out:
                return
        if frame["ok"]:
            pending.output = frame["output"]
        else:
            pending.error = frame["output"] or "tmux command error"
        pending.event.set()

    def _schedule_reconnect(self) -> None:
        with self._lock:
            if self._stop_event.is_set():
                return
            if self._reconnect_thread is not None and self._reconnect_thread.is_alive():
                return
            t = threading.Thread(target=self._reconnect_loop, name="tmux-cc-reconnect", daemon=True)
            self._reconnect_thread = t
            t.start()

    def _reconnect_loop(self) -> None:
        delay = self._reconnect_delay
        while not self._stop_event.is_set():
            if self._stop_event.wait(delay):
                return
            try:
                self.reconnect()
                return
            except Exception:
                delay = min(self._max_reconnect_delay, delay * 2.0)

    # ---------- Control Primitives ----------

    def send_command(self, cmd: str, timeout: float = 5.0) -> str:
        """Send one tmux command over the control stream and wait for its `%end` response."""
        cmd_str = str(cmd or "").strip()
        _validate_control_command(cmd_str)

        pending = _PendingCommand(command=cmd_str)
        payload = (cmd_str + "\n").encode("utf-8")

        with self._write_lock:
            with self._lock:
                proc = self._proc
                if not self._connected or proc is None or proc.poll() is not None or proc.stdin is None:
                    raise TmuxDisconnectedError("tmux control bridge is not connected")
                self._pending.append(pending)
            try:
                proc.stdin.write(payload)
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                with self._lock:
                    if pending in self._pending:
                        self._pending.remove(pending)
                raise TmuxDisconnectedError(f"failed writing to tmux control stream: {exc}") from exc

        if not pending.event.wait(timeout=timeout):
            with self._lock:
                pending.timed_out = True
            raise TmuxTimeoutError(f"tmux command timed out after {timeout}s: {cmd_str!r}")
        if pending.disconnected is not None:
            raise TmuxDisconnectedError(f"disconnected while awaiting {cmd_str!r}: {pending.disconnected}")
        if pending.error is not None:
            raise TmuxCommandError(cmd_str, pending.error)
        return pending.output

    def server_version(self, timeout: float = 5.0) -> tuple[int, ...]:
        """Query and cache the tmux server version as an integer tuple, e.g. `(3, 6)`."""
        if self._version_cache is not None:
            return self._version_cache
        raw = self.send_command('display-message -p "#{version}"', timeout=timeout).strip()
        nums = [int(n) for n in re.findall(r"\d+", raw)[:3]]
        self._version_cache = tuple(nums) if nums else (0,)
        return self._version_cache

    def set_pane_output(
        self,
        pane_id: str,
        enabled: bool,
        pause_after: int = 5,
        *,
        timeout: float = 5.0,
    ) -> bool:
        """Gate `%output` terminal byte stream for `pane_id` via `refresh-client -A`.

        Gracefully degrades (returns `False`) if an older tmux server rejects `-A` or `pause-after`.
        """
        pid = str(pane_id or "").strip()
        if not pid:
            raise ValueError("pane_id must not be empty")
        if enabled and pause_after and pause_after > 0:
            with contextlib.suppress(TmuxCommandError):
                self.send_command(f"refresh-client -f pause-after={int(pause_after)}", timeout=timeout)
        state = "on" if enabled else "off"
        try:
            self.send_command(f"refresh-client -A {tmux_quote(f'{pid}:{state}')}", timeout=timeout)
            return True
        except TmuxCommandError:
            return False

    def set_panes_output(
        self,
        pane_states: Mapping[str, bool],
        *,
        pause_after: int = 5,
        timeout: float = 5.0,
    ) -> bool:
        """Batch-update `%output` gating for multiple panes in a single `refresh-client` command.

        Falls back to individual `set_pane_output` calls if the server rejects combined flags.
        """
        items: list[tuple[str, bool]] = []
        for raw_pid, enabled in pane_states.items():
            pid = str(raw_pid or "").strip()
            if pid:
                items.append((pid, bool(enabled)))
        if not items:
            return True
        parts = ["refresh-client"]
        if any(en for _, en in items) and pause_after and pause_after > 0:
            parts += ["-f", f"pause-after={int(pause_after)}"]
        for pid, enabled in items:
            state = "on" if enabled else "off"
            parts += ["-A", tmux_quote(f"{pid}:{state}")]
        try:
            self.send_command(" ".join(parts), timeout=timeout)
            return True
        except TmuxCommandError:
            ok = True
            for pid, enabled in items:
                if not self.set_pane_output(pid, enabled, pause_after=pause_after, timeout=timeout):
                    ok = False
            return ok

    def set_window_size(
        self,
        window_id: str,
        cols: int,
        rows: int,
        *,
        timeout: float = 5.0,
    ) -> bool:
        """Resize a window (or client if `window_id` is empty) via `refresh-client -C`."""
        c, r = int(cols), int(rows)
        if c <= 0 or r <= 0:
            raise ValueError(f"invalid window size: {cols}x{rows}")
        wid = str(window_id or "").strip()
        if wid:
            try:
                self.send_command(f"refresh-client -C {tmux_quote(f'{wid}:{c}x{r}')}", timeout=timeout)
                return True
            except TmuxCommandError:
                # Graceful fallback on tmux servers that do not accept per-window `@win:WxH`
                pass
        try:
            self.send_command(f"refresh-client -C {c}x{r}", timeout=timeout)
            return True
        except TmuxCommandError:
            return False

    def subscribe_state(
        self,
        name: str = "agentsec-state",
        target: str = "%*",
        fmt: str = "#{session_id}|#{window_id}|#{window_name}|#{pane_id}|#{pane_current_command}|#{@agentsec-role}|#{@agentsec-worker}",
        *,
        timeout: float = 5.0,
    ) -> bool:
        """Subscribe to pane/window format changes & `@agentsec-*` options via `refresh-client -B`."""
        sub_name = str(name or "").strip()
        if not sub_name or ":" in sub_name:
            raise ValueError(f"invalid subscription name: {name!r}")
        spec = f"{sub_name}:{target}:{fmt}"
        try:
            self.send_command(f"refresh-client -B {tmux_quote(spec)}", timeout=timeout)
            return True
        except TmuxCommandError:
            return False

    def unsubscribe_state(self, name: str = "agentsec-state", *, timeout: float = 5.0) -> bool:
        """Remove an active `refresh-client -B` subscription."""
        sub_name = str(name or "").strip()
        if not sub_name or ":" in sub_name:
            raise ValueError(f"invalid subscription name: {name!r}")
        try:
            self.send_command(f"refresh-client -B {tmux_quote(sub_name)}", timeout=timeout)
            return True
        except TmuxCommandError:
            return False

    def capture_pane(
        self,
        target: str,
        join_wrapped: bool = True,
        keep_ansi: bool = True,
        start_line: Optional[int] = None,
        *,
        timeout: float = 5.0,
    ) -> str:
        """Capture pane text (`capture-pane -p [-e] [-J] [-S <start>] -t <target>`)."""
        tgt = str(target or "").strip()
        if not tgt:
            raise ValueError("capture_pane target must not be empty")

        def _build(with_join: bool) -> str:
            parts = ["capture-pane", "-p"]
            if keep_ansi:
                parts.append("-e")
            if with_join:
                parts.append("-J")
            if start_line is not None:
                parts += ["-S", str(int(start_line))]
            parts += ["-t", tmux_quote(tgt)]
            return " ".join(parts)

        try:
            return self.send_command(_build(join_wrapped), timeout=timeout)
        except TmuxCommandError:
            if join_wrapped:
                return self.send_command(_build(False), timeout=timeout)
            raise

    def get_pane_cursor_state(
        self,
        target: str,
        *,
        timeout: float = 5.0,
    ) -> Optional[dict[str, Any]]:
        """Query pane cursor visibility (`#{cursor_flag}`), position (`#{cursor_x}`/`#{cursor_y}`),
        `#{alternate_on}`, and pane dimensions."""
        tgt = str(target or "").strip()
        if not tgt:
            raise ValueError("get_pane_cursor_state target must not be empty")
        raw = self.send_command(
            f"display-message -p -t {tmux_quote(tgt)} {tmux_quote(PANE_CURSOR_FORMAT)}",
            timeout=timeout,
        )
        return parse_pane_cursor_state(raw)

    def send_keys(self, target: str, *keys: str, timeout: float = 5.0) -> None:
        """Send key names (e.g. `'1'`, `'2'`, `'Escape'`, `'Enter'`) to `target`."""
        tgt = str(target or "").strip()
        if not tgt:
            raise ValueError("send_keys target must not be empty")
        if not keys:
            return
        quoted_keys = " ".join(tmux_quote(str(k)) for k in keys)
        self.send_command(f"send-keys -t {tmux_quote(tgt)} -- {quoted_keys}", timeout=timeout)

    def send_raw_bytes(
        self,
        target: str,
        data: Union[bytes, str],
        *,
        timeout: float = 5.0,
    ) -> None:
        """Forward raw terminal bytes to `target` via `send-keys -H` in a single roundtrip.

        Preserves keystrokes, UTF-8 / IME compositions, escape sequences (arrows, Shift+Tab,
        Home/End, mouse/bracketed paste) without creating temporary paste buffers or wrapping
        individual keystrokes in bracketed paste.
        """
        tgt = str(target or "").strip()
        if not tgt:
            raise ValueError("send_raw_bytes target must not be empty")
        raw = data.encode("utf-8", errors="replace") if isinstance(data, str) else bytes(data)
        if not raw:
            return
        quoted_tgt = tmux_quote(tgt)
        for offset in range(0, len(raw), _RAW_HEX_CHUNK_BYTES):
            chunk = raw[offset : offset + _RAW_HEX_CHUNK_BYTES]
            hex_args = " ".join(f"{b:02x}" for b in chunk)
            self.send_command(f"send-keys -H -t {quoted_tgt} -- {hex_args}", timeout=timeout)

    def send_literal(
        self,
        target: str,
        text: str,
        *,
        submit: bool = True,
        submit_delay: float = 0.08,
        timeout: float = 5.0,
    ) -> None:
        """Type literal single-line text via `send-keys -l` (without bracketed paste)
        so interactive CLI slash commands (e.g. `/compact`, `/voice`) execute natively."""
        tgt = str(target or "").strip()
        if not tgt:
            raise ValueError("send_literal target must not be empty")
        if text:
            if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text):
                raise ValueError(
                    "send_literal text must be single-line printable text without control characters"
                )
            self.send_command(
                f"send-keys -l -t {tmux_quote(tgt)} -- {tmux_quote(text)}",
                timeout=timeout,
            )
        if submit:
            if submit_delay > 0:
                time.sleep(submit_delay)
            self.send_keys(tgt, "Enter", timeout=timeout)

    def _set_buffer_chunked(self, buf_name: str, text: str, *, timeout: float = 5.0) -> None:
        """Populate a named tmux paste buffer atomically over the control stream."""
        chunks = [text[i:i + _BUF_CHUNK_SIZE] for i in range(0, len(text), _BUF_CHUNK_SIZE)] or [""]
        for idx, chunk in enumerate(chunks):
            flag = "-a " if idx > 0 else ""
            self.send_command(
                f"set-buffer {flag}-b {tmux_quote(buf_name)} -- {tmux_quote(chunk)}",
                timeout=timeout,
            )

    def inject_text(
        self,
        target: str,
        text: str,
        submit: bool = True,
        check_draft_fn: Optional[Callable[[str], Any]] = None,
        *,
        check_dialog_fn: Optional[Callable[[str], Any]] = None,
        submit_delay: float = 0.05,
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        """Safely inject text into `target` via unique buffer + bracketed `paste-buffer -p -d`.

        If `check_dialog_fn` or `check_draft_fn` indicates an active prompt dialog
        (`prompt_dialog`, `status == "waiting_permission"`, or `reason == "dialog_active"`),
        injection is ALWAYS aborted without touching the pane and
        `{"ok": False, "reason": "dialog_active", "error": ...}` is returned.

        If `check_draft_fn` is provided and indicates the user has an unsent draft
        in the target input box, injection is aborted without touching the pane and
        `{"ok": False, "reason": "user_draft_present", "draft": ...}` is returned.
        """
        tgt = str(target or "").strip()
        if not tgt:
            raise ValueError("inject_text target must not be empty")

        def _extract_dialog_block(check_res: Any) -> Optional[dict[str, Any]]:
            if isinstance(check_res, dict):
                if (
                    check_res.get("prompt_dialog")
                    or check_res.get("status") == "waiting_permission"
                    or check_res.get("reason") == "dialog_active"
                ):
                    return {
                        "ok": False,
                        "reason": "dialog_active",
                        "error": str(
                            check_res.get("error")
                            or "Target terminal has an active prompt dialog; resolve or skip it before sending input"
                        ),
                    }
            return None

        if check_dialog_fn is not None:
            dlg_check = check_dialog_fn(tgt)
            dlg_block = _extract_dialog_block(dlg_check)
            if dlg_block is not None:
                return dlg_block
            if not isinstance(dlg_check, dict) and bool(dlg_check):
                return {
                    "ok": False,
                    "reason": "dialog_active",
                    "error": "Target terminal has an active prompt dialog; resolve or skip it before sending input",
                }

        if check_draft_fn is not None:
            draft_check = check_draft_fn(tgt)
            dlg_block = _extract_dialog_block(draft_check)
            if dlg_block is not None:
                return dlg_block
            has_draft = False
            draft_text = ""
            if isinstance(draft_check, dict):
                has_draft = bool(draft_check.get("has_user_draft"))
                draft_text = str(draft_check.get("user_draft_text") or draft_check.get("draft") or "")
            elif isinstance(draft_check, tuple) and len(draft_check) >= 2:
                has_draft = bool(draft_check[0])
                draft_text = str(draft_check[1] or "")
            elif isinstance(draft_check, str):
                has_draft = bool(draft_check.strip())
                draft_text = draft_check
            else:
                has_draft = bool(draft_check)
            if has_draft:
                return {"ok": False, "reason": "user_draft_present", "draft": draft_text}

        buf_name = f"agentsec-cc-{secrets.token_hex(6)}"
        if text:
            self._set_buffer_chunked(buf_name, text, timeout=timeout)
            try:
                self.send_command(
                    f"paste-buffer -p -d -b {tmux_quote(buf_name)} -t {tmux_quote(tgt)}",
                    timeout=timeout,
                )
            except Exception:
                with contextlib.suppress(Exception):
                    self.send_command(f"delete-buffer -b {tmux_quote(buf_name)}", timeout=timeout)
                raise

        if submit:
            if submit_delay > 0:
                time.sleep(submit_delay)
            self.send_keys(tgt, "Enter", timeout=timeout)

        return {"ok": True, "target": tgt, "buffer": buf_name, "submitted": bool(submit)}
