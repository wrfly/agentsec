"""Cross-platform PTY SessionHost implementation (`PtyDaemonHost`, Phase 1).

Implements design.md §2.3–2.4:
- `PtyBackend` platform abstraction:
  - `PosixPtyBackend` (Linux / macOS via stdlib `pty`, `termios`, `fcntl`, `subprocess`)
  - `WindowsConPtyBackend` (Phase 2 ConPTY + Job Objects hook)
- `RingTerminalBuffer`: bounded raw byte ring for lossless reconnect snapshots +
  ANSI-stripped plain-text screen capture (`capture_screen` / `peek`)
- `PtySession`: managed PTY child process, non-blocking reader thread, live subscriber
  streaming (`attach` / `detach`), resize, bracketed paste, and process-group cleanup
- `PtyDaemonHost`: implements `core.host.SessionHost` (`backend = "daemon"`)
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections import deque
import contextlib
import errno
import os
import re
import select
import shlex
import signal
import struct
import subprocess
import sys
import threading
import time
import uuid
from typing import Any, Callable, Mapping, Optional, Sequence, Union

try:
    import fcntl
    import pty
    import termios
except ImportError:  # Windows
    fcntl = None  # type: ignore[assignment]
    pty = None  # type: ignore[assignment]
    termios = None  # type: ignore[assignment]

from core.host import SessionHandle, TargetLike, _target_id, register_session_host

DEFAULT_COLS = 120
DEFAULT_ROWS = 36
DEFAULT_RING_BYTES = 512 * 1024  # 512 KiB raw PTY scrollback buffer
PASTE_CHUNK_BYTES = 512
DEFAULT_MAX_SHELLS = 32

# Internal agent/multiplexer environment variables stripped from user interactive shells
INTERNAL_SHELL_ENV_EXACT = frozenset({
    "AGENTSEC_WORKER",
    "AGENTSEC_HOME",
    "AGENTSEC_TOKEN",
    "ANTIGRAVITY",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "TMUX",
    "TMUX_PANE",
    "TMUX_PLUGIN_MANAGER_PATH",
})
INTERNAL_SHELL_ENV_PREFIXES = (
    "AGENTSEC_",
    "ANTIGRAVITY_",
    "CLAUDECODE_",
    "CLAUDE_CODE_",
    "TMUX_",
)


def _is_internal_shell_env_key(key: str) -> bool:
    if key in INTERNAL_SHELL_ENV_EXACT:
        return True
    return any(key.startswith(prefix) for prefix in INTERNAL_SHELL_ENV_PREFIXES)


def build_clean_shell_env(
    base_env: Optional[Mapping[str, str]] = None,
    *,
    cwd: Optional[str] = None,
    extra_env: Optional[Mapping[str, str]] = None,
) -> dict[str, str]:
    """Build a clean interactive user terminal environment stripped of internal agent/tmux vars."""
    source = os.environ if base_env is None else base_env
    clean: dict[str, str] = {}
    for k, v in source.items():
        ks = str(k)
        if _is_internal_shell_env_key(ks):
            continue
        clean[ks] = str(v)
    clean["TERM"] = "xterm-256color"
    clean["COLORTERM"] = "truecolor"
    if cwd:
        clean["PWD"] = str(cwd)
    if extra_env:
        for k, v in extra_env.items():
            ks = str(k)
            if not _is_internal_shell_env_key(ks):
                clean[ks] = str(v)
    return clean


def resolve_local_home(base_env: Optional[Mapping[str, str]] = None) -> str:
    """Resolve a valid existing home directory fallback for local interactive shells."""
    source = os.environ if base_env is None else base_env
    env_home = str(source.get("HOME") or "").strip()
    if env_home and "\x00" not in env_home:
        with contextlib.suppress(OSError):
            if os.path.isdir(env_home):
                return os.path.abspath(env_home)
    with contextlib.suppress(OSError, RuntimeError):
        expanded = os.path.expanduser("~")
        if expanded and expanded != "~" and os.path.isdir(expanded):
            return os.path.abspath(expanded)
    return "/"


def resolve_local_cwd(
    cwd: Optional[str] = None,
    *,
    base_env: Optional[Mapping[str, str]] = None,
) -> str:
    """Validate and resolve a local working directory, falling back to `$HOME` if missing/invalid."""
    fallback = resolve_local_home(base_env)
    raw = str(cwd or "").strip()
    if not raw or "\x00" in raw or "\r" in raw or "\n" in raw:
        return fallback
    if raw == "~":
        candidate = fallback
    elif raw.startswith("~/"):
        candidate = os.path.join(fallback, raw[2:])
    elif os.path.isabs(raw):
        candidate = raw
    else:
        return fallback
    with contextlib.suppress(OSError):
        if os.path.isdir(candidate):
            return os.path.abspath(candidate)
    return fallback


def resolve_default_shell(base_env: Optional[Mapping[str, str]] = None) -> list[str]:
    """Resolve the user's default login/interactive shell argv (`$SHELL` -> zsh -> bash -> sh)."""
    source = os.environ if base_env is None else base_env
    candidates: list[str] = []
    env_shell = str(source.get("SHELL") or "").strip()
    if env_shell and os.path.isabs(env_shell) and "\x00" not in env_shell:
        candidates.append(env_shell)
    candidates.extend([
        "/bin/zsh",
        "/usr/bin/zsh",
        "/bin/bash",
        "/usr/bin/bash",
        "/bin/sh",
    ])
    chosen = "/bin/sh"
    for cand in candidates:
        with contextlib.suppress(OSError):
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                chosen = cand
                break
    shell_base = os.path.basename(chosen).lower()
    if shell_base in ("bash", "zsh", "fish", "ksh", "mksh"):
        return [chosen, "-l"]
    return [chosen, "-i"]


def _format_shell_title(
    shell_name: str,
    *,
    cwd: str = "",
    host: str = "",
    host_alias: str = "",
) -> str:
    label_shell = (shell_name or "shell").strip() or "shell"
    if host:
        host_label = (host_alias or host).strip()
        if "@" in host_label and not host_alias:
            host_label = host_label.split("@", 1)[1]
        if cwd:
            leaf = os.path.basename(cwd.rstrip("/"))
            if leaf:
                return f"{label_shell} · {host_label}:{leaf}"
        return f"{label_shell} · {host_label}"
    if cwd:
        clean = cwd.rstrip("/")
        leaf = os.path.basename(clean) if clean else "/"
        if leaf:
            return f"{label_shell} · {leaf}"
    return label_shell

# Tmux-compatible key name -> terminal byte sequence mapping
KEY_SEQUENCES: dict[str, bytes] = {
    "Enter": b"\r",
    "Return": b"\r",
    "Escape": b"\x1b",
    "Esc": b"\x1b",
    "Tab": b"\t",
    "BSpace": b"\x7f",
    "Backspace": b"\x7f",
    "Space": b" ",
    "Up": b"\x1b[A",
    "Down": b"\x1b[B",
    "Right": b"\x1b[C",
    "Left": b"\x1b[D",
    "Home": b"\x1b[H",
    "End": b"\x1b[F",
    "C-c": b"\x03",
    "C-d": b"\x04",
    "C-l": b"\x0c",
    "C-u": b"\x15",
    "C-w": b"\x17",
    "C-z": b"\x1a",
}

_ANSI_CSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_ANSI_SINGLE_RE = re.compile(r"\x1b[@-Z\\-_]")
_TERMINAL_MODE_RE = re.compile(rb"\x1b(?:\[\?([0-9;]+)([hl])|(\[!p)|c)")
_TRAILING_INCOMPLETE_ESC_RE = re.compile(rb"\x1b(?:\[[\?!0-9;]*)?$")

PtyStreamCallback = Callable[[str, bytes], None]


def strip_ansi(text: str) -> str:
    """Strip ANSI CSI/OSC/ESC sequences from terminal output."""
    s = _ANSI_OSC_RE.sub("", text)
    s = _ANSI_CSI_RE.sub("", s)
    s = _ANSI_SINGLE_RE.sub("", s)
    return s


def render_plain_lines(raw_text: str) -> list[str]:
    """Convert raw PTY text into clean terminal lines (handling \\r, \\n, and backspace)."""
    cleaned = strip_ansi(raw_text)
    lines: list[str] = []
    cur: list[str] = []
    pos = 0
    for ch in cleaned:
        if ch == "\n":
            lines.append("".join(cur).rstrip())
            cur = []
            pos = 0
        elif ch == "\r":
            pos = 0
        elif ch == "\x08":
            if pos > 0:
                pos -= 1
        elif ch == "\x07":
            continue
        else:
            if pos < len(cur):
                cur[pos] = ch
            else:
                cur.append(ch)
            pos += 1
    if cur:
        lines.append("".join(cur).rstrip())
    return lines


class RingTerminalBuffer:
    """Thread-safe bounded byte ring buffer for PTY scrollback and screen snapshots."""

    def __init__(self, max_bytes: int = DEFAULT_RING_BYTES):
        self.max_bytes = max(4096, int(max_bytes))
        self._chunks: deque[bytes] = deque()
        self._total = 0
        self._lock = threading.Lock()
        self._cursor_visible = True
        self._alternate_screen = False
        self._mode_tail = b""

    def _scan_modes_locked(self, data: bytes) -> None:
        buf = self._mode_tail + data
        tail_m = _TRAILING_INCOMPLETE_ESC_RE.search(buf[-128:])
        if tail_m is not None:
            split_at = len(buf) - len(tail_m.group(0))
            processable = buf[:split_at]
            self._mode_tail = buf[split_at:]
        else:
            processable = buf
            self._mode_tail = b""

        for m in _TERMINAL_MODE_RE.finditer(processable):
            params = m.group(1)
            action = m.group(2)
            if params is not None and action is not None:
                is_set = action == b"h"
                for tok in params.split(b";"):
                    norm = tok.lstrip(b"0") or b"0"
                    if norm == b"25":
                        self._cursor_visible = is_set
                    elif norm in (b"1049", b"1047", b"47"):
                        self._alternate_screen = is_set
            elif m.group(3) is not None:
                # DECSTR soft reset restores cursor visibility
                self._cursor_visible = True
            else:
                # RIS full reset restores cursor visibility & normal screen
                self._cursor_visible = True
                self._alternate_screen = False

    @property
    def cursor_visible(self) -> bool:
        with self._lock:
            return self._cursor_visible

    @property
    def alternate_screen(self) -> bool:
        with self._lock:
            return self._alternate_screen

    def cursor_state(self) -> dict[str, Any]:
        with self._lock:
            vis = self._cursor_visible
            alt = self._alternate_screen
        return {
            "visible": vis,
            "cursor_flag": 1 if vis else 0,
            "alternate_on": alt,
        }

    def append(self, data: bytes) -> None:
        if not data:
            return
        with self._lock:
            self._scan_modes_locked(data)
            chunk = data[-self.max_bytes:] if len(data) > self.max_bytes else data
            self._chunks.append(chunk)
            self._total += len(chunk)
            while self._total > self.max_bytes and self._chunks:
                dropped = self._chunks.popleft()
                self._total -= len(dropped)

    def snapshot_bytes(self) -> bytes:
        with self._lock:
            return b"".join(self._chunks)

    def snapshot_text(self) -> str:
        return self.snapshot_bytes().decode("utf-8", errors="replace")

    def capture_lines(self, lines: int = 80) -> str:
        rendered = render_plain_lines(self.snapshot_text())
        if lines and lines > 0 and len(rendered) > lines:
            rendered = rendered[-lines:]
        return "\n".join(rendered)

    def clear(self) -> None:
        with self._lock:
            self._chunks.clear()
            self._total = 0
            self._cursor_visible = True
            self._alternate_screen = False
            self._mode_tail = b""


# ---------- Cross-Platform PTY Backend Abstraction ----------


class PtyBackend(ABC):
    """OS-specific PTY lifecycle backend (POSIX PTY now; Windows ConPTY in Phase 2)."""

    platform_name: str = "unknown"

    @abstractmethod
    def spawn_process(
        self,
        argv: Sequence[str],
        cwd: str,
        env: Mapping[str, str],
        cols: int,
        rows: int,
    ) -> tuple[subprocess.Popen[Any], int, Optional[int]]:
        """Spawn `argv` attached to a PTY. Returns `(proc, master_fd, pgid)`."""

    @abstractmethod
    def resize(self, master_fd: int, cols: int, rows: int) -> None:
        """Resize the PTY window dimensions."""

    @abstractmethod
    def kill_process_tree(self, proc: subprocess.Popen[Any], pgid: Optional[int], grace: float = 1.5) -> None:
        """Terminate the PTY child and its entire process group/job."""


class PosixPtyBackend(PtyBackend):
    """POSIX PTY backend for Linux and macOS using Python stdlib `pty`."""

    platform_name = "posix"

    def spawn_process(
        self,
        argv: Sequence[str],
        cwd: str,
        env: Mapping[str, str],
        cols: int,
        rows: int,
        *,
        inherit_env: bool = True,
        controlling_tty: bool = False,
    ) -> tuple[subprocess.Popen[Any], int, Optional[int]]:
        if pty is None or fcntl is None or termios is None:
            raise RuntimeError("PosixPtyBackend requires POSIX pty/fcntl/termios modules")
        master_fd, slave_fd = pty.openpty()
        try:
            self.resize(master_fd, cols, rows)
            if inherit_env:
                merged_env = os.environ.copy()
                merged_env.setdefault("TERM", "xterm-256color")
                merged_env.setdefault("PYTHONUTF8", "1")
                for k, v in env.items():
                    merged_env[str(k)] = str(v)
            else:
                merged_env = {str(k): str(v) for k, v in env.items()}
                merged_env.setdefault("TERM", "xterm-256color")

            popen_kwargs: dict[str, Any] = {
                "cwd": str(cwd),
                "env": merged_env,
                "stdin": slave_fd,
                "stdout": slave_fd,
                "stderr": slave_fd,
                "start_new_session": True,
                "close_fds": True,
            }
            if controlling_tty and hasattr(termios, "TIOCSCTTY"):
                def _acquire_ctty() -> None:
                    try:
                        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
                    except OSError:
                        pass

                popen_kwargs["preexec_fn"] = _acquire_ctty

            proc = subprocess.Popen(list(argv), **popen_kwargs)
        except Exception:
            with contextlib.suppress(OSError):
                os.close(master_fd)
            raise
        finally:
            with contextlib.suppress(OSError):
                os.close(slave_fd)

        with contextlib.suppress(OSError):
            os.set_blocking(master_fd, False)
        pgid: Optional[int] = None
        with contextlib.suppress(OSError):
            pgid = os.getpgid(proc.pid)
        return proc, master_fd, pgid

    def resize(self, master_fd: int, cols: int, rows: int) -> None:
        if fcntl is None or termios is None:
            return
        c = max(10, int(cols))
        r = max(4, int(rows))
        winsize = struct.pack("HHHH", r, c, 0, 0)
        with contextlib.suppress(OSError):
            fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)

    def kill_process_tree(self, proc: subprocess.Popen[Any], pgid: Optional[int], grace: float = 1.5) -> None:
        def _pgid_alive(gid: Optional[int]) -> bool:
            if gid is None:
                return False
            try:
                os.killpg(gid, 0)
                return True
            except ProcessLookupError:
                return False
            except PermissionError:
                return True
            except OSError:
                return False

        if proc.poll() is not None:
            with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                proc.wait(timeout=0.5)
            return
        # Send SIGHUP first (interactive shells ignore SIGTERM by POSIX spec), then SIGTERM
        # so both shells and non-shell child processes in the process group terminate cleanly.
        if pgid is not None:
            if hasattr(signal, "SIGHUP"):
                with contextlib.suppress(OSError):
                    os.killpg(pgid, signal.SIGHUP)
            with contextlib.suppress(OSError):
                os.killpg(pgid, signal.SIGTERM)
        else:
            if hasattr(signal, "SIGHUP"):
                with contextlib.suppress(OSError):
                    proc.send_signal(signal.SIGHUP)
            with contextlib.suppress(OSError):
                proc.terminate()

        reaped = False
        deadline = time.monotonic() + max(0.1, float(grace))
        while time.monotonic() < deadline:
            if not reaped and proc.poll() is not None:
                with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                    proc.wait(timeout=0.5)
                reaped = True
            if reaped and not _pgid_alive(pgid):
                return
            time.sleep(0.05)

        if proc.poll() is None or _pgid_alive(pgid):
            if pgid is not None:
                with contextlib.suppress(OSError):
                    os.killpg(pgid, signal.SIGKILL)
            else:
                with contextlib.suppress(OSError):
                    proc.kill()
        with contextlib.suppress(subprocess.TimeoutExpired, OSError):
            proc.wait(timeout=2.0)


class WindowsConPtyBackend(PtyBackend):
    """Phase 2 Windows ConPTY + Job Objects placeholder backend (design.md §2.5)."""

    platform_name = "win32-conpty"

    def spawn_process(
        self,
        argv: Sequence[str],
        cwd: str,
        env: Mapping[str, str],
        cols: int,
        rows: int,
    ) -> tuple[subprocess.Popen[Any], int, Optional[int]]:
        raise NotImplementedError("Windows ConPTY backend is scheduled for Phase 2")

    def resize(self, master_fd: int, cols: int, rows: int) -> None:
        raise NotImplementedError("Windows ConPTY resize is scheduled for Phase 2")

    def kill_process_tree(self, proc: subprocess.Popen[Any], pgid: Optional[int], grace: float = 1.5) -> None:
        raise NotImplementedError("Windows Job Object process-tree cleanup is scheduled for Phase 2")


def default_pty_backend() -> PtyBackend:
    if sys.platform == "win32":
        return WindowsConPtyBackend()
    return PosixPtyBackend()


# ---------- Managed PTY Session ----------


class PtySession:
    """Single live PTY session with ring buffer, reader thread, and stream subscribers."""

    def __init__(
        self,
        *,
        session_id: str,
        name: str,
        cwd: str,
        argv: list[str],
        env: Mapping[str, str],
        backend: PtyBackend,
        cols: int = DEFAULT_COLS,
        rows: int = DEFAULT_ROWS,
        ring_bytes: int = DEFAULT_RING_BYTES,
        on_exit: Optional[Callable[["PtySession"], None]] = None,
        inherit_env: bool = True,
        controlling_tty: bool = False,
    ):
        self.id = session_id
        self.name = name
        self.cwd = str(cwd)
        self.argv = list(argv)
        self.cols = int(cols)
        self.rows = int(rows)
        self.created_at = time.time()
        self.exited_at: Optional[float] = None
        self.exit_code: Optional[int] = None
        self.last_output_at: float = self.created_at

        self._backend = backend
        self._on_exit = on_exit
        self._buffer = RingTerminalBuffer(max_bytes=ring_bytes)
        self._subscribers: list[PtyStreamCallback] = []
        self._exit_listeners: list[Callable[["PtySession"], None]] = []
        self._sub_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._stop = threading.Event()
        self._closed = False

        if isinstance(self._backend, PosixPtyBackend):
            self._proc, self._master_fd, self._pgid = self._backend.spawn_process(
                self.argv,
                self.cwd,
                env,
                self.cols,
                self.rows,
                inherit_env=inherit_env,
                controlling_tty=controlling_tty,
            )
        else:
            self._proc, self._master_fd, self._pgid = self._backend.spawn_process(
                self.argv, self.cwd, env, self.cols, self.rows
            )
        self.pid = self._proc.pid
        self.pgid = self._pgid

        self._reader = threading.Thread(
            target=self._read_loop,
            name=f"pty-reader-{self.id}",
            daemon=True,
        )
        self._reader.start()

    def _read_loop(self) -> None:
        try:
            while not self._stop.is_set():
                fd = self._master_fd
                if fd < 0:
                    break
                try:
                    readable, _, _ = select.select([fd], [], [], 0.1)
                except (OSError, ValueError):
                    break
                if readable:
                    try:
                        chunk = os.read(fd, 16384)
                    except BlockingIOError:
                        continue
                    except OSError as exc:
                        if exc.errno in (errno.EIO, errno.EBADF):
                            break
                        break
                    if not chunk:
                        break
                    self.last_output_at = time.time()
                    self._append_and_emit(chunk)
                else:
                    if self._proc.poll() is not None:
                        # Drain any final bytes before exiting loop
                        self._drain_remaining(fd)
                        break
        finally:
            rc = self._proc.poll()
            if rc is None:
                # Reap child if it exited right as the loop ended
                with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                    rc = self._proc.wait(timeout=1.0)
            else:
                with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                    self._proc.wait(timeout=0.2)
            self.exit_code = rc
            if self.exited_at is None:
                self.exited_at = time.time()
            self._close_master_fd()
            if self._on_exit is not None:
                with contextlib.suppress(Exception):
                    self._on_exit(self)
            with self._sub_lock:
                exit_cbs = list(self._exit_listeners)
            for cb in exit_cbs:
                with contextlib.suppress(Exception):
                    cb(self)

    def _drain_remaining(self, fd: int) -> None:
        while True:
            try:
                readable, _, _ = select.select([fd], [], [], 0.02)
                if not readable:
                    break
                chunk = os.read(fd, 16384)
                if not chunk:
                    break
                self.last_output_at = time.time()
                self._append_and_emit(chunk)
            except OSError:
                break

    def _close_master_fd(self) -> None:
        with self._write_lock:
            fd = self._master_fd
            if fd >= 0:
                self._master_fd = -1
                with contextlib.suppress(OSError):
                    os.close(fd)

    def _append_and_emit(self, chunk: bytes) -> None:
        with self._sub_lock:
            self._buffer.append(chunk)
            subs = list(self._subscribers)
        for cb in subs:
            with contextlib.suppress(Exception):
                cb(self.id, chunk)

    def _emit(self, chunk: bytes) -> None:
        with self._sub_lock:
            subs = list(self._subscribers)
        for cb in subs:
            with contextlib.suppress(Exception):
                cb(self.id, chunk)

    def attach(self, callback: PtyStreamCallback) -> Callable[[], None]:
        with self._sub_lock:
            self._subscribers.append(callback)

        def _detach() -> None:
            self.detach(callback)

        return _detach

    def snapshot_and_attach(self, callback: PtyStreamCallback) -> tuple[bytes, Callable[[], None]]:
        """Atomically capture current scrollback bytes and subscribe to subsequent chunks."""
        with self._sub_lock:
            snap = self._buffer.snapshot_bytes()
            self._subscribers.append(callback)

        def _detach() -> None:
            self.detach(callback)

        return snap, _detach

    def detach(self, callback: PtyStreamCallback) -> None:
        with self._sub_lock:
            with contextlib.suppress(ValueError):
                self._subscribers.remove(callback)

    def on_exit(self, callback: Callable[["PtySession"], None]) -> Callable[[], None]:
        with self._sub_lock:
            self._exit_listeners.append(callback)

        def _unsub() -> None:
            with self._sub_lock:
                with contextlib.suppress(ValueError):
                    self._exit_listeners.remove(callback)

        return _unsub

    def is_alive(self) -> bool:
        return self._proc.poll() is None

    def write(self, data: Union[bytes, str], *, timeout: float = 5.0) -> None:
        raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        if not raw:
            return
        deadline = time.monotonic() + max(0.1, float(timeout))
        with self._write_lock:
            fd = self._master_fd
            if fd < 0 or self._stop.is_set() or self._proc.poll() is not None:
                raise RuntimeError(f"PTY session {self.id!r} is not alive")
            offset = 0
            while offset < len(raw):
                if self._stop.is_set() or self._master_fd < 0 or self._proc.poll() is not None:
                    raise RuntimeError(f"PTY session {self.id!r} closed during write")
                chunk = raw[offset : offset + PASTE_CHUNK_BYTES]
                try:
                    written = os.write(fd, chunk)
                    offset += max(1, written)
                except BlockingIOError:
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        raise TimeoutError(f"PTY session {self.id!r} write timed out") from None
                    try:
                        _, writable, _ = select.select([], [fd], [], min(0.1, rem))
                    except (OSError, ValueError) as exc:
                        raise RuntimeError(f"PTY session {self.id!r} fd error: {exc}") from exc
                    if not writable and time.monotonic() >= deadline:
                        raise TimeoutError(f"PTY session {self.id!r} write timed out") from None
                    continue
                except OSError as exc:
                    raise RuntimeError(f"PTY session {self.id!r} write error: {exc}") from exc
                if offset < len(raw):
                    time.sleep(0.005)

    def send_input(
        self,
        text: str,
        *,
        bracketed_paste: bool = True,
        submit: bool = True,
        submit_delay: float = 0.05,
    ) -> None:
        payload = f"\x1b[200~{text}\x1b[201~" if bracketed_paste else str(text)
        self.write(payload.encode("utf-8"))
        if submit:
            if submit_delay > 0:
                time.sleep(submit_delay)
            self.write(b"\r")

    def send_key(self, key: str) -> None:
        seq = KEY_SEQUENCES.get(key)
        if seq is None:
            if len(key) == 3 and key.startswith("C-") and key[2].isalpha():
                ctrl_byte = ord(key[2].lower()) - ord("a") + 1
                seq = bytes([ctrl_byte])
            else:
                seq = key.encode("utf-8")
        self.write(seq)

    def resize(self, cols: int, rows: int) -> None:
        self.cols = max(10, int(cols))
        self.rows = max(4, int(rows))
        with self._write_lock:
            if self._master_fd >= 0:
                self._backend.resize(self._master_fd, self.cols, self.rows)

    def snapshot_bytes(self) -> bytes:
        return self._buffer.snapshot_bytes()

    def snapshot_text(self) -> str:
        return self._buffer.snapshot_text()

    @property
    def cursor_visible(self) -> bool:
        return self._buffer.cursor_visible

    @property
    def alternate_screen(self) -> bool:
        return self._buffer.alternate_screen

    def cursor_state(self) -> dict[str, Any]:
        return self._buffer.cursor_state()

    def capture_screen(self, lines: int = 80) -> str:
        return self._buffer.capture_lines(lines=lines)

    def kill(self, grace: float = 1.5) -> None:
        # Strict teardown order to avoid closing master_fd while _reader holds it:
        # 1) signal stop, 2) terminate + reap process tree, 3) join reader, 4) close fd.
        self._stop.set()
        self._backend.kill_process_tree(self._proc, self._pgid, grace=grace)
        if self._reader.is_alive() and threading.current_thread() is not self._reader:
            self._reader.join(timeout=2.0)
        self._close_master_fd()
        if self.exit_code is None:
            self.exit_code = self._proc.poll()
            if self.exit_code is None:
                with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                    self.exit_code = self._proc.wait(timeout=1.0)
        if self.exited_at is None:
            self.exited_at = time.time()

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "cwd": self.cwd,
            "cmd": self.argv,
            "pid": self.pid,
            "pgid": self.pgid,
            "cols": self.cols,
            "rows": self.rows,
            "alive": self.is_alive(),
            "exit_code": self.exit_code,
            "created_at": self.created_at,
            "exited_at": self.exited_at,
            "last_output_at": self.last_output_at,
        }


# ---------- SessionHost Implementation ----------


def _normalize_cmd(cmd: Union[str, Sequence[str]]) -> list[str]:
    if isinstance(cmd, str):
        # Run shell string via /bin/sh -c on POSIX so compound commands work cleanly
        return ["/bin/sh", "-c", cmd]
    return [str(part) for part in cmd]


class PtyDaemonHost:
    """Native PTY implementation of `core.host.SessionHost` (`backend = "daemon"`)."""

    backend = "daemon"

    def __init__(
        self,
        cs: Any = None,
        *,
        pty_backend: Optional[PtyBackend] = None,
        on_change: Optional[Callable[[str, dict[str, Any]], None]] = None,
        ring_bytes: int = DEFAULT_RING_BYTES,
    ):
        self._cs = cs
        self._backend = pty_backend or default_pty_backend()
        self._on_change = on_change
        self._ring_bytes = int(ring_bytes)
        self._lock = threading.RLock()
        self._sessions: dict[str, PtySession] = {}
        self._by_name: dict[str, str] = {}
        self._focused_id: Optional[str] = None

    def _notify(self, event_type: str, payload: dict[str, Any]) -> None:
        if self._on_change is not None:
            with contextlib.suppress(Exception):
                self._on_change(event_type, payload)

    def _resolve(self, handle: TargetLike) -> Optional[PtySession]:
        tid = _target_id(handle)
        with self._lock:
            sess = self._sessions.get(tid)
            if sess is not None:
                return sess
            mapped = self._by_name.get(tid)
            if mapped:
                return self._sessions.get(mapped)
        return None

    def _require(self, handle: TargetLike) -> PtySession:
        sess = self._resolve(handle)
        if sess is None:
            raise KeyError(f"unknown PTY session: {_target_id(handle)!r}")
        return sess

    def spawn(
        self,
        name: str,
        cwd: str,
        cmd: Union[str, Sequence[str]],
        env: Optional[Mapping[str, str]] = None,
        *,
        target: Optional[Sequence[str]] = None,
        cols: int = DEFAULT_COLS,
        rows: int = DEFAULT_ROWS,
    ) -> SessionHandle:
        name_str = str(name)
        with self._lock:
            existing_id = self._by_name.get(name_str)
            if existing_id is not None:
                existing = self._sessions.get(existing_id)
                if existing is not None and existing.is_alive():
                    raise ValueError(f"PTY session {name_str!r} is already running")
                self._sessions.pop(existing_id, None)
                self._by_name.pop(name_str, None)

        argv = _normalize_cmd(cmd)
        session_id = f"pty-{uuid.uuid4().hex[:8]}"

        def _on_exit(s: PtySession) -> None:
            self._notify("session_exit", s.to_dict())

        sess = PtySession(
            session_id=session_id,
            name=name_str,
            cwd=str(cwd),
            argv=argv,
            env=dict(env or {}),
            backend=self._backend,
            cols=cols,
            rows=rows,
            ring_bytes=self._ring_bytes,
            on_exit=_on_exit,
        )
        with self._lock:
            self._sessions[session_id] = sess
            self._by_name[name_str] = session_id
            if self._focused_id is None:
                self._focused_id = session_id
        self._notify("session_spawn", sess.to_dict())
        return SessionHandle(
            id=session_id,
            name=str(name),
            backend=self.backend,
            meta={"pid": sess.pid, "cwd": sess.cwd},
        )

    def send_input(
        self,
        handle: TargetLike,
        text: str,
        bracketed_paste: bool = True,
        submit: bool = True,
        submit_delay: float = 0.05,
    ) -> None:
        sess = self._require(handle)
        sess.send_input(
            text,
            bracketed_paste=bracketed_paste,
            submit=submit,
            submit_delay=submit_delay,
        )

    def write_raw(self, handle: TargetLike, data: Union[bytes, str]) -> None:
        sess = self._require(handle)
        sess.write(data)

    def send_key(self, handle: TargetLike, key: str) -> None:
        sess = self._require(handle)
        sess.send_key(key)

    def capture_screen(
        self,
        handle: TargetLike,
        lines: int = 80,
        *,
        suggestion: str = "mark",
        timeout: Optional[float] = None,
    ) -> str:
        sess = self._resolve(handle)
        if sess is None:
            return ""
        return sess.capture_screen(lines=lines)

    def peek(self, handle: TargetLike, lines: int = 40) -> str:
        return self.capture_screen(handle, lines=lines)

    def resize(self, handle: TargetLike, cols: int, rows: int) -> None:
        sess = self._require(handle)
        sess.resize(cols, rows)

    def focus(self, handle: TargetLike) -> None:
        sess = self._require(handle)
        with self._lock:
            self._focused_id = sess.id
        self._notify("session_focus", {"id": sess.id, "name": sess.name})

    @property
    def focused_id(self) -> Optional[str]:
        with self._lock:
            return self._focused_id

    def is_alive(self, handle: TargetLike) -> bool:
        sess = self._resolve(handle)
        return sess.is_alive() if sess is not None else False

    def alive(self, handle: TargetLike) -> bool:
        return self.is_alive(handle)

    def kill(self, handle: TargetLike) -> None:
        sess = self._resolve(handle)
        if sess is None:
            return
        sess.kill()
        self._notify("session_kill", sess.to_dict())

    def attach(self, handle: TargetLike, callback: PtyStreamCallback) -> Callable[[], None]:
        sess = self._require(handle)
        return sess.attach(callback)

    def detach(self, handle: TargetLike, callback: PtyStreamCallback) -> None:
        sess = self._resolve(handle)
        if sess is not None:
            sess.detach(callback)

    def get_session(self, handle: TargetLike) -> Optional[PtySession]:
        return self._resolve(handle)

    def list_sessions(self) -> list[dict[str, Any]]:
        with self._lock:
            return [s.to_dict() for s in self._sessions.values()]

    def shutdown_all(self, grace: float = 1.5) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
        for sess in sessions:
            with contextlib.suppress(Exception):
                sess.kill(grace=grace)


# ---------- Interactive User Shell Manager (VS Code-style Integrated Terminal) ----------


class InteractiveShell:
    """Single user-facing interactive OS shell PTY (local `$SHELL` or remote `ssh -tt`)."""

    def __init__(
        self,
        *,
        shell_id: str,
        pty_session: PtySession,
        shell_name: str,
        cwd: str,
        host: str = "",
        host_alias: str = "",
        title: str = "",
    ):
        self.id = shell_id
        self.pty = pty_session
        self.shell_name = shell_name
        self.cwd = cwd
        self.host = host
        self.host_alias = host_alias
        self.title = title or _format_shell_title(
            shell_name, cwd=cwd, host=host, host_alias=host_alias
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "shell_name": self.shell_name,
            "cwd": self.cwd,
            "host": self.host,
            "host_alias": self.host_alias,
            "remote": bool(self.host),
            "pid": self.pty.pid,
            "pgid": self.pty.pgid,
            "cols": self.pty.cols,
            "rows": self.pty.rows,
            "alive": self.pty.is_alive(),
            "exit_code": self.pty.exit_code,
            "created_at": self.pty.created_at,
            "exited_at": self.pty.exited_at,
            "last_output_at": self.pty.last_output_at,
        }


class InteractiveShellManager:
    """Lifecycle manager for standalone interactive user shells (`/api/shells`, `/ws/shell/<id>`).

    Completely decoupled from `PtyDaemonHost` (which hosts agent TUI workers on `/ws/pty/<session>`).
    Shells remain alive across WebSocket disconnects and drawer hide/show cycles; processes are
    only terminated on explicit `delete_shell()` or daemon `shutdown_all()`.
    """

    def __init__(
        self,
        *,
        pty_backend: Optional[PtyBackend] = None,
        ring_bytes: int = DEFAULT_RING_BYTES,
        max_shells: int = DEFAULT_MAX_SHELLS,
    ):
        self._backend = pty_backend or default_pty_backend()
        self._ring_bytes = int(ring_bytes)
        self._max_shells = max(1, int(max_shells))
        self._lock = threading.RLock()
        self._shells: dict[str, InteractiveShell] = {}

    @staticmethod
    def _clamp_size(cols: int, rows: int) -> tuple[int, int]:
        c = max(10, min(500, int(cols or DEFAULT_COLS)))
        r = max(4, min(200, int(rows or DEFAULT_ROWS)))
        return c, r

    def _ensure_capacity(self) -> None:
        with self._lock:
            if len(self._shells) >= self._max_shells:
                raise ValueError(f"maximum interactive shell limit reached ({self._max_shells})")

    def create_local_shell(
        self,
        *,
        cwd: Optional[str] = None,
        cols: int = DEFAULT_COLS,
        rows: int = DEFAULT_ROWS,
        title: Optional[str] = None,
        shell_argv: Optional[Sequence[str]] = None,
        base_env: Optional[Mapping[str, str]] = None,
        extra_env: Optional[Mapping[str, str]] = None,
    ) -> InteractiveShell:
        self._ensure_capacity()
        c, r = self._clamp_size(cols, rows)
        resolved_cwd = resolve_local_cwd(cwd, base_env=base_env)
        argv = list(shell_argv) if shell_argv else resolve_default_shell(base_env=base_env)
        clean_env = build_clean_shell_env(base_env=base_env, cwd=resolved_cwd, extra_env=extra_env)
        shell_name = os.path.basename(argv[0]) if argv else "sh"
        shell_id = f"sh-{uuid.uuid4().hex[:8]}"

        pty_sess = PtySession(
            session_id=shell_id,
            name=shell_id,
            cwd=resolved_cwd,
            argv=argv,
            env=clean_env,
            backend=self._backend,
            cols=c,
            rows=r,
            ring_bytes=self._ring_bytes,
            inherit_env=False,
            controlling_tty=True,
        )
        shell = InteractiveShell(
            shell_id=shell_id,
            pty_session=pty_sess,
            shell_name=shell_name,
            cwd=resolved_cwd,
            host="",
            host_alias="",
            title=(str(title).strip() if title else ""),
        )
        with self._lock:
            self._shells[shell_id] = shell
        return shell

    def create_remote_shell(
        self,
        *,
        host: str,
        argv: Sequence[str],
        cwd: str = "",
        host_alias: str = "",
        cols: int = DEFAULT_COLS,
        rows: int = DEFAULT_ROWS,
        title: Optional[str] = None,
        base_env: Optional[Mapping[str, str]] = None,
    ) -> InteractiveShell:
        self._ensure_capacity()
        c, r = self._clamp_size(cols, rows)
        local_cwd = resolve_local_home(base_env=base_env)
        clean_env = build_clean_shell_env(base_env=base_env, cwd=local_cwd)
        shell_id = f"sh-{uuid.uuid4().hex[:8]}"

        pty_sess = PtySession(
            session_id=shell_id,
            name=shell_id,
            cwd=local_cwd,
            argv=list(argv),
            env=clean_env,
            backend=self._backend,
            cols=c,
            rows=r,
            ring_bytes=self._ring_bytes,
            inherit_env=False,
            controlling_tty=True,
        )
        shell = InteractiveShell(
            shell_id=shell_id,
            pty_session=pty_sess,
            shell_name="ssh",
            cwd=str(cwd or ""),
            host=str(host),
            host_alias=str(host_alias or ""),
            title=(str(title).strip() if title else ""),
        )
        with self._lock:
            self._shells[shell_id] = shell
        return shell

    def get_shell(self, shell_id: str) -> Optional[InteractiveShell]:
        with self._lock:
            return self._shells.get(str(shell_id))

    def list_shells(self) -> list[dict[str, Any]]:
        with self._lock:
            return [sh.to_dict() for sh in self._shells.values()]

    def resize_shell(self, shell_id: str, cols: int, rows: int) -> None:
        sh = self.get_shell(shell_id)
        if sh is None:
            raise KeyError(f"unknown interactive shell: {shell_id!r}")
        c, r = self._clamp_size(cols, rows)
        sh.pty.resize(c, r)

    def delete_shell(self, shell_id: str, *, grace: float = 1.5) -> bool:
        with self._lock:
            sh = self._shells.pop(str(shell_id), None)
        if sh is None:
            return False
        sh.pty.kill(grace=grace)
        return True

    def shutdown_all(self, grace: float = 1.5) -> None:
        with self._lock:
            shells = list(self._shells.values())
            self._shells.clear()
        for sh in shells:
            with contextlib.suppress(Exception):
                sh.pty.kill(grace=grace)


# Register 'daemon' host backend with core.host while keeping 'tmux' as default
register_session_host("daemon", PtyDaemonHost)
