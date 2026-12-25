"""Local Persistent Daemon with Unified v1 HTTP + WebSocket API & Cockpit Server.

Implements Curia Workbench Daemon v1 (Battlefront D) while maintaining 100%
backwards compatibility with Phase 1 Cockpit & tests:
- Binds strictly to `127.0.0.1` with per-user Bearer token (`<home>/daemon.token`, mode 0600)
- Zero external dependencies: stdlib `ThreadingHTTPServer` + minimal RFC 6455 WebSocket
- Loopback-only CORS preflight (`OPTIONS`) & strict CSWSH/CSRF Origin protection
- Integrates all 6 Battlefront A & B core modules:
  - `QueueStore`: real checkbox-free `queue.md` & `notices.md` atomic R/W
  - `TmuxControlBridge`: single-connection `tmux -CC` control, draft-checked text
    injection, key forwarding, and on-demand `%output` gating on `/ws/pty/<name>`
  - `TuiStateProjector`: real-time `tui_state` + `prompt_dialog` projection and
    denoised fallback body extraction for pane-only engines (e.g. Cursor)
  - `TranscriptStreamer` + `SessionInspector`: lossless incremental turns for
    `agy`/`claude`/`codex`/`reports/<name>.log`, safe git diff, and secret-hardened
    whitelisted file reader (`/api/files/content`)
  - `ReviewBundleService`: persistent draft box + dual-route batch review submit
  - `AttachmentService`: validated local upload + on-demand SSH remote sync
"""
from __future__ import annotations

import base64
import codecs
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import contextlib
from datetime import datetime, timezone
import errno
import fcntl
import hashlib
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import json
import mimetypes
import mmap
import os
from pathlib import Path
import re
import secrets
import select
import shlex
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable, Mapping, Optional, Sequence

from core.attachments import AttachmentService, validate_ssh_host
from core.cron_expr import next_cron_time, normalize_cron
from core.direct_secretary import DirectApiSecretaryRuntime
from core.reminder_parser import parse_reminder_with_llm
from core.host import RemoteSessionHost, _validate_ssh_target
from core.memory_engine import (
    MemoryEngine,
    _first_heading,
    _is_forbidden_filename,
    _is_safe_regular_file,
    _iso_from_mtime,
    _safe_read_text_and_mtime,
    parse_frontmatter,
)
from core.pty_host import InteractiveShellManager, PtyDaemonHost
from core.queue_store import QueueStore
from core.review_bundles import ReviewBundleService
from core.sim_agents import (
    DEFAULT_MODELS as SIM_DEFAULT_MODELS,
    VALID_ENGINES as SIM_VALID_ENGINES,
    VALID_SCENARIOS as SIM_VALID_SCENARIOS,
    _SOCKET_NAME_RE as SIM_SOCKET_NAME_RE,
    _slugify_path as _sim_slugify_path,
    sanitize_sim_env,
)
from core.tmux_control import (
    PANE_CURSOR_FORMAT,
    TmuxControlBridge,
    TmuxControlError,
    compose_tmux_pty_snapshot,
    parse_pane_cursor_state,
    tmux_quote,
)
from core.transcript_streamer import (
    PathAccessError,
    SessionInspector,
    TranscriptStreamer,
    _resolve_allowed_roots,
    _sha256_file,
    _unwrap_agy_arg,
    format_agy_model_display,
    validate_safe_file_path,
)
from core.usage_metrics import UsageMetricsCollector
from core.tui_projector import (
    TuiStateProjector,
    classify_workspace_trust_dialog,
    extract_clean_body_blocks,
    strip_ansi,
)
from core.umb import BLOB_OFFLOAD_BYTES, build_envelope, ring_doorbell
from core.umb_store import UmbSqliteStore
from core.user_insights import UserInsightsAnalyzer

DEFAULT_DAEMON_HOST = "127.0.0.1"
DEFAULT_DAEMON_PORT = 17830
MAX_WS_MESSAGE_BYTES = 1024 * 1024  # 1 MiB cap per frame and reassembled WS message
MAX_JSON_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB default JSON body cap
MAX_ATTACHMENT_BODY_BYTES = 36 * 1024 * 1024  # 36 MiB cap for base64 attachment uploads
MAX_LOCALE_JSON_BYTES = 512 * 1024  # 512 KiB cap per custom locale JSON file
MAX_LOCALE_KEYS = 5000
DAEMON_API_VERSION = "v1"
DAEMON_CAPABILITIES: tuple[str, ...] = (
    "tmux_cc",
    "transcript_stream",
    "batch_review",
    "attachments",
    "memory_v2",
    "user_insights",
    "sim_harness",
)
INSIGHTS_CACHE_TTL_SECONDS = 300.0
MODELS_CACHE_TTL_SECONDS = 300.0
CURSOR_MODELS_CACHE_TTL_SECONDS = 3600.0
MODEL_CATALOG_ENGINES: tuple[str, ...] = ("agy", "claude", "codex", "cursor")
_INACTIVE_WORKER_STATUSES = frozenset({"shelved", "closed", "archived", "exited"})


class SessionConflictError(Exception):
    """Raised when attempting to create or overwrite an already active session."""


class RegistryCorruptedError(RuntimeError):
    """Raised when `registry.json` exists and is non-empty but cannot be parsed as a valid registry."""
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_WORKER_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_LOCALE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_FORBIDDEN_LOCALE_KEYS: frozenset[str] = frozenset({"__proto__", "constructor", "prototype"})
_PANE_ID_RE = re.compile(r"^%\d+$")
_REMINDER_ID_RE = re.compile(r"^r\d+$")
_SHELL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_REMINDER_EVERY_RE = re.compile(r"^[1-9]\d*[mhd]$")
_URL_RE = re.compile(r"https?://[^\s<>()\"']+")
_STREAM_TOK_RE = re.compile(r"^\s*(\d[\d,]*(?:\.\d+)?)\s*([kKmMbB])?\s*$")
_STATE_FILE_LOCK = threading.RLock()
_SIM_LAUNCH_LOCK = threading.Lock()
_VALID_CONTROL_ACTIONS = frozenset({
    "interrupt",
    "shelve",
    "wake",
    "close",
    "discuss_on",
    "discuss_off",
    "model",
    "voice",
})

_VOICE_SUPPORTED_ENGINES = frozenset({"agy", "claude", "ttadk"})
_SLASH_CMD_LINE_RE = re.compile(r"^(/[a-z][a-z0-9_-]*)(?:\s+(.*))?$", re.I)

_ENGINE_SLASH_COMMANDS: dict[str, tuple[dict[str, Any], ...]] = {
    "agy": (
        {"command": "/compact", "usage": "/compact", "description": "Compact conversation context", "category": "context", "supports_args": False},
        {"command": "/clear", "usage": "/clear", "description": "Clear conversation and start fresh", "category": "context", "supports_args": False},
        {"command": "/model", "usage": "/model <name>", "description": "Switch active session model", "category": "model", "supports_args": True},
        {"command": "/voice", "usage": "/voice", "description": "Start native voice input (live or dictation)", "category": "voice", "supports_args": True},
        {"command": "/voice dictate", "usage": "/voice dictate", "description": "Start microphone prompt dictation", "category": "voice", "supports_args": False},
        {"command": "/voice live", "usage": "/voice live", "description": "Start live real-time voice conversation", "category": "voice", "supports_args": False},
        {"command": "/voice stop", "usage": "/voice stop", "description": "Stop active voice input or call", "category": "voice", "supports_args": False},
        {"command": "/voice mute", "usage": "/voice mute", "description": "Toggle microphone mute in voice mode", "category": "voice", "supports_args": False},
        {"command": "/status", "usage": "/status", "description": "Show session status and quota info", "category": "info", "supports_args": False},
        {"command": "/cost", "usage": "/cost", "description": "Show session usage and cost", "category": "info", "supports_args": False},
        {"command": "/plan", "usage": "/plan", "description": "Enter step-by-step planning mode", "category": "mode", "supports_args": True},
        {"command": "/review", "usage": "/review", "description": "Review current workspace changes", "category": "workflow", "supports_args": True},
        {"command": "/settings", "usage": "/settings", "description": "Open CLI settings menu", "category": "config", "supports_args": False},
        {"command": "/help", "usage": "/help", "description": "Show available CLI slash commands", "category": "info", "supports_args": False},
    ),
    "claude": (
        {"command": "/compact", "usage": "/compact", "description": "Compact conversation context", "category": "context", "supports_args": True},
        {"command": "/clear", "usage": "/clear", "description": "Clear conversation history", "category": "context", "supports_args": False},
        {"command": "/model", "usage": "/model <name>", "description": "Switch active session model", "category": "model", "supports_args": True},
        {"command": "/voice", "usage": "/voice", "description": "Toggle native voice dictation mode", "category": "voice", "supports_args": False},
        {"command": "/status", "usage": "/status", "description": "Show session and connection status", "category": "info", "supports_args": False},
        {"command": "/cost", "usage": "/cost", "description": "Show token usage and cost", "category": "info", "supports_args": False},
        {"command": "/context", "usage": "/context", "description": "Inspect context window usage", "category": "context", "supports_args": False},
        {"command": "/plan", "usage": "/plan", "description": "Toggle plan mode", "category": "mode", "supports_args": True},
        {"command": "/review", "usage": "/review", "description": "Review current changes", "category": "workflow", "supports_args": True},
        {"command": "/memory", "usage": "/memory", "description": "Inspect or edit memory files", "category": "config", "supports_args": False},
        {"command": "/mcp", "usage": "/mcp", "description": "Show MCP server status", "category": "info", "supports_args": False},
        {"command": "/settings", "usage": "/settings", "description": "Open CLI settings", "category": "config", "supports_args": False},
        {"command": "/help", "usage": "/help", "description": "Show available CLI slash commands", "category": "info", "supports_args": False},
    ),
    "codex": (
        {"command": "/compact", "usage": "/compact", "description": "Compact conversation context", "category": "context", "supports_args": False},
        {"command": "/clear", "usage": "/clear", "description": "Clear conversation and start fresh", "category": "context", "supports_args": False},
        {"command": "/model", "usage": "/model <name>", "description": "Switch active session model", "category": "model", "supports_args": True},
        {"command": "/status", "usage": "/status", "description": "Show session status and limits", "category": "info", "supports_args": False},
        {"command": "/review", "usage": "/review", "description": "Review workspace git changes", "category": "workflow", "supports_args": True},
        {"command": "/diff", "usage": "/diff", "description": "Show git diff summary", "category": "workflow", "supports_args": False},
        {"command": "/plan", "usage": "/plan", "description": "Switch into planning mode", "category": "mode", "supports_args": True},
        {"command": "/permissions", "usage": "/permissions", "description": "Inspect or change approval policy", "category": "config", "supports_args": False},
        {"command": "/help", "usage": "/help", "description": "Show available CLI slash commands", "category": "info", "supports_args": False},
    ),
    "cursor": (
        {"command": "/compact", "usage": "/compact", "description": "Compact conversation context", "category": "context", "supports_args": False},
        {"command": "/clear", "usage": "/clear", "description": "Clear conversation history", "category": "context", "supports_args": False},
        {"command": "/model", "usage": "/model <name>", "description": "Switch active session model", "category": "model", "supports_args": True},
        {"command": "/status", "usage": "/status", "description": "Show session status", "category": "info", "supports_args": False},
        {"command": "/plan", "usage": "/plan", "description": "Enter planning mode", "category": "mode", "supports_args": True},
        {"command": "/review", "usage": "/review", "description": "Review current changes", "category": "workflow", "supports_args": True},
        {"command": "/help", "usage": "/help", "description": "Show available CLI slash commands", "category": "info", "supports_args": False},
    ),
}

_KNOWN_SLASH_COMMANDS = frozenset({
    "/compact", "/clear", "/model", "/voice", "/record", "/status", "/cost",
    "/help", "/settings", "/review", "/plan", "/context", "/memory", "/mcp",
    "/diff", "/permissions", "/doctor", "/usage", "/effort", "/fast", "/new",
    "/rewind", "/btw", "/export", "/theme", "/vim", "/skills", "/agents",
    "/agent", "/config", "/init", "/goal", "/schedule", "/browser",
    "/grill-me", "/teamwork", "/learn", "/boost", "/swarm", "/copy",
})


def _normalize_command_engine(engine: str) -> str:
    eng = str(engine or "claude").strip().lower()
    if eng == "agy":
        return "agy"
    if eng == "codex":
        return "codex"
    if eng == "cursor":
        return "cursor"
    return "claude"


def _contains_forbidden_control_chars(text: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text)


def _parse_cli_slash_command(text: str, engine: str = "") -> Optional[tuple[str, str, str]]:
    """If `text` is a recognized single-line CLI slash command (starts with `/cmd`),
    return `(base_cmd, args_str, normalized_command_line)`. Otherwise return `None`.

    Rejects file paths like `/home/dev/file.py` (which contain `/` inside the first token),
    multi-line payloads (which must never bypass bracketed paste), and unrecognized slash
    prefixes so normal prompts are never misrouted. Raises `ValueError` if a recognized
    slash command contains forbidden ASCII control characters (e.g. Ctrl-C, ESC, CR, NUL).
    """
    raw = str(text or "")
    stripped = raw.strip()
    if not stripped.startswith("/"):
        return None
    # Never route multi-line input through unbracketed `send-keys -l`
    if "\n" in stripped or "\r" in stripped:
        return None
    m_cmd = re.match(r"^(/[a-z][a-z0-9_-]*)(?:$|[\s\x00-\x1f\x7f])", stripped, re.I)
    if not m_cmd:
        return None
    base_cmd = m_cmd.group(1).lower()
    if base_cmd not in _KNOWN_SLASH_COMMANDS:
        return None
    if _contains_forbidden_control_chars(stripped):
        raise ValueError("slash command must not contain control characters")
    m = _SLASH_CMD_LINE_RE.match(stripped)
    if not m:
        return None
    args_str = (m.group(2) or "").strip()
    full_line = f"{base_cmd} {args_str}".strip() if args_str else base_cmd
    return base_cmd, args_str, full_line


_SAFE_MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/() \[\]=,@+-]{0,127}$")
_ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200d\ufeff]")
_CLAUDE_BINARY_CATALOG_LOCK = threading.Lock()
_CLAUDE_BINARY_CATALOG_CACHE: dict[
    str, tuple[tuple[int, int, int], list[dict[str, str]], dict[str, str]]
] = {}

_FALLBACK_ENGINE_MODELS: dict[str, tuple[tuple[str, str], ...]] = {
    "agy": (
        ("gemini-4-neon-high", "Gemini Neon (High)"),
        ("gemini-4-neon-xhigh", "Gemini Neon (XHigh)"),
        ("gemini-4-neon-medium", "Gemini Neon (Medium)"),
        ("gemini-4-neon-low", "Gemini Neon (Low)"),
        ("gemini-4-carbon-high", "Gemini Carbon (High)"),
        ("gemini-4-carbon-medium", "Gemini Carbon (Medium)"),
        ("gemini-4-carbon-low", "Gemini Carbon (Low)"),
        ("gemini-helium-high", "Gemini Helium (High)"),
        ("gemini-helium-xhigh", "Gemini Helium (XHigh)"),
        ("gemini-helium-medium", "Gemini Helium (Medium)"),
        ("gemini-helium-low", "Gemini Helium (Low)"),
        ("gemini-4-hydrogen-high", "Gemini Hydrogen (High)"),
        ("gemini-4-hydrogen-xhigh", "Gemini Hydrogen (XHigh)"),
        ("gemini-4-hydrogen-medium", "Gemini Hydrogen (Medium)"),
        ("gemini-4-hydrogen-low", "Gemini Hydrogen (Low)"),
        ("gemini-pro-orchestrator-neon", "Orchestrator (Neon)"),
        ("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
        ("claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
        ("claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"),
    ),
    "claude": (
        ("opus", "Claude Opus"),
        ("sonnet", "Claude Sonnet"),
        ("haiku", "Claude Haiku"),
        ("fable", "Claude Fable"),
        ("opusplan", "Opus Plan Mode"),
        ("claude-opus-5-5", "Claude Opus 5.5"),
        ("claude-sonnet-5-5", "Claude Sonnet 5.5"),
        ("claude-haiku-5-5", "Claude Haiku 5.5"),
        ("claude-fable-5-1", "Claude Fable 5.1"),
        ("claude-opus-4-8", "Claude Opus 4.8"),
        ("claude-sonnet-4-6", "Claude Sonnet 4.6"),
        ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
        ("claude-haiku-4-5", "Claude Haiku 4.5"),
    ),
    "codex": (
        ("gpt-5.3-codex", "GPT-5.3 Codex"),
        ("gpt-5.3-codex-high", "GPT-5.3 Codex (High)"),
        ("gpt-5.3-codex-xhigh", "GPT-5.3 Codex (XHigh)"),
        ("gpt-5.3-codex-low", "GPT-5.3 Codex (Low)"),
        ("gpt-5.4", "GPT-5.4"),
        ("gpt-5.2", "GPT-5.2"),
        ("gpt-6.1-sol", "GPT-6.1 Sol"),
        ("o3", "o3"),
    ),
    "cursor": (
        ("auto", "Auto (default)"),
        ("gemini-4-neon[context=1m,reasoning_effort=high]", "Gemini 4 Neon (1M High)"),
        ("gemini-4-neon-high", "Gemini 4 Neon High"),
        ("gemini-4-carbon-high", "Gemini 4 Carbon High"),
        ("gemini-4-hydrogen-high", "Gemini 4 Hydrogen High"),
        ("gpt-5.6-sol-high", "GPT-5.6 Sol 1M High"),
        ("gpt-5.3-codex-high", "Codex 5.3 High"),
        ("composer-2.5", "Composer 2.5"),
    ),
}


def _validate_model_name(raw: Any) -> str:
    """Strictly validate a model identifier before passing it to CLI/config/tmux."""
    model = str(raw or "").strip()
    if not model or model.startswith("-") or not _SAFE_MODEL_NAME_RE.match(model):
        raise ValueError(f"invalid model name: {raw!r}")
    return model


def _clean_model_label(raw: Any, fallback: str = "") -> str:
    cleaned = _ZERO_WIDTH_RE.sub("", str(raw or "")).strip()
    collapsed = " ".join(cleaned.split())
    return collapsed or fallback


def _is_safe_model_id(raw: Any) -> bool:
    s = str(raw or "").strip()
    return bool(s and not s.startswith("-") and _SAFE_MODEL_NAME_RE.match(s))


def _effective_user_home() -> Path:
    env_home = str(os.environ.get("HOME") or "").strip()
    if env_home:
        return Path(env_home).expanduser()
    return Path.home()


def _find_cli_binary(names: Sequence[str]) -> Optional[Path]:
    """Locate an installed agent CLI executable safely even under minimal `env -i` PATH."""
    env_path = os.environ.get("PATH")
    if env_path:
        for cmd in names:
            found = shutil.which(cmd, path=env_path)
            if found:
                return Path(found)
    user_home = _effective_user_home()
    extra_dirs: list[Path] = [
        user_home / ".local" / "bin",
        user_home / ".cursor" / "bin",
        user_home / ".cargo" / "bin",
        user_home / ".npm-global" / "bin",
    ]
    if not env_path:
        extra_dirs.extend([
            Path("/usr/local/bin"),
            Path("/opt/homebrew/bin"),
            Path("/usr/bin"),
            Path("/bin"),
        ])
    for d in extra_dirs:
        for cmd in names:
            cand = d / cmd
            with contextlib.suppress(OSError):
                if cand.is_file() and os.access(str(cand), os.X_OK):
                    return cand
    return None


def _run_model_probe(argv: Sequence[str], *, timeout: float = 5.0) -> tuple[int, str]:
    """Run a non-LLM read-only CLI model-list probe (`shell=False`, short timeout, no hooks)."""
    if not argv:
        return -1, ""
    env = {
        k: v
        for k, v in os.environ.items()
        if k != "CURIA_WORKER" and not k.startswith("ANTIGRAVITY_")
    }
    env.setdefault("HOME", str(_effective_user_home()))
    try:
        proc = subprocess.run(
            [str(a) for a in argv],
            shell=False,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
            check=False,
        )
        return proc.returncode, proc.stdout or ""
    except (OSError, subprocess.SubprocessError, ValueError):
        return -1, ""


def _atomic_write_json_preserve_mode(
    path: Path,
    payload: Mapping[str, Any],
    *,
    default_mode: int = 0o600,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = default_mode
    with contextlib.suppress(OSError):
        if path.exists():
            mode = stat.S_IMODE(path.stat().st_mode) or default_mode
    tmp = _unique_tmp_path(path)
    try:
        tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(str(tmp), mode)
        os.replace(str(tmp), str(path))
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


def _extract_claude_binary_catalog(
    claude_bin: Path,
) -> tuple[list[dict[str, str]], dict[str, str]]:
    """Extract embedded `model-catalog` entries & `latest_per_family` from installed `claude` binary.

    Uses read-only `mmap` + `(ino, mtime_ns, size)` caching so even a 300MB native binary is
    scanned at most once (~80ms cold, 0ms cached) with zero heap copy and zero subprocess/LLM calls.
    """
    try:
        resolved = claude_bin.resolve()
        st = resolved.stat()
    except OSError:
        return [], {}
    if st.st_size <= 0:
        return [], {}
    sig = (st.st_ino, st.st_mtime_ns, st.st_size)
    cache_key = str(resolved)
    with _CLAUDE_BINARY_CATALOG_LOCK:
        cached = _CLAUDE_BINARY_CATALOG_CACHE.get(cache_key)
        if cached and cached[0] == sig:
            return [dict(x) for x in cached[1]], dict(cached[2])

    window = ""
    try:
        with resolved.open("rb") as fh, mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            idx = mm.find(b"latest_per_family:{")
            if idx != -1:
                start = max(0, idx - 48000)
                end = min(mm.size(), idx + 1024)
                window = mm[start:end].decode("utf-8", errors="replace")
    except (OSError, ValueError):
        window = ""

    if not window:
        return [], {}

    raw_entries = re.findall(
        r'\{id:"([^"]+)",family:"([^"]+)",display_name:"([^"]+)"',
        window,
    )
    lpf_m = re.search(r"latest_per_family:\{([^}]+)\}", window)
    latest_per_family = (
        dict(re.findall(r'([a-z0-9_]+):"([^"]+)"', lpf_m.group(1)))
        if lpf_m
        else {}
    )

    entries: list[dict[str, str]] = []
    seen: set[str] = set()
    for mid, fam, disp in raw_entries:
        mid_s = mid.strip()
        if not _is_safe_model_id(mid_s) or mid_s in seen:
            continue
        seen.add(mid_s)
        clean_disp = _clean_model_label(disp, mid_s)
        label = clean_disp if clean_disp.lower().startswith("claude") else f"Claude {clean_disp}"
        entries.append({"id": mid_s, "family": fam.strip().lower(), "label": label, "short_label": clean_disp})

    with _CLAUDE_BINARY_CATALOG_LOCK:
        if len(_CLAUDE_BINARY_CATALOG_CACHE) > 8:
            _CLAUDE_BINARY_CATALOG_CACHE.clear()
        _CLAUDE_BINARY_CATALOG_CACHE[cache_key] = (sig, entries, latest_per_family)
    return [dict(x) for x in entries], dict(latest_per_family)


_AUXILIARY_PANE_ROLES = frozenset({
    "notices",
    "queue",
    "status",
    "reminders",
    "worker-sidebar",
    "dashboard",
})
_PANE_HOME_ENV_RE = re.compile(r"""(?:^|\s)CURIA_HOME=(?:"([^"]+)"|'([^']+)'|(\S+))""")


def _pick_agent_pane(
    lines: Sequence[str],
    *,
    role_hint: str,
    fallback_win_id: str = "",
) -> tuple[Optional[str], str]:
    """Select `(pane_id, window_id)` preferring `@curia-role == role_hint` and skipping
    dashboard/sidebar panes (`notices`, `queue`, `status`, `reminders`, `worker-sidebar`)."""
    parsed: list[tuple[str, str, str]] = []
    for raw_line in lines:
        s = raw_line.strip()
        if not s:
            continue
        if "\t" in s:
            parts = s.split("\t")
            pid = parts[0].strip()
            wid = parts[1].strip() if len(parts) > 1 and parts[1].strip() else fallback_win_id
            prole = parts[2].strip().lower() if len(parts) > 2 else ""
        else:
            parts = s.split()
            pid = parts[0].strip() if parts else ""
            wid = parts[1].strip() if len(parts) > 1 else fallback_win_id
            prole = parts[2].strip().lower() if len(parts) > 2 else ""
        if pid:
            parsed.append((pid, wid, prole))

    if not parsed:
        return None, ""
    want = role_hint.strip().lower()
    for pid, wid, prole in parsed:
        if prole == want:
            return pid, wid
    for pid, wid, prole in parsed:
        if prole not in _AUXILIARY_PANE_ROLES:
            return pid, wid
    return None, ""


def _validate_worker_name(name: str) -> str:
    """Validate worker/session name against path traversal and CLI flag injection."""
    s = str(name or "").strip()
    if not s or s == "." or ".." in s or s.startswith("-") or not _WORKER_NAME_RE.fullmatch(s):
        raise ValueError(f"invalid worker name: {name!r}")
    return s


def _unique_tmp_path(path: Path) -> Path:
    return path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _parse_compact_tokens(val: Any) -> int:
    if isinstance(val, int) and not isinstance(val, bool):
        return max(0, val)
    if isinstance(val, float):
        return max(0, int(round(val)))
    s = str(val or "").strip()
    if not s:
        return 0
    m = _STREAM_TOK_RE.match(s)
    if not m:
        return 0
    num = float(m.group(1).replace(",", ""))
    mult = {"k": 1_000, "m": 1_000_000, "b": 1_000_000_000}.get((m.group(2) or "").lower(), 1)
    return max(0, int(round(num * mult)))


def _infer_repo_name(directory: str) -> str:
    if not directory:
        return ""
    clean = str(directory).rstrip("/\\")
    leaf = os.path.basename(clean)
    if not leaf:
        return ""
    return re.sub(r"-wt-[A-Za-z0-9._-]+$", "", leaf)


def _infer_worktree_name(directory: str) -> str:
    if not directory:
        return ""
    leaf = os.path.basename(str(directory).rstrip("/\\"))
    m = re.search(r"-(wt-[A-Za-z0-9._-]+)$", leaf)
    return m.group(1) if m else ""


def _dialog_requires_user_attention(dialog: Any) -> bool:
    """Return True when an active prompt_dialog should escalate to user attention / OS notifications.

    Auto-handled workspace trust prompts for a session's own directory are excluded so startup
    trust flashes never spam notifications or flip a worker to `needs_attention`.
    """
    if not isinstance(dialog, Mapping):
        return False
    return not bool(dialog.get("auto_handled"))


def _map_worker_status(meta: Mapping[str, Any], *, alive: bool, has_dialog: bool = False) -> str:
    if has_dialog:
        return "needs_attention"
    raw = str(meta.get("status") or meta.get("state") or "").strip().lower()
    if raw in ("shelved",):
        return "shelved"
    if raw in ("closed", "archived", "exited"):
        return "exited"
    if raw == "waiting_permission":
        return "waiting_permission"
    if bool(meta.get("needs_user")):
        return "needs_attention"
    if raw in ("need_decision", "blocked", "stuck", "error", "api_error", "failed", "needs_attention"):
        return "needs_attention"
    discuss = bool(meta.get("discuss")) or str(meta.get("mode") or "").strip().lower() == "discuss"
    if discuss:
        return "discussing"
    if raw in ("starting", "working", "running", "active", "progress", "waiting"):
        return "running"
    if raw in ("done", "idle"):
        return "idle"
    return "running" if alive else "idle"


_RECOMMENDED_LABEL_RE = re.compile(r"(?:\(\s*Recommended\s*\)|（\s*推荐\s*）|\(\s*推荐\s*\))", re.I)


def _read_pending_ask_questions_from_transcript(src: str, path: Path) -> Optional[list[dict[str, Any]]]:
    """Read tail of an `agy` or `claude` transcript to extract an unanswered `ask_question` /
    `AskUserQuestion` tool call's full unwrapped questions & options, or return None."""
    if src not in ("agy", "claude"):
        return None
    try:
        size = path.stat().st_size
        if size <= 0:
            return None
        read_bytes = min(size, 96 * 1024)
        with path.open("rb") as fh:
            if size > read_bytes:
                fh.seek(size - read_bytes)
            raw_chunk = fh.read()
    except OSError:
        return None

    lines = raw_chunk.decode("utf-8", errors="replace").splitlines()
    if size > 96 * 1024 and lines:
        lines = lines[1:]  # drop partial leading line

    entries: list[dict[str, Any]] = []
    for ln in lines:
        ln_s = ln.strip()
        if not ln_s or not ln_s.startswith("{"):
            continue
        with contextlib.suppress(json.JSONDecodeError, ValueError):
            obj = json.loads(ln_s)
            if isinstance(obj, dict):
                entries.append(obj)

    if not entries:
        return None

    if src == "agy":
        # Scan backward: only the immediately pending PLANNER_RESPONSE at the tail can be active;
        # any subsequent USER_INPUT / GENERIC / tool-result entry means prior tool calls completed.
        for entry in reversed(entries):
            etype = str(entry.get("type") or "").upper()
            if etype != "PLANNER_RESPONSE":
                return None
            raw_tcs = entry.get("tool_calls") or []
            for tc in reversed(raw_tcs):
                if not isinstance(tc, dict) or str(tc.get("name") or "") != "ask_question":
                    continue
                targs = tc.get("args") if isinstance(tc.get("args"), dict) else {}
                raw_qs = _unwrap_agy_arg(targs.get("questions"))
                if isinstance(raw_qs, str):
                    with contextlib.suppress(json.JSONDecodeError, ValueError):
                        raw_qs = json.loads(raw_qs)
                if not isinstance(raw_qs, list) or not raw_qs:
                    return None
                out_qs: list[dict[str, Any]] = []
                for q in raw_qs:
                    if not isinstance(q, dict):
                        continue
                    q_text = str(q.get("question") or "").strip()
                    raw_opts = q.get("options") if isinstance(q.get("options"), list) else []
                    opts: list[dict[str, str]] = []
                    for opt in raw_opts:
                        if isinstance(opt, str) and opt.strip():
                            opts.append({"label": opt.strip(), "description": ""})
                        elif isinstance(opt, dict) and str(opt.get("label") or "").strip():
                            opts.append({
                                "label": str(opt.get("label") or "").strip(),
                                "description": str(opt.get("description") or "").strip(),
                            })
                    if q_text:
                        out_qs.append({
                            "question": q_text,
                            "options": opts,
                            "is_multi_select": bool(q.get("is_multi_select") or q.get("multiSelect")),
                        })
                return out_qs or None
            # Most recent PLANNER_RESPONSE had no ask_question
            return None
        return None

    if src == "claude":
        answered_ids: set[str] = set()
        for entry in reversed(entries):
            msg = entry.get("message") if isinstance(entry.get("message"), dict) else entry
            role = str(msg.get("role") or entry.get("type") or "").lower()
            content = msg.get("content")
            if role == "user":
                if isinstance(content, list):
                    saw_tool_result = False
                    for blk in content:
                        if isinstance(blk, dict) and blk.get("type") == "tool_result":
                            saw_tool_result = True
                            tid = str(blk.get("tool_use_id") or "").strip()
                            if tid:
                                answered_ids.add(tid)
                    if not saw_tool_result:
                        return None
                else:
                    return None
            elif role == "assistant":
                if not isinstance(content, list):
                    return None
                for blk in reversed(content):
                    if not isinstance(blk, dict) or blk.get("type") != "tool_use":
                        continue
                    if str(blk.get("name") or "") != "AskUserQuestion":
                        continue
                    tid = str(blk.get("id") or "").strip()
                    if tid and tid in answered_ids:
                        return None
                    inp = blk.get("input") if isinstance(blk.get("input"), dict) else {}
                    raw_qs = inp.get("questions") if isinstance(inp.get("questions"), list) else []
                    out_qs = []
                    for q in raw_qs:
                        if not isinstance(q, dict):
                            continue
                        q_text = str(q.get("question") or "").strip()
                        raw_opts = q.get("options") if isinstance(q.get("options"), list) else []
                        opts = []
                        for opt in raw_opts:
                            if isinstance(opt, str) and opt.strip():
                                opts.append({"label": opt.strip(), "description": ""})
                            elif isinstance(opt, dict) and str(opt.get("label") or "").strip():
                                opts.append({
                                    "label": str(opt.get("label") or "").strip(),
                                    "description": str(opt.get("description") or "").strip(),
                                })
                        if q_text:
                            out_qs.append({
                                "question": q_text,
                                "options": opts,
                                "is_multi_select": bool(q.get("multiSelect") or q.get("is_multi_select")),
                            })
                    return out_qs or None
                # Most recent assistant turn had no AskUserQuestion -> do not leak older turns
                return None
        return None
    return None


def _titles_match_for_enrichment(
    norm_screen_title: str,
    cand_norm: str,
    dialog: Mapping[str, Any],
    cand: Mapping[str, Any],
) -> bool:
    if not norm_screen_title:
        return False
    if len(norm_screen_title) >= 6 and len(cand_norm) >= 6:
        return (norm_screen_title[:12] in cand_norm) or (cand_norm[:12] in norm_screen_title)
    if not (norm_screen_title == cand_norm or norm_screen_title in cand_norm or cand_norm in norm_screen_title):
        return False
    # For very short titles (<6 chars), require at least one regular option prefix match too.
    t_opts = cand.get("options") if isinstance(cand.get("options"), list) else []
    screen_opts = [
        o for o in (dialog.get("options") or [])
        if isinstance(o, Mapping) and not o.get("is_write_in")
    ]
    if not t_opts or not screen_opts:
        return norm_screen_title == cand_norm
    for so in screen_opts:
        s_norm = re.sub(r"\s+", "", str(so.get("label") or "")).lower()
        if not s_norm:
            continue
        for to in t_opts:
            t_lbl = str(to.get("label") if isinstance(to, Mapping) else to or "")
            t_norm = re.sub(r"\s+", "", t_lbl).lower()
            if t_norm and (s_norm[:8] in t_norm or t_norm[:8] in s_norm):
                return True
    return False


def _enrich_prompt_dialog_with_questions(
    dialog: dict[str, Any],
    questions: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """Hydrate unwrapped question & option labels from transcript `ask_question` / `AskUserQuestion`
    while keeping live terminal screen cursor/checkbox/write-in state authoritative."""
    if not questions or dialog.get("kind") != "question":
        return dialog

    q_idx = dialog.get("question_index")
    screen_title = str(dialog.get("title") or "").strip()
    norm_screen_title = re.sub(r"\s+", "", screen_title).lower()

    matched_q: Optional[Mapping[str, Any]] = None
    if isinstance(q_idx, int) and 1 <= q_idx <= len(questions):
        cand = questions[q_idx - 1]
        cand_norm = re.sub(r"\s+", "", str(cand.get("question") or "")).lower()
        if _titles_match_for_enrichment(norm_screen_title, cand_norm, dialog, cand):
            matched_q = cand

    if matched_q is None and norm_screen_title:
        for cand in questions:
            cand_norm = re.sub(r"\s+", "", str(cand.get("question") or "")).lower()
            if _titles_match_for_enrichment(norm_screen_title, cand_norm, dialog, cand):
                matched_q = cand
                break

    if matched_q is None:
        return dialog

    enriched = dict(dialog)
    full_q_text = str(matched_q.get("question") or "").strip()
    if full_q_text:
        enriched["title"] = full_q_text
    if "question_total" not in enriched and len(questions) > 0:
        enriched["question_total"] = len(questions)
    if matched_q.get("is_multi_select"):
        enriched["is_multi_select"] = True

    t_opts = matched_q.get("options") if isinstance(matched_q.get("options"), list) else []
    raw_opts = [dict(o) for o in (dialog.get("options") or []) if isinstance(o, Mapping)]
    regular_indices = [i for i, o in enumerate(raw_opts) if not o.get("is_write_in")]
    if t_opts and len(regular_indices) == len(t_opts):
        for reg_pos, opt_idx in enumerate(regular_indices):
            to = t_opts[reg_pos]
            if isinstance(to, Mapping):
                full_label = str(to.get("label") or "").strip()
                full_desc = str(to.get("description") or "").strip()
            else:
                full_label = str(to or "").strip()
                full_desc = ""
            if full_label:
                raw_opts[opt_idx]["label"] = full_label
                raw_opts[opt_idx]["recommended"] = bool(_RECOMMENDED_LABEL_RE.search(full_label))
            if full_desc and not raw_opts[opt_idx].get("description"):
                raw_opts[opt_idx]["description"] = full_desc
        enriched["options"] = raw_opts

    return enriched


def _normalize_tui_state(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Normalize `TuiStateProjector.project()` output to match Desktop `TuiState` schema."""
    raw_status = str(raw.get("status") or "idle")
    status_map = {
        "tool_running": "tool",
        "api_retry": "error",
        "interrupted": "idle",
    }
    status = status_map.get(raw_status, raw_status)
    raw_tokens = raw.get("stream_tokens")
    stream_tokens = _parse_compact_tokens(raw_tokens)

    dialog = raw.get("prompt_dialog")
    norm_dialog: Optional[dict[str, Any]] = None
    if isinstance(dialog, Mapping):
        kind = str(dialog.get("kind") or "permission")
        norm_opts: list[dict[str, Any]] = []
        raw_opts = dialog.get("options") or []
        has_any_recommended = any(
            isinstance(o, Mapping) and bool(o.get("recommended"))
            for o in raw_opts
        )
        for idx, opt in enumerate(raw_opts):
            if not isinstance(opt, Mapping):
                continue
            raw_keys = opt.get("keys")
            if isinstance(raw_keys, (list, tuple)):
                keys_list = [str(k) for k in raw_keys if str(k)]
            else:
                keys_list = [k for k in str(raw_keys or "").split() if k]
            if not keys_list:
                keys_list = ["Enter"]
            label = str(opt.get("label") or "")
            is_recommended = bool(opt.get("recommended"))
            is_write_in = bool(opt.get("is_write_in"))
            style = opt.get("style")
            if not style:
                if any(k.lower() in ("escape", "esc") for k in keys_list) or "cancel" in label.lower() or "deny" in label.lower():
                    style = "danger"
                elif is_recommended:
                    style = "primary"
                elif kind == "question":
                    style = "primary" if (not has_any_recommended and idx == 0 and not is_write_in) else "secondary"
                elif idx == 0:
                    style = "primary"
                else:
                    style = "secondary"
            norm_opt: dict[str, Any] = {
                "label": label,
                "keys": keys_list,
                "style": style,
            }
            if "index" in opt and opt.get("index") is not None:
                norm_opt["index"] = int(opt["index"])
            if "selected" in opt:
                norm_opt["selected"] = bool(opt["selected"])
            if "checked" in opt:
                norm_opt["checked"] = bool(opt["checked"])
            if is_recommended:
                norm_opt["recommended"] = True
            if is_write_in:
                norm_opt["is_write_in"] = True
            if opt.get("description"):
                norm_opt["description"] = str(opt["description"])
            norm_opts.append(norm_opt)
        norm_dialog = {
            "kind": kind,
            "title": str(dialog.get("title") or ""),
            "command_or_detail": str(dialog.get("command_or_detail") or ""),
            "options": norm_opts,
        }
        for int_key in ("question_index", "question_total", "selected_index", "write_in_index"):
            if dialog.get(int_key) is not None:
                norm_dialog[int_key] = int(dialog[int_key])
        for bool_key in (
            "is_multi_select",
            "has_write_in",
            "write_in_active",
            "can_skip",
            "can_back",
            "can_next",
            "can_review",
            "auto_handled",
            "workspace_trust",
        ):
            if bool_key in dialog:
                norm_dialog[bool_key] = bool(dialog[bool_key])
        if dialog.get("write_in_draft"):
            norm_dialog["write_in_draft"] = str(dialog["write_in_draft"])
        if dialog.get("trust_path"):
            norm_dialog["trust_path"] = str(dialog["trust_path"])

    out: dict[str, Any] = {
        "status": status,
        "raw_status": raw_status,
        "spinner_text": str(raw.get("spinner_text") or ""),
        "active_tool": str(raw.get("active_tool") or ""),
        "stream_tokens": stream_tokens,
        "has_user_draft": bool(raw.get("has_user_draft")),
        "user_draft_text": str(raw.get("user_draft_text") or ""),
        "prompt_dialog": norm_dialog,
    }
    if isinstance(raw_tokens, str) and raw_tokens.strip():
        out["stream_tokens_label"] = raw_tokens.strip()
    return out


STATE_QUEUE_DONE_LIMIT = 20
STATE_NOTICES_DONE_LIMIT = 20
STATE_RECENT_EVENTS_LIMIT = 10
STATE_EVENT_TEXT_MAX_CHARS = 500
DEFAULT_STATE_BROADCAST_THROTTLE_SEC = 2.0

_SPINNER_BRAILLE_RE = re.compile(r"[\u2800-\u28ff]+")
_SPINNER_LEAD_GLYPH_RE = re.compile(r"^[\s·✢✳✶✻✽∗✦✧✺✹✸✷*◐◑◒◓•●⏺]+")
_SPINNER_ELAPSED_RE = re.compile(
    r"(?:\b\d+\s*h\s*\d+\s*m(?:\s*\d+\s*s)?\b"
    r"|\b\d+\s*m\s*\d+\s*s\b"
    r"|\b\d+(?:\.\d+)?\s*(?:secs?|seconds?|s)\b"
    r"|\b\d{1,2}:\d{2}(?::\d{2})?\b)",
    re.I,
)


def _normalize_spinner_text_for_diff(text: str) -> str:
    """Normalize pure visual-frame jitter (braille spinner glyphs & incrementing elapsed timers)
    so `_poll_once` only broadcasts `tui.state` on genuine semantic changes."""
    s = str(text or "")
    if not s:
        return ""
    s = _SPINNER_BRAILLE_RE.sub("", s)
    s = _SPINNER_LEAD_GLYPH_RE.sub("", s)
    s = _SPINNER_ELAPSED_RE.sub("<T>", s)
    return " ".join(s.split())


def _tui_state_semantic_key(tui: Optional[Mapping[str, Any]]) -> Optional[dict[str, Any]]:
    """Build the semantic comparison key for `tui_state` deduplication in `_poll_once`."""
    if tui is None:
        return None
    return {
        "status": tui.get("status"),
        "raw_status": tui.get("raw_status"),
        "spinner_text": _normalize_spinner_text_for_diff(str(tui.get("spinner_text") or "")),
        "active_tool": str(tui.get("active_tool") or ""),
        "has_user_draft": bool(tui.get("has_user_draft")),
        "user_draft_text": str(tui.get("user_draft_text") or ""),
        "prompt_dialog": tui.get("prompt_dialog"),
    }


def _slim_queue_payload(queue_data: Mapping[str, Any], *, full: bool = False) -> dict[str, Any]:
    """Return a slimmed queue dict with recent `done` items capped and `done_total` attached."""
    done_all = list(queue_data.get("done") or [])
    done_out = done_all if full else done_all[:STATE_QUEUE_DONE_LIMIT]
    return {
        **queue_data,
        "done": done_out,
        "done_total": len(done_all),
    }


def _slim_notices_payload(notices_data: Mapping[str, Any], *, full: bool = False) -> dict[str, Any]:
    """Return a slimmed notices dict with recent `done` items capped and `done_total` attached."""
    done_all = list(notices_data.get("done") or [])
    done_out = done_all if full else done_all[:STATE_NOTICES_DONE_LIMIT]
    return {
        **notices_data,
        "done": done_out,
        "done_total": len(done_all),
    }


def _slim_recent_event(ev: Mapping[str, Any], *, full: bool = False) -> dict[str, Any]:
    """Cap oversized `text` payloads in slim `state_snapshot().recent_events`."""
    out = dict(ev)
    if full:
        return out
    txt = str(out.get("text") or "")
    if len(txt) > STATE_EVENT_TEXT_MAX_CHARS:
        out["text"] = txt[:STATE_EVENT_TEXT_MAX_CHARS] + "…"
        out["text_truncated"] = True
        out["text_length"] = len(txt)
    return out


def _normalize_turn(turn: Mapping[str, Any]) -> dict[str, Any]:
    """Normalize a `TranscriptStreamer` TurnCard to align 100% with Desktop `Turn` schema."""
    norm_blocks: list[dict[str, Any]] = []
    for idx, blk in enumerate(turn.get("blocks") or []):
        if not isinstance(blk, Mapping):
            continue
        btype = str(blk.get("type") or "markdown")
        raw_md = str(blk.get("raw_markdown") or "")
        nb: dict[str, Any] = {
            "block_index": int(blk.get("block_index", idx)),
            "type": btype,
            "section_heading": str(blk.get("section_heading") or ""),
            "raw_markdown": raw_md,
        }
        if btype == "code":
            first_line = raw_md.splitlines()[0].strip() if raw_md else ""
            m_lang = re.match(r"^[`~]{3,}\s*([A-Za-z0-9_+.#-]+)", first_line)
            if m_lang:
                nb["language"] = m_lang.group(1)
        if btype == "tool_group" or blk.get("tool_calls"):
            tcs: list[dict[str, Any]] = []
            for tc in blk.get("tool_calls") or []:
                if not isinstance(tc, Mapping):
                    continue
                raw_st = str(tc.get("status") or "DONE").upper()
                is_err = bool(tc.get("is_error")) or raw_st in ("ERROR", "FAILED")
                norm_st = "error" if is_err else ("running" if raw_st == "RUNNING" else "done")
                detail = str(tc.get("summary") or tc.get("detail") or "")
                res_prev = str(tc.get("output_preview") or tc.get("result_preview") or "")
                ntc: dict[str, Any] = {
                    "id": str(tc.get("id") or ""),
                    "name": str(tc.get("name") or "tool"),
                    "summary": detail,
                    "detail": detail,
                    "status": norm_st,
                    "is_error": is_err,
                }
                if res_prev:
                    ntc["output_preview"] = res_prev
                    ntc["result_preview"] = res_prev
                if "args" in tc:
                    ntc["args"] = tc["args"]
                if "duration_ms" in tc:
                    ntc["duration_ms"] = tc["duration_ms"]
                tcs.append(ntc)
            nb["tool_calls"] = tcs
        else:
            nb["tool_calls"] = []
        for extra in ("direction", "report_type", "report_fields", "report_path"):
            if extra in blk:
                nb[extra] = blk[extra]
        norm_blocks.append(nb)

    out: dict[str, Any] = {
        "turn_id": str(turn.get("turn_id") or ""),
        "role": str(turn.get("role") or "assistant"),
        "timestamp": str(turn.get("timestamp") or ""),
        "blocks": norm_blocks,
    }
    if turn.get("author"):
        out["author"] = str(turn["author"])
    return out


def _clean_blocks_to_turns(blocks: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Convert `extract_clean_body_blocks` output into `Turn` entries for pane-only engines (e.g. Cursor)."""
    turns: list[dict[str, Any]] = []
    now_iso = _utc_now_iso()
    for idx, blk in enumerate(blocks):
        raw_role = str(blk.get("role") or "assistant").lower()
        text = str(blk.get("text") or "").strip()
        if not text:
            continue
        if raw_role == "tool":
            tool_name = str(blk.get("tool") or "tool")
            lines = text.splitlines()
            summary = lines[0] if lines else tool_name
            output_prev = "\n".join(lines[1:]).strip()[:300]
            turns.append({
                "turn_id": f"capture-{idx}",
                "role": "assistant",
                "timestamp": now_iso,
                "blocks": [{
                    "block_index": 0,
                    "type": "tool_group",
                    "section_heading": "",
                    "raw_markdown": f"[1 tool call: {tool_name}]",
                    "tool_calls": [{
                        "id": f"capture-tc-{idx}",
                        "name": tool_name,
                        "summary": summary,
                        "detail": summary,
                        "status": "done",
                        "is_error": False,
                        **({"output_preview": output_prev, "result_preview": output_prev} if output_prev else {}),
                    }],
                }],
            })
        else:
            role = "user" if raw_role == "user" else "assistant"
            turns.append({
                "turn_id": f"capture-{idx}",
                "role": role,
                "timestamp": now_iso,
                "blocks": [{
                    "block_index": 0,
                    "type": "markdown",
                    "section_heading": "",
                    "raw_markdown": text,
                    "tool_calls": [],
                }],
            })
    return turns


# ---------- Minimal RFC 6455 WebSocket Helper ----------


class WebSocketClosed(Exception):
    pass


class WebSocketConnection:
    """Minimal RFC 6455 WebSocket framing over a raw connected TCP socket."""

    def __init__(self, sock: socket.socket, *, max_message_bytes: int = MAX_WS_MESSAGE_BYTES):
        self.sock = sock
        with contextlib.suppress(OSError):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._send_lock = threading.Lock()
        self.max_message_bytes = max(1024, int(max_message_bytes))
        self.closed = False
        self._sock_closed = False

    @staticmethod
    def accept_key(client_key: str) -> str:
        digest = hashlib.sha1((client_key.strip() + _WS_GUID).encode("ascii")).digest()
        return base64.b64encode(digest).decode("ascii")

    def _recv_exact(self, n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            try:
                chunk = self.sock.recv(n - len(buf))
            except (OSError, ValueError) as exc:
                raise WebSocketClosed(f"recv error: {exc}") from exc
            if not chunk:
                raise WebSocketClosed("EOF")
            buf.extend(chunk)
        return bytes(buf)

    def send_frame(self, payload: bytes, opcode: int = 0x1) -> None:
        if self.closed:
            return
        header = bytearray([0x80 | (opcode & 0x0F)])
        length = len(payload)
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        with self._send_lock:
            if self.closed:
                return
            try:
                self.sock.sendall(bytes(header) + payload)
            except OSError:
                self.closed = True
                raise WebSocketClosed("send failed")

    def send_text(self, text: str) -> None:
        self.send_frame(text.encode("utf-8"), opcode=0x1)

    def send_bytes(self, data: bytes) -> None:
        self.send_frame(bytes(data), opcode=0x2)

    def send_json(self, obj: Any) -> None:
        self.send_text(json.dumps(obj, ensure_ascii=False))

    def _read_single_frame(self, timeout: Optional[float]) -> Optional[tuple[bool, int, bytes]]:
        if self.closed:
            raise WebSocketClosed("already closed")
        if timeout is not None:
            try:
                readable, _, _ = select.select([self.sock], [], [], timeout)
            except (OSError, ValueError) as exc:
                raise WebSocketClosed(f"select error: {exc}") from exc
            if not readable:
                return None
        b1, b2 = self._recv_exact(2)
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F
        if length == 126:
            (length,) = struct.unpack("!H", self._recv_exact(2))
        elif length == 127:
            (length,) = struct.unpack("!Q", self._recv_exact(8))
        if length > self.max_message_bytes:
            self.close(code=1009)
            raise WebSocketClosed(f"message too large: {length} > {self.max_message_bytes}")
        mask_key = self._recv_exact(4) if masked else b""
        payload = self._recv_exact(length) if length else b""
        if masked and payload:
            n = len(payload)
            if n > 64:
                mask_rep = (mask_key * ((n + 3) // 4))[:n]
                payload = (
                    int.from_bytes(payload, "big") ^ int.from_bytes(mask_rep, "big")
                ).to_bytes(n, "big")
            else:
                payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
        return fin, opcode, payload

    def recv_frame_message(self, timeout: Optional[float] = None) -> Optional[tuple[int, bytes]]:
        """Receive one (possibly fragmented) text/binary message returning `(opcode, raw_bytes)`."""
        fragments: Optional[bytearray] = None
        msg_opcode: Optional[int] = None
        first = True
        while True:
            frame = self._read_single_frame(timeout if first else max(timeout or 5.0, 5.0))
            if frame is None:
                if fragments is None:
                    return None
                raise WebSocketClosed("fragment timeout")
            first = False
            fin, opcode, payload = frame

            if opcode == 0x8:  # close
                self.close()
                raise WebSocketClosed("client close")
            if opcode == 0x9:  # ping (may interleave fragments)
                with contextlib.suppress(WebSocketClosed):
                    self.send_frame(payload, opcode=0xA)
                if fragments is None:
                    return None
                continue
            if opcode == 0xA:  # pong
                if fragments is None:
                    return None
                continue

            if opcode in (0x1, 0x2):
                if fragments is not None:
                    self.close(code=1002)
                    raise WebSocketClosed("unexpected data frame during fragmentation")
                if fin:
                    return opcode, payload
                msg_opcode = opcode
                fragments = bytearray(payload)
                continue

            if opcode == 0x0:  # continuation
                if fragments is None or msg_opcode is None:
                    self.close(code=1002)
                    raise WebSocketClosed("unexpected continuation frame")
                if len(fragments) + len(payload) > self.max_message_bytes:
                    self.close(code=1009)
                    raise WebSocketClosed("reassembled message too large")
                fragments.extend(payload)
                if fin:
                    return msg_opcode, bytes(fragments)
                continue

            return None

    def recv_message(self, timeout: Optional[float] = None) -> Optional[str]:
        """Receive one (possibly fragmented) text/binary message decoded as UTF-8."""
        res = self.recv_frame_message(timeout=timeout)
        if res is None:
            return None
        _, payload = res
        return payload.decode("utf-8", errors="replace")

    def abort(self) -> None:
        """Non-blocking teardown safe to invoke from reader/event threads.

        Marks the connection closed and issues `shutdown(SHUT_RDWR)` without acquiring
        `_send_lock` or calling `sendall()`, immediately waking any blocked reader or
        writer thread so its `finally` block can finish closing the socket descriptor.
        """
        self.closed = True
        with contextlib.suppress(OSError):
            self.sock.shutdown(socket.SHUT_RDWR)

    def close(self, code: Optional[int] = None) -> None:
        if self._sock_closed:
            return
        with self._send_lock:
            if self._sock_closed:
                return
            was_closed = self.closed
            self.closed = True
            self._sock_closed = True
            if not was_closed:
                close_payload = struct.pack("!H", code) if code is not None else b""
                frame = bytes([0x88, len(close_payload)]) + close_payload
                with contextlib.suppress(OSError):
                    self.sock.sendall(frame)
            with contextlib.suppress(OSError):
                self.sock.shutdown(socket.SHUT_RDWR)
            with contextlib.suppress(OSError):
                self.sock.close()


class _EventSubscriber:
    """Thread-safe wrapper around an `/ws/events` WebSocket enforcing monotonic seq ordering."""

    def __init__(self, ws: WebSocketConnection, last_seq: int = 0):
        self.ws = ws
        self.last_seq = int(last_seq)
        self.lock = threading.Lock()

    def send_event(self, event: Mapping[str, Any]) -> None:
        with self.lock:
            seq = int(event.get("seq") or 0)
            if seq and seq <= self.last_seq:
                return
            self.ws.send_json(event)
            if seq:
                self.last_seq = seq


_WS_PTY_MAX_PENDING_BYTES = 2 * 1024 * 1024  # 2 MiB safety cap per `/ws/pty` client
_WS_PTY_MAX_FRAME_BYTES = 64 * 1024  # 64 KiB max raw payload per JSON output frame


class _WsPtyOutputPump:
    """Non-blocking, UTF-8-split-safe, burst-coalescing output pump for `/ws/pty` clients.

    Producers (`push()`) append raw bytes under a short lock and signal an event in O(1),
    so `tmux-cc-reader` or `pty-reader` threads never stall on slow WebSocket writes.
    The sender thread waits until `start_live()` (preserving initial `snapshot` ordering),
    wakes immediately on the first chunk (0ms added delay for interactive typing), slices
    buffered output to <= 64 KiB per JSON frame, and uses an incremental UTF-8 decoder so
    multi-byte characters split across chunks are never corrupted (resetting cleanly and
    skipping orphaned UTF-8 continuation bytes if backpressure drops oldest bytes).
    """

    def __init__(self, ws: WebSocketConnection, *, name: str = "ws-pty-pump") -> None:
        self._ws = ws
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._buf = bytearray()
        self._live = False
        self._closed = False
        self._decoder_reset_pending = False
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._thread = threading.Thread(target=self._run, name=name, daemon=True)
        self._thread.start()

    def push(self, data: bytes) -> None:
        if not data:
            return
        with self._lock:
            if self._closed:
                return
            overflowed = False
            if len(self._buf) + len(data) > _WS_PTY_MAX_PENDING_BYTES:
                overflowed = True
                keep = max(0, _WS_PTY_MAX_PENDING_BYTES - len(data))
                if keep > 0:
                    del self._buf[: len(self._buf) - keep]
                else:
                    self._buf.clear()
            tail = data[-_WS_PTY_MAX_PENDING_BYTES:] if len(data) > _WS_PTY_MAX_PENDING_BYTES else data
            self._buf.extend(tail)
            if overflowed:
                # Skip orphaned UTF-8 continuation bytes (0x80..0xBF) at the truncated head
                # and reset the incremental decoder on the consumer thread before decoding.
                skip = 0
                buf_len = len(self._buf)
                while skip < buf_len and (self._buf[skip] & 0xC0) == 0x80:
                    skip += 1
                if skip:
                    del self._buf[:skip]
                self._decoder_reset_pending = True
            should_wake = self._live
        if should_wake:
            self._wake.set()

    def clear_pending(self) -> None:
        """Discard pre-snapshot buffered bytes before capturing the initial screen snapshot."""
        with self._lock:
            self._buf.clear()
            self._decoder_reset_pending = True

    def start_live(self) -> None:
        """Enable live forwarding after the initial snapshot has been sent on `ws`."""
        with self._lock:
            if self._closed:
                return
            self._live = True
            has_data = bool(self._buf)
        if has_data:
            self._wake.set()

    def signal_close(self) -> None:
        """Non-blocking close signal safe to call from `tmux-cc-reader` / disconnect callbacks."""
        with self._lock:
            self._closed = True
            self._buf.clear()
        self._wake.set()

    def close(self) -> None:
        self.signal_close()
        if self._thread.is_alive() and threading.current_thread() is not self._thread:
            self._thread.join(timeout=1.0)

    def _run(self) -> None:
        while True:
            self._wake.wait(timeout=0.5)
            self._wake.clear()
            while True:
                with self._lock:
                    if self._closed:
                        return
                    if not self._live or not self._buf:
                        break
                    if len(self._buf) > _WS_PTY_MAX_FRAME_BYTES:
                        raw = bytes(self._buf[:_WS_PTY_MAX_FRAME_BYTES])
                        del self._buf[:_WS_PTY_MAX_FRAME_BYTES]
                    else:
                        raw = bytes(self._buf)
                        self._buf.clear()
                    reset_dec = self._decoder_reset_pending
                    if reset_dec:
                        self._decoder_reset_pending = False
                if reset_dec:
                    self._decoder.reset()
                text = self._decoder.decode(raw, final=False)
                if not text:
                    continue
                try:
                    self._ws.send_json({"type": "output", "data": text})
                except (WebSocketClosed, OSError):
                    with self._lock:
                        self._closed = True
                        self._buf.clear()
                    return


def _mute_pane_quiet(
    bridge: Any,
    pane_id: str,
    *,
    pane_sub_lock: threading.Lock,
    pane_gate_lock: threading.Lock,
    pane_subscribers: dict[str, int],
    muted_panes: Optional[set[str]] = None,
) -> None:
    """Safely mute an untracked sibling pane after re-verifying zero subscribers under `pane_gate_lock`."""
    with pane_gate_lock:
        with pane_sub_lock:
            if pane_subscribers.get(pane_id, 0) > 0:
                if muted_panes is not None:
                    muted_panes.discard(pane_id)
                return
        if not getattr(bridge, "connected", False):
            return
        with contextlib.suppress(TmuxControlError, ValueError, OSError):
            bridge.set_pane_output(pane_id, False, pause_after=0, timeout=2.0)
        if muted_panes is not None:
            with pane_sub_lock:
                if pane_subscribers.get(pane_id, 0) == 0:
                    muted_panes.add(pane_id)


# ---------- State Readers (QueueStore-backed + Legacy Phase-1 Compatibility) ----------


def _read_json_file(path: Path, default: Any) -> Any:
    if not path.is_file():
        return default
    with contextlib.suppress(OSError, ValueError):
        return json.loads(path.read_text(encoding="utf-8"))
    return default


def _load_registry_strict(reg_path: Path) -> dict[str, Any]:
    """Strictly parse `registry.json` for read-modify-write paths.

    If the file exists and is non-empty, invalid JSON or an invalid root/`workers`
    type raises `RegistryCorruptedError` so callers NEVER degrade to `{}` and
    overwrite a real registry on disk.
    """
    if not reg_path.exists():
        return {"focus": None, "workers": {}}
    try:
        raw_text = reg_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RegistryCorruptedError(f"failed to read registry.json at {reg_path}: {exc}") from exc
    if not raw_text.strip():
        return {"focus": None, "workers": {}}
    try:
        parsed = json.loads(raw_text)
    except ValueError as exc:
        raise RegistryCorruptedError(f"corrupted registry.json at {reg_path}: {exc}") from exc
    if not isinstance(parsed, dict):
        raise RegistryCorruptedError(
            f"corrupted registry.json at {reg_path}: expected JSON object, got {type(parsed).__name__}"
        )
    workers = parsed.get("workers")
    if workers is not None and not isinstance(workers, dict):
        raise RegistryCorruptedError(
            f"corrupted registry.json at {reg_path}: 'workers' must be a JSON object"
        )
    parsed.setdefault("focus", None)
    parsed.setdefault("workers", {})
    return parsed


@contextlib.contextmanager
def _locked_registry(state_dir: Path, *, write: bool = True):
    """Exclusive cross-process (`<state_dir>/registry.lock` via `fcntl.flock(LOCK_EX)`)
    and in-process (`_STATE_FILE_LOCK`) lock for `registry.json` read-modify-write.

    Aligns lock path and semantics with `bin/curia:registry()`.
    """
    sdir = Path(state_dir)
    sdir.mkdir(parents=True, exist_ok=True)
    lock_path = sdir / "registry.lock"
    reg_path = sdir / "registry.json"
    with _STATE_FILE_LOCK:
        with open(lock_path, "a+", encoding="utf-8") as lock_fh:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
            try:
                reg = _load_registry_strict(reg_path)
                yield reg
                if write:
                    tmp = _unique_tmp_path(reg_path)
                    tmp.write_text(json.dumps(reg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
                    tmp.replace(reg_path)
            finally:
                with contextlib.suppress(OSError):
                    fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def _extract_subline_details(
    path: Path,
    *,
    raw_text: Optional[str] = None,
) -> dict[int, tuple[list[str], list[dict[str, Any]]]]:
    """Extract optional indented detail/option lines under open `#<num>` items in `queue.md`."""
    if raw_text is None:
        if not path.is_file():
            return {}
        raw_text = path.read_text(encoding="utf-8", errors="replace")
    out: dict[int, tuple[list[str], list[dict[str, Any]]]] = {}
    cur_num: Optional[int] = None
    in_closed = False
    for line in raw_text.splitlines():
        if line.startswith("## "):
            cur_num = None
            sec_low = line[3:].strip().lower()
            in_closed = ("done" in sec_low) or ("已处理" in line) or ("已决定" in line)
            continue
        if in_closed:
            continue
        m = re.match(r"^\s*[-*]\s+(?:\[[ xX]\]\s+)?#(\d+)(?:@\S+)?\s+", line)
        if m:
            cur_num = int(m.group(1))
            out.setdefault(cur_num, ([], []))
            continue
        if cur_num is not None and (line.startswith("  ") or line.startswith("\t")):
            stripped = line.strip()
            if not stripped:
                continue
            details, options = out[cur_num]
            details.append(stripped)
            opt_m = re.match(r"^(?:[-*]\s+)?([A-D1-4])[\.\)、:：]\s*(.+)$", stripped)
            if opt_m:
                label = opt_m.group(1)
                desc = opt_m.group(2).strip()
                rec = ("推荐" in desc) or ("recommended" in desc.lower())
                options.append({
                    "label": label,
                    "description": desc,
                    "recommended": rec,
                })
        elif line.strip():
            cur_num = None
    return out


def _parse_legacy_checkbox_queue_md(
    home: Path,
    *,
    raw_text: Optional[str] = None,
) -> list[dict[str, Any]]:
    """Fallback reader for legacy Phase-1 `## 待决定` `- [ ] #num` checkbox sections."""
    if raw_text is None:
        path = home / "queue.md"
        if not path.is_file():
            return []
        text = path.read_text(encoding="utf-8", errors="replace")
    else:
        text = raw_text
    if "- [ ]" not in text:
        return []
    items: list[dict[str, Any]] = []
    section = ""
    current: Optional[dict[str, Any]] = None
    for line in text.splitlines():
        if line.startswith("## "):
            section = line[3:].strip()
            current = None
            continue
        m = re.match(r"^- \[([ xX])\]\s+#(\d+)(?:@[\d-]+)?\s+(.*)$", line)
        if m:
            checked = m.group(1).lower() == "x"
            num = int(m.group(2))
            body = m.group(3).strip()
            worker = ""
            wm = re.search(r"\[([a-zA-Z0-9._-]+)\]", body)
            if wm:
                worker = wm.group(1)
            sec_lower = section.lower()
            is_closed = checked or ("done" in sec_lower) or ("已决定" in section) or ("已处理" in section)
            item = {
                "id": f"q-{num}",
                "number": num,
                "source": "queue.md",
                "section": section,
                "status": "answered" if is_closed else "pending",
                "question": body,
                "details": [],
                "options": [],
                "worker": worker,
            }
            if not is_closed:
                items.append(item)
                current = item
            else:
                current = None
        elif current is not None and (line.startswith("  ") or line.startswith("\t")):
            stripped = line.strip()
            if stripped:
                current["details"].append(stripped)
                opt_m = re.match(r"^(?:[-*]\s+)?([A-D1-4])[\.\)、:：]\s*(.+)$", stripped)
                if opt_m:
                    label = opt_m.group(1)
                    desc = opt_m.group(2).strip()
                    rec = ("推荐" in desc) or ("recommended" in desc.lower())
                    current["options"].append({
                        "label": label,
                        "description": desc,
                        "recommended": rec,
                    })
    return items


def _parse_queue_md(
    home: Path,
    store: Optional[QueueStore] = None,
    *,
    queue_data: Optional[Mapping[str, Any]] = None,
) -> list[dict[str, Any]]:
    """Parse open decision items from `<home>/queue.md` via `QueueStore` (+ legacy compat)."""
    if queue_data is not None:
        loaded = queue_data
    else:
        qs = store or QueueStore(home)
        loaded = qs.load_queue()
    qpath = home / "queue.md"
    raw_text: Optional[str] = None
    if qpath.is_file():
        raw_text = qpath.read_text(encoding="utf-8", errors="replace")
    has_open = bool(loaded.get("doing") or loaded.get("todo"))
    sublines = _extract_subline_details(qpath, raw_text=raw_text) if (has_open and raw_text is not None) else {}

    section_labels = {
        "doing": "待答",
        "todo": "待问",
        "later": "搁置",
        "ideas": "记录",
        "done": "已处理",
    }
    items: list[dict[str, Any]] = []
    seen_nums: set[int] = set()

    # Present active decision sections (`doing` first, then `todo`)
    for sec_key in ("doing", "todo"):
        for entry in loaded.get(sec_key) or []:
            num = entry.get("num")
            if num is None:
                continue
            num_i = int(num)
            if num_i in seen_nums:
                continue
            seen_nums.add(num_i)
            details, options = sublines.get(num_i, ([], []))
            items.append({
                "id": f"q-{num_i}",
                "number": num_i,
                "source": "queue.md",
                "section": section_labels.get(sec_key, sec_key),
                "section_key": sec_key,
                "status": "pending",
                "question": str(entry.get("text") or ""),
                "details": list(details),
                "options": list(options),
                "worker": str(entry.get("worker") or ""),
                "priority": entry.get("priority"),
                "asked_at": entry.get("asked_at"),
            })

    # Merge any legacy Phase-1 `## 待决定` `- [ ] #num` items not in canonical sections
    if raw_text is not None and "- [ ]" in raw_text:
        for leg in _parse_legacy_checkbox_queue_md(home, raw_text=raw_text):
            num_i = int(leg["number"])
            if num_i not in seen_nums:
                seen_nums.add(num_i)
                items.append(leg)

    return items


def _has_legacy_checkbox_line(path: Path, number: int) -> bool:
    if not path.is_file():
        return False
    pat = re.compile(rf"^- \[ \] #{number}\b")
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if pat.match(line):
            return True
    return False


def _mark_queue_item_answered(home: Path, number: int, answer: str) -> bool:
    """Mark legacy `- [ ] #<number>` answered in `<home>/queue.md` (locked, atomic)."""
    path = home / "queue.md"
    with _STATE_FILE_LOCK:
        if not path.is_file():
            return False
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        pat = re.compile(rf"^(- )\[ \]( #{number}\b.*)$")
        changed = False
        new_lines: list[str] = []
        for line in lines:
            m = pat.match(line)
            if m and not changed:
                new_lines.append(f"{m.group(1)}[x]{m.group(2)} — 用户决策：{answer}")
                changed = True
            else:
                new_lines.append(line)
        if changed:
            tmp = _unique_tmp_path(path)
            tmp.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
            tmp.replace(path)
        return changed


def _parse_notices_md(
    home: Path,
    store: Optional[QueueStore] = None,
    *,
    notices_data: Optional[Mapping[str, Any]] = None,
) -> list[dict[str, Any]]:
    """Parse open to-do items from `<home>/notices.md` via `QueueStore`."""
    if notices_data is not None:
        loaded = notices_data
    else:
        qs = store or QueueStore(home)
        loaded = qs.load_notices()
    items: list[dict[str, Any]] = []
    for entry in loaded.get("open") or []:
        num = entry.get("num")
        raw_line = str(entry.get("raw_line") or "")
        # Skip legacy checked items `- [x] #num` that may still sit under `## 待办`
        if re.match(r"^\s*[-*]\s+\[[xX]\]\s+#\d+", raw_line):
            continue
        text = str(entry.get("text") or "")
        url_m = _URL_RE.search(text)
        worker = str(entry.get("worker") or "")
        num_i = int(num) if num is not None else 0
        item: dict[str, Any] = {
            "id": str(num_i) if num is not None else f"t-{len(items) + 1}",
            "number": num_i,
            "text": text,
            "section": "待办",
            "status": "open",
        }
        if worker:
            item["from_worker"] = worker
            item["worker"] = worker
        if url_m:
            item["url"] = url_m.group(0)
        items.append(item)
    return items


def _mark_notice_done(home: Path, number: int) -> bool:
    """Mark legacy `- [ ] #<number>` done in `<home>/notices.md` (locked, atomic)."""
    path = home / "notices.md"
    with _STATE_FILE_LOCK:
        if not path.is_file():
            return False
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        pat = re.compile(rf"^(- )\[ \]( #{number}\b.*)$")
        changed = False
        new_lines: list[str] = []
        for line in lines:
            m = pat.match(line)
            if m and not changed:
                new_lines.append(f"{m.group(1)}[x]{m.group(2)}")
                changed = True
            else:
                new_lines.append(line)
        if changed:
            tmp = _unique_tmp_path(path)
            tmp.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
            tmp.replace(path)
        return changed


def _format_every_period(every: Any) -> Optional[str]:
    if every is None or isinstance(every, bool):
        return None
    if isinstance(every, (int, float)):
        secs = int(every)
        if secs <= 0:
            return None
        for unit, n in (("d", 86400), ("h", 3600), ("m", 60)):
            if secs % n == 0:
                return f"{secs // n}{unit}"
        return f"{secs}s"
    s = str(every).strip()
    return s or None


def _reminder_sort_key(item: Mapping[str, Any], idx: int) -> tuple[int, float, int, int]:
    raw_when = str(item.get("due") or item.get("when") or "").strip()
    ts: Optional[float] = None
    if raw_when:
        with contextlib.suppress(ValueError):
            dt_val = datetime.fromisoformat(raw_when.replace("Z", "+00:00"))
            if dt_val.tzinfo is None:
                dt_val = dt_val.astimezone()
            ts = dt_val.timestamp()
    rid = str(item.get("id") or "")
    m = re.fullmatch(r"r(\d+)", rid)
    num = int(m.group(1)) if m else 0
    if ts is not None:
        return (0, ts, num, idx)
    return (1, 0.0, num, idx)


def _read_reminders(home: Path) -> list[dict[str, Any]]:
    raw = _read_json_file(home / "reminders.json", [])
    if isinstance(raw, dict):
        if isinstance(raw.get("items"), list):
            items = raw["items"]
        elif isinstance(raw.get("reminders"), list):
            items = raw["reminders"]
        else:
            items = [v for v in raw.values() if isinstance(v, dict)]
    elif isinstance(raw, list):
        items = raw
    else:
        items = []
    indexed_out: list[tuple[int, dict[str, Any]]] = []
    for idx, r in enumerate(items):
        if not isinstance(r, dict):
            continue
        status = r.get("status")
        if status is not None:
            if str(status).strip().lower() != "pending":
                continue
        elif r.get("done") or r.get("cancelled"):
            continue
        item = dict(r)
        item["id"] = str(item.get("id") or "")
        when = str(item.get("due") or item.get("when") or item.get("at") or item.get("fire_at") or "")
        item["when"] = when
        if "due" not in item and when:
            item["due"] = when
        item["target"] = str(item.get("target") or item.get("worker") or "secretary")
        item["text"] = str(item.get("text") or "")
        every_str = _format_every_period(item.get("every"))
        if every_str:
            item["every"] = every_str
        else:
            item.pop("every", None)
        cron_raw = item.get("cron")
        if isinstance(cron_raw, str) and cron_raw.strip():
            item["cron"] = cron_raw.strip()
        else:
            item.pop("cron", None)
        indexed_out.append((idx, item))
    indexed_out.sort(key=lambda pair: _reminder_sort_key(pair[1], pair[0]))
    return [item for _, item in indexed_out]


def _cancel_reminder(home: Path, rem_id: str) -> bool:
    path = home / "reminders.json"
    with _STATE_FILE_LOCK:
        if not path.is_file():
            return False
        raw = _read_json_file(path, None)
        if raw is None:
            return False
        changed = False
        if isinstance(raw, list):
            for r in raw:
                if isinstance(r, dict) and str(r.get("id", "")) == str(rem_id):
                    r["cancelled"] = True
                    changed = True
        elif isinstance(raw, dict):
            if isinstance(raw.get("reminders"), list):
                for r in raw["reminders"]:
                    if isinstance(r, dict) and str(r.get("id", "")) == str(rem_id):
                        r["cancelled"] = True
                        changed = True
            elif str(rem_id) in raw and isinstance(raw[str(rem_id)], dict):
                raw[str(rem_id)]["cancelled"] = True
                changed = True
        if changed:
            tmp = _unique_tmp_path(path)
            tmp.write_text(json.dumps(raw, indent=2, ensure_ascii=False), encoding="utf-8")
            tmp.replace(path)
        return changed


def _finite_number(val: Any) -> Optional[float]:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if (f == f and f != float("inf") and f != float("-inf")) else None


def _read_cost_and_quota(
    home: Path,
    *,
    today_usage: Optional[Mapping[str, Any]] = None,
) -> dict[str, Any]:
    """Read today's spend, daily tokens & cache hit rate, optional budget, and cached `agy-quota.json`."""
    file_today_usd: Optional[float] = None
    daily_budget_usd: Optional[float] = None
    file_tokens_today: Optional[int] = None
    file_cache_hit_rate: Optional[float] = None
    file_breakdown: Optional[dict[str, int]] = None

    budget = _read_json_file(home / "budget.json", None)
    if isinstance(budget, dict):
        for k in ("usd", "daily_budget_usd", "cap_usd", "limit_usd"):
            fv = _finite_number(budget.get(k))
            if fv is not None:
                daily_budget_usd = fv
                break
        spent_fv = _finite_number(budget.get("spent_usd"))
        if spent_fv is not None:
            file_today_usd = spent_fv

    for fname in ("cost.json", "spend.json", "usage-today.json"):
        data = _read_json_file(home / fname, None)
        if isinstance(data, dict):
            for k in ("today_usd", "total_usd", "usd"):
                fv = _finite_number(data.get(k))
                if fv is not None:
                    file_today_usd = fv
                    break
            if daily_budget_usd is None:
                bfv = _finite_number(data.get("daily_budget_usd"))
                if bfv is not None:
                    daily_budget_usd = bfv
            tfv = _finite_number(data.get("tokens_today"))
            if tfv is not None and tfv > 0:
                file_tokens_today = int(tfv)
            cfv = _finite_number(data.get("cache_hit_rate"))
            if cfv is not None:
                file_cache_hit_rate = round(max(0.0, min(100.0, cfv)), 1)
            if isinstance(data.get("token_breakdown_today"), dict):
                file_breakdown = {
                    k: int(fv)
                    for k, v in data["token_breakdown_today"].items()
                    if (fv := _finite_number(v)) is not None
                }
            break

    computed_usd = _finite_number(today_usage.get("computed_usd")) if isinstance(today_usage, Mapping) else None
    if file_today_usd is not None:
        today_usd = file_today_usd
    elif computed_usd is not None:
        today_usd = computed_usd
    else:
        today_usd = 0.0

    usage_tok = _finite_number(today_usage.get("tokens_today")) if isinstance(today_usage, Mapping) else None
    tokens_today: Optional[int] = int(usage_tok) if usage_tok is not None else file_tokens_today
    usage_hit = _finite_number(today_usage.get("cache_hit_rate")) if isinstance(today_usage, Mapping) else None
    cache_hit_rate: Optional[float] = usage_hit if usage_hit is not None else file_cache_hit_rate
    token_breakdown_today: Optional[dict[str, int]] = (
        dict(today_usage["token_breakdown_today"])
        if isinstance(today_usage, Mapping) and isinstance(today_usage.get("token_breakdown_today"), Mapping)
        else file_breakdown
    )

    summary: dict[str, Any] = {
        "today_usd": round(today_usd, 4),
        "tokens_today": tokens_today,
        "cache_hit_rate": cache_hit_rate,
        "token_breakdown_today": token_breakdown_today,
    }
    if daily_budget_usd is not None:
        summary["daily_budget_usd"] = round(daily_budget_usd, 4)

    quota = _read_json_file(home / "agy-quota.json", None)
    if isinstance(quota, dict) and isinstance(quota.get("buckets"), list):
        buckets = [b for b in quota["buckets"] if isinstance(b, dict)]
        for b in buckets:
            win = str(b.get("window") or "").strip().lower()
            rem = b.get("remaining")
            if not isinstance(rem, (int, float)):
                continue
            used_pct = round(max(0.0, min(100.0, (1.0 - float(rem)) * 100.0)), 1)
            reset_time = str(b.get("reset_time") or "")
            if win == "5h" and "agy_5h_used_pct" not in summary:
                summary["agy_5h_used_pct"] = used_pct
                if reset_time:
                    summary["agy_5h_reset_at"] = reset_time
            elif win in ("7d", "weekly") and "agy_7d_used_pct" not in summary:
                summary["agy_7d_used_pct"] = used_pct
                if reset_time:
                    summary["agy_7d_reset_at"] = reset_time
        if buckets:
            summary["agy_quota_fetched_at"] = quota.get("fetched_at")

    return summary


_AGY_STATUSBAR_MODEL_RE = re.compile(
    r"^\s*(?:(?:auto|plan|normal)\s*·\s*)?([^│\n]+?)\s*│\s*ctx\s+\d+%",
    re.I,
)
_AGY_MODEL_CHANGE_TAIL_RE = re.compile(
    r"changed setting `Model Selection` from .*? to ([^.\n<]+)\.",
    re.I,
)
_AGY_JSON_MODEL_TAIL_RE = re.compile(r'"model"\s*:\s*"([^"]+)"')


def extract_agy_statusbar_model(screen: str) -> str:
    """Extract live human-readable model display name from an `agy` TUI status bar
    (e.g. `Gemini Carbon (High) │ ctx 84% │ ...` -> `'Gemini Carbon (High)'`)."""
    if not screen:
        return ""
    clean = strip_ansi(screen)
    for line in reversed(clean.splitlines()[-14:]):
        m = _AGY_STATUSBAR_MODEL_RE.match(line)
        if not m:
            continue
        cand = m.group(1).strip()
        if (
            cand
            and len(cand) <= 64
            and not cand.startswith(("5h ", "7d ", "─", ">"))
        ):
            return cand
    return ""


def _extract_agy_transcript_tail_model(transcript_path: Path, max_tail_bytes: int = 65536) -> str:
    """Fast O(1) tail scan of an `agy` `transcript.jsonl` to resolve the latest active model."""
    if not transcript_path.is_file():
        return ""
    try:
        with open(transcript_path, "rb") as fh:
            size = fh.seek(0, os.SEEK_END)
            fh.seek(max(0, size - max_tail_bytes))
            tail = fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""

    latest_raw = ""
    latest_disp = ""
    for line in tail.splitlines():
        s = line.strip()
        if not s.startswith("{"):
            continue
        mm = _AGY_MODEL_CHANGE_TAIL_RE.search(s)
        if mm:
            latest_disp = mm.group(1).strip()
        jm = _AGY_JSON_MODEL_TAIL_RE.search(s)
        if jm and '"PLANNER_RESPONSE"' in s:
            latest_raw = jm.group(1).strip()
            formatted = format_agy_model_display(latest_raw)
            if formatted != latest_raw:
                latest_disp = formatted

    return format_agy_model_display(latest_raw, latest_disp)


def _is_valid_agy_model_name(model_name: str) -> bool:
    """Return False for leftover Claude/Ark/DeepSeek `secretary_model` entries in `config.json`."""
    s = str(model_name or "").strip().lower()
    if not s:
        return False
    # Agy's own 3P Claude models include an explicit tier suffix (e.g. `claude-sonnet-5-5-high`
    # or `Claude Opus 5.5 (High)`), unlike plain Claude Code model IDs.
    if re.match(r"^claude-(?:opus|sonnet|haiku)-\d+-\d+-(?:xhigh|high|medium|low)$", s):
        return True
    if re.match(r"^claude\s+(?:opus|sonnet|haiku)\s+\d+(?:\.\d+)?\s*\((?:xhigh|high|medium|low)\)$", s):
        return True
    non_agy_prefixes = ("deepseek", "claude", "doubao", "ark", "ep-", "qwen", "glm", "kimi", "gpt-", "o1", "o3", "o4")
    if s.startswith(non_agy_prefixes):
        return False
    return True


def _read_worker_steps(home: Path, name: str, *, allow_report_log: bool = True) -> dict[str, Any]:
    """Read live step/plan telemetry and recent report entries for a worker."""
    safe_name = _validate_worker_name(name)
    workers_root = (home / "workers").resolve()
    wdir = (workers_root / safe_name).resolve()
    if workers_root not in wdir.parents:
        raise PermissionError(f"worker path escapes workers root: {name!r}")
    steps: list[dict[str, Any]] = []
    reports: list[dict[str, Any]] = []

    steps_file = wdir / "steps.json"
    raw_steps = _read_json_file(steps_file, None)
    if isinstance(raw_steps, list):
        steps = [s for s in raw_steps if isinstance(s, dict)]
    elif isinstance(raw_steps, dict) and isinstance(raw_steps.get("steps"), list):
        steps = [s for s in raw_steps["steps"] if isinstance(s, dict)]

    # Check both legacy `workers/<name>/reports.log` and canonical `reports/<name>.log`
    rep_candidates = [wdir / "reports.log", home / "reports" / f"{safe_name}.log"] if allow_report_log else []
    for rep_file in rep_candidates:
        if not rep_file.is_file():
            continue
        text = rep_file.read_text(encoding="utf-8", errors="replace")
        chunks = re.split(r"\n(?=---\s|===\s|\[\d{4}-\d{2}-\d{2}|TYPE:)", text)
        for chunk in chunks[-10:]:
            c = chunk.strip()
            if not c:
                continue
            first_line = c.splitlines()[0].strip()
            # Never treat secretary reminder / shelve audit headers (`=== <ts> reminder|shelved`) as worker step reports
            if re.match(r"^===\s+\S+\s+(?:reminder|shelved)\b", first_line, re.I):
                continue
            tm = re.search(r"TYPE:\s*(\w+)", c)
            dm = re.search(r"DID:\s*(.+)", c)
            nm = re.search(r"NEXT:\s*(.+)", c)
            if not tm and not dm and safe_name == "secretary":
                continue
            reports.append({
                "type": tm.group(1) if tm else "LOG",
                "did": dm.group(1).strip() if dm else first_line[:160],
                "next": nm.group(1).strip() if nm else "",
                "raw": c[:1200],
            })
        if reports:
            break

    # If no explicit steps.json, synthesize timeline from reports or task.md checklist
    if not steps and reports:
        for idx, rep in enumerate(reports):
            st = "done" if rep["type"] in ("DONE", "PROGRESS") else ("failed" if rep["type"] == "FAILED" else "in_progress")
            steps.append({"title": rep["did"][:100], "status": st, "kind": rep["type"], "index": idx + 1})
        if reports[-1].get("next") and reports[-1]["type"] in ("PROGRESS", "WAITING"):
            steps.append({"title": reports[-1]["next"][:100], "status": "in_progress", "kind": "NEXT", "index": len(steps) + 1})
    if not steps and allow_report_log:
        task_file = wdir / "task.md"
        with contextlib.suppress(OSError):
            if not task_file.is_symlink():
                resolved_task = task_file.resolve()
                if wdir in resolved_task.parents and resolved_task.is_file():
                    with open(resolved_task, "r", encoding="utf-8", errors="replace") as fh:
                        task_text = fh.read(65536)
                    for line in task_text.splitlines():
                        m = re.match(r"^\s*(?:[-*•]\s*\[([ xX])\]\s*|(?:\d+[\.)]|[-*•])\s+)(.+)$", line)
                        if m:
                            chk, title = m.group(1), m.group(2).strip()
                            if title:
                                steps.append({
                                    "index": len(steps) + 1,
                                    "title": title[:120],
                                    "status": "done" if chk in ("x", "X") else "pending",
                                    "kind": "task.md",
                                })
                                if len(steps) >= 12:
                                    break

    return {
        "worker": name,
        "steps": steps,
        "reports": reports,
    }


def _extract_markdown_title(path: Path) -> str:
    with contextlib.suppress(OSError):
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            for _ in range(20):
                line = fh.readline()
                if not line:
                    break
                m = re.match(r"^\s*#\s+(.+?)\s*$", line)
                if m:
                    return m.group(1).strip()
    return path.name


def _validate_sim_socket_name(socket_name: Optional[str]) -> Optional[str]:
    if socket_name is None:
        return None
    s = str(socket_name).strip()
    if not s:
        return None
    if not SIM_SOCKET_NAME_RE.fullmatch(s) or ".." in s:
        raise ValueError(f"invalid tmux socket name: {socket_name!r}")
    return s


def _validate_tmux_session_name(session_name: str) -> str:
    s = str(session_name or "").strip() or "curia"
    if s.startswith("-") or any(c in s for c in ("\n", "\r", "\x00", ":")):
        raise ValueError(f"invalid tmux session name: {session_name!r}")
    return s


def _tmux_bridge_socket(bridge: Any) -> Optional[str]:
    """Return the `-L <socket>` name used by `bridge`, if any."""
    if bridge is None:
        return None
    cmd = getattr(bridge, "command", None)
    if isinstance(cmd, (list, tuple)):
        for i, tok in enumerate(cmd):
            if tok == "-L" and i + 1 < len(cmd):
                return _validate_sim_socket_name(str(cmd[i + 1]))
    return _validate_sim_socket_name(getattr(bridge, "socket_name", None))


def _tmux_cli_cmd(socket_name: Optional[str], *args: str) -> list[str]:
    sock = _validate_sim_socket_name(socket_name)
    if sock:
        return ["tmux", "-L", sock, *args]
    return ["tmux", *args]


def _tmux_cli_run(
    socket_name: Optional[str],
    *args: str,
    timeout: float = 5.0,
    input_text: Optional[str] = None,
) -> subprocess.CompletedProcess[str]:
    sock = _validate_sim_socket_name(socket_name)
    env = sanitize_sim_env() if sock else None
    return subprocess.run(
        _tmux_cli_cmd(sock, *args),
        input=input_text,
        capture_output=True,
        text=True,
        env=env,
        timeout=timeout,
        check=False,
    )


def _kill_tmux_window_verified(
    *,
    socket_name: Optional[str],
    tmux_session: Optional[str],
    window_id: str,
) -> bool:
    """Kill a tmux window only after verifying it belongs to `(socket_name, tmux_session)`."""
    win = str(window_id or "").strip()
    if not win or not shutil.which("tmux"):
        return False
    sock = _validate_sim_socket_name(socket_name)
    sess = str(tmux_session or "").strip()
    target = f"={sess}:{win}" if (sess and ":" not in win and not win.startswith("%")) else win
    probe = _tmux_cli_run(
        sock,
        "display-message",
        "-p",
        "-t",
        target,
        "#{session_name}\t#{window_id}\t#{window_name}",
        timeout=5.0,
    )
    if probe.returncode != 0 or not probe.stdout.strip():
        return False
    parts = probe.stdout.strip().split("\t")
    if len(parts) < 2:
        return False
    if sess and parts[0] != sess:
        return False
    if win.startswith("@") and parts[1] != win:
        return False
    res = _tmux_cli_run(sock, "kill-window", "-t", target, timeout=5.0)
    return res.returncode == 0


def _expected_sim_transcript_path(
    engine: str,
    session_id: str,
    work_dir: Path,
    *,
    claude_dir: Path,
    agy_dir: Path,
) -> str:
    if engine == "claude":
        return str(claude_dir / "projects" / _sim_slugify_path(work_dir) / f"{session_id}.jsonl")
    if engine == "agy":
        return str(agy_dir / "brain" / session_id / ".system_generated" / "logs" / "transcript.jsonl")
    return ""


def launch_simulated_worker(
    home: Path,
    *,
    engine: str,
    scenario: str,
    name: Optional[str] = None,
    task: Optional[str] = None,
    tmux_session: Optional[str] = None,
    tmux_socket: Optional[str] = None,
    tmux_bridge: Optional[TmuxControlBridge] = None,
    pty_host: Optional[PtyDaemonHost] = None,
    step_delay: float = 0.05,
    retry_delay: float = 0.6,
) -> dict[str, Any]:
    """Validate and launch a zero-subscription simulated worker in tmux (or PTY fallback),
    registering it atomically in `<home>/registry.json` with `"simulated": True`.

    Shared by `POST /api/sim/run` and `curia sim`.
    """
    state_dir = Path(home)
    state_dir.mkdir(parents=True, exist_ok=True)

    eng = str(engine or "").strip().lower()
    if eng not in SIM_VALID_ENGINES:
        raise ValueError(
            f"unsupported sim engine: {engine!r} (expected one of {', '.join(SIM_VALID_ENGINES)})"
        )
    scen = str(scenario or "").strip()
    if scen not in SIM_VALID_SCENARIOS:
        raise ValueError(
            f"unsupported sim scenario: {scenario!r} (expected one of {', '.join(SIM_VALID_SCENARIOS)})"
        )

    cfg = _read_json_file(state_dir / "config.json", {})
    if not isinstance(cfg, dict):
        cfg = {}
    resolved_tmux_session = _validate_tmux_session_name(
        tmux_session if tmux_session is not None else str(cfg.get("tmux_session") or "curia")
    )
    resolved_socket = _validate_sim_socket_name(
        tmux_socket if tmux_socket is not None else cfg.get("tmux_socket")
    )

    with _SIM_LAUNCH_LOCK:
        with _locked_registry(state_dir, write=False) as reg:
            workers = reg["workers"]

            raw_name = "" if name is None else str(name).strip()
            if raw_name:
                worker_name = _validate_worker_name(raw_name)
                if len(worker_name) > 64:
                    raise ValueError(f"worker name too long (max 64 chars): {worker_name!r}")
                if worker_name.lower() == "secretary":
                    raise ValueError("cannot use reserved session name 'secretary'")
            else:
                worker_name = f"sim-{eng}-{secrets.token_hex(3)}"
                while worker_name in workers or (pty_host is not None and pty_host.get_session(worker_name) is not None):
                    worker_name = f"sim-{eng}-{secrets.token_hex(3)}"

            # Never overwrite an existing active session in registry.json or live PTY host
            existing_meta = workers.get(worker_name)
            if isinstance(existing_meta, dict):
                ex_status = str(existing_meta.get("status") or existing_meta.get("state") or "").strip().lower()
                if ex_status not in _INACTIVE_WORKER_STATUSES:
                    raise SessionConflictError(f"active session already exists: {worker_name!r}")
            if pty_host is not None:
                ex_pty = pty_host.get_session(worker_name)
                if ex_pty is not None and ex_pty.is_alive():
                    raise SessionConflictError(f"active PTY session already exists: {worker_name!r}")

        sim_root = state_dir / "sim" / worker_name
        work_dir = sim_root / "workspace"
        claude_dir = sim_root / "claude"
        agy_dir = sim_root / "agy"
        codex_dir = sim_root / "codex"
        for d in (work_dir, claude_dir, agy_dir, codex_dir):
            d.mkdir(parents=True, exist_ok=True)

        sid = f"sim-{worker_name}-{secrets.token_hex(4)}"
        repo_root = Path(__file__).resolve().parent.parent
        sim_args: list[str] = [
            "--engine", eng,
            "--scenario", scen,
            "--session-id", sid,
            "--work-dir", str(work_dir),
            "--state-dir", str(state_dir),
            "--claude-dir", str(claude_dir),
            "--agy-dir", str(agy_dir),
            "--codex-dir", str(codex_dir),
            "--worker-name", worker_name,
            "--step-delay", str(float(step_delay)),
            "--retry-delay", str(float(retry_delay)),
        ]
        clean_task = str(task or "").strip()
        if clean_task:
            sim_args += ["--task", clean_task]

        cmd_argv: list[str] = [
            "env",
            "-u", "TMUX",
            "-u", "TMUX_PANE",
            "-u", "ANTIGRAVITY_CONVERSATION_ID",
            "-u", "CURIA_HOME",
            f"PYTHONPATH={repo_root}",
            "TERM=xterm-256color",
            sys.executable,
            "-m", "core.sim_agents",
            *sim_args,
        ]
        shell_cmd = " ".join(shlex.quote(a) for a in cmd_argv)

        window_id = ""
        pane_id = ""
        launched_via = ""

        # 1. Prefer an already connected TmuxControlBridge when it targets the same tmux socket
        if (
            tmux_bridge is not None
            and tmux_bridge.connected
            and resolved_socket == _tmux_bridge_socket(tmux_bridge)
        ):
            with contextlib.suppress(TmuxControlError, ValueError):
                raw_out = tmux_bridge.send_command(
                    f'new-window -d -t {tmux_quote(f"={resolved_tmux_session}:")} '
                    f'-n {tmux_quote(worker_name)} '
                    '-P -F "#{window_id} #{pane_id}" '
                    f'{tmux_quote(shell_cmd)}',
                    timeout=5.0,
                )
                parts = raw_out.strip().split()
                if len(parts) >= 2 and parts[0].startswith("@") and parts[1].startswith("%"):
                    window_id, pane_id = parts[0], parts[1]
                    launched_via = "tmux_cc"

        # 2. Launch directly via tmux CLI (creating the managed session if missing)
        if not launched_via and shutil.which("tmux"):
            tmux_base: list[str] = ["tmux"]
            if resolved_socket:
                tmux_base += ["-L", resolved_socket]
            clean_env = sanitize_sim_env()
            has_sess = subprocess.run(
                [*tmux_base, "has-session", "-t", f"={resolved_tmux_session}"],
                capture_output=True,
                text=True,
                env=clean_env,
                timeout=5.0,
                check=False,
            )
            if has_sess.returncode == 0:
                res = subprocess.run(
                    [
                        *tmux_base, "new-window", "-d",
                        "-t", f"={resolved_tmux_session}:",
                        "-n", worker_name,
                        "-P", "-F", "#{window_id} #{pane_id}",
                        shell_cmd,
                    ],
                    capture_output=True,
                    text=True,
                    env=clean_env,
                    timeout=10.0,
                    check=False,
                )
            else:
                res = subprocess.run(
                    [
                        *tmux_base, "new-session", "-d",
                        "-s", resolved_tmux_session,
                        "-n", worker_name,
                        "-x", "120",
                        "-y", "40",
                        "-P", "-F", "#{window_id} #{pane_id}",
                        shell_cmd,
                    ],
                    capture_output=True,
                    text=True,
                    env=clean_env,
                    timeout=10.0,
                    check=False,
                )
            if res.returncode != 0:
                err_msg = (res.stderr or res.stdout or "tmux launch failed").strip()
                raise RuntimeError(f"failed to launch simulated worker in tmux: {err_msg}")
            parts = res.stdout.strip().split()
            if len(parts) >= 2:
                window_id, pane_id = parts[0], parts[1]
            launched_via = "tmux_cli"

        # 3. Fallback when tmux binary is unavailable: launch inside PtyDaemonHost
        if not launched_via:
            if pty_host is None:
                raise RuntimeError("tmux is not installed and no PTY host is available")
            pty_env = sanitize_sim_env(overrides={"PYTHONPATH": str(repo_root), "TERM": "xterm-256color"})
            pty_host.spawn(
                worker_name,
                str(work_dir),
                [sys.executable, "-m", "core.sim_agents", *sim_args],
                env=pty_env,
                cols=120,
                rows=40,
            )
            launched_via = "pty"

        transcript_path = _expected_sim_transcript_path(
            eng,
            sid,
            work_dir,
            claude_dir=claude_dir,
            agy_dir=agy_dir,
        )
        entry: dict[str, Any] = {
            "agent": eng,
            "engine": eng,
            "model": SIM_DEFAULT_MODELS.get(eng, "sim"),
            "dir": str(work_dir),
            "window": window_id if launched_via in ("tmux_cc", "tmux_cli") else "",
            "pane_id": pane_id if launched_via in ("tmux_cc", "tmux_cli") else "",
            "session": sid,
            "status": "working",
            "simulated": True,
            "sim_scenario": scen,
            "started_at": _utc_now_iso(),
            "task": clean_task or f"[sim:{eng}/{scen}] zero-subscription simulation",
        }
        if launched_via in ("tmux_cc", "tmux_cli"):
            entry["tmux_session"] = resolved_tmux_session
            if resolved_socket:
                entry["tmux_socket"] = resolved_socket
        else:
            entry["via"] = launched_via
        if transcript_path:
            entry["transcript_path"] = transcript_path
        if eng == "agy":
            entry["agy_conv_id"] = sid
        elif eng == "claude":
            entry["claude_session_id"] = sid
        elif eng == "codex":
            entry["codex_session_id"] = sid
            entry["codex_dir"] = str(codex_dir)

        try:
            with _locked_registry(state_dir, write=True) as reg:
                workers = reg["workers"]
                existing_meta = workers.get(worker_name)
                if isinstance(existing_meta, dict):
                    ex_status = str(existing_meta.get("status") or existing_meta.get("state") or "").strip().lower()
                    if ex_status not in _INACTIVE_WORKER_STATUSES:
                        raise SessionConflictError(f"active session already exists: {worker_name!r}")
                workers[worker_name] = entry
        except Exception:
            # Clean up the just-launched worker so we never leak an orphan window/PTY on registry error
            if launched_via in ("tmux_cc", "tmux_cli") and window_id:
                with contextlib.suppress(Exception):
                    _kill_tmux_window_verified(
                        socket_name=resolved_socket,
                        tmux_session=resolved_tmux_session,
                        window_id=window_id,
                    )
            elif launched_via == "pty" and pty_host is not None:
                with contextlib.suppress(Exception):
                    pty_host.kill(worker_name)
            raise

    return {
        "ok": True,
        "session": worker_name,
        "engine": eng,
        "scenario": scen,
        "simulated": True,
        "via": launched_via,
        "tmux_session": resolved_tmux_session,
        "tmux_socket": resolved_socket or "",
        "window": window_id,
        "pane_id": pane_id,
        "session_id": sid,
        "dir": str(work_dir),
        "transcript_path": transcript_path,
    }


# ---------- Daemon Core ----------


class CuriaDaemon:
    """Local persistent Agent Secretary Daemon (v1 HTTP + WebSocket + 6 Core Modules)."""

    def __init__(
        self,
        home: Path,
        *,
        host: str = DEFAULT_DAEMON_HOST,
        port: int = DEFAULT_DAEMON_PORT,
        token: Optional[str] = None,
        pty_host: Optional[PtyDaemonHost] = None,
        umb_store: Optional[UmbSqliteStore] = None,
        secretary: Optional[DirectApiSecretaryRuntime] = None,
        curia_bin: Optional[Path] = None,
        queue_store: Optional[QueueStore] = None,
        transcript_streamer: Optional[TranscriptStreamer] = None,
        inspector: Optional[SessionInspector] = None,
        review_service: Optional[ReviewBundleService] = None,
        attachment_service: Optional[AttachmentService] = None,
        tui_projector: Optional[TuiStateProjector] = None,
        tmux_bridge: Optional[TmuxControlBridge] = None,
        memory_engine: Optional[MemoryEngine] = None,
        insights_analyzer: Optional[UserInsightsAnalyzer] = None,
        sim_tmux_socket: Optional[str] = None,
        enable_event_poller: bool = True,
        poll_interval: float = 1.0,
        state_broadcast_throttle_sec: float = DEFAULT_STATE_BROADCAST_THROTTLE_SEC,
    ):
        if host not in ("127.0.0.1", "localhost", "::1"):
            raise ValueError(f"Daemon must bind to loopback only (127.0.0.1), got {host!r}")
        self.home = Path(home)
        self.home.mkdir(parents=True, exist_ok=True)
        self.host = host
        self.port = int(port)
        self.token = token or self._load_or_create_token()
        self.curia_bin = Path(curia_bin) if curia_bin else (
            Path(__file__).resolve().parent.parent / "bin" / "curia"
        )

        # Six Battlefront A & B core services
        self.queue_store = queue_store or QueueStore(self.home)
        self.transcripts = transcript_streamer or TranscriptStreamer(state_dir=self.home)
        self.inspector = inspector or SessionInspector()
        self.reviews = review_service or ReviewBundleService(self.home)
        self.attachments = attachment_service or AttachmentService(self.home)
        self.tui_projector = tui_projector or TuiStateProjector()
        self.tmux_bridge: Optional[TmuxControlBridge] = tmux_bridge
        self.memory_engine = memory_engine or MemoryEngine(self.home)
        self.insights_analyzer = insights_analyzer or UserInsightsAnalyzer(self.home)
        self.usage_metrics = UsageMetricsCollector()
        self.sim_tmux_socket = _validate_sim_socket_name(sim_tmux_socket)

        # Draft UI metadata sidecar (preserves route_mode / origin_session alongside ReviewBundleService)
        self._draft_meta: dict[str, dict[str, Any]] = {}
        self._draft_meta_lock = threading.Lock()

        # WebSocket client tracking & monotonic event history for `since_id` resume
        self._ws_lock = threading.RLock()
        self._event_clients: list[_EventSubscriber] = []
        self._pty_clients: list[WebSocketConnection] = []
        self._shell_clients: list[WebSocketConnection] = []
        self._event_seq = 0
        self._event_history: deque[dict[str, Any]] = deque(maxlen=500)

        # Per-pane `%output` subscriber refcount for zero-overhead gating.
        # `_pane_gate_lock` serializes tmux `set_pane_output` transitions without ever holding
        # `_pane_sub_lock` across `send_command` (preventing reader-thread lock inversion).
        self._pane_sub_lock = threading.Lock()
        self._pane_gate_lock = threading.Lock()
        self._pane_subscribers: dict[str, int] = {}

        # On-demand refcounted local `TmuxControlBridge` pool keyed by `(socket_name, tmux_session)`
        # so `/ws/pty/<name>` streams real-time `%output` + sub-ms `send-keys -H` even when no
        # daemon-wide `tmux_bridge` is attached (production local daemon default).
        self._pty_bridge_lock = threading.Lock()
        self._pty_tmux_bridges: dict[tuple[Optional[str], str], dict[str, Any]] = {}

        # Legacy Phase 1 subsystems
        self.umb = umb_store or UmbSqliteStore(self.home)
        self.pty_host = pty_host or PtyDaemonHost(on_change=self._on_pty_change)
        if pty_host is not None and pty_host._on_change is None:
            pty_host._on_change = self._on_pty_change
        self.shell_manager = InteractiveShellManager(pty_backend=self.pty_host._backend)

        self.secretary: Optional[DirectApiSecretaryRuntime] = secretary
        self._umb_unsub = self.umb.subscribe(self._on_umb_event)
        self._sec_unsub: Optional[Callable[[], None]] = None
        if self.secretary is not None:
            self.attach_secretary(self.secretary)

        self._tmux_event_unsubs: list[Callable[[], None]] = []
        if self.tmux_bridge is not None:
            self.attach_tmux_bridge(self.tmux_bridge)

        # Background poller for live state/turn/tui WS events
        self._enable_event_poller = bool(enable_event_poller)
        self._poll_interval = max(0.05, float(poll_interval))
        self._poll_idle_max_interval = max(self._poll_interval, 4.0)
        self._poll_idle_grace_sec = 10.0
        self._poll_bg_idle_capture_sec = 5.0
        self._poll_sec_idle_capture_sec = 2.0
        self._poll_tmux_index_ttl_sec = 5.0
        self._poll_current_interval = self._poll_interval
        self._last_poll_activity_monotonic: float = time.monotonic()
        self._poll_wake_event = threading.Event()
        self._state_broadcast_throttle_sec = max(0.0, float(state_broadcast_throttle_sec))
        self._last_state_broadcast_monotonic: float = float("-inf")
        self._state_broadcast_pending: bool = False
        self._last_state_snapshot_digest: Optional[str] = None
        self._last_registry_status_sig: Optional[str] = None
        self._last_polled_reg_sig: Optional[tuple[int, int]] = None
        self._last_polled_reg: Optional[dict[str, Any]] = None
        self._poll_tmux_panes_local = threading.local()
        self._tmux_pane_index_cache: dict[Optional[str], tuple[float, Optional[list[dict[str, str]]]]] = {}
        self._last_screen_capture_monotonic: dict[str, float] = {}
        self._last_claude_subagent_dir_sigs: dict[str, tuple[int, int]] = {}
        self._stop_event = threading.Event()
        self._poller_thread: Optional[threading.Thread] = None
        self._last_tui_states: dict[str, dict[str, Any]] = {}
        self._last_tui_models: dict[str, str] = {}
        self._seen_turn_ids: dict[str, set[str]] = {}
        self._last_subtask_counts: dict[str, tuple[int, int]] = {}
        self._last_inspector_sigs: dict[str, str] = {}
        self._last_metrics_sigs: dict[str, str] = {}

        self._httpd: Optional[ThreadingHTTPServer] = None
        self._server_thread: Optional[threading.Thread] = None
        self._stop_lock = threading.Lock()
        self._stopped = False
        self._started_at: Optional[str] = None
        self._started_monotonic: float = time.monotonic()
        self._tmux_version_cache: Optional[str] = None
        self._models_cache_lock = threading.Lock()
        self._models_cache: dict[str, tuple[float, bool, str, list[dict[str, str]]]] = {}
        self._voice_lock = threading.Lock()
        self._voice_active_sessions: dict[str, dict[str, Any]] = {}
        self._cockpit_path = Path(__file__).resolve().parent / "cockpit.html"

    def _load_or_create_token(self) -> str:
        tok_path = self.home / "daemon.token"
        if tok_path.is_file():
            existing = tok_path.read_text(encoding="utf-8").strip()
            if len(existing) >= 16:
                return existing
        tok = secrets.token_urlsafe(32)
        tmp_path = _unique_tmp_path(tok_path)
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(tok + "\n")
            os.replace(str(tmp_path), str(tok_path))
        except Exception:
            with contextlib.suppress(OSError):
                tmp_path.unlink(missing_ok=True)
            raise
        return tok

    def is_allowed_origin(self, origin: str) -> bool:
        """Allow strictly loopback HTTP origins (`127.0.0.1:*`, `localhost:*`, `[::1]:*`).

        Rejects any non-loopback host, HTTPS cross-site origin, userinfo tricks,
        or domain-prefix spoofing (`http://127.0.0.1.evil.com`).
        """
        raw = str(origin or "").strip()
        if not raw:
            return False
        try:
            parsed = urllib.parse.urlsplit(raw)
            _ = parsed.port  # validates numeric port in 0..65535
        except ValueError:
            return False
        if parsed.scheme.lower() != "http":
            return False
        if parsed.username is not None or parsed.password is not None:
            return False
        if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
            return False
        hostname = (parsed.hostname or "").lower()
        return hostname in ("127.0.0.1", "localhost", "::1")

    def attach_secretary(self, secretary: DirectApiSecretaryRuntime) -> None:
        if self._sec_unsub is not None:
            self._sec_unsub()
        self.secretary = secretary
        self.secretary.attach_umb(self.umb)
        self._sec_unsub = self.secretary.add_ui_listener(self._on_secretary_ui)

    def attach_tmux_bridge(self, bridge: TmuxControlBridge) -> None:
        for unsub in self._tmux_event_unsubs:
            with contextlib.suppress(Exception):
                unsub()
        self._tmux_event_unsubs.clear()
        self.tmux_bridge = bridge
        for ev_type in ("window-add", "window-close", "window-renamed", "subscription-changed"):
            unsub = bridge.on_event(
                ev_type,
                lambda _ev, _et=ev_type: self.broadcast_event("state.updated", {"reason": _et, "state": self.state_snapshot()}),
            )
            self._tmux_event_unsubs.append(unsub)

    def _on_pty_change(self, event_type: str, payload: dict[str, Any]) -> None:
        self.broadcast_event(event_type, payload)

    def _on_umb_event(self, event: dict[str, Any]) -> None:
        self.broadcast_event("umb_event", event)

    def _on_secretary_ui(self, event_type: str, payload: dict[str, Any]) -> None:
        self.broadcast_event(event_type, payload)

    def broadcast_event(
        self,
        event_type: str,
        payload: dict[str, Any],
        *,
        session: Optional[str] = None,
    ) -> dict[str, Any]:
        with self._ws_lock:
            self._event_seq += 1
            seq = self._event_seq
            if event_type == "state.updated":
                self._last_state_broadcast_monotonic = time.monotonic()
                self._state_broadcast_pending = False
            event: dict[str, Any] = {
                "id": seq,
                "seq": seq,
                "type": event_type,
                "payload": payload,
                "at": _utc_now_iso(),
            }
            if session:
                event["session"] = session
            self._event_history.append(event)
            clients = list(self._event_clients)

        dead: list[_EventSubscriber] = []
        for sub in clients:
            try:
                sub.send_event(event)
            except (WebSocketClosed, OSError):
                dead.append(sub)
        if dead:
            with self._ws_lock:
                for sub in dead:
                    with contextlib.suppress(ValueError):
                        self._event_clients.remove(sub)
        return event

    def verify_token(self, provided: Optional[str]) -> bool:
        if not provided:
            return False
        return hmac.compare_digest(str(provided).strip(), self.token)

    # ---------- Server & Registry Helpers ----------

    def _read_config(self) -> dict[str, Any]:
        cfg = _read_json_file(self.home / "config.json", {})
        return cfg if isinstance(cfg, dict) else {}

    def _read_registry(self) -> dict[str, Any]:
        reg = _read_json_file(self.home / "registry.json", {})
        return reg if isinstance(reg, dict) else {}

    def _detect_tmux_version(self) -> str:
        if self._tmux_version_cache is not None:
            return self._tmux_version_cache
        if self.tmux_bridge is not None and self.tmux_bridge.connected:
            with contextlib.suppress(Exception):
                ver = self.tmux_bridge.server_version(timeout=2.0)
                if ver and ver != (0,):
                    self._tmux_version_cache = ".".join(str(x) for x in ver)
                    return self._tmux_version_cache
        if shutil.which("tmux"):
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                r = subprocess.run(["tmux", "-V"], capture_output=True, text=True, timeout=2.0, check=False)
                if r.returncode == 0 and r.stdout.strip():
                    m = re.search(r"(\d+(?:\.\d+)+[a-z]?)", r.stdout.strip())
                    self._tmux_version_cache = m.group(1) if m else r.stdout.strip()
                    return self._tmux_version_cache
        self._tmux_version_cache = ""
        return ""

    def server_info(self) -> dict[str, Any]:
        cfg = self._read_config()
        reg = self._read_registry()
        hostname = socket.gethostname()
        server_id = str(cfg.get("server_id") or hostname or "local")
        session_name = str(cfg.get("tmux_session") or "curia")
        remote_hosts = self._collect_remote_hosts(reg)
        return {
            "server_id": server_id,
            "hostname": hostname,
            "platform": sys.platform,
            "version": DAEMON_API_VERSION,
            "tmux_version": self._detect_tmux_version(),
            "session_name": session_name,
            "home": str(self.home),
            "daemon_url": self.url,
            "capabilities": list(DAEMON_CAPABILITIES),
            "remote_hosts": remote_hosts,
            "uptime_sec": int(max(0.0, time.monotonic() - self._started_monotonic)),
        }

    # ---------- Dynamic Engine Model Catalog (`GET /api/models`) ----------

    def _read_claude_settings_models(self, cfg: Mapping[str, Any]) -> tuple[str, list[dict[str, str]]]:
        raw_dir = str(cfg.get("claude_config_dir") or os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
        cdir = Path(raw_dir).expanduser() if raw_dir else (_effective_user_home() / ".claude")
        settings = _read_json_file(cdir / "settings.json", {})
        if not isinstance(settings, dict):
            return "", []

        default_m = ""
        found: list[dict[str, str]] = []
        seen: set[str] = set()

        def _add(mid_raw: Any, lbl_raw: Any = "") -> None:
            mid = str(mid_raw or "").strip()
            if not _is_safe_model_id(mid) or mid in seen:
                return
            seen.add(mid)
            found.append({"id": mid, "label": _clean_model_label(lbl_raw, mid)})

        if isinstance(settings.get("model"), str) and _is_safe_model_id(settings["model"]):
            default_m = settings["model"].strip()
            _add(default_m, default_m)

        avail = settings.get("availableModels")
        if isinstance(avail, list):
            for entry in avail:
                if isinstance(entry, str):
                    _add(entry)
                elif isinstance(entry, Mapping):
                    _add(entry.get("id") or entry.get("value") or entry.get("model"), entry.get("label") or entry.get("display_name"))

        msettings = settings.get("modelSettings")
        if isinstance(msettings, Mapping):
            for mk in msettings.keys():
                _add(mk)

        s_env = settings.get("env")
        if isinstance(s_env, Mapping):
            for env_k, disp_k in (
                ("ANTHROPIC_MODEL", ""),
                ("ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"),
                ("ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"),
                ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"),
                ("ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME"),
            ):
                val = s_env.get(env_k)
                if isinstance(val, str) and _is_safe_model_id(val):
                    if not default_m and env_k == "ANTHROPIC_MODEL":
                        default_m = val.strip()
                    _add(val, s_env.get(disp_k) if disp_k else "")

        return default_m, found

    def _read_codex_toml_default(self) -> str:
        raw_home = str(os.environ.get("CODEX_HOME") or "").strip()
        codex_dir = Path(raw_home).expanduser() if raw_home else (_effective_user_home() / ".codex")
        toml_path = codex_dir / "config.toml"
        with contextlib.suppress(OSError):
            if toml_path.is_file():
                text = toml_path.read_text(encoding="utf-8", errors="replace")
                m = re.search(r'(?m)^\s*model\s*=\s*["\']([^"\']+)["\']', text)
                if m and _is_safe_model_id(m.group(1)):
                    return m.group(1).strip()
        return ""

    def _resolve_engine_default_model(self, engine: str, cfg: Mapping[str, Any]) -> str:
        if engine == "agy":
            for cand in (cfg.get("agy_secretary_model"), cfg.get("agy_worker_model")):
                s = str(cand or "").strip()
                if _is_safe_model_id(s) and _is_valid_agy_model_name(s):
                    return s
            sec_m = str(cfg.get("secretary_model") or "").strip()
            if str(cfg.get("secretary_agent") or "").strip().lower() == "agy" and _is_safe_model_id(sec_m) and _is_valid_agy_model_name(sec_m):
                return sec_m
            return "default"

        if engine == "claude":
            wm = str(cfg.get("worker_model") or "").strip()
            if _is_safe_model_id(wm):
                return wm
            if str(cfg.get("secretary_agent") or "claude").strip().lower() == "claude":
                sm = str(cfg.get("secretary_model") or "").strip()
                if _is_safe_model_id(sm):
                    return sm
            settings_m, _ = self._read_claude_settings_models(cfg)
            if settings_m:
                return settings_m
            return "claude-sonnet-5-5"

        if engine == "codex":
            cm = str(cfg.get("codex_worker_model") or "").strip()
            if _is_safe_model_id(cm):
                return cm
            tm = self._read_codex_toml_default()
            if tm:
                return tm
            return "default"

        if engine == "cursor":
            cur_m = str(cfg.get("cursor_worker_model") or "").strip()
            if _is_safe_model_id(cur_m):
                return cur_m
            return "auto"

        return "default"

    def _probe_engine_models(
        self,
        engine: str,
        cfg: Mapping[str, Any],
        *,
        refresh: bool = False,
    ) -> tuple[bool, str, list[dict[str, str]]]:
        def _dedup(pairs: Sequence[tuple[str, str]]) -> list[dict[str, str]]:
            out: list[dict[str, str]] = []
            seen_ids: set[str] = set()
            for mid_raw, lbl_raw in pairs:
                mid = str(mid_raw or "").strip()
                if not _is_safe_model_id(mid) or mid in seen_ids:
                    continue
                seen_ids.add(mid)
                out.append({"id": mid, "label": _clean_model_label(lbl_raw, mid)})
            return out

        if engine == "agy":
            agy_bin = _find_cli_binary(("agy",))
            installed = agy_bin is not None
            cache_path = self.home / "agy-models.json"
            cached_agy = _read_json_file(cache_path, {})
            cached_agy_at = (
                float(cached_agy.get("at") or 0.0) if isinstance(cached_agy, dict) else 0.0
            )
            cached_agy_items: list[dict[str, str]] = []
            if isinstance(cached_agy, dict) and isinstance(cached_agy.get("models"), list):
                cached_agy_items = _dedup([
                    (str(m.get("id") or ""), str(m.get("label") or ""))
                    for m in cached_agy["models"]
                    if isinstance(m, Mapping)
                ])
            if (
                not refresh
                and cached_agy_items
                and (time.time() - cached_agy_at) < CURSOR_MODELS_CACHE_TTL_SECONDS
            ):
                return installed, "cache", cached_agy_items

            if agy_bin is not None:
                rc, out = _run_model_probe([str(agy_bin), "models"], timeout=15.0)
                if rc == 0 and out.strip():
                    parsed_pairs: list[tuple[str, str]] = []
                    for line in out.splitlines():
                        if "\t" not in line:
                            continue
                        mid_part, lbl_part = line.split("\t", 1)
                        mid_s = mid_part.strip()
                        if _is_safe_model_id(mid_s):
                            parsed_pairs.append((mid_s, _clean_model_label(lbl_part, format_agy_model_display(mid_s))))
                    items = _dedup(parsed_pairs)
                    if items:
                        with contextlib.suppress(OSError):
                            _atomic_write_json_preserve_mode(
                                cache_path,
                                {"at": time.time(), "models": items},
                                default_mode=0o600,
                            )
                        return True, "cli", items

            if cached_agy_items:
                return installed, "stale_cache", cached_agy_items

            return installed, "fallback", _dedup(_FALLBACK_ENGINE_MODELS["agy"])

        if engine == "cursor":
            agent_bin = _find_cli_binary(("agent", "cursor-agent"))
            installed = agent_bin is not None
            cache_path = self.home / "cursor-models.json"
            probes_path = self.home / "cursor-model-probes.json"

            probed_pairs: list[tuple[str, str]] = []
            raw_probes = _read_json_file(probes_path, {})
            if isinstance(raw_probes, dict):
                for p_id, p_meta in raw_probes.items():
                    disp = p_meta.get("display") if isinstance(p_meta, Mapping) else ""
                    probed_pairs.append((str(p_id), str(disp or p_id)))

            cached_cur = _read_json_file(cache_path, {})
            cached_map = (
                cached_cur.get("models")
                if isinstance(cached_cur, dict) and isinstance(cached_cur.get("models"), dict)
                else {}
            )
            cached_at = float(cached_cur.get("at") or 0.0) if isinstance(cached_cur, dict) else 0.0
            if (
                not refresh
                and cached_map
                and (time.time() - cached_at) < CURSOR_MODELS_CACHE_TTL_SECONDS
            ):
                items = _dedup([*probed_pairs, *((str(k), str(v)) for k, v in cached_map.items())])
                if items:
                    return installed, "cache", items

            if agent_bin is not None:
                rc, out = _run_model_probe([str(agent_bin), "--list-models"], timeout=15.0)
                if rc == 0 and out.strip():
                    cli_pairs: list[tuple[str, str]] = []
                    for m in re.finditer(r"^(\S+)\s+-\s+(.+)$", out, re.M):
                        mid_s = m.group(1).strip()
                        lbl_s = _clean_model_label(m.group(2), mid_s)
                        if _is_safe_model_id(mid_s):
                            cli_pairs.append((mid_s, lbl_s))
                    if cli_pairs:
                        with contextlib.suppress(OSError):
                            _atomic_write_json_preserve_mode(
                                cache_path,
                                {
                                    "at": time.time(),
                                    "models": {mid_s: lbl_s for mid_s, lbl_s in cli_pairs},
                                },
                                default_mode=0o600,
                            )
                        return True, "cli", _dedup([*probed_pairs, *cli_pairs])

            if cached_map:
                items = _dedup([*probed_pairs, *((str(k), str(v)) for k, v in cached_map.items())])
                if items:
                    return installed, "stale_cache", items

            return installed, "fallback", _dedup([*probed_pairs, *_FALLBACK_ENGINE_MODELS["cursor"]])

        if engine == "claude":
            claude_bin = _find_cli_binary(("claude",))
            installed = claude_bin is not None
            _, settings_models = self._read_claude_settings_models(cfg)
            settings_pairs = [(m["id"], m["label"]) for m in settings_models]

            ferry_pairs: list[tuple[str, str]] = []
            if _find_cli_binary(("claude-ferry", "ferry")) is not None or cfg.get("ferry") is True:
                ferry_port = int(os.environ.get("FERRY_PORT") or 8790)
                with contextlib.suppress(Exception):
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{ferry_port}/v1/models",
                        timeout=0.35,
                    ) as resp:
                        fdata = json.load(resp)
                        for fm in fdata.get("data") or []:
                            if isinstance(fm, Mapping) and _is_safe_model_id(fm.get("id")):
                                fid = str(fm["id"]).strip()
                                ferry_pairs.append((fid, str(fm.get("display_name") or fid)))

            if claude_bin is not None:
                catalog_entries, latest_per_family = _extract_claude_binary_catalog(claude_bin)
                if catalog_entries:
                    by_id = {e["id"]: e for e in catalog_entries}
                    alias_pairs: list[tuple[str, str]] = []
                    for alias_key, alias_title in (
                        ("opus", "Claude Opus"),
                        ("sonnet", "Claude Sonnet"),
                        ("haiku", "Claude Haiku"),
                        ("fable", "Claude Fable"),
                    ):
                        target_id = latest_per_family.get(alias_key, "")
                        short = by_id[target_id]["short_label"] if target_id in by_id else ""
                        lbl = f"{alias_title} ({short})" if short else alias_title
                        alias_pairs.append((alias_key, lbl))
                    alias_pairs.append(("opusplan", "Opus Plan Mode"))
                    concrete_pairs = [
                        (e["id"], e["label"])
                        for e in reversed(catalog_entries)
                    ]
                    return (
                        True,
                        "cli_catalog",
                        _dedup([*alias_pairs, *settings_pairs, *ferry_pairs, *concrete_pairs]),
                    )

            merged = _dedup([*settings_pairs, *ferry_pairs, *_FALLBACK_ENGINE_MODELS["claude"]])
            source = "settings" if (settings_pairs or ferry_pairs) else "fallback"
            return installed, source, merged

        # engine == "codex"
        codex_bin = _find_cli_binary(("codex",))
        ttadk_bin = _find_cli_binary(("ttadk",))
        installed = codex_bin is not None or ttadk_bin is not None
        raw_codex_home = str(os.environ.get("CODEX_HOME") or "").strip()
        codex_dir = (
            Path(raw_codex_home).expanduser()
            if raw_codex_home
            else (_effective_user_home() / ".codex")
        )

        cache_raw = _read_json_file(codex_dir / "models_cache.json", None)
        cache_pairs: list[tuple[str, str]] = []
        raw_models_obj = (
            cache_raw.get("models")
            if isinstance(cache_raw, dict)
            else (cache_raw if isinstance(cache_raw, list) else None)
        )
        if isinstance(raw_models_obj, list):
            for entry in raw_models_obj:
                if isinstance(entry, str):
                    cache_pairs.append((entry, entry))
                elif isinstance(entry, Mapping):
                    mid = str(entry.get("slug") or entry.get("id") or entry.get("model") or "").strip()
                    lbl = str(entry.get("display_name") or entry.get("label") or entry.get("title") or mid).strip()
                    cache_pairs.append((mid, lbl))
        elif isinstance(raw_models_obj, Mapping):
            for k, v in raw_models_obj.items():
                cache_pairs.append((str(k), str(v)))
        if cache_pairs:
            deduped_cache = _dedup(cache_pairs)
            if deduped_cache:
                return installed, "cache", deduped_cache

        if codex_bin is not None:
            h_rc, h_out = _run_model_probe([str(codex_bin), "--help"], timeout=3.0)
            if h_rc == 0 and "--list-models" in h_out:
                l_rc, l_out = _run_model_probe([str(codex_bin), "--list-models"], timeout=5.0)
                if l_rc == 0 and l_out.strip():
                    cli_pairs = []
                    for line in l_out.splitlines():
                        s = line.strip()
                        if not s or s.lower().startswith(("available", "fetching")):
                            continue
                        if "\t" in s:
                            a, b = s.split("\t", 1)
                            cli_pairs.append((a.strip(), b.strip()))
                        elif " - " in s:
                            a, b = s.split(" - ", 1)
                            cli_pairs.append((a.strip(), b.strip()))
                        else:
                            cli_pairs.append((s, s))
                    deduped_cli = _dedup(cli_pairs)
                    if deduped_cli:
                        return True, "cli", deduped_cli

        if ttadk_bin is not None:
            t_rc, t_out = _run_model_probe([str(ttadk_bin), "models"], timeout=4.0)
            if t_rc == 0 and t_out.strip():
                tt_pairs: list[tuple[str, str]] = []
                for line in t_out.splitlines():
                    tok = line.strip().split()[0] if line.strip() else ""
                    if _is_safe_model_id(tok) and re.match(r"^(?:gpt-|o\d|codex)", tok, re.I):
                        tt_pairs.append((tok, tok))
                deduped_tt = _dedup(tt_pairs)
                if deduped_tt:
                    return True, "ttadk", deduped_tt

        return installed, "fallback", _dedup(_FALLBACK_ENGINE_MODELS["codex"])

    def get_models(
        self,
        *,
        engine: Optional[str] = None,
        refresh: bool = False,
    ) -> dict[str, Any]:
        """Return real discovered (and TTL-cached) model catalogs for `agy`, `claude`, `codex`, `cursor`."""
        target_engines: tuple[str, ...]
        single_engine: Optional[str] = None
        if engine is not None and str(engine).strip():
            norm = str(engine).strip().lower()
            if norm not in MODEL_CATALOG_ENGINES:
                raise ValueError(
                    f"unsupported engine: {engine!r} (expected one of {', '.join(MODEL_CATALOG_ENGINES)})"
                )
            single_engine = norm
            target_engines = (norm,)
        else:
            target_engines = MODEL_CATALOG_ENGINES

        cfg = self._read_config()
        now_mono = time.monotonic()
        engines_payload: dict[str, dict[str, Any]] = {}
        resolved_raw: dict[str, tuple[bool, str, list[dict[str, str]]]] = {}
        to_probe: list[str] = []

        for eng in target_engines:
            cached_entry: Optional[tuple[float, bool, str, list[dict[str, str]]]] = None
            if not refresh:
                with self._models_cache_lock:
                    hit = self._models_cache.get(eng)
                    if hit is not None and (now_mono - hit[0]) < MODELS_CACHE_TTL_SECONDS:
                        cached_entry = hit
            if cached_entry is not None:
                _, installed, source, base_models = cached_entry
                resolved_raw[eng] = (installed, source, [dict(x) for x in base_models])
            else:
                to_probe.append(eng)

        if len(to_probe) == 1:
            eng = to_probe[0]
            installed, source, probed_list = self._probe_engine_models(eng, cfg, refresh=refresh)
            with self._models_cache_lock:
                self._models_cache[eng] = (
                    time.monotonic(),
                    installed,
                    source,
                    [dict(x) for x in probed_list],
                )
            resolved_raw[eng] = (installed, source, [dict(x) for x in probed_list])
        elif len(to_probe) > 1:
            with ThreadPoolExecutor(max_workers=len(to_probe)) as pool:
                fut_map = {
                    eng: pool.submit(self._probe_engine_models, eng, cfg, refresh=refresh)
                    for eng in to_probe
                }
                for eng, fut in fut_map.items():
                    installed, source, probed_list = fut.result()
                    with self._models_cache_lock:
                        self._models_cache[eng] = (
                            time.monotonic(),
                            installed,
                            source,
                            [dict(x) for x in probed_list],
                        )
                    resolved_raw[eng] = (installed, source, [dict(x) for x in probed_list])

        for eng in target_engines:
            installed, source, raw_list = resolved_raw[eng]

            default_model = self._resolve_engine_default_model(eng, cfg)
            existing_ids_low = {m["id"].lower() for m in raw_list}

            if (
                default_model
                and default_model.lower() != "default"
                and _is_safe_model_id(default_model)
                and default_model.lower() not in existing_ids_low
            ):
                disp = format_agy_model_display(default_model) if eng == "agy" else default_model
                raw_list.insert(0, {"id": default_model, "label": disp})
                existing_ids_low.add(default_model.lower())

            # Also include secondary configured model for claude/agy if distinct
            extra_cfg_candidates: list[str] = []
            if eng == "agy":
                for ck in ("agy_secretary_model", "agy_worker_model"):
                    cv = str(cfg.get(ck) or "").strip()
                    if _is_safe_model_id(cv) and _is_valid_agy_model_name(cv):
                        extra_cfg_candidates.append(cv)
            elif eng == "claude":
                for ck in ("worker_model", "secretary_model"):
                    if ck == "secretary_model" and str(cfg.get("secretary_agent") or "claude").lower() != "claude":
                        continue
                    cv = str(cfg.get(ck) or "").strip()
                    if _is_safe_model_id(cv):
                        extra_cfg_candidates.append(cv)

            for cand in extra_cfg_candidates:
                if cand.lower() != "default" and cand.lower() not in existing_ids_low:
                    disp = format_agy_model_display(cand) if eng == "agy" else cand
                    raw_list.insert(0, {"id": cand, "label": disp})
                    existing_ids_low.add(cand.lower())

            if "default" not in existing_ids_low:
                raw_list.append({"id": "default", "label": "默认 (default)"})

            final_models: list[dict[str, Any]] = [
                {
                    "id": item["id"],
                    "label": item["label"],
                    "is_default": item["id"].lower() == default_model.lower(),
                }
                for item in raw_list
            ]

            engines_payload[eng] = {
                "engine": eng,
                "installed": installed,
                "source": source,
                "default_model": default_model,
                "models": final_models,
            }

        resp: dict[str, Any] = {
            "ok": True,
            "engines": engines_payload,
        }
        if single_engine is not None:
            single = engines_payload[single_engine]
            resp["engine"] = single["engine"]
            resp["installed"] = single["installed"]
            resp["source"] = single["source"]
            resp["default_model"] = single["default_model"]
            resp["models"] = single["models"]
        return resp

    def _prewarm_models_cache(self) -> None:
        if self._stop_event.wait(1.0):
            return
        with contextlib.suppress(Exception):
            self.get_models()

    def _collect_remote_hosts(self, reg: Mapping[str, Any]) -> list[dict[str, Any]]:
        workers = reg.get("workers") if isinstance(reg.get("workers"), dict) else {}
        counts: dict[str, int] = {}
        labels: dict[str, str] = {}
        for meta in workers.values():
            if not isinstance(meta, dict):
                continue
            host = str(meta.get("host") or "").strip()
            if not host:
                continue
            counts[host] = counts.get(host, 0) + 1
            if meta.get("host_alias"):
                labels[host] = str(meta["host_alias"])
        return [
            {
                "host": host,
                "label": labels.get(host, host),
                "connected": True,
                "via": "tmux-cc",
                "worker_count": cnt,
            }
            for host, cnt in sorted(counts.items())
        ]

    def _read_secretary_session_marker(self) -> str:
        marker = self.home / "secretary.session"
        if not marker.is_file():
            return ""
        with contextlib.suppress(OSError):
            first = marker.read_text(encoding="utf-8", errors="replace").splitlines()
            return first[0].strip() if first else ""
        return ""

    def _resolve_claude_transcript_for_cfg(self, session_id: str, cfg: Mapping[str, Any]) -> Optional[Path]:
        resolved = self.transcripts.resolve_source_path("claude", session_id)
        if resolved is not None and resolved.is_file():
            return resolved
        raw_cdir = str(cfg.get("claude_config_dir") or "").strip()
        if not raw_cdir:
            return None
        cdir = Path(os.path.expanduser(raw_cdir))
        projects = cdir / "projects"
        if not projects.is_dir() or ".." in session_id or "/" in session_id or "\\" in session_id:
            return None
        for cand in sorted(projects.glob(f"*/{session_id}.jsonl")):
            try:
                return validate_safe_file_path(cand, [cdir])
            except (PathAccessError, OSError):
                continue
        return None

    def _resolve_secretary_meta(
        self,
        cfg: Mapping[str, Any],
        sec_reg: Mapping[str, Any],
    ) -> dict[str, Any]:
        engine = str(sec_reg.get("agent") or cfg.get("secretary_agent") or "claude").strip().lower()
        agy_state_raw = _read_json_file(self.home / "agy-secretary-state.json", {})
        agy_state = agy_state_raw if isinstance(agy_state_raw, dict) else {}
        marker_sid = self._read_secretary_session_marker()

        # 1. Active pane_id & running status
        pane_id = str(sec_reg.get("pane_id") or sec_reg.get("pane") or "").strip()
        agy_pid = agy_state.get("pid")
        agy_alive = isinstance(agy_pid, int) and _pid_alive(agy_pid)
        if not pane_id and engine == "agy":
            cand_pane = str(agy_state.get("pane") or "").strip()
            if cand_pane.startswith("%") and (agy_pid is None or agy_alive):
                pane_id = cand_pane

        status = "idle"
        if self.secretary is not None:
            status = "running" if self.secretary.status_snapshot().get("busy") else "idle"
        elif engine == "agy" and (agy_pid is None or agy_alive):
            raw_agy_st = str(agy_state.get("status") or "").strip().lower()
            if raw_agy_st in ("working", "running", "busy", "starting"):
                status = "running"

        # 2. Active session_id & transcript_path
        explicit_tpath = str(sec_reg.get("transcript_path") or "").strip()
        resolved_tpath: Optional[Path] = None
        if explicit_tpath and Path(explicit_tpath).is_file():
            resolved_tpath = Path(explicit_tpath)

        candidates: list[str] = []
        if engine == "agy":
            raw_cands = [
                sec_reg.get("agy_conv_id"),
                sec_reg.get("conv_id"),
                sec_reg.get("session"),
                sec_reg.get("session_id"),
                agy_state.get("session_id"),
                agy_state.get("last_user_conv"),
                marker_sid,
            ]
        elif engine in ("claude", "ttadk"):
            raw_cands = [
                sec_reg.get("claude_session_id"),
                sec_reg.get("session"),
                sec_reg.get("session_id"),
                marker_sid,
            ]
        else:
            raw_cands = [
                sec_reg.get("codex_session_id"),
                sec_reg.get("session"),
                sec_reg.get("session_id"),
                sec_reg.get("conv_id"),
                marker_sid,
            ]

        for rc in raw_cands:
            s = str(rc or "").strip()
            if s and s not in candidates:
                candidates.append(s)

        chosen_sid = candidates[0] if candidates else ""
        if resolved_tpath is None:
            for cid in candidates:
                if engine == "agy":
                    p = self.transcripts.resolve_source_path("agy", cid)
                elif engine in ("claude", "ttadk"):
                    p = self._resolve_claude_transcript_for_cfg(cid, cfg)
                elif engine == "codex":
                    p = self.transcripts.resolve_source_path("codex", cid)
                else:
                    p = None
                if p is not None and p.is_file():
                    resolved_tpath = p
                    chosen_sid = cid
                    break

        # 3. Accurate live model resolution
        model = ""
        if self.secretary is not None:
            snap = self.secretary.status_snapshot()
            model = str(snap.get("model") or "").strip()

        if not model:
            if engine == "agy":
                tui_m = self._last_tui_models.get("secretary") or ""
                if not tui_m and self.tmux_bridge is not None and self.tmux_bridge.connected:
                    target_pane = pane_id
                    if target_pane:
                        with contextlib.suppress(TmuxControlError, ValueError):
                            scr = self.tmux_bridge.capture_pane(target_pane, join_wrapped=True, keep_ansi=True)
                            tui_m = extract_agy_statusbar_model(scr)
                            if tui_m:
                                self._last_tui_models["secretary"] = tui_m
                transcript_m = (
                    _extract_agy_transcript_tail_model(resolved_tpath)
                    if resolved_tpath is not None
                    else ""
                )
                reg_m = str(sec_reg.get("model") or agy_state.get("model") or "").strip()
                cfg_agy_m = str(cfg.get("agy_secretary_model") or "").strip()
                cfg_sec_m = str(cfg.get("secretary_model") or "").strip()
                if tui_m:
                    model = tui_m
                elif transcript_m:
                    model = transcript_m
                elif reg_m and _is_valid_agy_model_name(reg_m):
                    model = format_agy_model_display(reg_m)
                elif cfg_agy_m and _is_valid_agy_model_name(cfg_agy_m):
                    model = format_agy_model_display(cfg_agy_m)
                elif cfg_sec_m and _is_valid_agy_model_name(cfg_sec_m):
                    model = format_agy_model_display(cfg_sec_m)
                else:
                    model = "default"
            elif engine == "ttadk":
                model = str(
                    sec_reg.get("model")
                    or cfg.get("ttadk_secretary_model")
                    or cfg.get("secretary_model")
                    or "gemini-4-neon"
                ).strip()
            else:
                model = str(
                    sec_reg.get("model")
                    or self._last_tui_models.get("secretary")
                    or cfg.get("secretary_model")
                    or ""
                ).strip()

        out: dict[str, Any] = {
            "name": "secretary",
            "role": "secretary",
            "agent": engine,
            "engine": engine,
            "model": model,
            "dir": str(sec_reg.get("dir") or self.home),
            "window": sec_reg.get("window") or "secretary",
            "pane_id": pane_id,
            "session": chosen_sid,
            "transcript_path": str(resolved_tpath) if resolved_tpath is not None else explicit_tpath,
            "host": "",
            "status": status,
        }
        if engine == "agy" and chosen_sid:
            out["agy_conv_id"] = chosen_sid
        elif engine in ("claude", "ttadk") and chosen_sid:
            out["claude_session_id"] = chosen_sid
        return out

    def _session_meta(self, name: str) -> dict[str, Any]:
        cfg = self._read_config()
        reg = self._read_registry()
        sec_name = str(cfg.get("secretary_name") or "secretary")
        if name in ("secretary", sec_name):
            sec_reg = reg.get("secretary") if isinstance(reg.get("secretary"), dict) else {}
            return self._resolve_secretary_meta(cfg, sec_reg)
        workers = reg.get("workers") if isinstance(reg.get("workers"), dict) else {}
        meta = workers.get(name)
        if isinstance(meta, dict):
            out = dict(meta)
            out.setdefault("name", name)
            out.setdefault("role", "worker")
            out.setdefault("engine", str(meta.get("agent") or "claude"))
            return out
        ps = self.pty_host.get_session(name)
        if ps is not None:
            sd = ps.to_dict()
            return {
                "name": sd["name"],
                "role": "worker",
                "agent": "pty",
                "engine": "pty",
                "model": "",
                "dir": sd["cwd"],
                "status": "running" if sd["alive"] else "exited",
                "has_pty": True,
            }
        return {
            "name": name,
            "role": "worker",
            "agent": "claude",
            "engine": "claude",
            "dir": "",
            "status": "idle",
        }

    def _allowed_file_roots(self) -> list[Path]:
        """Strictly allowlist `<state_dir>/reports`, `<state_dir>/work`, `<state_dir>/history`,
        and registered worker working directories."""
        roots: list[Path] = [
            self.home / "reports",
            self.home / "work",
            self.home / "history",
        ]
        reg = self._read_registry()
        workers = reg.get("workers") if isinstance(reg.get("workers"), dict) else {}
        for meta in workers.values():
            if not isinstance(meta, dict):
                continue
            wdir = str(meta.get("dir") or "").strip()
            if wdir:
                roots.append(Path(wdir))
        return roots

    def _allowed_image_roots(self) -> list[Path]:
        """Strictly allowlist raster image preview directories (`agy/brain`, `<home>/attachments`,
        `<home>/work`, `<home>/reports`, `<home>/scratch`, legacy `~/.agentsec/*` & `~/.claudesec/*`, and worker dirs)."""
        roots: list[Path] = [
            self.transcripts.agy_dir / "brain",
            self.home / "attachments",
            self.home / "work",
            self.home / "reports",
            self.home / "scratch",
            *self._allowed_file_roots(),
        ]
        user_home = _effective_user_home()
        for legacy_dir in (".agentsec", ".claudesec"):
            legacy_home = user_home / legacy_dir
            for sub in ("attachments", "work", "reports", "scratch"):
                roots.append(legacy_home / sub)
        return roots

    def _bridge_matches_meta(self, meta: Mapping[str, Any]) -> bool:
        """Return True iff `self.tmux_bridge` is connected and belongs to the same tmux server
        as `meta` (prevents default-server bridge from ever touching isolated `-L <sock>` panes)."""
        if self.tmux_bridge is None or not self.tmux_bridge.connected:
            return False
        worker_sock = _validate_sim_socket_name(meta.get("tmux_socket"))
        if worker_sock is None:
            return True
        return _tmux_bridge_socket(self.tmux_bridge) == worker_sock

    def _default_tmux_matches_home(
        self,
        tmux_sess: str,
        pane_lines: Sequence[str],
        *,
        secretary_pane_lines: Optional[Sequence[str]] = None,
    ) -> bool:
        """Verify that a default-socket (`sock=None`) tmux session belongs to `self.home`,
        so isolated `tmp_home` daemon instances in unit tests never touch the host's live tmux."""
        if self.sim_tmux_socket is not None:
            return False
        try:
            home_real = self.home.resolve()
        except OSError:
            return False

        def _inspect_lines(lines: Sequence[str]) -> Optional[bool]:
            saw_env = False
            path_matched = False
            for ln in lines:
                if "\t" not in ln:
                    continue
                parts = ln.split("\t", 4)
                cur_path = parts[3].strip() if len(parts) > 3 else ""
                start_cmd = parts[4].strip() if len(parts) > 4 else ""
                if start_cmd:
                    for m in _PANE_HOME_ENV_RE.finditer(start_cmd):
                        raw_env_home = m.group(1) or m.group(2) or m.group(3) or ""
                        if raw_env_home:
                            saw_env = True
                            with contextlib.suppress(OSError):
                                if Path(raw_env_home).expanduser().resolve() == home_real:
                                    return True
                if cur_path:
                    with contextlib.suppress(OSError):
                        if Path(cur_path).expanduser().resolve() == home_real:
                            path_matched = True
            if saw_env:
                return False
            if path_matched:
                return True
            return None

        verdict = _inspect_lines(pane_lines)
        if verdict is not None:
            return verdict

        if secretary_pane_lines is not None:
            if secretary_pane_lines:
                sec_verdict = _inspect_lines(secretary_pane_lines)
                if sec_verdict is not None:
                    return sec_verdict
        else:
            sec_probe = _tmux_cli_run(
                None,
                "list-panes",
                "-t",
                f"={tmux_sess}:secretary",
                "-F",
                "#{pane_id}\t#{window_id}\t#{@curia-role}\t#{pane_current_path}\t#{pane_start_command}",
                timeout=2.0,
            )
            if sec_probe.returncode == 0 and sec_probe.stdout.strip():
                sec_verdict = _inspect_lines(sec_probe.stdout.splitlines())
                if sec_verdict is not None:
                    return sec_verdict

        with contextlib.suppress(OSError):
            return home_real == (_effective_user_home() / ".curia").resolve()
        return False

    _TMUX_ALL_PANES_FMT = (
        "#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}\t#{@curia-role}\t#{pane_current_path}\t#{pane_start_command}"
    )

    def _list_cli_tmux_panes_all(self, sock: Optional[str]) -> Optional[list[dict[str, str]]]:
        """Batch-query all tmux panes on `sock` in a single `tmux list-panes -a` fork.

        Returns parsed pane dicts (or `[]` when no tmux server is running on `sock`), or `None`
        when the output does not match the expected 7-column format so callers fall back cleanly.
        """
        if not shutil.which("tmux"):
            return []
        if sock is None and self.sim_tmux_socket is not None:
            return []
        probe = _tmux_cli_run(sock, "list-panes", "-a", "-F", self._TMUX_ALL_PANES_FMT, timeout=2.0)
        if probe.returncode != 0:
            err_low = (probe.stderr or "").lower()
            if (
                "no server running" in err_low
                or "error connecting" in err_low
                or "no current client" in err_low
                or "can't find" in err_low
            ):
                return []
            return None
        panes: list[dict[str, str]] = []
        for raw_ln in (probe.stdout or "").splitlines():
            if not raw_ln.strip():
                continue
            parts = raw_ln.split("\t", 6)
            if len(parts) < 4:
                return None
            panes.append({
                "session_name": parts[0].strip(),
                "window_id": parts[1].strip(),
                "window_name": parts[2].strip(),
                "pane_id": parts[3].strip(),
                "role": parts[4].strip() if len(parts) > 4 else "",
                "current_path": parts[5].strip() if len(parts) > 5 else "",
                "start_command": parts[6].strip() if len(parts) > 6 else "",
            })
        return panes

    def _resolve_cli_tmux_target_from_index(
        self,
        name: str,
        meta: Mapping[str, Any],
        sock: Optional[str],
        panes: Sequence[Mapping[str, str]],
    ) -> tuple[Optional[str], str, Optional[str]]:
        """Resolve `(pane_id, window_id, sock)` using a pre-fetched `tmux list-panes -a` snapshot."""
        if not panes:
            return None, "", sock
        cfg = self._read_config()
        tmux_sess = str(meta.get("tmux_session") or cfg.get("tmux_session") or "curia").strip()
        has_explicit_sess = bool(str(meta.get("tmux_session") or "").strip())
        is_sec = name == "secretary" or str(meta.get("role") or "") == "secretary"
        role_hint = "secretary" if is_sec else "worker"

        def _fmt_line(p: Mapping[str, str]) -> str:
            return "\t".join((
                p["pane_id"],
                p["window_id"],
                p["role"],
                p["current_path"],
                p["start_command"],
            ))

        sec_lines = [
            _fmt_line(p)
            for p in panes
            if p["session_name"] == tmux_sess
            and (p["window_name"] == "secretary" or p["role"].lower() == "secretary")
        ]

        direct_pane = name if name.startswith("%") else str(meta.get("pane_id") or meta.get("pane") or "").strip()
        win_id = str(meta.get("local_window") or ("" if meta.get("host") else meta.get("window")) or "").strip()

        if direct_pane.startswith("%"):
            for p in panes:
                if p["pane_id"] != direct_pane:
                    continue
                sess_name = p["session_name"]
                pane_role = p["role"].lower()
                sess_ok = (
                    sess_name == tmux_sess
                    if (sock is None and not name.startswith("%"))
                    else (not has_explicit_sess or sess_name == tmux_sess)
                )
                role_ok = name.startswith("%") or pane_role not in _AUXILIARY_PANE_ROLES
                if sess_ok and role_ok:
                    eff_sess = sess_name or tmux_sess
                    eff_sec_lines = (
                        sec_lines
                        if eff_sess == tmux_sess
                        else [
                            _fmt_line(sp)
                            for sp in panes
                            if sp["session_name"] == eff_sess
                            and (sp["window_name"] == "secretary" or sp["role"].lower() == "secretary")
                        ]
                    )
                    if sock is not None or self._default_tmux_matches_home(
                        eff_sess,
                        [_fmt_line(p)],
                        secretary_pane_lines=eff_sec_lines,
                    ):
                        return direct_pane, p["window_id"] or win_id, sock
                break

        if name.startswith("%"):
            return None, "", sock

        candidates: list[str] = []
        local_win = str(meta.get("local_window") or "").strip()
        raw_win = str(meta.get("window") or "").strip()
        host_str = str(meta.get("host") or "").strip()
        host_alias = str(meta.get("host_alias") or "").strip()

        if local_win:
            candidates.append(f"={tmux_sess}:{local_win}" if ":" not in local_win and not local_win.startswith("%") else local_win)
        if raw_win and not host_str:
            if has_explicit_sess and ":" not in raw_win and not raw_win.startswith("%"):
                candidates.append(f"={tmux_sess}:{raw_win}")
            else:
                candidates.append(raw_win)
        if host_str and host_alias:
            candidates.append(f"={tmux_sess}:{name}@{host_alias}")
        candidates.append(f"={tmux_sess}:{name}")

        seen_cands: set[str] = set()
        for cand in candidates:
            if not cand or cand in seen_cands:
                continue
            seen_cands.add(cand)
            cand_sess: Optional[str] = None
            cand_win = cand
            if ":" in cand:
                s_part, w_part = cand.split(":", 1)
                cand_sess = s_part.lstrip("=")
                cand_win = w_part
            filtered_lines: list[str] = []
            for p in panes:
                if cand_sess is not None and p["session_name"] != cand_sess:
                    continue
                if (sock is None or has_explicit_sess) and p["session_name"] != tmux_sess:
                    continue
                if p["window_id"] == cand_win or p["window_name"] == cand_win or p["pane_id"] == cand_win:
                    filtered_lines.append(_fmt_line(p))
            if not filtered_lines:
                continue
            if sock is None and not self._default_tmux_matches_home(
                tmux_sess,
                filtered_lines,
                secretary_pane_lines=sec_lines,
            ):
                continue
            pid, wid = _pick_agent_pane(filtered_lines, role_hint=role_hint, fallback_win_id=win_id)
            if pid:
                return pid, wid, sock
        return None, "", sock

    def _resolve_cli_tmux_target(
        self,
        name: str,
        meta: Mapping[str, Any],
    ) -> tuple[Optional[str], str, Optional[str]]:
        """Resolve `(pane_id, window_id, socket_name)` via `tmux` CLI for both isolated
        `-L <tmux_socket>` workers and real local sessions on the default tmux socket."""
        sock = _validate_sim_socket_name(meta.get("tmux_socket"))
        if not shutil.which("tmux"):
            return None, "", sock
        if sock is None and self.sim_tmux_socket is not None:
            return None, "", None

        poll_cache = getattr(self._poll_tmux_panes_local, "cache", None)
        if poll_cache is not None:
            if sock not in poll_cache:
                now_m = time.monotonic()
                cached_entry = self._tmux_pane_index_cache.get(sock)
                if (
                    cached_entry is not None
                    and self._poll_tmux_index_ttl_sec > 0.0
                    and (now_m - cached_entry[0]) < self._poll_tmux_index_ttl_sec
                ):
                    poll_cache[sock] = cached_entry[1]
                else:
                    fresh = self._list_cli_tmux_panes_all(sock)
                    poll_cache[sock] = fresh
                    if fresh is not None:
                        self._tmux_pane_index_cache[sock] = (now_m, fresh)
            batch_panes = poll_cache[sock]
            if batch_panes is not None:
                return self._resolve_cli_tmux_target_from_index(name, meta, sock, batch_panes)

        cfg = self._read_config()
        tmux_sess = str(meta.get("tmux_session") or cfg.get("tmux_session") or "curia").strip()
        has_explicit_sess = bool(str(meta.get("tmux_session") or "").strip())
        is_sec = name == "secretary" or str(meta.get("role") or "") == "secretary"
        role_hint = "secretary" if is_sec else "worker"
        fmt = "#{session_name}\t#{pane_id}\t#{window_id}\t#{@curia-role}\t#{pane_current_path}\t#{pane_start_command}"

        direct_pane = name if name.startswith("%") else str(meta.get("pane_id") or meta.get("pane") or "").strip()
        win_id = str(meta.get("local_window") or ("" if meta.get("host") else meta.get("window")) or "").strip()

        if direct_pane.startswith("%"):
            probe = _tmux_cli_run(sock, "display-message", "-p", "-t", direct_pane, fmt, timeout=2.0)
            if probe.returncode == 0 and probe.stdout.strip():
                first = probe.stdout.splitlines()[0]
                parts = first.split("\t", 5)
                if len(parts) >= 3 and parts[1].strip() == direct_pane:
                    sess_name = parts[0].strip()
                    pane_role = parts[3].strip().lower() if len(parts) > 3 else ""
                    sess_ok = (
                        sess_name == tmux_sess
                        if (sock is None and not name.startswith("%"))
                        else (not has_explicit_sess or sess_name == tmux_sess)
                    )
                    role_ok = name.startswith("%") or pane_role not in _AUXILIARY_PANE_ROLES
                    if sess_ok and role_ok:
                        reordered = "\t".join(parts[1:])
                        if sock is not None or self._default_tmux_matches_home(sess_name or tmux_sess, [reordered]):
                            return direct_pane, parts[2].strip() or win_id, sock

        if name.startswith("%"):
            return None, "", sock

        candidates: list[str] = []
        local_win = str(meta.get("local_window") or "").strip()
        raw_win = str(meta.get("window") or "").strip()
        host_str = str(meta.get("host") or "").strip()
        host_alias = str(meta.get("host_alias") or "").strip()

        if local_win:
            candidates.append(f"={tmux_sess}:{local_win}" if ":" not in local_win and not local_win.startswith("%") else local_win)
        if raw_win and not host_str:
            if has_explicit_sess and ":" not in raw_win and not raw_win.startswith("%"):
                candidates.append(f"={tmux_sess}:{raw_win}")
            else:
                candidates.append(raw_win)
        if host_str and host_alias:
            candidates.append(f"={tmux_sess}:{name}@{host_alias}")
        candidates.append(f"={tmux_sess}:{name}")

        pane_fmt = "#{session_name}\t#{pane_id}\t#{window_id}\t#{@curia-role}\t#{pane_current_path}\t#{pane_start_command}"
        seen_cands: set[str] = set()
        for cand in candidates:
            if not cand or cand in seen_cands:
                continue
            seen_cands.add(cand)
            probe = _tmux_cli_run(sock, "list-panes", "-t", cand, "-F", pane_fmt, timeout=2.0)
            if probe.returncode != 0 or not probe.stdout.strip():
                continue
            filtered_lines: list[str] = []
            for raw_ln in probe.stdout.splitlines():
                ln = raw_ln.strip()
                if not ln:
                    continue
                if "\t" in ln:
                    lparts = ln.split("\t", 5)
                    if not lparts[0].strip().startswith("%"):
                        cand_sess = lparts[0].strip()
                        if (sock is None or has_explicit_sess) and cand_sess != tmux_sess:
                            continue
                        filtered_lines.append("\t".join(lparts[1:]))
                        continue
                filtered_lines.append(ln)
            if not filtered_lines:
                continue
            if sock is None and not self._default_tmux_matches_home(tmux_sess, filtered_lines):
                continue
            pid, wid = _pick_agent_pane(filtered_lines, role_hint=role_hint, fallback_win_id=win_id)
            if pid:
                return pid, wid, sock
        return None, "", sock

    def _resolve_socket_tmux_target(self, name: str, meta: Mapping[str, Any]) -> tuple[Optional[str], str, Optional[str]]:
        """Resolve `(pane_id, window_id, socket_name)` for a worker pinned to an isolated `-L <tmux_socket>`."""
        sock = _validate_sim_socket_name(meta.get("tmux_socket"))
        if not sock:
            return None, "", sock
        return self._resolve_cli_tmux_target(name, meta)

    def _build_remote_host(self, meta: Mapping[str, Any]) -> Optional[tuple[RemoteSessionHost, str]]:
        """Build `(RemoteSessionHost, remote_window)` for an SSH `--host` worker when its local
        mirror tab is unavailable."""
        host = str(meta.get("host") or "").strip()
        rwin = str(meta.get("window") or "").strip()
        if not host or not rwin or not shutil.which("ssh"):
            return None
        raw_st = str(meta.get("status") or meta.get("state") or "").strip().lower()
        if raw_st in _INACTIVE_WORKER_STATUSES:
            return None
        cfg = self._read_config()
        hosts_cfg = cfg.get("hosts") if isinstance(cfg.get("hosts"), Mapping) else {}
        alias = str(meta.get("host_alias") or "").strip()
        h_entry: Mapping[str, Any] = {}
        if alias and isinstance(hosts_cfg.get(alias), Mapping):
            h_entry = hosts_cfg[alias]
        else:
            for cand_entry in hosts_cfg.values():
                if isinstance(cand_entry, Mapping) and str(cand_entry.get("target") or "").strip() == host:
                    h_entry = cand_entry
                    break
        remote_sess = str(meta.get("remote_session") or h_entry.get("remote_session") or "curia-remote").strip()
        raw_opts = h_entry.get("ssh_options")
        ssh_opts = [str(o) for o in raw_opts] if isinstance(raw_opts, (list, tuple)) else ()
        port_val = h_entry.get("port")
        try:
            rhost = RemoteSessionHost(
                host,
                remote_session=remote_sess,
                control_dir=self.home / "ssh",
                identity_file=h_entry.get("identity_file"),
                port=int(port_val) if port_val is not None else None,
                ssh_options=ssh_opts,
            )
            return rhost, rwin
        except ValueError:
            return None

    # ---------- Standalone Interactive OS Shell PTY (`/api/shells`, `/ws/shell/<id>`) ----------

    def _resolve_registered_remote_host(
        self,
        requested_host: str,
        *,
        host_alias: str = "",
    ) -> tuple[RemoteSessionHost, str]:
        """Strictly resolve a requested remote host against registered `config.json['hosts']`
        and `registry.json['workers']` whitelists.

        Rejects option-injection strings (leading '-') or whitespace/control chars with ValueError
        (HTTP 400), and rejects unregistered hosts with PathAccessError (HTTP 403).
        """
        raw_req = str(requested_host or "").strip()
        validated_req = validate_ssh_host(_validate_ssh_target(raw_req))
        _ = host_alias  # Never trust caller-supplied alias for config lookup or privilege mapping

        cfg = self._read_config()
        hosts_cfg = cfg.get("hosts") if isinstance(cfg.get("hosts"), Mapping) else {}
        reg = self._read_registry()
        workers = reg.get("workers") if isinstance(reg.get("workers"), Mapping) else {}

        # Build canonical map of configured hosts from config.json
        configured_by_alias: dict[str, dict[str, Any]] = {}
        configured_by_target: dict[str, tuple[str, dict[str, Any]]] = {}
        for alias_k, entry in hosts_cfg.items():
            alias_s = str(alias_k or "").strip()
            if not alias_s:
                continue
            if isinstance(entry, str):
                target_s = entry.strip()
                norm = {"target": target_s}
            elif isinstance(entry, Mapping):
                target_s = str(entry.get("target") or alias_s).strip()
                norm = dict(entry)
                norm["target"] = target_s
            else:
                continue
            if not target_s:
                continue
            configured_by_alias[alias_s] = norm
            configured_by_target[target_s] = (alias_s, norm)

        matched_alias = ""
        matched_target = ""
        matched_entry: Mapping[str, Any] = {}

        if validated_req in configured_by_alias:
            matched_alias = validated_req
            matched_entry = configured_by_alias[validated_req]
            matched_target = str(matched_entry.get("target") or "").strip()
        elif validated_req in configured_by_target:
            matched_alias, matched_entry = configured_by_target[validated_req]
            matched_target = validated_req
        else:
            # Also permit hosts already registered on active/known workers in registry.json
            for meta in workers.values():
                if not isinstance(meta, Mapping):
                    continue
                w_host = str(meta.get("host") or "").strip()
                w_alias = str(meta.get("host_alias") or "").strip()
                if not w_host:
                    continue
                if validated_req == w_host or (w_alias and validated_req == w_alias):
                    matched_target = w_host
                    matched_alias = w_alias
                    if w_alias and w_alias in configured_by_alias:
                        matched_entry = configured_by_alias[w_alias]
                    elif matched_target in configured_by_target:
                        cfg_alias, matched_entry = configured_by_target[matched_target]
                        matched_alias = matched_alias or cfg_alias
                    break

        if not matched_target:
            raise PathAccessError(f"remote host {validated_req!r} is not registered")

        # Re-validate resolved target & SSH options via RemoteSessionHost (blocks leading '-' / bad chars)
        safe_target = validate_ssh_host(_validate_ssh_target(matched_target))
        raw_opts = matched_entry.get("ssh_options")
        ssh_opts = [str(o) for o in raw_opts] if isinstance(raw_opts, (list, tuple)) else ()
        port_val = matched_entry.get("port")
        remote_sess = str(matched_entry.get("remote_session") or "curia-remote").strip()
        rhost = RemoteSessionHost(
            safe_target,
            remote_session=remote_sess,
            control_dir=self.home / "ssh",
            identity_file=matched_entry.get("identity_file"),
            port=int(port_val) if port_val is not None else None,
            ssh_options=ssh_opts,
        )
        return rhost, matched_alias

    @staticmethod
    def _build_remote_shell_argv(rhost: RemoteSessionHost, remote_cwd: str = "") -> list[str]:
        """Build a hardened `ssh -tt` argv to launch a remote interactive login shell and safely `cd`."""
        cwd_str = str(remote_cwd or "").strip()
        if "\x00" in cwd_str or "\r" in cwd_str or "\n" in cwd_str:
            raise ValueError("invalid remote cwd: must not contain NUL or newline characters")

        remote_cmd = ""
        if cwd_str:
            if cwd_str == "~":
                cd_part = 'cd "$HOME"'
            elif cwd_str.startswith("~/"):
                cd_part = f'cd -- "$HOME"/{shlex.quote(cwd_str[2:])} 2>/dev/null || cd "$HOME"'
            else:
                cd_part = f'cd -- {shlex.quote(cwd_str)} 2>/dev/null || cd "$HOME"'
            remote_cmd = f'{cd_part}; exec "${{SHELL:-/bin/bash}}" -l'

        argv = [
            rhost.ssh_bin,
            "-tt",
            "-o", "ControlMaster=no",
            "-o", "ControlPath=none",
            "-o", f"ConnectTimeout={rhost.connect_timeout}",
            "-o", f"ServerAliveInterval={rhost.server_alive_interval}",
            "-o", f"ServerAliveCountMax={rhost.server_alive_count_max}",
            *rhost._ssh_conn_opts(),
            "--",
            rhost.ssh_target,
        ]
        if remote_cmd:
            argv.append(remote_cmd)
        return argv

    def list_shells(self) -> list[dict[str, Any]]:
        return self.shell_manager.list_shells()

    def create_shell(self, body: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(body, Mapping):
            raise ValueError("shell request body must be a JSON object")
        cwd = str(body.get("cwd") or "").strip()
        host = str(body.get("host") or "").strip()
        host_alias = str(body.get("host_alias") or "").strip()
        title = str(body.get("title") or body.get("name") or "").strip()
        cols = int(body.get("cols") or 120)
        rows = int(body.get("rows") or 36)

        if host:
            rhost, resolved_alias = self._resolve_registered_remote_host(host, host_alias=host_alias)
            if rhost.ssh_bin == "ssh" and not shutil.which("ssh"):
                raise ValueError("ssh binary is not available on this host")
            argv = self._build_remote_shell_argv(rhost, remote_cwd=cwd)
            sh = self.shell_manager.create_remote_shell(
                host=rhost.ssh_target,
                argv=argv,
                cwd=cwd,
                host_alias=resolved_alias,
                cols=cols,
                rows=rows,
                title=title or None,
            )
            return sh.to_dict()

        sh = self.shell_manager.create_local_shell(
            cwd=cwd or None,
            cols=cols,
            rows=rows,
            title=title or None,
        )
        return sh.to_dict()

    def delete_shell(self, shell_id: str) -> dict[str, Any]:
        sid = str(shell_id or "").strip()
        if not _SHELL_ID_RE.fullmatch(sid):
            raise ValueError(f"invalid shell id: {shell_id!r}")
        if not self.shell_manager.delete_shell(sid):
            raise KeyError(f"unknown interactive shell: {sid!r}")
        return {"ok": True, "id": sid}

    def _resolve_tmux_target(self, name: str) -> tuple[Optional[str], str]:
        """Resolve `(pane_id, window_id)` for session `<name>` when `tmux_bridge` is connected."""
        if name.startswith("%"):
            if not _PANE_ID_RE.fullmatch(name):
                raise ValueError(f"invalid tmux pane id: {name!r}")
            return name, ""
        meta = self._session_meta(name)
        worker_sock = _validate_sim_socket_name(meta.get("tmux_socket"))
        if worker_sock is not None and not self._bridge_matches_meta(meta):
            # Never let the default-server bridge resolve or touch an isolated `-L <sock>` pane/window.
            return None, ""
        pane_id = str(meta.get("pane_id") or meta.get("pane") or "").strip()
        local_win = str(meta.get("local_window") or "").strip()
        raw_win = str(meta.get("window") or "").strip()
        host_str = str(meta.get("host") or "").strip()
        host_alias = str(meta.get("host_alias") or "").strip()
        win_id = local_win or ("" if host_str else raw_win)
        if pane_id.startswith("%"):
            return pane_id, win_id if win_id.startswith("@") else (raw_win if raw_win.startswith("@") else "")

        if self.tmux_bridge is None or not self.tmux_bridge.connected:
            return (pane_id or win_id or raw_win or None), (win_id or raw_win)

        cfg = self._read_config()
        tmux_sess = str(meta.get("tmux_session") or cfg.get("tmux_session") or "curia")
        is_sec = name == "secretary" or str(meta.get("role") or "") == "secretary"
        role_hint = "secretary" if is_sec else "worker"
        candidates: list[str] = []
        if local_win:
            candidates.append(f"={tmux_sess}:{local_win}" if ":" not in local_win and not local_win.startswith("%") else local_win)
        if raw_win and not host_str:
            if meta.get("tmux_session") and ":" not in raw_win and not raw_win.startswith("%"):
                candidates.append(f"={tmux_sess}:{raw_win}")
            else:
                candidates.append(raw_win)
        elif raw_win:
            candidates.append(raw_win)
        if host_str and host_alias:
            candidates.append(f"{tmux_sess}:{name}@{host_alias}")
        candidates.append(f"{tmux_sess}:{name}")
        for cand in candidates:
            with contextlib.suppress(TmuxControlError, ValueError):
                raw = self.tmux_bridge.send_command(
                    f'list-panes -t "{cand}" -F "#{{pane_id}}\t#{{window_id}}\t#{{@curia-role}}"',
                    timeout=2.0,
                )
                if raw.strip():
                    pid, wid = _pick_agent_pane(
                        raw.splitlines(),
                        role_hint=role_hint,
                        fallback_win_id=win_id or raw_win,
                    )
                    if pid:
                        return pid, wid
        return None, ""

    # ---------- Aggregated Domain Operations ----------

    def list_workers(self, *, reg: Optional[Mapping[str, Any]] = None) -> list[dict[str, Any]]:
        reg = reg if reg is not None else self._read_registry()
        reg_workers = reg.get("workers") if isinstance(reg, Mapping) else {}
        if not isinstance(reg_workers, dict):
            reg_workers = {}

        pty_by_name: dict[str, dict[str, Any]] = {}
        pty_sessions = self.pty_host.list_sessions()
        for s in pty_sessions:
            pty_by_name[s["name"]] = s

        result: list[dict[str, Any]] = []
        seen: set[str] = set()
        for name, meta in reg_workers.items():
            if not isinstance(meta, dict):
                continue
            seen.add(name)
            ps = pty_by_name.get(name)
            raw_st = str(meta.get("status") or meta.get("state") or "").lower()
            alive = ps["alive"] if ps else (raw_st not in ("shelved", "closed", "archived", "exited"))
            discuss = bool(meta.get("discuss")) or str(meta.get("mode") or "").lower() == "discuss"
            result.append({
                "name": name,
                "session_id": ps["id"] if ps else (meta.get("window") or name),
                "dir": meta.get("dir") or (ps["cwd"] if ps else ""),
                "agent": meta.get("agent") or "claude",
                "model": meta.get("model") or "",
                "state": meta.get("state") or meta.get("status") or ("running" if alive else "shelved"),
                "status": meta.get("status") or meta.get("state") or ("running" if alive else "shelved"),
                "alive": bool(alive),
                "has_pty": ps is not None,
                "pty": ps,
                "discuss": discuss,
                "delegated_by": meta.get("for") or meta.get("delegated_by") or "",
                "host": meta.get("host") or "",
                "simulated": bool(meta.get("simulated")),
            })

        for s in pty_sessions:
            if s["name"] in seen:
                continue
            result.append({
                "name": s["name"],
                "session_id": s["id"],
                "dir": s["cwd"],
                "agent": "pty",
                "model": "",
                "state": "running" if s["alive"] else "exited",
                "status": "running" if s["alive"] else "exited",
                "alive": bool(s["alive"]),
                "has_pty": True,
                "pty": s,
                "discuss": False,
                "delegated_by": "",
                "host": "",
            })
        return result

    def _effective_claude_dirs(self, cfg: Mapping[str, Any]) -> list[Path]:
        dirs: list[Path] = [self.transcripts.claude_dir]
        raw_cdir = str(cfg.get("claude_config_dir") or "").strip()
        if raw_cdir:
            p = Path(os.path.expanduser(raw_cdir))
            if p not in dirs:
                dirs.append(p)
        return dirs

    @staticmethod
    def _extract_session_id(meta: Mapping[str, Any]) -> str:
        return str(
            meta.get("agy_conv_id")
            or meta.get("conv_id")
            or meta.get("conversation_id")
            or meta.get("claude_session_id")
            or meta.get("codex_session_id")
            or meta.get("session")
            or meta.get("session_id")
            or ""
        ).strip()

    def _collect_session_metrics(
        self,
        meta: Mapping[str, Any],
        cfg: Mapping[str, Any],
        *,
        model_override: str = "",
    ) -> dict[str, Any]:
        engine = str(meta.get("engine") or meta.get("agent") or "claude").strip().lower()
        sid = self._extract_session_id(meta)
        raw_tp = str(meta.get("transcript_path") or "").strip()
        tpath = Path(raw_tp) if raw_tp else None
        claude_dirs = self._effective_claude_dirs(cfg)
        codex_dirs: list[Path] = [self.transcripts.codex_dir]
        if meta.get("codex_dir"):
            codex_dirs.insert(0, Path(str(meta["codex_dir"])))
        claude_settings = next(
            (d / "settings.json" for d in claude_dirs if (d / "settings.json").is_file()),
            None,
        )
        return self.usage_metrics.collect_session_metrics(
            engine=engine,
            session_id=sid,
            model=model_override or str(meta.get("model") or ""),
            transcript_path=tpath,
            agy_dir=self.transcripts.agy_dir,
            claude_dirs=claude_dirs,
            codex_dirs=codex_dirs,
            claude_settings_path=claude_settings,
            extra_roots=[self.home],
        )

    def _collect_today_usage(
        self,
        cfg: Mapping[str, Any],
        reg: Mapping[str, Any],
        sec_meta: Mapping[str, Any],
    ) -> dict[str, Any]:
        sources: list[dict[str, Any]] = []
        sec_sid = self._extract_session_id(sec_meta)
        sec_tp = str(sec_meta.get("transcript_path") or "").strip()
        if sec_sid or sec_tp:
            sources.append({
                "engine": str(sec_meta.get("engine") or sec_meta.get("agent") or "claude"),
                "session_id": sec_sid,
                "transcript_path": sec_tp,
            })
        marker_sid = self._read_secretary_session_marker()
        if marker_sid and marker_sid != sec_sid:
            sources.append({
                "engine": str(sec_meta.get("engine") or cfg.get("secretary_agent") or "claude"),
                "session_id": marker_sid,
            })
        reg_workers = reg.get("workers") if isinstance(reg.get("workers"), dict) else {}
        for meta in reg_workers.values():
            if not isinstance(meta, dict):
                continue
            sid = self._extract_session_id(meta)
            tp = str(meta.get("transcript_path") or "").strip()
            if not sid and not tp:
                continue
            item: dict[str, Any] = {
                "engine": str(meta.get("agent") or meta.get("engine") or "claude"),
                "session_id": sid,
                "transcript_path": tp,
            }
            if meta.get("codex_dir"):
                item["codex_dir"] = str(meta["codex_dir"])
            sources.append(item)

        custom_prices = cfg.get("prices") if isinstance(cfg.get("prices"), dict) else None
        return self.usage_metrics.collect_today_summary(
            home=self.home,
            session_sources=sources,
            agy_dir=self.transcripts.agy_dir,
            claude_dirs=self._effective_claude_dirs(cfg),
            codex_dirs=[self.transcripts.codex_dir],
            custom_prices=custom_prices,
        )

    def list_sessions(
        self,
        *,
        cfg: Optional[Mapping[str, Any]] = None,
        reg: Optional[Mapping[str, Any]] = None,
        sec_meta: Optional[Mapping[str, Any]] = None,
    ) -> list[dict[str, Any]]:
        """Build unified Daemon v1 `SessionSummary[]` (secretary + active + shelved + PTY)."""
        cfg = cfg if cfg is not None else self._read_config()
        reg = reg if reg is not None else self._read_registry()
        tmux_sess = str(cfg.get("tmux_session") or "curia")
        reg_workers = reg.get("workers") if isinstance(reg.get("workers"), dict) else {}

        # Compute children mapping from delegated_by / for / parent
        children_map: dict[str, list[str]] = {}
        for wname, meta in reg_workers.items():
            if not isinstance(meta, dict):
                continue
            parent = str(meta.get("delegated_by") or meta.get("for") or meta.get("parent") or "").strip()
            if parent:
                children_map.setdefault(parent, []).append(wname)

        pty_by_name = {s["name"]: s for s in self.pty_host.list_sessions()}
        sessions: list[dict[str, Any]] = []

        # 1. Secretary session
        sec_meta = dict(sec_meta) if sec_meta is not None else self._session_meta("secretary")
        sec_snap = self.secretary.status_snapshot() if self.secretary is not None else {}
        sec_busy = bool(sec_snap.get("busy")) or sec_meta.get("status") == "running"
        sec_cli_pane, _, _ = (
            self._resolve_cli_tmux_target("secretary", sec_meta)
            if "secretary" not in pty_by_name and not (self.tmux_bridge and self.tmux_bridge.connected)
            else (None, "", None)
        )
        sec_has_pty = (
            ("secretary" in pty_by_name)
            or bool(self.tmux_bridge and self.tmux_bridge.connected)
            or bool(sec_cli_pane)
        )
        sec_model = str(sec_snap.get("model") or sec_meta.get("model") or "")
        sec_metrics = self._collect_session_metrics(sec_meta, cfg, model_override=sec_model)
        sec_tui = self._last_tui_states.get("secretary") or {}
        sec_dialog = sec_tui.get("prompt_dialog")
        sec_has_dialog = _dialog_requires_user_attention(sec_dialog)
        sec_entry: dict[str, Any] = {
            "name": "secretary",
            "role": "secretary",
            "engine": str(sec_meta.get("engine") or "claude"),
            "model": sec_model,
            "status": "waiting_permission" if sec_has_dialog else ("running" if sec_busy else "idle"),
            "dir": str(sec_meta.get("dir") or self.home),
            "repo_name": _infer_repo_name(str(sec_meta.get("dir") or self.home)) or "curia",
            "children": children_map.get("secretary", []),
            "has_pty": sec_has_pty,
            "pending_dialog": sec_has_dialog,
            "prompt_dialog": sec_dialog,
            "summary": "Secretary coordinator",
            "ssh_attach_cmd": f"tmux attach -t {tmux_sess}",
            **sec_metrics,
        }
        if sec_has_dialog:
            sec_entry["needs_user"] = True
        sessions.append(sec_entry)

        # 2. Registry workers (active + shelved)
        seen: set[str] = {"secretary"}
        for name, meta in reg_workers.items():
            if not isinstance(meta, dict):
                continue
            seen.add(name)
            ps = pty_by_name.get(name)
            raw_st = str(meta.get("status") or meta.get("state") or "").lower()
            alive = ps["alive"] if ps else (raw_st not in ("shelved", "closed", "archived", "exited"))
            cached_tui = self._last_tui_states.get(name) or {}
            w_dialog = cached_tui.get("prompt_dialog")
            has_dialog = _dialog_requires_user_attention(w_dialog)
            status = _map_worker_status(meta, alive=alive, has_dialog=has_dialog)
            wdir = str(meta.get("dir") or (ps["cwd"] if ps else ""))
            host = str(meta.get("host") or "")
            discuss = bool(meta.get("discuss")) or str(meta.get("mode") or "").lower() == "discuss"
            delegated_by = str(meta.get("delegated_by") or meta.get("for") or meta.get("parent") or "")
            remote_sess = str(meta.get("remote_session") or tmux_sess)
            sock_name = _validate_sim_socket_name(meta.get("tmux_socket"))
            eff_sess = str(meta.get("tmux_session") or tmux_sess)
            sock_prefix = f"-L {sock_name} " if sock_name else ""
            attach_cmd = (
                f'ssh -t {host} "tmux attach -t {remote_sess}:{name}"'
                if host
                else f"tmux {sock_prefix}attach -t {eff_sess}:{name}"
            )
            w_metrics = self._collect_session_metrics(meta, cfg)
            entry: dict[str, Any] = {
                "name": name,
                "role": "worker",
                "engine": str(meta.get("agent") or "claude"),
                "model": str(meta.get("model") or ""),
                "status": status,
                "dir": wdir,
                "repo_name": _infer_repo_name(wdir),
                "discuss": discuss,
                "delegated_by": delegated_by,
                "children": children_map.get(name, []),
                "has_pty": (
                    (ps is not None)
                    or (
                        status not in ("shelved", "exited")
                        and (
                            self._bridge_matches_meta(meta)
                            or bool(meta.get("window") or meta.get("local_window") or meta.get("pane_id"))
                        )
                    )
                ),
                "pending_dialog": has_dialog,
                "prompt_dialog": w_dialog,
                "last_activity_at": str(meta.get("last_report_at") or meta.get("shelved_at") or meta.get("started_at") or ""),
                "summary": str(meta.get("last_summary") or meta.get("shelved_note") or meta.get("task") or "")[:200],
                "ssh_attach_cmd": attach_cmd,
                **w_metrics,
            }
            raw_state_val = str(meta.get("status") or meta.get("state") or "").strip()
            if raw_state_val:
                entry["raw_state"] = raw_state_val
            if bool(meta.get("needs_user")) or has_dialog:
                entry["needs_user"] = True
            sub_counts = self._last_subtask_counts.get(name)
            if sub_counts and sub_counts[0] > 0:
                entry["subtask_count"] = sub_counts[0]
                entry["active_subtask_count"] = sub_counts[1]
            if host:
                entry["host"] = host
            if meta.get("simulated"):
                entry["simulated"] = True
                if meta.get("sim_scenario"):
                    entry["sim_scenario"] = str(meta["sim_scenario"])
            if meta.get("branch"):
                entry["branch"] = str(meta["branch"])
            wt = _infer_worktree_name(wdir)
            if wt:
                entry["worktree_name"] = wt
            sessions.append(entry)

        # 3. Standalone PTY sessions not in registry.json
        for name, ps in pty_by_name.items():
            if name in seen:
                continue
            wdir = str(ps.get("cwd") or "")
            pty_tui = self._last_tui_states.get(name) or {}
            pty_dialog = pty_tui.get("prompt_dialog")
            pty_has_dialog = _dialog_requires_user_attention(pty_dialog)
            pty_entry: dict[str, Any] = {
                "name": name,
                "role": "worker",
                "engine": "pty",
                "model": "",
                "status": "waiting_permission" if pty_has_dialog else ("running" if ps.get("alive") else "exited"),
                "dir": wdir,
                "repo_name": _infer_repo_name(wdir),
                "discuss": False,
                "delegated_by": "",
                "children": [],
                "has_pty": True,
                "pending_dialog": pty_has_dialog,
                "prompt_dialog": pty_dialog,
                "summary": "",
                "context_pct": None,
                "context_tokens": None,
                "context_window": None,
                "cache_hit_rate": None,
                "tokens_total": None,
                "token_breakdown": None,
            }
            if pty_has_dialog:
                pty_entry["needs_user"] = True
            sessions.append(pty_entry)

        return sessions

    def list_decisions(self, *, queue_data: Optional[Mapping[str, Any]] = None) -> list[dict[str, Any]]:
        items = _parse_queue_md(self.home, store=self.queue_store, queue_data=queue_data)
        if self.secretary is not None:
            for d in self.secretary.list_decisions():
                if d.get("status") == "pending":
                    items.insert(0, {**d, "source": "direct_secretary"})
        return items

    def list_todos(self, *, notices_data: Optional[Mapping[str, Any]] = None) -> list[dict[str, Any]]:
        return _parse_notices_md(self.home, store=self.queue_store, notices_data=notices_data)

    def _write_legacy_watch_event_file(
        self,
        session_name: str,
        watch_text: str,
        *,
        watch_kind: str,
        source: str,
        target_addr: str,
    ) -> int:
        """Atomically persist an `events/NNNNNN.json` envelope under `events.lock` + `events-state.json`
        and ring the AF_UNIX doorbell so `curia watch` / PreInvocation hooks wake immediately."""
        is_sec = session_name == "secretary"
        ev_home = self.home if is_sec else (self.home / "workers" / session_name)
        ev_home.mkdir(parents=True, exist_ok=True)
        ev_dir = ev_home / "events"
        ev_dir.mkdir(parents=True, exist_ok=True)
        lock_path = ev_home / "events.lock"
        state_path = ev_home / "events-state.json"
        fp = hashlib.sha256(" ".join(watch_text.strip().split()).encode("utf-8")).hexdigest()[:32]

        with _STATE_FILE_LOCK:
            with open(lock_path, "a+", encoding="utf-8") as lock_fh:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
                try:
                    raw_st = _read_json_file(state_path, {})
                    seq = int(raw_st.get("seq") or 0) if isinstance(raw_st, dict) else 0
                    acked = int(raw_st.get("acked") or 0) if isinstance(raw_st, dict) else 0
                    disk_max = 0
                    for p in ev_dir.glob("*.json"):
                        if p.stem.isdigit():
                            disk_max = max(disk_max, int(p.stem))
                            rec = _read_json_file(p, None)
                            if isinstance(rec, dict) and rec.get("fp") == fp and rec.get("status") in ("new", "delivered"):
                                return int(rec.get("id") or int(p.stem))
                    next_id = max(seq, disk_max) + 1
                    while (ev_dir / f"{next_id:06d}.json").exists():
                        next_id += 1

                    st_tmp = _unique_tmp_path(state_path)
                    st_tmp.write_text(json.dumps({"seq": next_id, "acked": acked}), encoding="utf-8")
                    st_tmp.replace(state_path)

                    envelope = build_envelope(
                        next_id,
                        at=_utc_now_iso(),
                        kind=watch_kind,
                        fp=fp,
                        text=watch_text,
                        event_home=ev_home,
                        source=source,
                        target=target_addr,
                        wake_policy="immediate",
                        limit_bytes=BLOB_OFFLOAD_BYTES,
                    )
                    ev_path = ev_dir / f"{next_id:06d}.json"
                    ev_tmp = _unique_tmp_path(ev_path)
                    ev_tmp.write_text(json.dumps(envelope, ensure_ascii=False), encoding="utf-8")
                    ev_tmp.replace(ev_path)
                finally:
                    with contextlib.suppress(OSError):
                        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)

        with contextlib.suppress(Exception):
            ring_doorbell(ev_home)
        return next_id

    def _enqueue_watch_event(
        self,
        session_name: str,
        text: str,
        *,
        source: str = "user:desktop",
        kind: Optional[str] = None,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> dict[str, Any]:
        """Enqueue a message into BOTH `UmbSqliteStore` (`umb.db`) AND the session's file-backed
        `events/NNNNNN.json` (plus `alerts/` for Claude Code secretary) so running `curia watch`
        listeners and PreInvocation hooks always receive it immediately without orphaned `umb.db` rows."""
        safe_name = _validate_worker_name(session_name)
        is_sec = safe_name == "secretary"
        eff_meta = meta if meta is not None else self._session_meta(safe_name)
        engine = str(eff_meta.get("engine") or eff_meta.get("agent") or "claude").strip().lower()
        target_addr = "secretary" if is_sec else f"worker:{safe_name}"
        ev_kind = kind or ("user_message" if is_sec else "send")

        if source.startswith("user:"):
            watch_text = f"[curia] 用户从桌面端发来的消息：\n{text}"
            watch_kind = "message"
        elif not is_sec:
            watch_text = f"[curia] 秘书转来的消息（不是用户在你窗口里打的字）：\n{text}"
            watch_kind = "message"
        else:
            watch_text = text
            watch_kind = "error" if ev_kind == "error" else "notice"

        legacy_id: Optional[int] = None
        if is_sec and engine in ("claude", "ttadk"):
            alerts_dir = self.home / "alerts"
            alerts_dir.mkdir(parents=True, exist_ok=True)
            alert_file = alerts_dir / f"{time.time_ns()}.txt"
            alert_tmp = _unique_tmp_path(alert_file)
            alert_tmp.write_text(text.rstrip() + "\n", encoding="utf-8")
            alert_tmp.replace(alert_file)
        elif is_sec or engine == "agy" or (self.home / "workers" / safe_name).is_dir():
            legacy_id = self._write_legacy_watch_event_file(
                safe_name,
                watch_text,
                watch_kind=watch_kind,
                source=source,
                target_addr=target_addr,
            )

        ev = self.umb.publish(
            text,
            source=source,
            target=target_addr,
            kind=ev_kind,
            wake_policy="immediate",
            enforce_acl=False,
            ring=legacy_id is None,
            legacy_file_id=legacy_id,
        )
        return ev

    def _has_active_agy_watch(
        self,
        session_name: str,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> bool:
        """Return True iff an active `curia watch` process holds `events-watch.lock` for
        `session_name` (matching the active conversation ID when recorded)."""
        ev_home = self.home if session_name == "secretary" else (self.home / "workers" / session_name)
        lock_path = ev_home / "events-watch.lock"
        if not lock_path.exists():
            return False
        try:
            with open(lock_path, "a+", encoding="utf-8") as lock_fh:
                try:
                    fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    want_conv = str(
                        (meta or {}).get("agy_conv_id")
                        or (meta or {}).get("session")
                        or ""
                    ).strip()
                    if want_conv:
                        with contextlib.suppress(OSError, ValueError, TypeError):
                            lock_fh.seek(0)
                            raw = lock_fh.read().strip()
                            if raw:
                                lmeta = json.loads(raw)
                                if isinstance(lmeta, dict):
                                    holder_conv = str(
                                        lmeta.get("conv") or lmeta.get("conversation_id") or ""
                                    ).strip()
                                    if holder_conv and holder_conv != want_conv:
                                        return False
                    return True
                with contextlib.suppress(OSError):
                    fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
        except OSError:
            return False
        return False

    def _has_pending_transcript_ask_question(
        self,
        safe_name: str,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> bool:
        """Return True if the session's transcript tail has an unanswered `ask_question`
        (agy) or `AskUserQuestion` (claude/ttadk) tool call, closing the race window before
        the TUI dialog finishes rendering or if screen projection misses it."""
        eff_meta = meta if meta is not None else self._session_meta(safe_name)
        src, tpath = self._resolve_transcript_source(safe_name, eff_meta)
        if src in ("agy", "claude") and isinstance(tpath, Path):
            questions = _read_pending_ask_questions_from_transcript(src, tpath)
            if questions:
                return True
        return False

    def _pane_guard(
        self,
        safe_name: str,
        screen: Optional[str],
        *,
        engine: str,
        meta: Optional[Mapping[str, Any]] = None,
        force: bool = False,
        via: Optional[str] = None,
        extra: Optional[Mapping[str, Any]] = None,
        error_msg: Optional[str] = None,
        proj_out: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        """Shared pane safety guard before injecting text or Enter into any live terminal.

        - Active prompt dialog (`prompt_dialog` or `status == "waiting_permission"`) OR
          unanswered `ask_question` / `AskUserQuestion` at the transcript tail:
          ALWAYS blocked (`reason="dialog_active"`), even when `force=True`.
        - Unsent user draft (`has_user_draft`):
          Blocked (`reason="user_draft_present"`) unless `force=True`.
        """
        base: dict[str, Any] = {"ok": False, "session": safe_name}
        if via:
            base["via"] = via
        if extra:
            base.update(extra)

        proj: Optional[dict[str, Any]] = None
        if screen is not None:
            raw_proj = self.tui_projector.project(screen, engine=engine)
            if isinstance(raw_proj, dict):
                proj = raw_proj
                if proj_out is not None:
                    proj_out.update(raw_proj)

        dialog_from_screen = bool(
            proj is not None
            and (proj.get("prompt_dialog") or proj.get("status") == "waiting_permission")
        )
        dialog_from_transcript = False
        if not dialog_from_screen:
            dialog_from_transcript = self._has_pending_transcript_ask_question(safe_name, meta=meta)

        if dialog_from_screen or dialog_from_transcript:
            return {
                **base,
                "reason": "dialog_active",
                "error": error_msg
                or "Target terminal has an active prompt dialog; resolve or skip it before sending input",
            }

        if not force and proj is not None and proj.get("has_user_draft"):
            return {
                **base,
                "reason": "user_draft_present",
                "draft": proj.get("user_draft_text", ""),
            }

        return None

    def _deliver_text(
        self,
        session_name: str,
        text: str,
        *,
        submit: bool = True,
        force: bool = False,
        source: str = "user:desktop",
        kind: Optional[str] = None,
    ) -> dict[str, Any]:
        """Deliver text to a session via Direct Secretary, live PTY, TmuxControlBridge,
        local/socket `tmux` CLI, remote SSH tmux, or durable UMB + `events/*.json` watch queue."""
        safe_name = _validate_worker_name(session_name)
        self._wake_poller(safe_name)

        if safe_name == "secretary" and self.secretary is not None:
            reply = self.secretary.handle_user_message(text)
            return {"ok": True, "via": "direct_secretary", "session": safe_name, "reply": reply}

        meta = self._session_meta(safe_name)
        engine = str(meta.get("engine") or meta.get("agent") or "claude").strip().lower()

        sess = self.pty_host.get_session(safe_name)
        if sess is not None and sess.is_alive():
            pty_screen: Optional[str] = None
            if hasattr(sess, "capture_screen"):
                with contextlib.suppress(Exception):
                    pty_screen = sess.capture_screen(lines=80)
            blocked = self._pane_guard(
                safe_name,
                pty_screen,
                engine=engine,
                meta=meta,
                force=force,
                via="pty",
            )
            if blocked is not None:
                return blocked
            sess.send_input(text, bracketed_paste=True, submit=submit)
            return {"ok": True, "via": "pty", "session": safe_name}

        if self._bridge_matches_meta(meta):
            pane_target, _ = self._resolve_tmux_target(safe_name)
            if pane_target:
                screen = self.tmux_bridge.capture_pane(pane_target, join_wrapped=True, keep_ansi=True)
                proj_snapshot: dict[str, Any] = {}
                blocked = self._pane_guard(
                    safe_name,
                    screen,
                    engine=engine,
                    meta=meta,
                    force=force,
                    via="tmux_cc",
                    proj_out=proj_snapshot,
                )
                if blocked is not None:
                    if (
                        blocked.get("reason") == "user_draft_present"
                        and engine == "agy"
                        and not force
                        and self._has_active_agy_watch(safe_name, meta)
                    ):
                        ev = self._enqueue_watch_event(safe_name, text, source=source, kind=kind, meta=meta)
                        return {"ok": True, "via": "watch_queue", "session": safe_name, "event": ev}
                    return blocked

                def _bridge_guard(_tgt: str) -> dict[str, Any]:
                    if force:
                        return {
                            "prompt_dialog": proj_snapshot.get("prompt_dialog"),
                            "status": proj_snapshot.get("status"),
                            "has_user_draft": False,
                            "user_draft_text": "",
                        }
                    return proj_snapshot

                res = self.tmux_bridge.inject_text(
                    pane_target,
                    text,
                    submit=submit,
                    check_draft_fn=_bridge_guard,
                )
                if not res.get("ok"):
                    if (
                        res.get("reason") == "user_draft_present"
                        and engine == "agy"
                        and not force
                        and self._has_active_agy_watch(safe_name, meta)
                    ):
                        ev = self._enqueue_watch_event(safe_name, text, source=source, kind=kind, meta=meta)
                        return {"ok": True, "via": "watch_queue", "session": safe_name, "event": ev}
                    out_err: dict[str, Any] = {
                        "ok": False,
                        "via": "tmux_cc",
                        "session": safe_name,
                        "reason": res.get("reason", "inject_failed"),
                    }
                    if res.get("draft"):
                        out_err["draft"] = res.get("draft", "")
                    if res.get("error"):
                        out_err["error"] = res.get("error")
                    return out_err
                return {"ok": True, "via": "tmux_cc", "session": safe_name, "target": pane_target}
        elif shutil.which("tmux"):
            pane_target, _, eff_sock = self._resolve_cli_tmux_target(safe_name, meta)
            if pane_target:
                cap = _tmux_cli_run(eff_sock, "capture-pane", "-p", "-J", "-e", "-t", pane_target, timeout=5.0)
                screen = cap.stdout if cap.returncode == 0 else None
                blocked = self._pane_guard(
                    safe_name,
                    screen,
                    engine=engine,
                    meta=meta,
                    force=force,
                    via="tmux_cli",
                )
                if blocked is not None:
                    if (
                        blocked.get("reason") == "user_draft_present"
                        and engine == "agy"
                        and not force
                        and self._has_active_agy_watch(safe_name, meta)
                    ):
                        ev = self._enqueue_watch_event(safe_name, text, source=source, kind=kind, meta=meta)
                        return {"ok": True, "via": "watch_queue", "session": safe_name, "event": ev}
                    return blocked
                buf_name = f"curia-send-{secrets.token_hex(4)}"
                load_r = _tmux_cli_run(eff_sock, "load-buffer", "-b", buf_name, "-", input_text=text, timeout=5.0)
                if load_r.returncode == 0:
                    paste_r = _tmux_cli_run(
                        eff_sock, "paste-buffer", "-p", "-d", "-b", buf_name, "-t", pane_target, timeout=5.0
                    )
                    if paste_r.returncode == 0:
                        if submit:
                            time.sleep(0.08)
                            _tmux_cli_run(eff_sock, "send-keys", "-t", pane_target, "Enter", timeout=5.0)
                        return {"ok": True, "via": "tmux_cli", "session": safe_name, "target": pane_target}
                    with contextlib.suppress(Exception):
                        _tmux_cli_run(eff_sock, "delete-buffer", "-b", buf_name, timeout=2.0)

        # Remote `--host` SSH tmux fallback when local mirror window is absent
        rhost_pair = self._build_remote_host(meta)
        if rhost_pair is not None:
            rhost, rwin = rhost_pair
            with contextlib.suppress(Exception):
                if rhost.is_alive(rwin):
                    rscreen = rhost.capture_screen(rwin, lines=60, timeout=5.0)
                    blocked = self._pane_guard(
                        safe_name,
                        rscreen,
                        engine=engine,
                        meta=meta,
                        force=force,
                        via="ssh_tmux",
                    )
                    if blocked is not None:
                        return blocked
                    rhost.send_input(rwin, text, bracketed_paste=True, submit=submit, submit_delay=0.1)
                    return {"ok": True, "via": "ssh_tmux", "session": safe_name, "target": rwin}

        # Fallback: UMB + file-backed `events/*.json` watch queue
        ev = self._enqueue_watch_event(safe_name, text, source=source, kind=kind, meta=meta)
        return {"ok": True, "via": "umb", "session": safe_name, "event": ev}

    def decide_queue_item(
        self,
        num: int,
        answer: str,
        *,
        target_worker: Optional[str] = None,
        move_to: str = "done",
    ) -> dict[str, Any]:
        """Atomically decide `#num` in `queue.md` via `QueueStore`, forward to worker, and broadcast."""
        ans = str(answer or "").strip()
        if not ans and str(move_to or "done").strip().lower() in ("done", "已处理", "已决定"):
            raise ValueError("answer must not be empty")

        # Resolve target worker before moving the item
        inferred_worker = ""
        loaded_before = self.queue_store.load_queue()
        for sec_items in loaded_before.values():
            for it in sec_items:
                if it.get("num") == int(num) and it.get("worker"):
                    inferred_worker = str(it["worker"])
                    break
            if inferred_worker:
                break

        worker_target = str(target_worker or inferred_worker or "").strip()
        if worker_target:
            worker_target = _validate_worker_name(worker_target)

        updated = self.queue_store.decide_item(int(num), ans, move_to=move_to)

        delivery: Optional[dict[str, Any]] = None
        msg = f"用户决策：{ans}"
        if worker_target:
            delivery = self._deliver_text(
                worker_target,
                msg,
                source="system:daemon",
                kind="decision",
            )
            if not delivery.get("ok"):
                # Active dialog or unsent draft in tmux: never inject Enter into the pane;
                # safely queue via watch_queue (when active) + durable UMB.
                meta_w = self._session_meta(worker_target)
                ev = self._enqueue_watch_event(
                    worker_target,
                    msg,
                    source="system:daemon",
                    kind="decision",
                    meta=meta_w,
                )
                via = (
                    "watch_queue"
                    if self._has_active_agy_watch(worker_target, meta_w)
                    else "umb_fallback"
                )
                delivery = {
                    "ok": True,
                    "via": via,
                    "session": worker_target,
                    "event": ev,
                    "deferred_reason": delivery.get("reason"),
                }

        self.umb.publish(
            f"[决策已拍板 #{num}] {msg}" + (f" (已转发给 {worker_target})" if worker_target else ""),
            source="system:daemon",
            target="secretary",
            kind="decision",
            wake_policy="immediate",
            enforce_acl=False,
        )

        queue_after = self.queue_store.load_queue()
        decisions_after = self.list_decisions(queue_data=queue_after)
        res = {
            "id": f"q-{int(num)}",
            "number": int(num),
            "status": "answered" if updated.get("section") == "done" else "pending",
            "answer": ans,
            "worker": worker_target,
            "item": updated,
            "delivery": delivery,
        }
        self.broadcast_event(
            "queue.updated",
            {
                "number": int(num),
                "answer": ans,
                "move_to": updated.get("section"),
                "target_worker": worker_target,
                "queue": _slim_queue_payload(queue_after),
                "decisions": decisions_after,
            },
        )
        self.broadcast_event("state.updated", {"state": self.state_snapshot()})
        return res

    def complete_notice(self, num: int) -> dict[str, Any]:
        """Atomically complete `#num` in `notices.md` via `QueueStore` and broadcast."""
        completed = self.queue_store.complete_notice(int(num))
        notices_after = self.queue_store.load_notices()
        todos_after = self.list_todos(notices_data=notices_after)
        self.broadcast_event("todo_done", {"number": int(num)})
        self.broadcast_event(
            "queue.updated",
            {
                "notice_completed": int(num),
                "notices": _slim_notices_payload(notices_after),
                "todos": todos_after,
                "decisions": self.list_decisions(),
            },
        )
        self.broadcast_event("state.updated", {"state": self.state_snapshot()})
        return {"number": int(num), "item": completed}

    def answer_decision(self, decision_id: str, answer: str) -> dict[str, Any]:
        """Phase-1 compatible decision answering (supports Direct Secretary, legacy `[ ]`, and `QueueStore`)."""
        ans = str(answer or "").strip()
        if not ans:
            raise ValueError("answer must not be empty")
        worker_target = ""
        resolved: Optional[dict[str, Any]] = None

        if self.secretary is not None and decision_id.startswith("dec-"):
            resolved = self.secretary.answer_decision(decision_id, ans)
            if resolved is not None:
                worker_target = str(resolved.get("worker") or "")
        if resolved is None:
            m = re.match(r"^(?:q-)?(\d+)$", str(decision_id))
            if not m:
                raise KeyError(f"decision {decision_id!r} not found")
            num = int(m.group(1))
            # If queue.md has legacy Phase-1 `- [ ] #num` checkbox format, keep Phase-1 rewrite
            if _has_legacy_checkbox_line(self.home / "queue.md", num):
                for item in _parse_queue_md(self.home, store=self.queue_store):
                    if item.get("number") == num:
                        worker_target = str(item.get("worker") or "")
                        break
                ok = _mark_queue_item_answered(self.home, num, ans)
                if not ok:
                    raise KeyError(f"decision {decision_id!r} not found")
                resolved = {"id": f"q-{num}", "number": num, "status": "answered", "answer": ans, "worker": worker_target}
            else:
                res = self.decide_queue_item(num, ans)
                self.broadcast_event("decision_answered", res)
                return res

        # Route decision to target worker if alive in PTY, and notify secretary via UMB
        msg = f"用户决策（{decision_id}）：{ans}"
        if worker_target:
            sess = self.pty_host.get_session(worker_target)
            if sess is not None and sess.is_alive():
                meta_w = self._session_meta(worker_target)
                eng_w = str(meta_w.get("engine") or meta_w.get("agent") or "claude").strip().lower()
                pty_screen: Optional[str] = None
                if hasattr(sess, "capture_screen"):
                    with contextlib.suppress(Exception):
                        pty_screen = sess.capture_screen(lines=80)
                if self._pane_guard(worker_target, pty_screen, engine=eng_w, meta=meta_w, force=False, via="pty") is None:
                    with contextlib.suppress(Exception):
                        sess.send_input(msg, bracketed_paste=True, submit=True)
            self.umb.publish(
                msg,
                source="system:cockpit",
                target=f"worker:{worker_target}",
                kind="decision",
                wake_policy="immediate",
                enforce_acl=False,
            )

        self.umb.publish(
            f"[Cockpit 决策已答复] {msg}" + (f" (已转发给 {worker_target})" if worker_target else ""),
            source="system:cockpit",
            target="secretary",
            kind="decision",
            wake_policy="immediate",
            enforce_acl=False,
        )
        self.broadcast_event("decision_answered", resolved)
        return resolved

    # ---------- Session Turns, Inspector, Send, TUI Action, Control ----------

    def _capture_session_screen(self, name: str) -> str:
        meta = self._session_meta(name)
        if self._bridge_matches_meta(meta):
            pane_target, _ = self._resolve_tmux_target(name)
            if pane_target:
                with contextlib.suppress(TmuxControlError, ValueError):
                    return self.tmux_bridge.capture_pane(pane_target, join_wrapped=True, keep_ansi=True)
        elif shutil.which("tmux"):
            pane_target, _, eff_sock = self._resolve_cli_tmux_target(name, meta)
            if pane_target:
                cap = _tmux_cli_run(eff_sock, "capture-pane", "-p", "-J", "-e", "-t", pane_target, timeout=5.0)
                if cap.returncode == 0:
                    return cap.stdout
                self._tmux_pane_index_cache.pop(eff_sock, None)
        rhost_pair = self._build_remote_host(meta)
        if rhost_pair is not None:
            rhost, rwin = rhost_pair
            with contextlib.suppress(Exception):
                return rhost.capture_screen(rwin, lines=80, timeout=4.0)
        sess = self.pty_host.get_session(name)
        if sess is not None:
            return sess.snapshot_text()
        return ""

    def _resolve_transcript_source(self, name: str, meta: Mapping[str, Any]) -> tuple[Optional[str], Optional[str | Path]]:
        """Determine `(source, path_or_id)` for `TranscriptStreamer` from session metadata."""
        engine = str(meta.get("engine") or meta.get("agent") or "").lower()
        tpath = str(meta.get("transcript_path") or "").strip()
        if tpath:
            src = engine if engine in ("agy", "claude", "codex") else "curia"
            p = Path(tpath)
            if p.is_file():
                return src, p

        conv_id = str(
            meta.get("agy_conv_id")
            or meta.get("conv_id")
            or meta.get("conversation_id")
            or meta.get("claude_session_id")
            or meta.get("codex_session_id")
            or meta.get("session")
            or meta.get("session_id")
            or ""
        ).strip()

        if engine in ("agy", "claude", "ttadk", "codex") and conv_id:
            src = "claude" if engine == "ttadk" else engine
            if src == "codex" and meta.get("codex_dir"):
                c_sessions = Path(str(meta["codex_dir"])) / "sessions"
                if c_sessions.is_dir():
                    matches = sorted(c_sessions.rglob(f"*{conv_id}*.jsonl"))
                    if matches and matches[-1].is_file():
                        return "codex", matches[-1]
            if src == "claude":
                resolved = self._resolve_claude_transcript_for_cfg(conv_id, self._read_config())
            else:
                resolved = self.transcripts.resolve_source_path(src, conv_id)
            if resolved is not None and resolved.is_file():
                return src, resolved

        # Never mix stale `reports/secretary.log` reminder entries into secretary conversation turns
        if name == "secretary" or str(meta.get("role") or "") == "secretary":
            return None, None

        # Fallback for workers without JSONL transcripts: curia canonical `reports/<name>.log`
        rep = self.home / "reports" / f"{name}.log"
        if rep.is_file():
            return "curia", rep

        return None, None

    def get_session_turns(
        self,
        name: str,
        *,
        after: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> dict[str, Any]:
        safe_name = _validate_worker_name(name)
        meta = self._session_meta(safe_name)
        engine = str(meta.get("engine") or meta.get("agent") or "claude").lower()

        since_turn_id: Optional[str] = None
        since_offset: Optional[int] = None
        if after:
            a_str = str(after).strip()
            if a_str.startswith("offset:"):
                with contextlib.suppress(ValueError):
                    since_offset = int(a_str.split(":", 1)[1])
            else:
                since_turn_id = a_str

        src, target_path = self._resolve_transcript_source(safe_name, meta)
        turns: list[dict[str, Any]] = []
        offset = 0
        live_steps: list[dict[str, Any]] = []
        live_subtasks: list[dict[str, Any]] = []
        live_thinking = ""
        live_model = str(meta.get("model") or "")

        if src is not None and target_path is not None:
            res = self.transcripts.read_turns(
                src,
                target_path,
                since_offset=since_offset,
                since_turn_id=since_turn_id,
                limit=limit,
            )
            turns = [_normalize_turn(t) for t in res.get("turns") or []]
            offset = int(res.get("offset") or 0)
            live_steps = list(res.get("live_steps") or [])
            live_subtasks = self._collect_live_subtasks(src, target_path, res.get("live_subtasks") or [])
            if src in ("agy", "claude", "codex"):
                running_cnt = sum(1 for st in live_subtasks if str(st.get("status") or "").lower() == "running")
                self._last_subtask_counts[safe_name] = (len(live_subtasks), running_cnt)
            live_thinking = str(res.get("live_thinking") or "")
            if engine == "agy" and res.get("live_model_display"):
                live_model = str(res["live_model_display"])
            elif res.get("live_model"):
                live_model = str(res["live_model"])

        screen = self._capture_session_screen(safe_name)
        if engine == "agy" and screen:
            sb_model = extract_agy_statusbar_model(screen)
            if sb_model:
                self._last_tui_models[safe_name] = sb_model
                live_model = sb_model
        tui_state = self._project_session_tui(safe_name, screen, meta=meta)
        self._last_tui_states[safe_name] = tui_state

        # Fallback for engines without open JSONL transcripts (e.g. Cursor) when no turns were loaded
        if not turns and not after and screen:
            clean_blocks = extract_clean_body_blocks(screen, engine=engine)
            turns = _clean_blocks_to_turns(clean_blocks)
            if limit is not None and limit > 0 and len(turns) > limit:
                turns = turns[-limit:]

        next_after = turns[-1]["turn_id"] if turns else (after or "")
        return {
            "session": safe_name,
            "engine": engine,
            "turns": turns,
            "tui_state": tui_state,
            "next_after": next_after,
            "offset": offset,
            "live_steps": live_steps,
            "live_subtasks": live_subtasks,
            "live_thinking": live_thinking,
            "live_model": live_model,
        }

    def _discover_claude_disk_subagents(
        self,
        transcript_path: Path,
        existing_subtasks: Sequence[Mapping[str, Any]],
    ) -> list[dict[str, Any]]:
        """Discover any disk-backed Claude Code subagent transcripts under
        `<project>/<session-id>/subagents/*.jsonl` not already present in `existing_subtasks`."""
        try:
            base_dir = transcript_path.parent.resolve()
            sid_dir = transcript_path.parent / transcript_path.stem
            sub_dir = sid_dir / "subagents"
            if sid_dir.is_symlink() or sub_dir.is_symlink() or not sub_dir.is_dir():
                return []
            resolved_sub = sub_dir.resolve()
            if base_dir not in resolved_sub.parents:
                return []
        except OSError:
            return []

        known_ids = {str(s.get("id") or "").strip() for s in existing_subtasks}
        entries: list[tuple[float, Path, os.stat_result]] = []
        with contextlib.suppress(OSError):
            for f in resolved_sub.glob("*.jsonl"):
                try:
                    if f.is_symlink():
                        continue
                    resolved_f = f.resolve()
                    if resolved_sub not in resolved_f.parents or not resolved_f.is_file():
                        continue
                    st = resolved_f.stat()
                except OSError:
                    continue
                entries.append((st.st_mtime, resolved_f, st))

        entries.sort(key=lambda item: item[0])
        discovered: list[dict[str, Any]] = []
        now = time.time()
        for mtime, f, _st in entries[-50:]:
            stem = f.stem
            agent_id = stem[len("agent-"):] if stem.startswith("agent-") else stem
            if stem in known_ids or agent_id in known_ids:
                continue
            running = (now - mtime) < 15.0
            discovered.append({
                "id": agent_id,
                "title": f"Subagent {agent_id[:12]}",
                "kind": "subagent",
                "status": "running" if running else "done",
                "engine": "claude",
                "timestamp": datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat(timespec="seconds"),
            })
        return discovered

    def _collect_live_subtasks(
        self,
        src: str,
        target_path: Any,
        raw_subtasks: Sequence[Any],
    ) -> list[dict[str, Any]]:
        subtasks = [dict(st) for st in raw_subtasks if isinstance(st, dict)]
        if src == "claude" and isinstance(target_path, Path):
            extra_disk = self._discover_claude_disk_subagents(target_path, subtasks)
            if extra_disk:
                subtasks.extend(extra_disk)
        return subtasks

    @staticmethod
    def _flat_report_belongs_to_session(filename: str, session_name: str) -> bool:
        """Return True iff a direct child file under `<home>/reports/` is owned by `session_name`.

        Recognizes canonical report filenames produced for a session:
        - `<session_name>.md`
        - `<session_name>-report.md`
        - `<session_name>-report-<suffix>.md` (canonical `bin/curia` report digest format)
        Explicitly rejects other workers' reports (including prefix collisions like
        `w1-sub-report-*.md` when querying `w1`, or `fix-report-bug-report-*.md` when querying
        `fix`), handles worker names containing `-report` / `-report-`, and rejects empty suffixes
        and unowned global files.
        """
        if not session_name or not filename.lower().endswith(".md"):
            return False
        stem = filename[:-3]
        if stem == session_name or stem == f"{session_name}-report":
            return True
        if "-report-" in stem:
            owner, suffix = stem.rsplit("-report-", 1)
            return bool(suffix) and owner == session_name
        return False

    @staticmethod
    def _path_is_within(path: Path, root: Path) -> bool:
        try:
            path.relative_to(root)
            return True
        except ValueError:
            return False

    def _collect_session_report_files(
        self,
        safe_name: str,
        *,
        workdir: str,
        is_secretary: bool,
        allowed_roots: Sequence[Path],
        max_files: int = 100,
        max_flat_scan: int = 20000,
    ) -> list[dict[str, Any]]:
        """Collect only `.md` reports strictly owned by `safe_name`.

        - Never dumps global `<home>/reports/` or `<home>/work/` files from unrelated workers
          into `secretary` or into another worker's inspector.
        - Never walks `<home>` itself (or any ancestor of `<home>`) as a report directory.
        - Rejects symlink escapes on per-session directories and flat report files so a symlink
          cannot traverse out of `<safe_name>`'s own scope into another worker's files.
        """
        if max_files <= 0:
            return []
        resolved_allowed = _resolve_allowed_roots(allowed_roots)
        if not resolved_allowed:
            return []

        def _within_allowed(p: Path) -> bool:
            return any(self._path_is_within(p, root) for root in resolved_allowed)

        owned_dirs: list[Path] = []
        owned_dir_set: set[Path] = set()

        def _add_owned_dir(real_dir: Path) -> None:
            if real_dir not in owned_dir_set and _within_allowed(real_dir):
                owned_dir_set.add(real_dir)
                owned_dirs.append(real_dir)

        reports_root = self.home / "reports"
        work_root = self.home / "work"
        reports_root_real = (
            Path(os.path.realpath(str(reports_root))) if reports_root.is_dir() else None
        )
        work_root_real = (
            Path(os.path.realpath(str(work_root))) if work_root.is_dir() else None
        )

        per_session_reports_dir = reports_root / safe_name
        if (
            reports_root_real is not None
            and not per_session_reports_dir.is_symlink()
            and per_session_reports_dir.is_dir()
        ):
            rep_dir_real = Path(os.path.realpath(str(per_session_reports_dir)))
            if rep_dir_real != reports_root_real and self._path_is_within(rep_dir_real, reports_root_real):
                _add_owned_dir(rep_dir_real)

        per_session_work_dir = work_root / safe_name
        if (
            work_root_real is not None
            and not per_session_work_dir.is_symlink()
            and per_session_work_dir.is_dir()
        ):
            work_dir_real = Path(os.path.realpath(str(per_session_work_dir)))
            if work_dir_real != work_root_real and self._path_is_within(work_dir_real, work_root_real):
                _add_owned_dir(work_dir_real)

        if not is_secretary and workdir:
            wd_real = Path(os.path.realpath(os.path.expanduser(workdir)))
            home_real = Path(os.path.realpath(str(self.home)))
            shared_roots = {
                home_real,
                home_real / "reports",
                home_real / "work",
                home_real / "workers",
                home_real / "history",
            }
            is_home_ancestor = wd_real == home_real or wd_real in home_real.parents
            if wd_real.is_dir() and wd_real not in shared_roots and not is_home_ancestor:
                _add_owned_dir(wd_real)

        # Scope `list_report_files` strictly to `owned_dirs` (already validated against
        # `resolved_allowed`) so symlinks inside a worker's dir cannot leak another worker's files.
        found: list[dict[str, Any]] = (
            self.inspector.list_report_files(owned_dirs, owned_dirs, max_files=max_files)
            if owned_dirs
            else []
        )
        seen_real: set[str] = {str(item.get("path") or "") for item in found if item.get("path")}

        if reports_root_real is not None and _within_allowed(reports_root_real):
            candidates: list[tuple[int, Path]] = []
            try:
                with os.scandir(reports_root) as it:
                    for scanned, de in enumerate(it, start=1):
                        if scanned > max_flat_scan:
                            break
                        if not self._flat_report_belongs_to_session(de.name, safe_name):
                            continue
                        try:
                            if de.is_symlink() or not de.is_file(follow_symlinks=False):
                                continue
                            st = de.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        candidates.append((st.st_mtime_ns, Path(de.path)))
            except OSError:
                candidates = []

            candidates.sort(key=lambda pair: (pair[0], pair[1].name), reverse=True)
            for _, cand_path in candidates[:max_files]:
                try:
                    real_file = validate_safe_file_path(cand_path, [reports_root_real])
                except (PathAccessError, OSError):
                    continue
                if real_file.parent != reports_root_real:
                    continue
                real_str = str(real_file)
                if real_str in seen_real:
                    continue
                try:
                    st = real_file.stat()
                    digest = _sha256_file(real_file)
                except OSError:
                    continue
                seen_real.add(real_str)
                found.append({
                    "path": real_str,
                    "name": real_file.name,
                    "size": st.st_size,
                    "sha256": digest,
                    "mtime": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(timespec="seconds"),
                })

        found.sort(key=lambda item: str(item.get("mtime") or ""), reverse=True)
        return found[:max_files]

    def get_session_inspector(self, name: str) -> dict[str, Any]:
        safe_name = _validate_worker_name(name)
        meta = self._session_meta(safe_name)
        is_sec = safe_name == "secretary" or str(meta.get("role") or "") == "secretary"
        cfg = self._read_config()
        reg = self._read_registry()
        tmux_sess = str(cfg.get("tmux_session") or "curia")

        workdir = str(meta.get("dir") or "").strip()
        if not workdir and safe_name == "secretary":
            workdir = str(self.home)

        # Live steps & internal subtasks from transcript (agy / claude / codex) or worker steps.json / reports.log
        live_steps: list[dict[str, Any]] = []
        live_subtasks: list[dict[str, Any]] = []
        src, target_path = self._resolve_transcript_source(safe_name, meta)
        if src in ("agy", "claude", "codex") and target_path is not None:
            with contextlib.suppress(Exception):
                t_res = self.transcripts.read_turns(src, target_path)
                live_steps = [
                    {
                        "index": i + 1,
                        "title": str(s.get("title") or ""),
                        "status": str(s.get("status") or "pending"),
                        **({"kind": str(s["kind"])} if s.get("kind") else {}),
                        **({"detail": str(s["detail"])} if s.get("detail") else {}),
                    }
                    for i, s in enumerate(t_res.get("live_steps") or [])
                    if isinstance(s, dict) and s.get("title")
                ]
                live_subtasks = self._collect_live_subtasks(
                    src,
                    target_path,
                    t_res.get("live_subtasks") or [],
                )
                running_cnt = sum(1 for st in live_subtasks if str(st.get("status") or "").lower() == "running")
                self._last_subtask_counts[safe_name] = (len(live_subtasks), running_cnt)
        if not live_steps:
            with contextlib.suppress(Exception):
                ws = _read_worker_steps(self.home, safe_name, allow_report_log=not is_sec)
                live_steps = list(ws.get("steps") or [])

        # Children workers delegated by this session
        reg_workers = reg.get("workers") if isinstance(reg.get("workers"), dict) else {}
        grandchild_counts: dict[str, int] = {}
        for _, wmeta in reg_workers.items():
            if not isinstance(wmeta, dict):
                continue
            p = str(wmeta.get("delegated_by") or wmeta.get("for") or wmeta.get("parent") or "").strip()
            if p:
                grandchild_counts[p] = grandchild_counts.get(p, 0) + 1

        children: list[dict[str, Any]] = []
        for cname, cmeta in reg_workers.items():
            if not isinstance(cmeta, dict):
                continue
            parent = str(cmeta.get("delegated_by") or cmeta.get("for") or cmeta.get("parent") or "").strip()
            if parent != safe_name:
                continue
            raw_st = str(cmeta.get("status") or cmeta.get("state") or "").lower()
            calive = raw_st not in ("shelved", "closed", "archived", "exited")
            child_entry: dict[str, Any] = {
                "name": cname,
                "status": _map_worker_status(cmeta, alive=calive),
                "engine": str(cmeta.get("agent") or "claude"),
                "summary": str(cmeta.get("last_summary") or cmeta.get("task") or "")[:160],
            }
            if cmeta.get("host"):
                child_entry["host"] = str(cmeta["host"])
            if grandchild_counts.get(cname):
                child_entry["children_count"] = grandchild_counts[cname]
            children.append(child_entry)

        allowed_roots = self._allowed_file_roots()
        insp = self.inspector.inspect_session(
            workdir=workdir or None,
            report_dirs=(),
            include_workdir_reports=False,
            allowed_roots=allowed_roots,
            live_steps=live_steps,
            live_subtasks=live_subtasks,
        )
        session_report_files = self._collect_session_report_files(
            safe_name,
            workdir=workdir,
            is_secretary=is_sec,
            allowed_roots=allowed_roots,
        )

        # Normalize git_diff to include `repo_dir` and `branch` expected by desktop
        git_diff = dict(insp.get("git_diff") or {})
        git_diff["repo_dir"] = str(git_diff.get("workdir") or workdir or "")
        branch = str(meta.get("branch") or "")
        if not branch and workdir and git_diff.get("is_git_repo"):
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                br = subprocess.run(
                    ["git", "-C", workdir, "rev-parse", "--abbrev-ref", "HEAD"],
                    capture_output=True, text=True, timeout=2.0, check=False,
                )
                if br.returncode == 0:
                    branch = br.stdout.strip()
        if branch:
            git_diff["branch"] = branch

        # Normalize reports to include `title`
        reports: list[dict[str, Any]] = []
        for rf in session_report_files:
            rpath = Path(str(rf.get("path") or ""))
            reports.append({
                "path": str(rf.get("path") or ""),
                "title": _extract_markdown_title(rpath),
                "name": str(rf.get("name") or rpath.name),
                "mtime": str(rf.get("mtime") or ""),
                "size": int(rf.get("size") or 0),
                "sha256": str(rf.get("sha256") or ""),
            })

        # Leftovers detection (from registry metadata / leftovers.json)
        leftovers: list[dict[str, Any]] = []
        raw_lv = meta.get("leftovers")
        if isinstance(raw_lv, list):
            for item in raw_lv:
                if isinstance(item, dict):
                    leftovers.append({
                        "kind": str(item.get("kind") or "process"),
                        "message": str(item.get("message") or item),
                        "severity": str(item.get("severity") or "warn"),
                    })
                elif item:
                    leftovers.append({"kind": "leftover", "message": str(item), "severity": "warn"})
        lv_file = _read_json_file(self.home / "leftovers.json", None)
        if isinstance(lv_file, dict) and isinstance(lv_file.get(safe_name), list):
            for item in lv_file[safe_name]:
                if isinstance(item, dict):
                    leftovers.append({
                        "kind": str(item.get("kind") or "process"),
                        "message": str(item.get("message") or item),
                        "severity": str(item.get("severity") or "warn"),
                    })

        host = str(meta.get("host") or "")
        remote_sess = str(meta.get("remote_session") or tmux_sess)
        sock_name = _validate_sim_socket_name(meta.get("tmux_socket"))
        eff_sess = str(meta.get("tmux_session") or tmux_sess)
        sock_prefix = f"-L {sock_name} " if sock_name else ""
        attach_cmd = (
            f'ssh -t {host} "tmux attach -t {remote_sess}:{safe_name}"'
            if host
            else f"tmux {sock_prefix}attach -t {eff_sess}:{safe_name}"
        )
        raw_st = str(meta.get("status") or meta.get("state") or "").lower()
        alive = raw_st not in ("shelved", "closed", "archived", "exited")
        worker_meta: dict[str, Any] = {
            "name": safe_name,
            "role": str(meta.get("role") or ("secretary" if safe_name == "secretary" else "worker")),
            "engine": str(meta.get("engine") or meta.get("agent") or "claude"),
            "model": str(meta.get("model") or ""),
            "dir": workdir,
            "branch": branch,
            "delegated_by": str(meta.get("delegated_by") or meta.get("for") or meta.get("parent") or ""),
            "discuss": bool(meta.get("discuss")) or str(meta.get("mode") or "").lower() == "discuss",
            "status": _map_worker_status(meta, alive=alive),
            "ssh_attach_cmd": attach_cmd,
        }
        if host:
            worker_meta["host"] = host

        return {
            "session": safe_name,
            "worker_meta": worker_meta,
            "steps": insp.get("live_steps") or [],
            "subtasks": insp.get("live_subtasks") or [],
            "children": children,
            "git_diff": git_diff,
            "reports": reports,
            "leftovers": leftovers,
        }

    def read_safe_file(self, file_path: str) -> dict[str, Any]:
        if not str(file_path or "").strip():
            raise ValueError("path query parameter is required")
        allowed_roots = self._allowed_file_roots()
        res = self.inspector.read_safe_file(file_path, allowed_roots)
        mime_type, _ = mimetypes.guess_type(res["path"])
        res["mime_type"] = mime_type or "text/plain; charset=utf-8"
        return res

    def read_safe_image(self, file_path: str) -> dict[str, Any]:
        if not str(file_path or "").strip():
            raise ValueError("path query parameter is required")
        return self.inspector.read_safe_image(file_path, self._allowed_image_roots())

    # ---------- Memory v2, User Insights & Zero-Sub Simulation ----------

    def query_memory(
        self,
        *,
        q: str = "",
        project: str = "",
        mem_type: str = "",
        limit: int = 200,
    ) -> dict[str, Any]:
        if limit < 0:
            raise ValueError("limit must be >= 0")
        return self.memory_engine.query_catalog(
            q=q,
            project=project,
            mem_type=mem_type,
            limit=limit or 200,
        )

    def read_memory_item(self, file_name: str) -> dict[str, Any]:
        """Safely read a single `<state_dir>/memory/<filename>` file using MemoryEngine guards."""
        raw = str(file_name or "").strip()
        if not raw:
            raise ValueError("file query parameter is required")
        if (
            "/" in raw
            or "\\" in raw
            or "\x00" in raw
            or ".." in raw
            or raw in (".", "..")
        ):
            raise PathAccessError(f"invalid memory filename: {file_name!r}")
        if _is_forbidden_filename(raw):
            raise PathAccessError(f"access to forbidden file is denied: {raw!r}")
        if raw.startswith(".") or not raw.lower().endswith(".md"):
            raise PathAccessError(f"memory item must be a regular .md file: {raw!r}")

        mem_dir = self.memory_engine.memory_dir
        if mem_dir.is_symlink():
            raise PathAccessError("memory directory must not be a symlink")
        target = mem_dir / raw

        # Check symlink before existence so broken or out-of-tree symlinks always return 403
        try:
            if target.is_symlink():
                raise PathAccessError(f"symlink memory file is forbidden: {raw!r}")
        except OSError as exc:
            raise PathAccessError(f"unable to stat memory file: {raw!r}") from exc

        try:
            target.lstat()
        except FileNotFoundError as exc:
            raise FileNotFoundError(f"memory item not found: {raw}") from exc
        except OSError as exc:
            raise PathAccessError(f"unable to stat memory file: {raw!r}") from exc

        if not _is_safe_regular_file(target, mem_dir):
            raise PathAccessError(f"unsafe memory file access denied: {raw!r}")
        loaded = _safe_read_text_and_mtime(target, mem_dir)
        if loaded is None:
            raise PathAccessError(f"failed to safely read memory file: {raw!r}")
        content, mtime = loaded
        fm, body = parse_frontmatter(content)
        title = (
            str(fm.get("title") or "").strip()
            or _first_heading(body)
            or str(fm.get("name") or "").strip()
            or target.stem
        )
        return {
            "file": raw,
            "title": title,
            "content": content,
            "updated_at": _iso_from_mtime(mtime),
        }

    def build_memory_brief(self, body: Mapping[str, Any]) -> dict[str, Any]:
        project_dir = str(body.get("project_dir") or "").strip()
        if not project_dir:
            raise ValueError("project_dir is required")
        prompt = str(body.get("prompt") or "")
        raw_top_k = body.get("top_k", 5)
        if isinstance(raw_top_k, bool):
            raise ValueError("top_k must be an integer")
        try:
            top_k = int(raw_top_k)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"invalid top_k: {raw_top_k!r}") from exc
        if top_k < 0 or top_k > 50:
            raise ValueError("top_k must be between 0 and 50")
        return self.memory_engine.build_project_brief(project_dir, prompt=prompt, top_k=top_k)

    def _insights_sources_newer_than(self, profile_mtime_ns: int) -> bool:
        """Return True if any insights input source has been modified after `profile_mtime_ns`."""
        candidates: list[Path] = [
            self.insights_analyzer.queue_path,
            self.insights_analyzer.lessons_path,
        ]
        hdir = self.insights_analyzer.history_dir
        if hdir.is_dir() and not hdir.is_symlink():
            candidates.append(hdir)
            with contextlib.suppress(OSError):
                for mdir in hdir.iterdir():
                    if mdir.is_dir() and not mdir.is_symlink():
                        candidates.append(mdir)
                        for p in mdir.glob("*.md"):
                            if not p.is_symlink():
                                candidates.append(p)
        mdir = self.insights_analyzer.memory_dir
        if mdir.is_dir() and not mdir.is_symlink():
            candidates.append(mdir)
            with contextlib.suppress(OSError):
                for p in mdir.glob("*.md"):
                    if not p.is_symlink() and not _is_forbidden_filename(p.name):
                        candidates.append(p)
        for p in candidates:
            with contextlib.suppress(OSError):
                if p.lstat().st_mtime_ns > profile_mtime_ns:
                    return True
        return False

    def get_user_insights(self, *, refresh: bool = False) -> dict[str, Any]:
        if not refresh:
            profile_path = self.insights_analyzer.profile_path
            if _is_safe_regular_file(profile_path, self.home):
                with contextlib.suppress(OSError):
                    st = profile_path.lstat()
                    age = time.time() - st.st_mtime
                    if 0.0 <= age <= INSIGHTS_CACHE_TTL_SECONDS and not self._insights_sources_newer_than(st.st_mtime_ns):
                        cached = self.insights_analyzer.load_cached_profile()
                        if (
                            isinstance(cached, dict)
                            and isinstance(cached.get("profile"), dict)
                            and isinstance(cached.get("activity"), dict)
                            and "generated_at" in cached
                        ):
                            return cached
        return self.insights_analyzer.analyze(persist=True)

    def run_simulation(self, body: Mapping[str, Any]) -> dict[str, Any]:
        res = launch_simulated_worker(
            self.home,
            engine=str(body.get("engine") or ""),
            scenario=str(body.get("scenario") or ""),
            name=body.get("name"),
            task=body.get("task"),
            tmux_socket=self.sim_tmux_socket,
            tmux_bridge=self.tmux_bridge,
            pty_host=self.pty_host,
        )
        self.broadcast_event(
            "state.updated",
            {"reason": "sim.run", "session": res["session"], "state": self.state_snapshot()},
            session=res["session"],
        )
        return res

    def _resolve_attachment_paths_for_session(
        self,
        session_name: str,
        *,
        attachment_ids: Optional[Sequence[Any]] = None,
        attachments: Optional[Sequence[Any]] = None,
    ) -> list[str]:
        meta = self._session_meta(session_name)
        remote_host = str(meta.get("host") or "").strip()

        ids: list[str] = []
        direct_paths: list[str] = []
        for aid in attachment_ids or []:
            s = str(aid or "").strip()
            if s and s not in ids:
                ids.append(s)
        for att in attachments or []:
            if isinstance(att, str) and att.strip():
                if att.strip() not in ids:
                    ids.append(att.strip())
            elif isinstance(att, Mapping):
                aid = str(att.get("id") or "").strip()
                if aid:
                    if aid not in ids:
                        ids.append(aid)
                elif att.get("remote_path"):
                    direct_paths.append(str(att["remote_path"]))
                elif att.get("path"):
                    direct_paths.append(str(att["path"]))

        resolved: list[str] = list(direct_paths)
        for aid in ids:
            rec = self.attachments.get_attachment(aid)
            if rec is None:
                continue
            if remote_host:
                rpaths = rec.get("remote_paths") or {}
                rpath = rpaths.get(remote_host)
                if not rpath:
                    sync_res = self.attachments.sync_to_remote(aid, remote_host)
                    rpath = sync_res["remote_path"]
                resolved.append(str(rpath))
            else:
                resolved.append(str(rec["path"]))
        return resolved

    def send_session_message(
        self,
        name: str,
        *,
        text: str = "",
        attachment_ids: Optional[Sequence[Any]] = None,
        attachments: Optional[Sequence[Any]] = None,
        submit: bool = True,
        force: bool = False,
    ) -> dict[str, Any]:
        safe_name = _validate_worker_name(name)
        clean_text = str(text or "")
        resolved_paths = self._resolve_attachment_paths_for_session(
            safe_name,
            attachment_ids=attachment_ids,
            attachments=attachments,
        )
        if not clean_text.strip() and not resolved_paths:
            raise ValueError("text or attachments is required")

        # True CLI slash command passthrough: bypass watch_queue wrapper and deliver directly
        # to the active TUI pane (or model control for `/model <name>`).
        if not resolved_paths:
            meta = self._session_meta(safe_name)
            engine = str(meta.get("engine") or meta.get("agent") or "claude").strip().lower()
            parsed_slash = _parse_cli_slash_command(clean_text, engine=engine)
            if parsed_slash is not None:
                base_cmd, args_str, full_cmd = parsed_slash
                return self._deliver_slash_command(
                    safe_name,
                    full_cmd,
                    base_cmd=base_cmd,
                    args_str=args_str,
                    submit=submit,
                    force=force,
                )

        final_text = clean_text
        if resolved_paths:
            att_block = "\n".join(f"- {p}" for p in resolved_paths)
            if final_text.strip():
                final_text = f"{final_text.rstrip()}\n\n[Attachments]\n{att_block}"
            else:
                final_text = f"[Attachments]\n{att_block}"

        res = self._deliver_text(safe_name, final_text, submit=submit, force=force)
        res["attachments"] = resolved_paths
        return res

    def get_session_commands(self, name: str) -> dict[str, Any]:
        """Return engine-aware slash commands and native `/voice` capability/state for `<name>`."""
        safe_name = _validate_worker_name(name)
        meta = self._session_meta(safe_name)
        raw_engine = str(meta.get("engine") or meta.get("agent") or "claude").strip().lower()
        norm_engine = _normalize_command_engine(raw_engine)
        is_remote_host = bool(str(meta.get("host") or "").strip())
        voice_supported = (raw_engine in _VOICE_SUPPORTED_ENGINES) and not is_remote_host
        with self._voice_lock:
            voice_state = dict(self._voice_active_sessions.get(safe_name) or {})
        cmds = [dict(c) for c in _ENGINE_SLASH_COMMANDS.get(norm_engine, _ENGINE_SLASH_COMMANDS["claude"])]
        if is_remote_host:
            cmds = [c for c in cmds if c.get("category") != "voice"]
        return {
            "session": safe_name,
            "engine": raw_engine,
            "voice_supported": voice_supported,
            "voice_active": bool(voice_state.get("active")),
            "voice_mode": str(voice_state.get("mode") or ("default" if raw_engine == "agy" else "dictate")),
            "commands": cmds,
        }

    def _update_voice_tracking_from_slash(
        self,
        session_name: str,
        engine: str,
        args_str: str,
    ) -> None:
        sub = (args_str.strip().split()[0].lower() if args_str.strip() else "")
        eng = engine.lower()
        with self._voice_lock:
            prev = self._voice_active_sessions.get(session_name) or {}
            was_active = bool(prev.get("active"))
            if eng == "agy":
                if sub == "stop":
                    self._voice_active_sessions.pop(session_name, None)
                    active, mode = False, "default"
                elif sub in ("", "dictate", "live"):
                    mode = sub or "default"
                    self._voice_active_sessions[session_name] = {
                        "active": True,
                        "mode": mode,
                        "engine": eng,
                        "updated_at": _utc_now_iso(),
                    }
                    active = True
                else:
                    return
            else:
                # Claude Code `/voice` toggles dictation state
                active = not was_active
                mode = "dictate"
                if active:
                    self._voice_active_sessions[session_name] = {
                        "active": True,
                        "mode": mode,
                        "engine": eng,
                        "updated_at": _utc_now_iso(),
                    }
                else:
                    self._voice_active_sessions.pop(session_name, None)
        self.broadcast_event(
            "voice.state",
            {"session": session_name, "active": active, "mode": mode, "engine": eng},
            session=session_name,
        )

    def _deliver_slash_command(
        self,
        session_name: str,
        command_line: str,
        *,
        base_cmd: str,
        args_str: str,
        submit: bool = True,
        force: bool = False,
    ) -> dict[str, Any]:
        """Deliver a CLI slash command directly to the target session's live TUI pane
        without wrapping in `[curia]` text or falling back to `watch_queue`."""
        safe_name = _validate_worker_name(session_name)
        if not command_line or _contains_forbidden_control_chars(command_line):
            raise ValueError("slash command must be single-line printable text without control characters")
        meta = self._session_meta(safe_name)
        engine = str(meta.get("engine") or meta.get("agent") or "claude").strip().lower()
        is_remote_host = bool(str(meta.get("host") or "").strip())

        if base_cmd == "/voice" and is_remote_host:
            raise ValueError("native /voice is only available on local sessions")

        # `/model <arg>` reuses the validated model switching flow directly
        if base_cmd == "/model" and args_str.strip():
            res = self.control_session(
                safe_name,
                "model",
                {"model": args_str.strip(), "force": force},
            )
            return {
                **res,
                "delivery": "model_control",
                "slash_command": base_cmd,
                "command": command_line,
                "attachments": [],
            }

        def _slash_pane_guard(screen: Optional[str], via: str) -> Optional[dict[str, Any]]:
            return self._pane_guard(
                safe_name,
                screen,
                engine=engine,
                meta=meta,
                force=force,
                via=via,
                extra={"delivery": "tmux_slash", "slash_command": base_cmd},
                error_msg="Target terminal has an active prompt dialog; resolve or skip it before running slash commands",
            )

        # 1. Live managed PTY session
        sess = self.pty_host.get_session(safe_name)
        if sess is not None and sess.is_alive():
            pty_screen = sess.capture_screen(lines=80)
            blocked = _slash_pane_guard(pty_screen, "pty")
            if blocked is not None:
                return blocked
            sess.send_input(command_line, bracketed_paste=False, submit=submit)
            if base_cmd == "/voice":
                self._update_voice_tracking_from_slash(safe_name, engine, args_str)
            return {
                "ok": True,
                "via": "pty",
                "delivery": "tmux_slash",
                "slash_command": base_cmd,
                "command": command_line,
                "session": safe_name,
                "attachments": [],
            }

        # 2. Live tmux -CC control bridge
        if self._bridge_matches_meta(meta):
            pane_target, _ = self._resolve_tmux_target(safe_name)
            if pane_target:
                screen = self.tmux_bridge.capture_pane(pane_target, join_wrapped=True, keep_ansi=True)
                blocked = _slash_pane_guard(screen, "tmux_cc")
                if blocked is not None:
                    return blocked
                self.tmux_bridge.send_literal(pane_target, command_line, submit=submit)
                if base_cmd == "/voice":
                    self._update_voice_tracking_from_slash(safe_name, engine, args_str)
                return {
                    "ok": True,
                    "via": "tmux_cc",
                    "delivery": "tmux_slash",
                    "slash_command": base_cmd,
                    "command": command_line,
                    "session": safe_name,
                    "target": pane_target,
                    "attachments": [],
                }

        # 3. Local or isolated-socket tmux CLI
        if shutil.which("tmux"):
            pane_target, _, eff_sock = self._resolve_cli_tmux_target(safe_name, meta)
            if pane_target:
                cap = _tmux_cli_run(eff_sock, "capture-pane", "-p", "-J", "-e", "-t", pane_target, timeout=5.0)
                if cap.returncode != 0:
                    return {
                        "ok": False,
                        "via": "tmux_cli",
                        "delivery": "tmux_slash",
                        "slash_command": base_cmd,
                        "session": safe_name,
                        "reason": "pane_unavailable",
                        "error": f"Target tmux pane {pane_target} is not healthy",
                    }
                blocked = _slash_pane_guard(cap.stdout, "tmux_cli")
                if blocked is not None:
                    return blocked
                lit = _tmux_cli_run(eff_sock, "send-keys", "-l", "-t", pane_target, "--", command_line, timeout=5.0)
                if lit.returncode == 0:
                    if submit:
                        time.sleep(0.08)
                        _tmux_cli_run(eff_sock, "send-keys", "-t", pane_target, "Enter", timeout=5.0)
                    if base_cmd == "/voice":
                        self._update_voice_tracking_from_slash(safe_name, engine, args_str)
                    return {
                        "ok": True,
                        "via": "tmux_cli",
                        "delivery": "tmux_slash",
                        "slash_command": base_cmd,
                        "command": command_line,
                        "session": safe_name,
                        "target": pane_target,
                        "attachments": [],
                    }
                return {
                    "ok": False,
                    "via": "tmux_cli",
                    "delivery": "tmux_slash",
                    "slash_command": base_cmd,
                    "session": safe_name,
                    "reason": "tmux_send_failed",
                    "error": (lit.stderr or "tmux send-keys failed").strip(),
                }

        # 4. Remote `--host` SSH tmux (never for `/voice`, which requires a local mic)
        if base_cmd != "/voice":
            rhost_pair = self._build_remote_host(meta)
            if rhost_pair is not None:
                rhost, rwin = rhost_pair
                with contextlib.suppress(Exception):
                    if rhost.is_alive(rwin):
                        rscreen = rhost.capture_screen(rwin, lines=60, timeout=5.0)
                        blocked = _slash_pane_guard(rscreen, "ssh_tmux")
                        if blocked is not None:
                            return blocked
                        rhost.send_input(rwin, command_line, bracketed_paste=False, submit=submit, submit_delay=0.1)
                        return {
                            "ok": True,
                            "via": "ssh_tmux",
                            "delivery": "tmux_slash",
                            "slash_command": base_cmd,
                            "command": command_line,
                            "session": safe_name,
                            "target": rwin,
                            "attachments": [],
                        }

        return {
            "ok": False,
            "via": "none",
            "delivery": "tmux_slash",
            "slash_command": base_cmd,
            "session": safe_name,
            "reason": "no_active_tui",
            "error": f"Session {safe_name!r} has no active terminal pane to execute {base_cmd}",
        }

    def voice_session(
        self,
        name: str,
        *,
        action: str = "toggle",
        mode: str = "default",
        force: bool = False,
    ) -> dict[str, Any]:
        """Start, stop, mute, or toggle native CLI `/voice` on a local `agy` or `claude` session."""
        safe_name = _validate_worker_name(name)
        meta = self._session_meta(safe_name)
        engine = str(meta.get("engine") or meta.get("agent") or "claude").strip().lower()
        if engine not in _VOICE_SUPPORTED_ENGINES:
            raise ValueError(f"native /voice is not supported for engine {engine!r}")
        if str(meta.get("host") or "").strip():
            raise ValueError("native /voice is only available on local sessions")

        act = str(action or "toggle").strip().lower()
        if act not in ("start", "stop", "toggle", "mute"):
            raise ValueError(f"unsupported voice action: {action!r}")

        req_mode = str(mode or "default").strip().lower()
        if req_mode not in ("default", "dictate", "live"):
            raise ValueError(f"unsupported voice mode: {mode!r}")

        with self._voice_lock:
            cur_state = dict(self._voice_active_sessions.get(safe_name) or {})
        currently_active = bool(cur_state.get("active"))

        if act == "toggle":
            effective_act = "stop" if currently_active else "start"
        else:
            effective_act = act

        if engine == "agy":
            if effective_act == "start":
                if req_mode == "dictate":
                    cmd_line, args_str = "/voice dictate", "dictate"
                elif req_mode == "live":
                    cmd_line, args_str = "/voice live", "live"
                else:
                    cmd_line, args_str = "/voice", ""
            elif effective_act == "stop":
                cmd_line, args_str = "/voice stop", "stop"
            else:
                cmd_line, args_str = "/voice mute", "mute"
        else:
            # Claude Code: `/voice` toggles native voice dictation
            if effective_act == "mute":
                raise ValueError("mute is not supported for claude /voice")
            cmd_line, args_str = "/voice", ""

        res = self._deliver_slash_command(
            safe_name,
            cmd_line,
            base_cmd="/voice",
            args_str=args_str,
            submit=True,
            force=force,
        )
        if not res.get("ok"):
            return {
                **res,
                "engine": engine,
                "active": currently_active,
                "mode": str(cur_state.get("mode") or req_mode),
            }

        # Normalize final tracked active state (explicit start/stop ensures idempotency even if
        # client and daemon disagreed before the click).
        if effective_act == "start":
            final_active = True
            final_mode = req_mode if engine == "agy" else "dictate"
            with self._voice_lock:
                self._voice_active_sessions[safe_name] = {
                    "active": True,
                    "mode": final_mode,
                    "engine": engine,
                    "updated_at": _utc_now_iso(),
                }
        elif effective_act == "stop":
            final_active = False
            final_mode = req_mode if engine == "agy" else "dictate"
            with self._voice_lock:
                self._voice_active_sessions.pop(safe_name, None)
        else:
            final_active = currently_active
            final_mode = str(cur_state.get("mode") or req_mode)

        self.broadcast_event(
            "voice.state",
            {"session": safe_name, "active": final_active, "mode": final_mode, "engine": engine},
            session=safe_name,
        )
        return {
            **res,
            "engine": engine,
            "active": final_active,
            "mode": final_mode,
            "action": effective_act,
        }

    def _project_session_tui(
        self,
        safe_name: str,
        screen: str,
        *,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> dict[str, Any]:
        """Project a session's terminal screen into normalized `tui_state`, enriching active
        `question` dialogs with unwrapped option labels from the session's transcript tail."""
        eff_meta = meta if meta is not None else self._session_meta(safe_name)
        engine = str(eff_meta.get("engine") or eff_meta.get("agent") or "claude").lower()
        raw_tui = self.tui_projector.project(screen, engine=engine)
        dlg = raw_tui.get("prompt_dialog")
        if isinstance(dlg, dict):
            if dlg.get("kind") == "question":
                src, tpath = self._resolve_transcript_source(safe_name, eff_meta)
                if src in ("agy", "claude") and isinstance(tpath, Path):
                    questions = _read_pending_ask_questions_from_transcript(src, tpath)
                    if questions:
                        raw_tui = dict(raw_tui)
                        raw_tui["prompt_dialog"] = _enrich_prompt_dialog_with_questions(dlg, questions)
            else:
                classified = classify_workspace_trust_dialog(
                    dlg,
                    session_name=safe_name,
                    registered_dir=str(eff_meta.get("dir") or ""),
                    state_home=self.home,
                    raw_status=str(eff_meta.get("status") or eff_meta.get("state") or ""),
                    is_secretary=(
                        safe_name == "secretary"
                        or str(eff_meta.get("role") or "").strip().lower() == "secretary"
                    ),
                    simulated_trust_scenario=bool(
                        eff_meta.get("simulated")
                        and str(eff_meta.get("sim_scenario") or "") == "agy_trust_dialog"
                    ),
                )
                if classified != dlg:
                    raw_tui = dict(raw_tui)
                    raw_tui["prompt_dialog"] = classified
        return _normalize_tui_state(raw_tui)

    @staticmethod
    def _validate_write_in_text(raw: Any) -> str:
        """Strictly validate single-line Write-in text, rejecting CR/LF, C0/C1 controls, DEL,
        ESC sequences, and Unicode line separators before any key delivery."""
        if raw is None or not isinstance(raw, str):
            raise ValueError("write-in text must be a non-empty string")
        if any(
            ord(ch) < 0x20
            or ord(ch) == 0x7F
            or 0x80 <= ord(ch) <= 0x9F
            or ch in ("\u2028", "\u2029")
            for ch in raw
        ):
            raise ValueError("write-in text must not contain control characters or newlines")
        clean_text = raw.strip()
        if not clean_text:
            raise ValueError("write-in text must not be empty")
        if len(clean_text) > 4000:
            raise ValueError("write-in text exceeds maximum length (4000 chars)")
        return clean_text

    @staticmethod
    def _parse_strict_int(raw: Any, field: str) -> int:
        if isinstance(raw, bool):
            raise ValueError(f"{field} must be an integer")
        if isinstance(raw, int):
            return raw
        if isinstance(raw, str) and re.fullmatch(r"-?\d+", raw.strip()):
            return int(raw.strip())
        raise ValueError(f"{field} must be an integer")

    @staticmethod
    def _validate_key_names(key_list: Sequence[Any]) -> list[str]:
        keys = [str(k) for k in key_list if str(k)]
        if not keys:
            raise ValueError("keys must be a non-empty list of key names")
        for k in keys:
            if (
                len(k) > 32
                or any(
                    ord(ch) < 0x20
                    or ord(ch) == 0x7F
                    or 0x80 <= ord(ch) <= 0x9F
                    or ch.isspace()
                    for ch in k
                )
            ):
                raise ValueError(f"invalid key name: {k!r}")
        return keys

    def _send_keys_to_session(
        self,
        safe_name: str,
        meta: Mapping[str, Any],
        key_list: Sequence[str],
    ) -> str:
        """Deliver tmux/PTY key names to `safe_name` and return the transport (`via`)."""
        keys = self._validate_key_names(key_list)

        if self._bridge_matches_meta(meta):
            pane_target, _ = self._resolve_tmux_target(safe_name)
            if pane_target:
                self.tmux_bridge.send_keys(pane_target, *keys)
                return "tmux_cc"

        sess = self.pty_host.get_session(safe_name)
        if sess is not None and sess.is_alive():
            for k in keys:
                if len(k) == 1:
                    sess.write(k)
                else:
                    sess.send_key(k)
            return "pty"

        if shutil.which("tmux"):
            pane_target, _, eff_sock = self._resolve_cli_tmux_target(safe_name, meta)
            if pane_target:
                proc = _tmux_cli_run(eff_sock, "send-keys", "-t", pane_target, "--", *keys, timeout=5.0)
                if proc.returncode == 0:
                    return "tmux_cli"
            else:
                worker_sock = _validate_sim_socket_name(meta.get("tmux_socket"))
                if not worker_sock:
                    cfg = self._read_config()
                    tmux_sess = str(meta.get("tmux_session") or cfg.get("tmux_session") or "curia")
                    win_id = str(meta.get("window") or "").strip()
                    pane_id = str(meta.get("pane_id") or "").strip()
                    if pane_id.startswith("%"):
                        target = pane_id
                    elif win_id and meta.get("tmux_session") and ":" not in win_id:
                        target = f"={tmux_sess}:{win_id}"
                    else:
                        target = win_id or f"{tmux_sess}:{safe_name}"
                    proc = _tmux_cli_run(None, "send-keys", "-t", target, "--", *keys, timeout=5.0)
                    if proc.returncode == 0:
                        return "tmux_cli"

        rhost_pair = self._build_remote_host(meta)
        if rhost_pair is not None:
            rhost, rwin = rhost_pair
            for k in keys:
                rhost.send_key(rwin, k, timeout=5.0)
            return "ssh_tmux"

        raise KeyError(f"session {safe_name!r} has no active tmux or PTY target")

    def _send_literal_text_to_session(
        self,
        safe_name: str,
        meta: Mapping[str, Any],
        text: str,
        *,
        submit: bool = True,
    ) -> str:
        """Type single-line literal text (for interactive Write-in prompts) and optionally submit."""
        clean_text = self._validate_write_in_text(text)

        if self._bridge_matches_meta(meta):
            pane_target, _ = self._resolve_tmux_target(safe_name)
            if pane_target:
                self.tmux_bridge.send_literal(pane_target, clean_text, submit=submit, submit_delay=0.08)
                return "tmux_cc"

        sess = self.pty_host.get_session(safe_name)
        if sess is not None and sess.is_alive():
            sess.write(clean_text)
            if submit:
                time.sleep(0.08)
                sess.send_key("Enter")
            return "pty"

        if shutil.which("tmux"):
            pane_target, _, eff_sock = self._resolve_cli_tmux_target(safe_name, meta)
            if not pane_target and not _validate_sim_socket_name(meta.get("tmux_socket")):
                cfg = self._read_config()
                tmux_sess = str(meta.get("tmux_session") or cfg.get("tmux_session") or "curia")
                win_id = str(meta.get("window") or "").strip()
                pane_id = str(meta.get("pane_id") or "").strip()
                if pane_id.startswith("%"):
                    pane_target = pane_id
                elif win_id and meta.get("tmux_session") and ":" not in win_id:
                    pane_target = f"={tmux_sess}:{win_id}"
                else:
                    pane_target = win_id or f"{tmux_sess}:{safe_name}"
            if pane_target:
                proc = _tmux_cli_run(eff_sock, "send-keys", "-l", "-t", pane_target, "--", clean_text, timeout=5.0)
                if proc.returncode == 0:
                    if submit:
                        time.sleep(0.08)
                        _tmux_cli_run(eff_sock, "send-keys", "-t", pane_target, "Enter", timeout=5.0)
                    return "tmux_cli"

        rhost_pair = self._build_remote_host(meta)
        if rhost_pair is not None:
            rhost, rwin = rhost_pair
            rhost.send_input(rwin, clean_text, bracketed_paste=False, submit=submit, submit_delay=0.08)
            return "ssh_tmux"

        raise KeyError(f"session {safe_name!r} has no active tmux or PTY target")

    def _refresh_tui_after_dialog_action(
        self,
        safe_name: str,
        meta: Mapping[str, Any],
        prev_dialog: Optional[Mapping[str, Any]],
        *,
        max_wait_s: float = 0.45,
    ) -> dict[str, Any]:
        """Briefly poll the pane after sending dialog keys so Q1->Q2 transitions or dismissal
        are reflected immediately in the response & WebSocket broadcasts."""
        deadline = time.monotonic() + max(0.0, max_wait_s)
        tui_state: Optional[dict[str, Any]] = None
        while True:
            screen = self._capture_session_screen(safe_name)
            tui_state = self._project_session_tui(safe_name, screen, meta=meta)
            cur_dialog = tui_state.get("prompt_dialog")
            if prev_dialog is None or cur_dialog != prev_dialog or time.monotonic() >= deadline:
                break
            time.sleep(0.075)
        assert tui_state is not None
        prev_cached = self._last_tui_states.get(safe_name)
        self._last_tui_states[safe_name] = tui_state
        self.broadcast_event("tui.state", {"session": safe_name, "tui_state": tui_state}, session=safe_name)
        cur_dialog = tui_state.get("prompt_dialog")
        prev_attn_dialog = prev_cached.get("prompt_dialog") if prev_cached else prev_dialog
        cur_needs_attn = _dialog_requires_user_attention(cur_dialog)
        prev_needs_attn = _dialog_requires_user_attention(prev_attn_dialog)
        if cur_dialog and cur_needs_attn and (not prev_cached or prev_cached.get("prompt_dialog") != cur_dialog):
            self.broadcast_event(
                "tui.dialog",
                {"session": safe_name, "dialog": cur_dialog, "tui_state": tui_state},
                session=safe_name,
            )
        if prev_needs_attn != cur_needs_attn:
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
        return tui_state

    def send_tui_action(self, name: str, keys: Any) -> dict[str, Any]:
        safe_name = _validate_worker_name(name)
        if isinstance(keys, str):
            key_list = [k for k in keys.split() if k]
        elif isinstance(keys, (list, tuple)):
            key_list = [str(k) for k in keys if str(k)]
        else:
            key_list = []

        if not key_list:
            raise ValueError("keys must be a non-empty string or list of key names")

        meta = self._session_meta(safe_name)
        prev_dialog = (self._last_tui_states.get(safe_name) or {}).get("prompt_dialog")
        via = self._send_keys_to_session(safe_name, meta, key_list)
        tui_state = self._refresh_tui_after_dialog_action(safe_name, meta, prev_dialog, max_wait_s=0.35)
        return {
            "ok": True,
            "session": safe_name,
            "keys": key_list,
            "via": via,
            "tui_state": tui_state,
            "prompt_dialog": tui_state.get("prompt_dialog"),
        }

    def answer_dialog(self, name: str, body: Mapping[str, Any]) -> dict[str, Any]:
        """Reliably answer an active interactive TUI dialog (`ask_question`, `AskUserQuestion`,
        permission, or trust) using live cursor-relative navigation, Write-in text entry,
        multi-select Space toggling, or Esc skip/cancel."""
        safe_name = _validate_worker_name(name)
        self._wake_poller(safe_name)
        meta = self._session_meta(safe_name)
        action = str(body.get("action") or "").strip().lower()
        if not action:
            if body.get("write_in_text") or body.get("text"):
                action = "write_in"
            elif isinstance(body.get("selected_indices"), list):
                action = "multi_select"
            elif body.get("option_index") is not None:
                action = "select"
            elif body.get("keys"):
                action = "keys"
            else:
                raise ValueError("dialog payload must specify action, option_index, selected_indices, text, or keys")

        live_screen = self._capture_session_screen(safe_name)
        live_tui = self._project_session_tui(safe_name, live_screen, meta=meta)
        live_dialog = live_tui.get("prompt_dialog")
        live_opts = list(live_dialog.get("options") or []) if isinstance(live_dialog, dict) else []
        cur_sel = int(live_dialog.get("selected_index", 0)) if isinstance(live_dialog, dict) else 0
        write_in_active = bool(live_dialog.get("write_in_active")) if isinstance(live_dialog, dict) else False
        sent_keys: list[str] = []
        via = ""

        def _nav_keys(from_idx: int, to_idx: int) -> list[str]:
            delta = to_idx - from_idx
            if delta < 0:
                return ["Up"] * (-delta)
            if delta > 0:
                return ["Down"] * delta
            return []

        if action == "keys":
            raw_keys = body.get("keys")
            raw_list = raw_keys.split() if isinstance(raw_keys, str) else list(raw_keys or [])
            key_list = self._validate_key_names(raw_list)
            via = self._send_keys_to_session(safe_name, meta, key_list)
            sent_keys.extend(key_list)
        elif action in ("skip", "cancel", "back", "next", "review", "select", "multi_select", "write_in"):
            if not isinstance(live_dialog, dict):
                raise ValueError(f"no active dialog on session {safe_name!r}")

            if action in ("skip", "cancel"):
                if write_in_active:
                    via = self._send_keys_to_session(safe_name, meta, ["Escape"])
                    sent_keys.append("Escape")
                    time.sleep(0.12)
                    self._send_keys_to_session(safe_name, meta, ["Escape"])
                    sent_keys.append("Escape")
                else:
                    via = self._send_keys_to_session(safe_name, meta, ["Escape"])
                    sent_keys.append("Escape")
            elif action == "back":
                key = "Escape" if write_in_active else "Left"
                via = self._send_keys_to_session(safe_name, meta, [key])
                sent_keys.append(key)
            elif action == "next":
                via = self._send_keys_to_session(safe_name, meta, ["Right"])
                sent_keys.append("Right")
            elif action == "review":
                via = self._send_keys_to_session(safe_name, meta, ["C-r"])
                sent_keys.append("C-r")
            elif action == "select":
                opt_idx_raw = body.get("option_index")
                if opt_idx_raw is None:
                    raise ValueError("select action requires option_index")
                opt_idx = self._parse_strict_int(opt_idx_raw, "option_index")
                if opt_idx < 0 or opt_idx >= len(live_opts):
                    raise ValueError(f"option_index {opt_idx} out of range (0..{max(0, len(live_opts) - 1)})")
                if write_in_active:
                    self._send_keys_to_session(safe_name, meta, ["Escape"])
                    sent_keys.append("Escape")
                    time.sleep(0.12)
                    live_screen = self._capture_session_screen(safe_name)
                    live_tui = self._project_session_tui(safe_name, live_screen, meta=meta)
                    live_dialog = live_tui.get("prompt_dialog")
                    if not isinstance(live_dialog, dict):
                        raise ValueError(f"dialog closed before selecting option on session {safe_name!r}")
                    live_opts = list(live_dialog.get("options") or [])
                    if opt_idx >= len(live_opts):
                        raise ValueError(f"option_index {opt_idx} out of range (0..{max(0, len(live_opts) - 1)})")
                    cur_sel = int(live_dialog.get("selected_index", 0))
                if live_dialog.get("kind") == "question":
                    keys_to_send = [*_nav_keys(cur_sel, opt_idx), "Enter"]
                elif live_opts[opt_idx].get("keys"):
                    keys_to_send = list(live_opts[opt_idx]["keys"])
                else:
                    keys_to_send = [*_nav_keys(cur_sel, opt_idx), "Enter"]
                via = self._send_keys_to_session(safe_name, meta, keys_to_send)
                sent_keys.extend(keys_to_send)
            elif action == "multi_select":
                raw_indices = body.get("selected_indices")
                if not isinstance(raw_indices, list):
                    raise ValueError("multi_select action requires selected_indices list")
                raw_wi = body.get("write_in_text") if "write_in_text" in body else body.get("text")
                write_in_text = ""
                if raw_wi is not None and str(raw_wi) != "":
                    write_in_text = self._validate_write_in_text(raw_wi)
                desired: set[int] = set()
                for item in raw_indices:
                    idx = self._parse_strict_int(item, "selected_indices")
                    if idx < 0 or idx >= len(live_opts):
                        raise ValueError(f"selected_indices value {idx} out of range (0..{max(0, len(live_opts) - 1)})")
                    if live_opts[idx].get("is_write_in"):
                        raise ValueError(f"selected_indices value {idx} cannot target Write-in option")
                    desired.add(idx)
                write_in_idx = (
                    int(live_dialog["write_in_index"])
                    if live_dialog.get("write_in_index") is not None
                    else None
                )
                if write_in_text and (write_in_idx is None or not (0 <= write_in_idx < len(live_opts))):
                    raise ValueError("active dialog does not have a Write-in option")
                if write_in_active:
                    self._send_keys_to_session(safe_name, meta, ["Escape"])
                    sent_keys.append("Escape")
                    time.sleep(0.12)
                    live_screen = self._capture_session_screen(safe_name)
                    live_tui = self._project_session_tui(safe_name, live_screen, meta=meta)
                    live_dialog = live_tui.get("prompt_dialog")
                    if not isinstance(live_dialog, dict):
                        raise ValueError(f"dialog closed before multi_select on session {safe_name!r}")
                    live_opts = list(live_dialog.get("options") or [])
                    cur_sel = int(live_dialog.get("selected_index", 0))
                    write_in_idx = (
                        int(live_dialog["write_in_index"])
                        if live_dialog.get("write_in_index") is not None
                        else None
                    )
                    if write_in_text and (write_in_idx is None or not (0 <= write_in_idx < len(live_opts))):
                        raise ValueError("active dialog does not have a Write-in option")
                cur = cur_sel
                for idx, opt in enumerate(live_opts):
                    if opt.get("is_write_in"):
                        continue
                    want_checked = idx in desired
                    is_checked = bool(opt.get("checked"))
                    if want_checked != is_checked:
                        step_keys = [*_nav_keys(cur, idx), "Space"]
                        via = self._send_keys_to_session(safe_name, meta, step_keys)
                        sent_keys.extend(step_keys)
                        cur = idx
                        time.sleep(0.06)
                if write_in_text:
                    assert write_in_idx is not None
                    open_keys = [*_nav_keys(cur, write_in_idx), "Enter"]
                    via = self._send_keys_to_session(safe_name, meta, open_keys)
                    sent_keys.extend(open_keys)
                    time.sleep(0.18)
                    via = self._send_literal_text_to_session(safe_name, meta, write_in_text, submit=True)
                else:
                    # On agy multi-select, pressing Enter while cursor is on `Write-in...` opens the
                    # write-in box instead of submitting! Move cursor to a regular option first.
                    submit_keys: list[str] = []
                    if write_in_idx is not None and cur == write_in_idx:
                        regular_idxs = [i for i, o in enumerate(live_opts) if not o.get("is_write_in")]
                        target_regular = regular_idxs[-1] if regular_idxs else 0
                        submit_keys.extend(_nav_keys(cur, target_regular))
                    submit_keys.append("Enter")
                    via = self._send_keys_to_session(safe_name, meta, submit_keys)
                    sent_keys.extend(submit_keys)
            elif action == "write_in":
                raw_wi = body.get("text") if "text" in body else body.get("write_in_text")
                write_in_text = self._validate_write_in_text(raw_wi)
                if not write_in_active:
                    wi_idx: Optional[int] = None
                    if live_dialog.get("write_in_index") is not None:
                        wi_idx = int(live_dialog["write_in_index"])
                    elif body.get("option_index") is not None:
                        wi_idx = self._parse_strict_int(body["option_index"], "option_index")
                    elif live_opts:
                        wi_idx = len(live_opts) - 1
                    if wi_idx is None or not (0 <= wi_idx < len(live_opts)):
                        raise ValueError("active dialog does not have a valid Write-in option")
                    open_keys = [*_nav_keys(cur_sel, wi_idx), "Enter"]
                    via = self._send_keys_to_session(safe_name, meta, open_keys)
                    sent_keys.extend(open_keys)
                    # Poll briefly for `Your answer:` write-in prompt before typing
                    wi_deadline = time.monotonic() + 0.45
                    last_chk_dlg: Any = live_dialog
                    while time.monotonic() < wi_deadline:
                        time.sleep(0.08)
                        chk_screen = self._capture_session_screen(safe_name)
                        chk_tui = self._project_session_tui(safe_name, chk_screen, meta=meta)
                        last_chk_dlg = chk_tui.get("prompt_dialog")
                        if isinstance(last_chk_dlg, dict) and last_chk_dlg.get("write_in_active"):
                            break
                        if last_chk_dlg is None:
                            raise ValueError(f"dialog closed before Write-in input opened on session {safe_name!r}")
                via = self._send_literal_text_to_session(safe_name, meta, write_in_text, submit=True)
        else:
            raise ValueError(f"unsupported dialog action: {action!r}")

        tui_state = self._refresh_tui_after_dialog_action(safe_name, meta, live_dialog, max_wait_s=0.5)
        return {
            "ok": True,
            "session": safe_name,
            "action": action,
            "keys": sent_keys,
            "via": via,
            "tui_state": tui_state,
            "prompt_dialog": tui_state.get("prompt_dialog"),
        }

    def control_session(self, name: str, action: str, body: Mapping[str, Any]) -> dict[str, Any]:
        safe_name = _validate_worker_name(name)
        act = str(action or "").strip().lower()
        if act not in _VALID_CONTROL_ACTIONS:
            raise ValueError(f"unsupported control action: {action!r}")
        self._wake_poller(safe_name)

        meta = self._session_meta(safe_name)
        worker_sock = _validate_sim_socket_name(meta.get("tmux_socket"))

        if act == "voice":
            return self.voice_session(
                safe_name,
                action=str(body.get("voice_action") or body.get("sub_action") or "toggle"),
                mode=str(body.get("mode") or "default"),
                force=bool(body.get("force", False)),
            )

        if act == "interrupt":
            key = str(body.get("key") or "Escape")
            if self._bridge_matches_meta(meta):
                pane_target, _ = self._resolve_tmux_target(safe_name)
                if pane_target:
                    self.tmux_bridge.send_keys(pane_target, key)
                    return {"ok": True, "session": safe_name, "action": act, "via": "tmux_cc"}
            sess = self.pty_host.get_session(safe_name)
            if sess is not None and sess.is_alive():
                sess.send_key(key)
                return {"ok": True, "session": safe_name, "action": act, "via": "pty"}
            if worker_sock and shutil.which("tmux"):
                pane_target, _, _ = self._resolve_socket_tmux_target(safe_name, meta)
                if pane_target:
                    proc = _tmux_cli_run(worker_sock, "send-keys", "-t", pane_target, "--", key, timeout=5.0)
                    if proc.returncode == 0:
                        return {"ok": True, "session": safe_name, "action": act, "via": "tmux_cli"}
            res = self._run_cli_action(["interrupt", safe_name])
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
            return {**res, "session": safe_name, "action": act}

        if act == "shelve":
            sess = self.pty_host.get_session(safe_name)
            if sess is not None and sess.is_alive():
                sess.kill()
                self.broadcast_event("worker_shelved", {"worker": safe_name})
                self.broadcast_event("state.updated", {"state": self.state_snapshot()})
                return {"ok": True, "session": safe_name, "action": act, "via": "pty"}
            cli_args = ["shelve", safe_name]
            if body.get("note"):
                cli_args += ["--note", str(body["note"])]
            if body.get("force"):
                cli_args.append("--force")
            res = self._run_cli_action(cli_args)
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
            return {**res, "session": safe_name, "action": act}

        if act == "wake":
            cli_args = ["wake", safe_name]
            if body.get("model"):
                mod = _validate_model_name(body["model"])
                cli_args += ["--model", mod]
            if body.get("dir"):
                d = str(body["dir"]).strip()
                if not d or d.startswith("-"):
                    raise ValueError("invalid dir")
                cli_args += ["--dir", d]
            res = self._run_cli_action(cli_args)
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
            return {**res, "session": safe_name, "action": act}

        if act == "close":
            sess = self.pty_host.get_session(safe_name)
            if sess is not None or str(meta.get("via") or "") == "pty":
                if sess is not None and sess.is_alive():
                    sess.kill()
                if sess is not None:
                    with self.pty_host._lock:
                        self.pty_host._sessions.pop(sess.id, None)
                        if self.pty_host._by_name.get(safe_name) == sess.id:
                            self.pty_host._by_name.pop(safe_name, None)
                        if self.pty_host._focused_id == sess.id:
                            self.pty_host._focused_id = None
                if (self.home / "registry.json").exists():
                    with _locked_registry(self.home, write=True) as reg:
                        reg["workers"].pop(safe_name, None)
                        if reg.get("focus") == safe_name:
                            reg["focus"] = None
                self.broadcast_event("state.updated", {"state": self.state_snapshot()})
                return {"ok": True, "session": safe_name, "action": act, "via": "pty"}
            cli_args = ["close", safe_name]
            if body.get("force"):
                cli_args.append("--force")
            if body.get("kill_leftovers"):
                cli_args.append("--kill-leftovers")
            res = self._run_cli_action(cli_args)
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
            return {**res, "session": safe_name, "action": act}

        if act in ("discuss_on", "discuss_off"):
            state_arg = "on" if act == "discuss_on" else "off"
            res = self._run_cli_action(["discuss", safe_name, state_arg])
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
            return {**res, "session": safe_name, "action": act}

        # act == "model"
        model_name = _validate_model_name(body.get("model"))
        engine = str(meta.get("engine") or "claude").strip().lower()
        display_model = (
            "default"
            if model_name == "default"
            else (format_agy_model_display(model_name) if engine == "agy" else model_name)
        )

        if safe_name == "secretary":
            if self.secretary is not None:
                provider = str(body.get("provider") or self.secretary.provider.provider_name)
                info = self.secretary.switch_model(
                    provider,
                    model=None if model_name == "default" else model_name,
                )
                self.broadcast_event("state.updated", {"state": self.state_snapshot()})
                return {
                    "ok": True,
                    "session": safe_name,
                    "action": act,
                    "model": str(info.get("model") or display_model),
                    "raw_model": model_name,
                    "via": "direct_secretary",
                }

            cfg_path = self.home / "config.json"
            cfg_data: dict[str, Any] = {}
            if cfg_path.exists():
                raw_cfg = cfg_path.read_text(encoding="utf-8")
                if raw_cfg.strip():
                    loaded = json.loads(raw_cfg)
                    if not isinstance(loaded, dict):
                        raise ValueError("config.json root must be a JSON object")
                    cfg_data = loaded
            cfg_key = (
                "agy_secretary_model"
                if engine == "agy"
                else ("ttadk_secretary_model" if engine == "ttadk" else "secretary_model")
            )
            cfg_data[cfg_key] = None if model_name == "default" else model_name
            _atomic_write_json_preserve_mode(cfg_path, cfg_data, default_mode=0o600)

            if (self.home / "registry.json").exists():
                with _locked_registry(self.home, write=True) as reg:
                    sec_entry = reg.get("secretary")
                    if not isinstance(sec_entry, dict):
                        sec_entry = {}
                        reg["secretary"] = sec_entry
                    sec_entry["model"] = "" if model_name == "default" else model_name

            self._last_tui_models["secretary"] = "" if model_name == "default" else display_model

            via = "config"
            if engine in ("claude", "ttadk") and model_name != "default" and self._bridge_matches_meta(meta):
                pane_target, _ = self._resolve_tmux_target("secretary")
                if pane_target:
                    screen = self.tmux_bridge.capture_pane(pane_target, join_wrapped=True, keep_ansi=True)
                    proj_snapshot: dict[str, Any] = {}
                    force_flag = bool(body.get("force"))
                    blocked = self._pane_guard(
                        "secretary",
                        screen,
                        engine=engine,
                        meta=meta,
                        force=force_flag,
                        via="tmux_cc",
                        proj_out=proj_snapshot,
                    )
                    if blocked is None:
                        inj = self.tmux_bridge.inject_text(
                            pane_target,
                            f"/model {model_name}",
                            submit=True,
                            check_draft_fn=lambda _tgt: (
                                {
                                    "prompt_dialog": proj_snapshot.get("prompt_dialog"),
                                    "status": proj_snapshot.get("status"),
                                    "has_user_draft": False,
                                    "user_draft_text": "",
                                }
                                if force_flag
                                else proj_snapshot
                            ),
                        )
                        if inj.get("ok"):
                            via = "config+tmux_cc"

            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
            return {
                "ok": True,
                "session": safe_name,
                "action": act,
                "model": display_model,
                "raw_model": model_name,
                "via": via,
            }

        cli_args = ["model", safe_name, model_name]
        if body.get("force"):
            cli_args.append("--force")
        res = self._run_cli_action(cli_args)
        if res.get("ok"):
            self._last_tui_models[safe_name] = "" if model_name == "default" else display_model
        self.broadcast_event("state.updated", {"state": self.state_snapshot()})
        return {**res, "session": safe_name, "action": act, "model": display_model, "raw_model": model_name}

    def spawn_session(self, body: Mapping[str, Any]) -> dict[str, Any]:
        name = _validate_worker_name(str(body.get("name") or "").strip())
        task = str(body.get("task") or "").strip()
        if not task:
            raise ValueError("task is required")

        cli_args = ["spawn", name]
        if body.get("dir"):
            d = str(body["dir"]).strip()
            if d.startswith("-"):
                raise ValueError("invalid dir")
            cli_args += ["--dir", d]
        if body.get("engine"):
            eng = str(body["engine"]).strip()
            if eng.startswith("-"):
                raise ValueError("invalid engine")
            cli_args += ["--agent", eng]
        if body.get("model"):
            mod = _validate_model_name(body["model"])
            cli_args += ["--model", mod]
        if body.get("host"):
            host = validate_ssh_host(str(body["host"]).strip())
            cli_args += ["--host", host]
        if body.get("discuss"):
            cli_args.append("--discuss")
        if body.get("delegated_by"):
            parent = _validate_worker_name(str(body["delegated_by"]).strip())
            cli_args += ["--for", parent]
        cli_args.append("--no-wait")

        res = self._run_cli_action(cli_args, stdin_text=task + "\n")
        if res.get("ok"):
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
        return {**res, "session": name}

    # ---------- Reminders Management ----------

    def create_reminder(self, body: Mapping[str, Any]) -> dict[str, Any]:
        when = str(body.get("when") or "").strip()
        target_raw = body.get("target")
        if target_raw is None:
            target = "secretary"
        else:
            target = _validate_worker_name(str(target_raw))
        text = str(body.get("text") or "").strip()
        if not text or text.startswith("-") or "\x00" in text:
            raise ValueError("invalid reminder text: 'text' is required and must not start with '-'")
        every_raw = body.get("every")
        every: Optional[str] = None
        if every_raw is not None and str(every_raw).strip() != "":
            every_s = str(every_raw).strip()
            if every_s.startswith("-") or not _REMINDER_EVERY_RE.fullmatch(every_s):
                raise ValueError(
                    f"invalid reminder period 'every': {every_raw!r} (expected e.g. 30m, 12h, 1d)"
                )
            every = every_s

        cron_raw = body.get("cron")
        cron: Optional[str] = None
        if cron_raw is not None and str(cron_raw).strip() != "":
            cron = normalize_cron(str(cron_raw))

        if every and cron:
            raise ValueError("cannot specify both 'every' and 'cron' on the same reminder")

        if not when or when.lower() in ("auto", "next"):
            if cron:
                when = next_cron_time(cron, datetime.now().astimezone()).strftime("%Y-%m-%d %H:%M")
            else:
                raise ValueError("invalid reminder time: 'when' is required and must not start with '-'")
        elif when.startswith("-") or any(c in when for c in ("\n", "\r", "\x00")):
            raise ValueError("invalid reminder time: 'when' is required and must not start with '-'")

        cli_args = ["remind"]
        if every:
            cli_args += ["--every", every]
        elif cron:
            cli_args += ["--cron", cron]
        cli_args += ["--", when, target, text]
        res = self._run_cli_action(cli_args)
        if not res.get("ok"):
            err = (res.get("stderr") or res.get("stdout") or "failed to create reminder").strip()
            raise ValueError(err)

        reminders_after = _read_reminders(self.home)
        created_id = ""
        m = re.match(r"^(r\d+)\b", (res.get("stdout") or "").strip())
        if m:
            created_id = m.group(1)
        created_item = next((r for r in reminders_after if r.get("id") == created_id), None)
        if created_item is None and reminders_after:
            created_item = reminders_after[-1]

        self.broadcast_event("state.updated", {"state": self.state_snapshot()})
        return {
            "ok": True,
            "id": created_id or (created_item["id"] if created_item else ""),
            "reminder": created_item,
            "reminders": reminders_after,
            "stdout": res.get("stdout", ""),
        }

    def parse_reminder_nl(self, body: Mapping[str, Any]) -> dict[str, Any]:
        """Parse a natural-language reminder via the lightweight local LLM fallback."""
        raw_text = body.get("text")
        if raw_text is None:
            text = ""
        elif not isinstance(raw_text, str):
            return {
                "ok": False,
                "reason": "text 参数必须为字符串",
                "error_code": "invalid_input",
            }
        else:
            text = raw_text.strip()

        now_iso = body.get("now_iso")
        if now_iso is not None and not isinstance(now_iso, str):
            return {
                "ok": False,
                "reason": "now_iso 参数必须为字符串",
                "error_code": "invalid_input",
            }
        tz = body.get("tz")
        if tz is not None and not isinstance(tz, str):
            return {
                "ok": False,
                "reason": "tz 参数必须为字符串",
                "error_code": "invalid_input",
            }

        cfg = _read_json_file(self.home / "config.json", {})
        if not isinstance(cfg, dict):
            cfg = {}
        workers: list[str] = ["secretary"]
        try:
            snap = self.state_snapshot()
            for sess in snap.get("sessions") or []:
                if isinstance(sess, dict):
                    name = str(sess.get("name") or "").strip()
                    if name and name not in workers:
                        workers.append(name)
        except Exception:
            pass
        try:
            return parse_reminder_with_llm(
                text,
                now_iso=now_iso,
                tz=tz,
                workers=workers,
                config=cfg,
            )
        except Exception as exc:
            return {
                "ok": False,
                "reason": f"智能解析服务内部错误：{exc}",
                "error_code": "internal_error",
            }

    def cancel_reminder(self, rid: str, *, allow_legacy: bool = False) -> dict[str, Any]:
        clean_rid = str(rid or "").strip()
        if _REMINDER_ID_RE.fullmatch(clean_rid):
            res = self._run_cli_action(["remind", "--cancel", clean_rid])
            if not res.get("ok"):
                err = (res.get("stderr") or res.get("stdout") or f"reminder {clean_rid!r} not found").strip()
                if "no pending reminder" in err.lower() or "not found" in err.lower():
                    raise KeyError(err)
                raise ValueError(err)
            self.broadcast_event("reminder_cancelled", {"id": clean_rid})
            self.broadcast_event("state.updated", {"state": self.state_snapshot()})
            return {"ok": True, "id": clean_rid, "reminders": _read_reminders(self.home)}

        if allow_legacy and clean_rid and not clean_rid.startswith("-") and _WORKER_NAME_RE.fullmatch(clean_rid):
            if _cancel_reminder(self.home, clean_rid):
                self.broadcast_event("reminder_cancelled", {"id": clean_rid})
                self.broadcast_event("state.updated", {"state": self.state_snapshot()})
                return {"ok": True, "id": clean_rid, "reminders": _read_reminders(self.home)}

        raise ValueError(f"invalid reminder id: {rid!r} (expected r<number>)")

    # ---------- Custom Desktop Locale Packs (`~/.curia/locales/*.json`) ----------

    @staticmethod
    def _validate_locale_id(locale_id: str) -> str:
        raw = str(locale_id or "").strip()
        if (
            not raw
            or "/" in raw
            or "\\" in raw
            or ".." in raw
            or "\x00" in raw
            or raw in _FORBIDDEN_LOCALE_KEYS
            or not _LOCALE_ID_RE.fullmatch(raw)
        ):
            raise ValueError(
                f"invalid locale id: {locale_id!r} (allowed: ^[A-Za-z0-9][A-Za-z0-9_-]{{0,63}}$)"
            )
        return raw

    @classmethod
    def _flatten_locale_messages(
        cls,
        raw: Mapping[str, Any],
        *,
        prefix: str = "",
        depth: int = 0,
        out: Optional[dict[str, str]] = None,
    ) -> dict[str, str]:
        if depth > 8:
            raise ValueError("locale JSON nesting depth exceeds maximum (8)")
        acc = out if out is not None else {}
        for key, val in raw.items():
            if not isinstance(key, str):
                raise ValueError("locale message keys must be strings")
            clean_key = key.strip()
            if not clean_key or len(clean_key) > 200 or "\x00" in clean_key:
                raise ValueError(f"invalid locale message key: {key!r}")
            full_key = f"{prefix}.{clean_key}" if prefix else clean_key
            if len(full_key) > 240:
                raise ValueError(f"locale message key too long: {full_key!r}")
            if any(seg in _FORBIDDEN_LOCALE_KEYS for seg in full_key.split(".")):
                raise ValueError(f"forbidden locale message key: {full_key!r}")
            if isinstance(val, str):
                if len(acc) >= MAX_LOCALE_KEYS and full_key not in acc:
                    raise ValueError(f"locale pack exceeds maximum key count ({MAX_LOCALE_KEYS})")
                acc[full_key] = val
            elif isinstance(val, Mapping):
                cls._flatten_locale_messages(val, prefix=full_key, depth=depth + 1, out=acc)
            else:
                raise ValueError(
                    f"locale value for key {full_key!r} must be a string (got {type(val).__name__})"
                )
        return acc

    @classmethod
    def _normalize_locale_document(
        cls,
        locale_id: str,
        raw_obj: Any,
        *,
        updated_at: Optional[str] = None,
    ) -> dict[str, Any]:
        clean_id = cls._validate_locale_id(locale_id)
        if not isinstance(raw_obj, Mapping):
            raise ValueError("locale payload must be a JSON object")

        name = ""
        base_locale = ""
        raw_messages: Mapping[str, Any]

        if "messages" in raw_obj:
            maybe_messages = raw_obj.get("messages")
            if not isinstance(maybe_messages, Mapping):
                raise ValueError("locale 'messages' field must be a JSON object")
            raw_messages = maybe_messages
            if raw_obj.get("name") is not None:
                if not isinstance(raw_obj.get("name"), str):
                    raise ValueError("locale 'name' field must be a string")
                name = str(raw_obj.get("name") or "").strip()
            raw_base = raw_obj.get("baseLocale") if "baseLocale" in raw_obj else raw_obj.get("base_locale")
            if raw_base is not None:
                if not isinstance(raw_base, str):
                    raise ValueError("locale 'baseLocale' field must be a string")
                base_locale = raw_base.strip()
        else:
            meta = raw_obj.get("_meta")
            if meta is not None:
                if not isinstance(meta, Mapping):
                    raise ValueError("locale '_meta' field must be a JSON object")
                if meta.get("name") is not None:
                    if not isinstance(meta.get("name"), str):
                        raise ValueError("locale '_meta.name' must be a string")
                    name = str(meta.get("name") or "").strip()
                raw_base = meta.get("baseLocale") if "baseLocale" in meta else meta.get("base_locale")
                if raw_base is not None:
                    if not isinstance(raw_base, str):
                        raise ValueError("locale '_meta.baseLocale' must be a string")
                    base_locale = raw_base.strip()
            raw_messages = {k: v for k, v in raw_obj.items() if k != "_meta"}

        if len(name) > 80:
            raise ValueError("locale 'name' exceeds maximum length (80)")
        if base_locale:
            base_locale = cls._validate_locale_id(base_locale)

        messages = cls._flatten_locale_messages(raw_messages)
        resolved_updated = updated_at or str(raw_obj.get("updatedAt") or "") or _utc_now_iso()
        return {
            "id": clean_id,
            "name": name or clean_id,
            "baseLocale": base_locale or "zh-CN",
            "messages": messages,
            "keyCount": len(messages),
            "updatedAt": resolved_updated,
        }

    def _locales_dir(self) -> Path:
        return self.home / "locales"

    def _validated_locales_dir(self) -> Path:
        locales_dir = self._locales_dir()
        if locales_dir.is_symlink():
            raise PathAccessError("locales directory must not be a symlink")
        expected_dir = self.home.resolve() / "locales"
        base_resolved = locales_dir.resolve()
        if base_resolved != expected_dir:
            raise PathAccessError("locales directory escapes daemon home")
        return locales_dir

    def _locale_file_path(self, locale_id: str) -> Path:
        clean_id = self._validate_locale_id(locale_id)
        locales_dir = self._validated_locales_dir()
        base_resolved = locales_dir.resolve()
        candidate = locales_dir / f"{clean_id}.json"
        if candidate.is_symlink():
            raise PathAccessError(f"symlink locale file is not allowed: {clean_id}")
        resolved = candidate.resolve()
        if resolved.parent != base_resolved or resolved.name != f"{clean_id}.json":
            raise PathAccessError(f"locale path escapes locales directory: {locale_id!r}")
        return candidate

    def _read_locale_file(self, locale_id: str, path: Path) -> dict[str, Any]:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(str(path), flags)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise PathAccessError(f"symlink locale file is not allowed: {locale_id}") from exc
            raise
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise PathAccessError(f"locale path must be a regular file: {locale_id}")
            if st.st_size > MAX_LOCALE_JSON_BYTES:
                raise OverflowError(
                    f"locale file too large ({st.st_size} > {MAX_LOCALE_JSON_BYTES} bytes)"
                )
            with os.fdopen(fd, "rb") as fh:
                fd = -1
                raw_bytes = fh.read(MAX_LOCALE_JSON_BYTES + 1)
        finally:
            if fd >= 0:
                with contextlib.suppress(OSError):
                    os.close(fd)
        if len(raw_bytes) > MAX_LOCALE_JSON_BYTES:
            raise OverflowError(
                f"locale file too large (>{MAX_LOCALE_JSON_BYTES} bytes)"
            )
        try:
            raw_text = raw_bytes.decode("utf-8")
            parsed = json.loads(raw_text)
        except UnicodeDecodeError as exc:
            raise ValueError(f"invalid UTF-8 in locale {locale_id!r}: {exc}") from exc
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON in locale {locale_id!r}: {exc.msg}") from exc
        mtime_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime))
        return self._normalize_locale_document(locale_id, parsed, updated_at=mtime_iso)

    def list_locales(self, *, include_messages: bool = False) -> dict[str, Any]:
        locales_dir = self._validated_locales_dir()
        items: list[dict[str, Any]] = []
        if locales_dir.is_dir():
            for entry in sorted(locales_dir.iterdir(), key=lambda p: p.name.lower()):
                if entry.name.startswith(".") or entry.suffix.lower() != ".json":
                    continue
                if entry.is_symlink() or not entry.is_file():
                    continue
                locale_id = entry.stem
                try:
                    self._validate_locale_id(locale_id)
                    safe_path = self._locale_file_path(locale_id)
                    doc = self._read_locale_file(locale_id, safe_path)
                except (ValueError, OverflowError, PathAccessError, OSError):
                    continue
                if include_messages:
                    items.append(doc)
                else:
                    items.append(
                        {
                            "id": doc["id"],
                            "name": doc["name"],
                            "baseLocale": doc["baseLocale"],
                            "keyCount": doc["keyCount"],
                            "updatedAt": doc["updatedAt"],
                        }
                    )
        return {
            "ok": True,
            "locales_dir": str(locales_dir),
            "locales": items,
        }

    def get_locale(self, locale_id: str) -> dict[str, Any]:
        safe_path = self._locale_file_path(locale_id)
        doc = self._read_locale_file(locale_id, safe_path)
        return {"ok": True, "locale": doc}

    def save_locale(self, locale_id: str, body: Any) -> dict[str, Any]:
        safe_path = self._locale_file_path(locale_id)
        try:
            st = safe_path.lstat()
        except FileNotFoundError:
            st = None
        if st is not None:
            if stat.S_ISLNK(st.st_mode):
                raise PathAccessError(f"symlink locale file is not allowed: {locale_id}")
            if not stat.S_ISREG(st.st_mode):
                raise PathAccessError(f"locale path must be a regular file: {locale_id}")
        now_iso = _utc_now_iso()
        doc = self._normalize_locale_document(locale_id, body, updated_at=now_iso)
        persisted = {
            "id": doc["id"],
            "name": doc["name"],
            "baseLocale": doc["baseLocale"],
            "updatedAt": doc["updatedAt"],
            "messages": doc["messages"],
        }
        payload_bytes = (json.dumps(persisted, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        if len(payload_bytes) > MAX_LOCALE_JSON_BYTES:
            raise OverflowError(
                f"locale payload too large ({len(payload_bytes)} > {MAX_LOCALE_JSON_BYTES} bytes)"
            )
        locales_dir = self._validated_locales_dir()
        locales_dir.mkdir(parents=True, exist_ok=True)
        self._validated_locales_dir()
        tmp_path: Optional[Path] = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                dir=str(locales_dir),
                prefix=f".{doc['id']}.",
                suffix=".tmp",
                delete=False,
            ) as fh:
                tmp_path = Path(fh.name)
                fh.write(payload_bytes)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(str(tmp_path), str(safe_path))
            tmp_path = None
        finally:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass
        return {"ok": True, "locale": doc}

    def delete_locale(self, locale_id: str) -> dict[str, Any]:
        clean_id = self._validate_locale_id(locale_id)
        safe_path = self._locale_file_path(clean_id)
        try:
            st = safe_path.lstat()
        except FileNotFoundError as exc:
            raise FileNotFoundError(f"locale not found: {clean_id}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise PathAccessError(f"symlink locale file is not allowed: {clean_id}")
        if not stat.S_ISREG(st.st_mode):
            raise PathAccessError(f"locale path must be a regular file: {clean_id}")
        safe_path.unlink()
        return {"ok": True, "id": clean_id}

    # ---------- Review Drafts & Batch Submit ----------

    def _enrich_review_draft(self, target: str, raw: Mapping[str, Any]) -> dict[str, Any]:
        with self._draft_meta_lock:
            extra = dict(self._draft_meta.get(target) or {})
        items = []
        for idx, it in enumerate(raw.get("items") or [], start=1):
            if not isinstance(it, Mapping):
                continue
            item = dict(it)
            item.setdefault("index", idx)
            item.setdefault("updated_at", item.get("created_at") or raw.get("updated_at") or _utc_now_iso())
            items.append(item)
        return {
            "schema_version": str(raw.get("schema_version") or "v1"),
            "target": str(raw.get("target") or target),
            "target_session": str(raw.get("target") or target),
            "origin_session": extra.get("origin_session"),
            "route_mode": str(extra.get("route_mode") or "direct"),
            "summary_note": str(raw.get("summary_note") or ""),
            "items": items,
            "updated_at": raw.get("updated_at") or "",
        }

    def get_review_draft(self, target: str) -> dict[str, Any]:
        raw = self.reviews.get_draft(target)
        enriched = self._enrich_review_draft(raw["target"], raw)
        return {"draft": enriched, **enriched}

    def save_review_draft(self, target: str, body: Mapping[str, Any]) -> dict[str, Any]:
        summary_note = str(body.get("summary_note") or "")
        items = body.get("items")
        if items is None:
            items = []
        if not isinstance(items, list):
            raise ValueError("items must be a list")
        saved = self.reviews.save_draft(target, summary_note=summary_note, items=items)
        with self._draft_meta_lock:
            self._draft_meta[saved["target"]] = {
                "route_mode": str(body.get("route_mode") or "direct"),
                "origin_session": body.get("origin_session"),
            }
        enriched = self._enrich_review_draft(saved["target"], saved)
        return {"ok": True, "draft": enriched}

    def submit_review(self, body: Mapping[str, Any]) -> dict[str, Any]:
        target_session = str(body.get("target_session") or body.get("target") or "").strip()
        if not target_session:
            raise ValueError("target_session is required")
        route_mode = str(body.get("route_mode") or "direct").strip().lower()
        origin_session = body.get("origin_session")
        summary_note = str(body.get("summary_note") or "")
        raw_items = body.get("items")
        if not isinstance(raw_items, list) or not raw_items:
            raise ValueError("items must be a non-empty list")

        # Collect attachment IDs from items (accept both `attachment_ids` and `attachments`)
        normalized_input_items: list[dict[str, Any]] = []
        all_att_ids: list[str] = []
        for it in raw_items:
            if not isinstance(it, Mapping):
                raise ValueError("each review item must be an object")
            item_copy = dict(it)
            aids: list[str] = []
            for a in item_copy.get("attachment_ids") or []:
                s = str(a or "").strip()
                if s and s not in aids:
                    aids.append(s)
            for att in item_copy.get("attachments") or []:
                if isinstance(att, Mapping) and att.get("id"):
                    s = str(att["id"]).strip()
                    if s and s not in aids:
                        aids.append(s)
            item_copy["attachment_ids"] = aids
            for s in aids:
                if s not in all_att_ids:
                    all_att_ids.append(s)
            normalized_input_items.append(item_copy)

        # Resolve attachment paths (and sync to remote host when delivering directly to a remote worker)
        target_host: Optional[str] = None
        if route_mode == "direct":
            h = str(self._session_meta(target_session).get("host") or "").strip()
            if h:
                target_host = h
                for aid in all_att_ids:
                    rec = self.attachments.get_attachment(aid)
                    if rec and not (rec.get("remote_paths") or {}).get(target_host):
                        with contextlib.suppress(Exception):
                            self.attachments.sync_to_remote(aid, target_host)

        attachments_map = self.attachments.build_attachments_map(all_att_ids, ssh_host=target_host)

        def _deliver(effective_target: str, formatted_text: str) -> dict[str, Any]:
            res = self._deliver_text(
                effective_target,
                formatted_text,
                submit=True,
                force=False,
                source="user:review",
                kind="review_bundle",
            )
            if not res.get("ok"):
                # Never lose a submitted review or inject Enter into an active dialog / unsent draft;
                # queue safely via watch_queue (when active) + durable UMB.
                eff_meta = self._session_meta(effective_target)
                ev = self._enqueue_watch_event(
                    effective_target,
                    formatted_text,
                    source="user:review",
                    kind="review_bundle",
                    meta=eff_meta,
                )
                via = (
                    "watch_queue"
                    if self._has_active_agy_watch(effective_target, eff_meta)
                    else "umb_fallback"
                )
                return {
                    "ok": True,
                    "via": via,
                    "session": effective_target,
                    "event": ev,
                    "deferred_reason": res.get("reason"),
                }
            return res

        result = self.reviews.submit_review(
            target_session=target_session,
            route_mode=route_mode,
            items=normalized_input_items,
            summary_note=summary_note,
            origin_session=str(origin_session) if origin_session else None,
            attachments_map=attachments_map,
            deliver_fn=_deliver,
        )
        with self._draft_meta_lock:
            self._draft_meta.pop(result["target_session"], None)

        routed_to = result["effective_target"]
        self.broadcast_event(
            "review.submitted",
            {
                "review_id": result["review_id"],
                "target_session": result["target_session"],
                "effective_target": routed_to,
                "routed_to": routed_to,
                "route_mode": result["route_mode"],
                "origin_session": result["origin_session"],
                "count": result["item_count"],
                "item_count": result["item_count"],
                "spilled": result["spilled"],
            },
            session=routed_to,
        )
        return {"ok": True, "routed_to": routed_to, **result}

    # ---------- Attachments ----------

    def upload_attachment(self, body: Mapping[str, Any]) -> dict[str, Any]:
        b64 = str(body.get("data_base64") or "").strip()
        if not b64:
            raise ValueError("data_base64 is required")
        filename = str(body.get("filename") or "paste.png")
        mime = body.get("mime_type") or body.get("content_type")
        rec = self.attachments.save_from_base64(
            b64,
            filename=filename,
            content_type=str(mime) if mime else None,
        )
        out: dict[str, Any] = {
            "id": rec["id"],
            "filename": rec["filename"],
            "mime_type": rec["content_type"],
            "content_type": rec["content_type"],
            "path": rec["path"],
            "relative_path": rec["relative_path"],
            "size": rec["size"],
            "sha256": rec["sha256"],
            "created_at": rec["created_at"],
        }
        target_host = str(body.get("target_host") or "").strip()
        if target_host:
            sync_info = self.attachments.sync_to_remote(rec["id"], target_host)
            out["remote_path"] = sync_info["remote_path"]
            out["remote_sync"] = sync_info
        return out

    # ---------- Unified State Snapshot ----------

    def state_snapshot(self, *, full: bool = False) -> dict[str, Any]:
        self.umb.sync_from_legacy_events(self.home, target="secretary")
        srv = self.server_info()
        queue_data = self.queue_store.load_queue()
        notices_data = self.queue_store.load_notices()
        decisions = self.list_decisions(queue_data=queue_data)
        todos = self.list_todos(notices_data=notices_data)
        reminders = _read_reminders(self.home)
        cfg = self._read_config()
        reg = self._read_registry()
        sec_reg = reg.get("secretary") if isinstance(reg.get("secretary"), dict) else {}
        sec_meta = self._resolve_secretary_meta(cfg, sec_reg)
        today_usage = self._collect_today_usage(cfg, reg, sec_meta)
        cost = _read_cost_and_quota(self.home, today_usage=today_usage)
        sessions = self.list_sessions(cfg=cfg, reg=reg, sec_meta=sec_meta)
        queue_out = _slim_queue_payload(queue_data, full=full)
        notices_out = _slim_notices_payload(notices_data, full=full)
        raw_events = (
            self.umb.list_events(limit=40)
            if full
            else self.umb.list_recent_events(limit=STATE_RECENT_EVENTS_LIMIT)
        )
        recent_events = [_slim_recent_event(ev, full=full) for ev in raw_events]
        return {
            # Unified Daemon v1 fields (aligned with desktop/src/types/protocol.ts)
            "server": srv,
            "sessions": sessions,
            "queue": queue_out,
            "notices": notices_out,
            "decisions": decisions,
            "todos": todos,
            "reminders": reminders,
            "cost": cost,
            "cost_today": cost,
            "remote_hosts": srv.get("remote_hosts", []),
            "updated_at": _utc_now_iso(),
            # Phase-1 backwards-compatible fields
            "daemon": {
                "host": self.host,
                "port": self.port,
                "url": self.url,
                "pid": os.getpid(),
                "started_at": self._started_at,
                "home": str(self.home),
            },
            "workers": self.list_workers(reg=reg),
            "pty_sessions": self.pty_host.list_sessions(),
            "focused_id": self.pty_host.focused_id,
            "secretary": self.secretary.status_snapshot() if self.secretary is not None else {
                "runtime": "external",
                "provider": "",
                "model": "",
                "busy": False,
                "messages": [],
                "pending_decisions": [],
            },
            "recent_events": recent_events,
        }

    def _run_cli_action(self, cli_args: list[str], *, stdin_text: Optional[str] = None) -> dict[str, Any]:
        env = os.environ.copy()
        env["CURIA_HOME"] = str(self.home)
        kwargs: dict[str, Any] = {
            "capture_output": True,
            "text": True,
            "env": env,
            "timeout": 30,
        }
        if stdin_text is not None:
            kwargs["input"] = stdin_text
        else:
            kwargs["stdin"] = subprocess.DEVNULL
        proc = subprocess.run(
            [sys.executable, str(self.curia_bin), *cli_args],
            **kwargs,
        )
        return {
            "ok": proc.returncode == 0,
            "exit_code": proc.returncode,
            "stdout": proc.stdout,
            "stderr": proc.stderr,
        }

    # ---------- Background Event Poller ----------

    def _file_sig(self, path: Path) -> tuple[int, int]:
        try:
            st = path.stat()
            return (st.st_mtime_ns, st.st_size)
        except OSError:
            return (0, 0)

    @staticmethod
    def _registry_status_signature(reg: Mapping[str, Any]) -> str:
        """Return a canonical digest of high-priority registry fields (worker set & statuses)."""
        workers = reg.get("workers") if isinstance(reg.get("workers"), Mapping) else {}
        sec = reg.get("secretary") if isinstance(reg.get("secretary"), Mapping) else {}
        summary = {
            "secretary": (
                str(sec.get("status") or ""),
                str(sec.get("state") or ""),
                str(sec.get("model") or ""),
            ),
            "workers": {
                str(k): (
                    str(v.get("status") or ""),
                    str(v.get("state") or ""),
                    bool(v.get("needs_user")),
                    bool(v.get("discuss")),
                    str(v.get("host") or ""),
                    str(v.get("model") or ""),
                    str(v.get("agent") or ""),
                )
                for k, v in sorted(workers.items())
                if isinstance(v, Mapping)
            },
        }
        return json.dumps(summary, sort_keys=True, ensure_ascii=False)

    def _wake_poller(self, session_name: Optional[str] = None) -> None:
        """Reset idle polling backoff and wake the background event poller immediately."""
        self._last_poll_activity_monotonic = time.monotonic()
        self._poll_current_interval = self._poll_interval
        if session_name:
            self._last_screen_capture_monotonic.pop(session_name, None)
        self._poll_wake_event.set()

    @staticmethod
    def _state_snapshot_digest(snap: Mapping[str, Any]) -> str:
        """Return a deterministic semantic digest of `state_snapshot()` excluding volatile
        `updated_at` and per-second `server.uptime_sec`."""
        stable = {k: v for k, v in snap.items() if k != "updated_at"}
        srv = stable.get("server")
        if isinstance(srv, Mapping) and "uptime_sec" in srv:
            stable["server"] = {k: v for k, v in srv.items() if k != "uptime_sec"}
        return hashlib.sha256(
            json.dumps(stable, sort_keys=True, ensure_ascii=False, default=str).encode("utf-8")
        ).hexdigest()

    def _broadcast_state_updated(
        self,
        *,
        urgent: bool = True,
        reason: Optional[str] = None,
        dedup: bool = False,
    ) -> bool:
        """Broadcast `state.updated`, coalescing low-priority updates within
        `_state_broadcast_throttle_sec` while delivering urgent changes immediately."""
        now = time.monotonic()
        with self._ws_lock:
            if not urgent and self._state_broadcast_throttle_sec > 0.0:
                if (now - self._last_state_broadcast_monotonic) < self._state_broadcast_throttle_sec:
                    self._state_broadcast_pending = True
                    return False
            self._last_state_broadcast_monotonic = now
            self._state_broadcast_pending = False
        snap = self.state_snapshot()
        digest = self._state_snapshot_digest(snap)
        if dedup and digest == self._last_state_snapshot_digest:
            return False
        self._last_state_snapshot_digest = digest
        payload: dict[str, Any] = {"state": snap}
        if reason:
            payload["reason"] = reason
        self.broadcast_event("state.updated", payload)
        return True

    def _should_capture_screen_on_poll(
        self,
        sname: str,
        *,
        now_m: float,
        had_delta: bool,
        reg_changed: bool,
        has_bridge: bool,
        has_live_pty: bool,
    ) -> bool:
        """Decide whether `_poll_once` should capture `sname`'s terminal screen on this tick.

        In-memory PTY snapshots, persistent `tmux -CC` bridges, initial ticks, active/dialog/draft
        sessions, and sessions with transcript/registry changes always capture immediately. Calm
        idle sessions that require a `tmux` CLI subprocess fork are throttled to cut idle fork rate.
        """
        if has_bridge or has_live_pty or had_delta or reg_changed:
            return True
        prev_tui = self._last_tui_states.get(sname)
        if prev_tui is None:
            return True
        if (
            prev_tui.get("status") != "idle"
            or prev_tui.get("prompt_dialog")
            or prev_tui.get("has_user_draft")
        ):
            return True
        threshold = (
            self._poll_sec_idle_capture_sec
            if sname == "secretary"
            else self._poll_bg_idle_capture_sec
        )
        last_cap = self._last_screen_capture_monotonic.get(sname, float("-inf"))
        return (now_m - last_cap) >= threshold

    def _has_active_tui_session(self) -> bool:
        for tui in self._last_tui_states.values():
            if not isinstance(tui, Mapping):
                continue
            if tui.get("status") != "idle" or tui.get("prompt_dialog"):
                return True
        return False

    def _compute_next_poll_interval(self, now_m: Optional[float] = None) -> float:
        """Compute adaptive sleep interval for `_event_poller_loop`:
        - No WS clients: sleep up to 5s (woken immediately when a client connects).
        - Active TUI or recent activity (within `_poll_idle_grace_sec`): base `_poll_interval`.
        - Calm idle (all sessions idle beyond grace): back off exponentially up to `_poll_idle_max_interval`.
        """
        with self._ws_lock:
            has_clients = bool(self._event_clients)
        if not has_clients:
            self._poll_current_interval = self._poll_interval
            return max(self._poll_interval, 5.0)
        cur_m = time.monotonic() if now_m is None else now_m
        if self._has_active_tui_session() or (cur_m - self._last_poll_activity_monotonic) < self._poll_idle_grace_sec:
            self._poll_current_interval = self._poll_interval
            return self._poll_interval
        next_iv = min(
            self._poll_idle_max_interval,
            max(self._poll_interval, self._poll_current_interval * 1.5),
        )
        self._poll_current_interval = next_iv
        return next_iv

    def _poll_once(self, prev_sigs: dict[str, tuple[int, int]]) -> bool:
        watched = {
            "registry": self.home / "registry.json",
            "queue": self.home / "queue.md",
            "notices": self.home / "notices.md",
            "reminders": self.home / "reminders.json",
        }
        changed: set[str] = set()
        for key, path in watched.items():
            sig = self._file_sig(path)
            if key in prev_sigs and prev_sigs[key] != sig:
                changed.add(key)
            prev_sigs[key] = sig

        with self._ws_lock:
            has_clients = bool(self._event_clients)
        if not has_clients:
            return False

        now_m = time.monotonic()
        urgent_state_change = False
        normal_state_change = False
        poll_had_activity = bool(changed)

        if "queue" in changed or "notices" in changed:
            q_data = self.queue_store.load_queue()
            n_data = self.queue_store.load_notices()
            self.broadcast_event(
                "queue.updated",
                {
                    "queue": _slim_queue_payload(q_data),
                    "notices": _slim_notices_payload(n_data),
                    "decisions": self.list_decisions(queue_data=q_data),
                    "todos": self.list_todos(notices_data=n_data),
                },
            )
            urgent_state_change = True
        if "reminders" in changed:
            urgent_state_change = True

        # Incremental transcript & TUI state change detection for active sessions
        reg_sig = prev_sigs.get("registry")
        reg_changed = "registry" in changed
        if reg_changed:
            self._tmux_pane_index_cache.clear()
        if self._last_polled_reg is not None and not reg_changed and reg_sig == self._last_polled_reg_sig:
            reg = self._last_polled_reg
        else:
            reg = self._read_registry()
            self._last_polled_reg = reg
            self._last_polled_reg_sig = reg_sig
        reg_status_sig = self._registry_status_signature(reg)
        if reg_changed:
            if self._last_registry_status_sig is None or reg_status_sig != self._last_registry_status_sig:
                urgent_state_change = True
            else:
                normal_state_change = True
        self._last_registry_status_sig = reg_status_sig

        session_names = ["secretary"]
        workers = reg.get("workers") if isinstance(reg.get("workers"), dict) else {}
        for wname, meta in workers.items():
            if not isinstance(meta, dict):
                continue
            raw_st = str(meta.get("status") or meta.get("state") or "").lower()
            if raw_st not in ("shelved", "closed", "archived", "exited"):
                session_names.append(wname)
        for pty_info in self.pty_host.list_sessions():
            pname = str(pty_info.get("name") or "")
            if pname and pty_info.get("alive") and pname not in session_names:
                session_names.append(pname)

        subtask_counts_changed = False
        metrics_changed = False
        dialog_changed = False
        status_changed = False
        has_tmux_bin = bool(shutil.which("tmux"))

        # Batch tmux `list-panes -a` lazily once per socket (and reuse across calm ticks within TTL)
        self._poll_tmux_panes_local.cache = {}
        try:
            for sname in session_names:
                meta = self._session_meta(sname)
                had_delta = False
                src, tpath = self._resolve_transcript_source(sname, meta)
                if src is not None and tpath is not None:
                    with contextlib.suppress(Exception):
                        delta = self.transcripts.read_delta_turns(src, tpath)
                        seen_set = self._seen_turn_ids.setdefault(sname, set())
                        delta_turns = delta.get("turns") or []
                        if delta_turns:
                            had_delta = True
                            poll_had_activity = True
                        for raw_turn in delta_turns:
                            nt = _normalize_turn(raw_turn)
                            tid = nt["turn_id"]
                            ev_type = "turn.updated" if tid in seen_set else "turn.appended"
                            seen_set.add(tid)
                            self.broadcast_event(ev_type, {"session": sname, "turn": nt}, session=sname)

                        if src in ("agy", "claude", "codex"):
                            is_unchanged = bool(delta.get("unchanged"))
                            disk_subagents_changed = False
                            if src == "claude" and isinstance(tpath, Path):
                                sub_dir = tpath.parent / tpath.stem / "subagents"
                                sub_sig = self._file_sig(sub_dir)
                                if self._last_claude_subagent_dir_sigs.get(sname) != sub_sig:
                                    self._last_claude_subagent_dir_sigs[sname] = sub_sig
                                    disk_subagents_changed = True
                            skip_inspector_rehash = (
                                is_unchanged
                                and not delta_turns
                                and not disk_subagents_changed
                                and sname in self._last_inspector_sigs
                                and sname in self._last_metrics_sigs
                            )
                            if not skip_inspector_rehash:
                                live_m = delta.get("live_metrics")
                                if isinstance(live_m, dict):
                                    m_sig = json.dumps(live_m, sort_keys=True, ensure_ascii=False)
                                    prev_m_sig = self._last_metrics_sigs.get(sname)
                                    if prev_m_sig != m_sig:
                                        self._last_metrics_sigs[sname] = m_sig
                                        if prev_m_sig is not None or live_m.get("tokens_total") is not None:
                                            metrics_changed = True
                                if delta_turns:
                                    metrics_changed = True
                                norm_steps = [
                                    {
                                        "index": i + 1,
                                        "title": str(st.get("title") or ""),
                                        "status": str(st.get("status") or "pending"),
                                        **({"kind": str(st["kind"])} if st.get("kind") else {}),
                                        **({"detail": str(st["detail"])} if st.get("detail") else {}),
                                    }
                                    for i, st in enumerate(delta.get("live_steps") or [])
                                    if isinstance(st, dict) and st.get("title")
                                ]
                                norm_subtasks = self._collect_live_subtasks(
                                    src,
                                    tpath,
                                    delta.get("live_subtasks") or [],
                                )
                                sig_digest = hashlib.sha256(
                                    json.dumps(
                                        {"steps": norm_steps, "subtasks": norm_subtasks},
                                        sort_keys=True,
                                        ensure_ascii=False,
                                    ).encode("utf-8")
                                ).hexdigest()
                                prev_sig = self._last_inspector_sigs.get(sname)
                                if prev_sig != sig_digest and (norm_steps or norm_subtasks or prev_sig is not None):
                                    self._last_inspector_sigs[sname] = sig_digest
                                    poll_had_activity = True
                                    self.broadcast_event(
                                        "inspector.updated",
                                        {
                                            "session": sname,
                                            "steps": norm_steps,
                                            "subtasks": norm_subtasks,
                                        },
                                        session=sname,
                                    )
                                new_counts = (
                                    len(norm_subtasks),
                                    sum(1 for st in norm_subtasks if str(st.get("status") or "").lower() == "running"),
                                )
                                prev_counts = self._last_subtask_counts.get(sname, (0, 0))
                                self._last_subtask_counts[sname] = new_counts
                                if prev_counts != new_counts:
                                    subtask_counts_changed = True

                has_bridge = self._bridge_matches_meta(meta)
                has_live_pty = bool(
                    (ps := self.pty_host.get_session(sname)) is not None and ps.is_alive()
                )
                can_capture = has_bridge or has_live_pty or (has_tmux_bin and not meta.get("host"))
                if can_capture and self._should_capture_screen_on_poll(
                    sname,
                    now_m=now_m,
                    had_delta=had_delta,
                    reg_changed=reg_changed,
                    has_bridge=has_bridge,
                    has_live_pty=has_live_pty,
                ):
                    self._last_screen_capture_monotonic[sname] = now_m
                    screen = self._capture_session_screen(sname)
                    if screen:
                        tui = self._project_session_tui(sname, screen, meta=meta)
                        prev_tui = self._last_tui_states.get(sname)
                        if _tui_state_semantic_key(prev_tui) != _tui_state_semantic_key(tui):
                            self._last_tui_states[sname] = tui
                            poll_had_activity = True
                            self.broadcast_event("tui.state", {"session": sname, "tui_state": tui}, session=sname)
                            prev_dlg = prev_tui.get("prompt_dialog") if prev_tui else None
                            cur_dlg = tui.get("prompt_dialog")
                            prev_needs_attn = _dialog_requires_user_attention(prev_dlg)
                            cur_needs_attn = _dialog_requires_user_attention(cur_dlg)
                            if prev_dlg != cur_dlg and (prev_needs_attn or cur_needs_attn):
                                dialog_changed = True
                            if cur_dlg and cur_needs_attn and prev_dlg != cur_dlg:
                                self.broadcast_event(
                                    "tui.dialog",
                                    {"session": sname, "dialog": cur_dlg, "tui_state": tui},
                                    session=sname,
                                )
                            if prev_tui is not None and prev_tui.get("status") != tui.get("status"):
                                status_changed = True

            # Prune cached inspector signatures & subtask counts for sessions no longer in registry
            known_sessions = {"secretary", *workers.keys()}
            for stale in list(self._last_inspector_sigs.keys()):
                if stale not in known_sessions:
                    self._last_inspector_sigs.pop(stale, None)
            for stale in list(self._last_subtask_counts.keys()):
                if stale not in known_sessions:
                    self._last_subtask_counts.pop(stale, None)
            for stale in list(self._last_metrics_sigs.keys()):
                if stale not in known_sessions:
                    self._last_metrics_sigs.pop(stale, None)
            for stale in list(self._last_screen_capture_monotonic.keys()):
                if stale not in known_sessions:
                    self._last_screen_capture_monotonic.pop(stale, None)
            for stale in list(self._last_claude_subagent_dir_sigs.keys()):
                if stale not in known_sessions:
                    self._last_claude_subagent_dir_sigs.pop(stale, None)

            if urgent_state_change or dialog_changed or status_changed:
                self._broadcast_state_updated(urgent=True)
            elif self._state_broadcast_pending:
                self._broadcast_state_updated(urgent=False, dedup=False)
            elif normal_state_change or subtask_counts_changed or metrics_changed:
                self._broadcast_state_updated(urgent=False, dedup=True)
        finally:
            self._poll_tmux_panes_local.cache = None

        if poll_had_activity:
            self._last_poll_activity_monotonic = now_m
            self._poll_current_interval = self._poll_interval
        return poll_had_activity

    def _event_poller_loop(self) -> None:
        sigs: dict[str, tuple[int, int]] = {}
        # Initialize file signatures without emitting spurious startup diffs
        for key, fname in (
            ("registry", "registry.json"),
            ("queue", "queue.md"),
            ("notices", "notices.md"),
            ("reminders", "reminders.json"),
        ):
            sigs[key] = self._file_sig(self.home / fname)
        while not self._stop_event.is_set():
            wait_sec = self._compute_next_poll_interval()
            woken = self._poll_wake_event.wait(wait_sec)
            if self._stop_event.is_set():
                break
            if woken:
                self._poll_wake_event.clear()
            with contextlib.suppress(Exception):
                self._poll_once(sigs)

    # ---------- HTTP Server Lifecycle ----------

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def _write_pid_info(self) -> None:
        info = {
            "pid": os.getpid(),
            "host": self.host,
            "port": self.port,
            "url": self.url,
            "token_file": str(self.home / "daemon.token"),
            "started_at": self._started_at,
            "version": DAEMON_API_VERSION,
        }
        path = self.home / "daemon.json"
        tmp = path.with_name(f".daemon.json.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(info, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp.replace(path)

    def _remove_pid_info(self) -> None:
        path = self.home / "daemon.json"
        with contextlib.suppress(OSError):
            if path.is_file():
                data = _read_json_file(path, {})
                if isinstance(data, dict) and data.get("pid") == os.getpid():
                    path.unlink(missing_ok=True)

    def _acquire_pty_tmux_bridge(
        self,
        sock: Optional[str],
        pane_id: str,
        fallback_window_id: str = "",
    ) -> Optional[
        tuple[
            tuple[Optional[str], str],
            TmuxControlBridge,
            str,
            threading.Lock,
            threading.Lock,
            dict[str, int],
            set[str],
        ]
    ]:
        """Acquire a refcounted on-demand `TmuxControlBridge` for a local tmux pane.

        Returns `(pool_key, bridge, window_id, pane_sub_lock, pane_gate_lock, pane_subscribers, muted_panes)`
        or `None` when Control Mode cannot attach (letting `/ws/pty` fall back cleanly to CLI polling).
        """
        if self._stop_event.is_set() or not pane_id or not shutil.which("tmux"):
            return None
        probe = _tmux_cli_run(
            sock,
            "display-message",
            "-p",
            "-t",
            pane_id,
            "#{session_name}\t#{window_id}",
            timeout=2.0,
        )
        if probe.returncode != 0 or not probe.stdout.strip():
            return None
        parts = probe.stdout.splitlines()[0].split("\t")
        sess_name = parts[0].strip() if parts else ""
        win_id = (parts[1].strip() if len(parts) > 1 and parts[1].strip() else fallback_window_id)
        if not sess_name:
            return None

        key = (sock, sess_name)
        with self._pty_bridge_lock:
            if self._stop_event.is_set():
                return None
            entry = self._pty_tmux_bridges.get(key)
            if entry is not None:
                bridge: TmuxControlBridge = entry["bridge"]
                if bridge.connected:
                    entry["refcount"] += 1
                    return (
                        key,
                        bridge,
                        win_id,
                        entry["pane_sub_lock"],
                        entry["pane_gate_lock"],
                        entry["pane_subscribers"],
                        entry["muted_panes"],
                    )
                self._pty_tmux_bridges.pop(key, None)

        new_bridge = TmuxControlBridge(
            session=sess_name,
            socket_name=sock,
            auto_reconnect=False,
        )
        muted_initial: set[str] = set()
        try:
            new_bridge.start()
            # Verify live control protocol and mute all sibling panes so background workers emit zero `%output`.
            raw_panes = new_bridge.send_command('list-panes -s -F "#{pane_id}"', timeout=2.0)
            sibling_panes = [p.strip() for p in raw_panes.splitlines() if p.strip()]
            mute_map: dict[str, bool] = {pid: False for pid in sibling_panes if pid != pane_id}
            if mute_map:
                with contextlib.suppress(TmuxControlError, ValueError):
                    if new_bridge.set_panes_output(mute_map, pause_after=0, timeout=2.0):
                        muted_initial.update(mute_map.keys())
        except Exception:
            with contextlib.suppress(Exception):
                new_bridge.stop(timeout=0.5)
            return None

        duplicate_bridge: Optional[TmuxControlBridge] = None
        chosen = None
        with self._pty_bridge_lock:
            if self._stop_event.is_set():
                duplicate_bridge = new_bridge
            else:
                existing = self._pty_tmux_bridges.get(key)
                if existing is not None and existing["bridge"].connected:
                    existing["refcount"] += 1
                    chosen = (
                        key,
                        existing["bridge"],
                        win_id,
                        existing["pane_sub_lock"],
                        existing["pane_gate_lock"],
                        existing["pane_subscribers"],
                        existing["muted_panes"],
                    )
                    duplicate_bridge = new_bridge
                else:
                    pane_sub_lock = threading.Lock()
                    pane_gate_lock = threading.Lock()
                    pane_subscribers: dict[str, int] = {}
                    self._pty_tmux_bridges[key] = {
                        "bridge": new_bridge,
                        "refcount": 1,
                        "pane_sub_lock": pane_sub_lock,
                        "pane_gate_lock": pane_gate_lock,
                        "pane_subscribers": pane_subscribers,
                        "muted_panes": muted_initial,
                    }
                    chosen = (
                        key,
                        new_bridge,
                        win_id,
                        pane_sub_lock,
                        pane_gate_lock,
                        pane_subscribers,
                        muted_initial,
                    )

        if duplicate_bridge is not None:
            with contextlib.suppress(Exception):
                duplicate_bridge.stop(timeout=0.5)
        return chosen

    def _release_pty_tmux_bridge(self, key: tuple[Optional[str], str], bridge: TmuxControlBridge) -> None:
        to_stop: Optional[TmuxControlBridge] = None
        with self._pty_bridge_lock:
            entry = self._pty_tmux_bridges.get(key)
            if entry is not None and entry["bridge"] is bridge:
                entry["refcount"] -= 1
                if entry["refcount"] <= 0:
                    self._pty_tmux_bridges.pop(key, None)
                    to_stop = bridge
        if to_stop is not None:
            with contextlib.suppress(Exception):
                to_stop.stop(timeout=1.0)

    def _send_tmux_pty_input(
        self,
        pane_id: str,
        data: str,
        *,
        bridge: Optional[Any] = None,
    ) -> None:
        """Forward terminal input bytes/text to a tmux pane over `TmuxControlBridge`."""
        target_bridge = bridge if bridge is not None else self.tmux_bridge
        if not data or target_bridge is None or not target_bridge.connected:
            return
        # Fast path: single-roundtrip `send-keys -H` preserves single keystrokes, UTF-8/IME,
        # escape sequences, and xterm.js bracketed pastes without paste-buffer churn.
        if hasattr(target_bridge, "send_raw_bytes"):
            try:
                target_bridge.send_raw_bytes(pane_id, data)
                return
            except TmuxCommandError:
                pass  # Older tmux (< 2.1) without `send-keys -H`: fall through to legacy path
        special_map = {
            "\r": "Enter",
            "\n": "Enter",
            "\x03": "C-c",
            "\x04": "C-d",
            "\x1b": "Escape",
            "\x7f": "BSpace",
            "\t": "Tab",
        }
        if data in special_map:
            target_bridge.send_keys(pane_id, special_map[data])
            return
        # Handle embedded trailing Enter cleanly, otherwise paste/send literal text
        if data.endswith(("\r", "\n")) and len(data) > 1 and "\r" not in data[:-1] and "\n" not in data[:-1]:
            target_bridge.inject_text(pane_id, data[:-1], submit=True, submit_delay=0.01)
            return
        target_bridge.inject_text(pane_id, data, submit=False)

    def _send_cli_tmux_pty_input(self, sock: Optional[str], pane_id: str, data: str) -> None:
        """Forward terminal keyboard bytes/text to a tmux pane via `tmux` CLI."""
        if not data or not pane_id or not shutil.which("tmux"):
            return
        raw = data.encode("utf-8", errors="replace")
        if len(raw) <= 256:
            hex_args = [f"{b:02x}" for b in raw]
            res = _tmux_cli_run(sock, "send-keys", "-H", "-t", pane_id, "--", *hex_args, timeout=3.0)
            if res.returncode == 0:
                return
        special_map = {
            "\r": "Enter",
            "\n": "Enter",
            "\x03": "C-c",
            "\x04": "C-d",
            "\x1b": "Escape",
            "\x7f": "BSpace",
            "\t": "Tab",
            "\x1b[A": "Up",
            "\x1b[B": "Down",
            "\x1b[C": "Right",
            "\x1b[D": "Left",
        }
        if data in special_map:
            _tmux_cli_run(sock, "send-keys", "-t", pane_id, special_map[data], timeout=3.0)
            return
        has_submit = data.endswith(("\r", "\n"))
        body = data.rstrip("\r\n") if has_submit else data
        if body:
            if len(body) <= 64 and "\n" not in body and "\r" not in body and "\x1b" not in body:
                _tmux_cli_run(sock, "send-keys", "-t", pane_id, "-l", "--", body, timeout=3.0)
            else:
                buf_name = f"curia-pty-{secrets.token_hex(4)}"
                lr = _tmux_cli_run(sock, "load-buffer", "-b", buf_name, "-", input_text=body, timeout=3.0)
                if lr.returncode == 0:
                    _tmux_cli_run(sock, "paste-buffer", "-p", "-d", "-b", buf_name, "-t", pane_id, timeout=3.0)
        if has_submit:
            _tmux_cli_run(sock, "send-keys", "-t", pane_id, "Enter", timeout=3.0)

    def _build_handler_cls(self):
        daemon = self

        class DaemonHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass  # Silence noisy stderr logs in daemon/tests

            def _parsed(self) -> tuple[str, dict[str, list[str]]]:
                u = urllib.parse.urlsplit(self.path)
                return u.path, urllib.parse.parse_qs(u.query)

            def _add_cors_headers(self) -> None:
                origin = self.headers.get("Origin")
                if origin and daemon.is_allowed_origin(origin):
                    self.send_header("Access-Control-Allow-Origin", origin)
                    self.send_header("Vary", "Origin")
                    self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
                    self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
                    self.send_header("Access-Control-Max-Age", "600")

            def _extract_token(self, query: dict[str, list[str]], *, allow_query: bool = True) -> Optional[str]:
                auth = self.headers.get("Authorization") or ""
                if auth.lower().startswith("bearer "):
                    return auth[7:].strip()
                if allow_query:
                    toks = query.get("token")
                    if toks:
                        return toks[0]
                return None

            def _require_auth(self, query: dict[str, list[str]], *, allow_query: bool = True) -> bool:
                if daemon.verify_token(self._extract_token(query, allow_query=allow_query)):
                    return True
                self._send_json({"error": "unauthorized"}, status=HTTPStatus.UNAUTHORIZED)
                return False

            def _check_origin(self) -> bool:
                origin = self.headers.get("Origin")
                if origin is not None and not daemon.is_allowed_origin(origin):
                    self._send_json({"error": "forbidden origin"}, status=HTTPStatus.FORBIDDEN)
                    return False
                return True

            def _parse_content_length(self) -> int:
                raw = self.headers.get("Content-Length")
                if raw is None or not str(raw).strip():
                    return 0
                try:
                    val = int(str(raw).strip())
                except ValueError as exc:
                    raise ValueError(f"invalid Content-Length header: {raw!r}") from exc
                if val < 0:
                    raise ValueError(f"invalid negative Content-Length header: {raw!r}")
                return val

            def _read_json_body(self, *, max_bytes: int = MAX_JSON_BODY_BYTES) -> dict[str, Any]:
                length = self._parse_content_length()
                if length <= 0:
                    return {}
                if length > max_bytes:
                    raise OverflowError(f"request body too large ({length} > {max_bytes} bytes)")
                raw = self.rfile.read(length)
                try:
                    obj = json.loads(raw.decode("utf-8"))
                    return obj if isinstance(obj, dict) else {}
                except ValueError:
                    return {}

            def _read_strict_json_body(self, *, max_bytes: int = MAX_JSON_BODY_BYTES) -> dict[str, Any]:
                length = self._parse_content_length()
                if length <= 0:
                    raise ValueError("empty JSON body")
                if length > max_bytes:
                    raise OverflowError(f"request body too large ({length} > {max_bytes} bytes)")
                raw = self.rfile.read(length)
                try:
                    obj = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise ValueError(f"invalid JSON body: {exc}") from exc
                if not isinstance(obj, dict):
                    raise ValueError("JSON body must be an object")
                return obj

            def _send_json(self, obj: Any, status: int = HTTPStatus.OK) -> None:
                body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                self.send_response(int(status))
                self._add_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)

            def _send_html(self, html: str, status: int = HTTPStatus.OK) -> None:
                body = html.encode("utf-8")
                self.send_response(int(status))
                self._add_cors_headers()
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)

            def _send_bytes(self, data: bytes, content_type: str, status: int = HTTPStatus.OK) -> None:
                self.send_response(int(status))
                self._add_cors_headers()
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Security-Policy", "default-src 'none'")
                self.send_header("Cache-Control", "private, max-age=300")
                self.end_headers()
                self.wfile.write(data)

            def _upgrade_websocket(self) -> Optional[WebSocketConnection]:
                if not self._check_origin():
                    return None
                key = self.headers.get("Sec-WebSocket-Key")
                if not key:
                    self._send_json({"error": "missing Sec-WebSocket-Key"}, status=HTTPStatus.BAD_REQUEST)
                    return None
                accept = WebSocketConnection.accept_key(key)
                resp = (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                )
                self.connection.sendall(resp.encode("ascii"))
                self.close_connection = True
                return WebSocketConnection(self.connection)

            def _handle_ws_events(self, query: dict[str, list[str]]) -> None:
                ws = self._upgrade_websocket()
                if ws is None:
                    return

                since_param = (query.get("since_id") or [None])[0]
                since_id: Optional[int] = None
                if since_param is not None and str(since_param).strip() != "":
                    with contextlib.suppress(ValueError):
                        since_id = int(str(since_param).strip())

                sub = _EventSubscriber(ws, last_seq=since_id or 0)
                try:
                    with sub.lock:
                        with daemon._ws_lock:
                            cur_seq = daemon._event_seq
                            replay = (
                                [e for e in daemon._event_history if int(e.get("seq") or 0) > since_id]
                                if since_id is not None
                                else []
                            )
                            daemon._event_clients.append(sub)
                        daemon._wake_poller()
                        ws.send_json({
                            "type": "hello",
                            "id": cur_seq,
                            "seq": cur_seq,
                            "payload": {"daemon": daemon.url, "version": DAEMON_API_VERSION},
                            "at": _utc_now_iso(),
                        })
                        for ev in replay:
                            ws.send_json(ev)
                            sub.last_seq = max(sub.last_seq, int(ev.get("seq") or 0))

                    while not ws.closed:
                        try:
                            msg = ws.recv_message(timeout=1.0)
                            if msg and msg.strip() == "ping":
                                ws.send_json({"type": "pong", "at": _utc_now_iso()})
                        except WebSocketClosed:
                            break
                finally:
                    ws.close()
                    with daemon._ws_lock:
                        with contextlib.suppress(ValueError):
                            daemon._event_clients.remove(sub)

            def _serve_ws_tmux_pty(
                self,
                ws: WebSocketConnection,
                bridge: Any,
                session_ref: str,
                pane_id: str,
                window_id: str,
                query: dict[str, list[str]],
                *,
                pane_sub_lock: threading.Lock,
                pane_gate_lock: threading.Lock,
                pane_subscribers: dict[str, int],
                muted_panes: Optional[set[str]] = None,
                mute_untracked: bool = False,
            ) -> None:
                pump = _WsPtyOutputPump(ws, name=f"ws-pty-out-{pane_id}")

                def _on_tmux_output(pid: str, data: bytes) -> None:
                    if pid == pane_id:
                        pump.push(data)
                        return
                    if mute_untracked and pid and muted_panes is not None:
                        should_spawn_mute = False
                        with pane_sub_lock:
                            if pane_subscribers.get(pid, 0) == 0 and pid not in muted_panes:
                                muted_panes.add(pid)
                                should_spawn_mute = True
                        if should_spawn_mute:
                            threading.Thread(
                                target=_mute_pane_quiet,
                                args=(bridge, pid),
                                kwargs={
                                    "pane_sub_lock": pane_sub_lock,
                                    "pane_gate_lock": pane_gate_lock,
                                    "pane_subscribers": pane_subscribers,
                                    "muted_panes": muted_panes,
                                },
                                name=f"tmux-mute-{pid}",
                                daemon=True,
                            ).start()

                def _on_bridge_disconnect(_reason: str) -> None:
                    # Non-blocking abort so `tmux-cc-reader` NEVER blocks on a slow client's
                    # `ws._send_lock` / `sendall()`; wakes recv & pump threads immediately.
                    ws.abort()
                    pump.signal_close()

                unsub_output = bridge.on_output(_on_tmux_output)
                unsub_disconnect: Optional[Callable[[], None]] = None
                if hasattr(bridge, "on_disconnect"):
                    unsub_disconnect = bridge.on_disconnect(_on_bridge_disconnect)

                subscribed = False
                try:
                    # Serialize subscribe + `set_pane_output(True)` under `pane_gate_lock` so a
                    # concurrent unsubscribe or async sibling mute can never overwrite ON with OFF.
                    with pane_gate_lock:
                        with pane_sub_lock:
                            pane_subscribers[pane_id] = pane_subscribers.get(pane_id, 0) + 1
                            if muted_panes is not None:
                                muted_panes.discard(pane_id)
                            subscribed = True
                        with contextlib.suppress(TmuxControlError, ValueError):
                            bridge.set_pane_output(pane_id, True)

                    cols_q = (query.get("cols") or [None])[0]
                    rows_q = (query.get("rows") or [None])[0]
                    if cols_q and rows_q:
                        with contextlib.suppress(TmuxControlError, ValueError):
                            c_i, r_i = int(cols_q), int(rows_q)
                            if c_i > 0 and r_i > 0:
                                bridge.set_window_size(window_id, c_i, r_i)

                    # Drop pre-snapshot resize bytes before capturing initial screen snapshot
                    pump.clear_pending()
                    snap = ""
                    with contextlib.suppress(TmuxControlError, ValueError):
                        snap = bridge.capture_pane(pane_id, join_wrapped=False, keep_ansi=True)
                    cursor_state: Optional[dict[str, Any]] = None
                    with contextlib.suppress(TmuxControlError, ValueError):
                        if hasattr(bridge, "get_pane_cursor_state"):
                            cursor_state = bridge.get_pane_cursor_state(pane_id)
                        elif hasattr(bridge, "send_command"):
                            raw_cur = bridge.send_command(
                                f"display-message -p -t {tmux_quote(pane_id)} {tmux_quote(PANE_CURSOR_FORMAT)}",
                                timeout=2.0,
                            )
                            cursor_state = parse_pane_cursor_state(raw_cur)
                    snap_payload: dict[str, Any] = {
                        "type": "snapshot",
                        "session": {"name": session_ref, "pane_id": pane_id, "window_id": window_id},
                        "data": compose_tmux_pty_snapshot(snap, cursor_state),
                    }
                    if cursor_state is not None:
                        snap_payload["cursor"] = cursor_state
                    ws.send_json(snap_payload)
                    pump.start_live()

                    while not ws.closed and not daemon._stop_event.is_set() and bridge.connected:
                        try:
                            raw = ws.recv_message(timeout=0.5)
                        except WebSocketClosed:
                            break
                        if raw is None:
                            continue
                        try:
                            cmd = json.loads(raw)
                        except ValueError:
                            with contextlib.suppress(TmuxControlError, ValueError):
                                daemon._send_tmux_pty_input(pane_id, raw, bridge=bridge)
                            continue
                        if not isinstance(cmd, dict):
                            continue
                        ctype = cmd.get("type")
                        if ctype == "input":
                            with contextlib.suppress(TmuxControlError, ValueError):
                                daemon._send_tmux_pty_input(pane_id, str(cmd.get("data") or ""), bridge=bridge)
                        elif ctype == "key":
                            k = str(cmd.get("key") or "")
                            if k:
                                with contextlib.suppress(TmuxControlError, ValueError):
                                    bridge.send_keys(pane_id, k)
                        elif ctype == "resize":
                            with contextlib.suppress(TmuxControlError, ValueError):
                                c_i = int(cmd.get("cols") or 0)
                                r_i = int(cmd.get("rows") or 0)
                                if c_i > 0 and r_i > 0:
                                    bridge.set_window_size(window_id, c_i, r_i)
                finally:
                    unsub_output()
                    if unsub_disconnect is not None:
                        with contextlib.suppress(Exception):
                            unsub_disconnect()
                    pump.close()
                    if subscribed:
                        with pane_gate_lock:
                            with pane_sub_lock:
                                rem = pane_subscribers.get(pane_id, 1) - 1
                                if rem <= 0:
                                    pane_subscribers.pop(pane_id, None)
                                    should_disable = True
                                else:
                                    pane_subscribers[pane_id] = rem
                                    should_disable = False
                            if should_disable and bridge.connected:
                                with contextlib.suppress(TmuxControlError, ValueError):
                                    bridge.set_pane_output(pane_id, False)
                                if muted_panes is not None:
                                    with pane_sub_lock:
                                        if pane_subscribers.get(pane_id, 0) == 0:
                                            muted_panes.add(pane_id)

            def _handle_ws_pty(self, session_ref: str, query: dict[str, list[str]]) -> None:
                # Priority 1: Local PtyDaemonHost session (Phase 1 compatibility)
                sess = daemon.pty_host.get_session(session_ref)
                if sess is not None:
                    ws = self._upgrade_websocket()
                    if ws is None:
                        return
                    with daemon._ws_lock:
                        daemon._pty_clients.append(ws)

                    pump = _WsPtyOutputPump(ws, name=f"ws-pty-host-{sess.id}")

                    def _on_chunk(_sid: str, chunk: bytes) -> None:
                        pump.push(chunk)

                    cols_q = (query.get("cols") or [None])[0]
                    rows_q = (query.get("rows") or [None])[0]
                    if cols_q and rows_q:
                        with contextlib.suppress(Exception):
                            sess.resize(int(cols_q), int(rows_q))
                    snap_bytes, detach = sess.snapshot_and_attach(_on_chunk)
                    try:
                        cursor_state = sess.cursor_state()
                        snap_text = snap_bytes.decode("utf-8", errors="replace")
                        if not cursor_state["visible"] and not snap_text.endswith("\x1b[?25l"):
                            snap_text = f"{snap_text}\x1b[?25l"
                        ws.send_json({
                            "type": "snapshot",
                            "session": sess.to_dict(),
                            "cursor": cursor_state,
                            "data": snap_text,
                        })
                        pump.start_live()
                        while not ws.closed and not daemon._stop_event.is_set():
                            try:
                                raw = ws.recv_message(timeout=0.5)
                            except WebSocketClosed:
                                break
                            if raw is None:
                                continue
                            try:
                                cmd = json.loads(raw)
                            except ValueError:
                                continue
                            if not isinstance(cmd, dict):
                                continue
                            ctype = cmd.get("type")
                            if ctype == "input" and sess.is_alive():
                                with contextlib.suppress(Exception):
                                    sess.write(str(cmd.get("data") or ""))
                            elif ctype == "key" and sess.is_alive():
                                with contextlib.suppress(Exception):
                                    sess.send_key(str(cmd.get("key") or ""))
                            elif ctype == "resize":
                                with contextlib.suppress(Exception):
                                    sess.resize(int(cmd.get("cols") or 120), int(cmd.get("rows") or 36))
                    finally:
                        detach()
                        pump.close()
                        ws.close()
                        with daemon._ws_lock:
                            with contextlib.suppress(ValueError):
                                daemon._pty_clients.remove(ws)
                    return

                try:
                    if session_ref.startswith("%"):
                        if not _PANE_ID_RE.fullmatch(session_ref):
                            raise ValueError(f"invalid tmux pane id: {session_ref!r}")
                    else:
                        _validate_worker_name(session_ref)
                except ValueError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                    return

                meta = {} if session_ref.startswith("%") else daemon._session_meta(session_ref)

                # Priority 2: Daemon-attached tmux -CC `%output` gated stream
                if daemon.tmux_bridge is not None and daemon.tmux_bridge.connected and daemon._bridge_matches_meta(meta):
                    pane_id, window_id = daemon._resolve_tmux_target(session_ref)
                    if not pane_id:
                        self._send_json({"error": f"unknown tmux session pane: {session_ref}"}, status=HTTPStatus.NOT_FOUND)
                        return

                    ws = self._upgrade_websocket()
                    if ws is None:
                        return
                    with daemon._ws_lock:
                        daemon._pty_clients.append(ws)
                    try:
                        self._serve_ws_tmux_pty(
                            ws,
                            daemon.tmux_bridge,
                            session_ref,
                            pane_id,
                            window_id,
                            query,
                            pane_sub_lock=daemon._pane_sub_lock,
                            pane_gate_lock=daemon._pane_gate_lock,
                            pane_subscribers=daemon._pane_subscribers,
                            muted_panes=None,
                            mute_untracked=False,
                        )
                    finally:
                        ws.close()
                        with daemon._ws_lock:
                            with contextlib.suppress(ValueError):
                                daemon._pty_clients.remove(ws)
                    return

                # Priority 2.5: On-demand local `tmux -C -u` Control Mode bridge (sub-ms real-time I/O, zero polling!)
                cli_pane, cli_win, cli_sock = daemon._resolve_cli_tmux_target(session_ref, meta)
                if cli_pane:
                    acquired = daemon._acquire_pty_tmux_bridge(cli_sock, cli_pane, fallback_window_id=cli_win)
                    if acquired is not None:
                        (
                            pool_key,
                            on_demand_bridge,
                            eff_win,
                            pool_sub_lock,
                            pool_gate_lock,
                            pool_subs,
                            pool_muted,
                        ) = acquired
                        ws: Optional[WebSocketConnection] = None
                        registered_ws = False
                        try:
                            ws = self._upgrade_websocket()
                            if ws is None:
                                return
                            with daemon._ws_lock:
                                daemon._pty_clients.append(ws)
                                registered_ws = True
                            self._serve_ws_tmux_pty(
                                ws,
                                on_demand_bridge,
                                session_ref,
                                cli_pane,
                                eff_win,
                                query,
                                pane_sub_lock=pool_sub_lock,
                                pane_gate_lock=pool_gate_lock,
                                pane_subscribers=pool_subs,
                                muted_panes=pool_muted,
                                mute_untracked=True,
                            )
                        finally:
                            daemon._release_pty_tmux_bridge(pool_key, on_demand_bridge)
                            if ws is not None:
                                ws.close()
                                if registered_ws:
                                    with daemon._ws_lock:
                                        with contextlib.suppress(ValueError):
                                            daemon._pty_clients.remove(ws)
                        return

                # Priority 3: Fallback CLI snapshot polling or remote SSH `--host` pane stream
                rhost_pair = None if cli_pane else daemon._build_remote_host(meta)
                if rhost_pair is not None:
                    with contextlib.suppress(Exception):
                        if not rhost_pair[0].is_alive(rhost_pair[1]):
                            rhost_pair = None
                if not cli_pane and rhost_pair is None:
                    self._send_json({"error": f"unknown PTY session: {session_ref}"}, status=HTTPStatus.NOT_FOUND)
                    return

                ws = self._upgrade_websocket()
                if ws is None:
                    return
                with daemon._ws_lock:
                    daemon._pty_clients.append(ws)

                remote_target = ""
                if rhost_pair is not None:
                    remote_target = rhost_pair[1]
                    with contextlib.suppress(Exception):
                        resolved = rhost_pair[0].resolve_worker_pane(rhost_pair[1], timeout=4.0)
                        if resolved:
                            remote_target = resolved

                def _capture_live_snap() -> tuple[str, Optional[dict[str, Any]]]:
                    if cli_pane:
                        cap = _tmux_cli_run(cli_sock, "capture-pane", "-p", "-e", "-t", cli_pane, timeout=3.0)
                        screen_text = cap.stdout if cap.returncode == 0 else ""
                        cur_state: Optional[dict[str, Any]] = None
                        cur_res = _tmux_cli_run(
                            cli_sock, "display-message", "-p", "-t", cli_pane, PANE_CURSOR_FORMAT, timeout=2.0
                        )
                        if cur_res.returncode == 0 and cur_res.stdout:
                            cur_state = parse_pane_cursor_state(cur_res.stdout)
                        return screen_text, cur_state
                    if rhost_pair is not None:
                        screen_text = ""
                        cur_state = None
                        with contextlib.suppress(Exception):
                            screen_text = rhost_pair[0]._remote_tmux(
                                "capture-pane", "-p", "-e", "-t", remote_target, check=False, timeout=4.0
                            )
                        with contextlib.suppress(Exception):
                            cur_raw = rhost_pair[0]._remote_tmux(
                                "display-message", "-p", "-t", remote_target, PANE_CURSOR_FORMAT, check=False, timeout=3.0
                            )
                            cur_state = parse_pane_cursor_state(cur_raw)
                        return screen_text, cur_state
                    return "", None

                def _forward_live_input(data_str: str) -> None:
                    if not data_str:
                        return
                    if cli_pane:
                        daemon._send_cli_tmux_pty_input(cli_sock, cli_pane, data_str)
                    elif rhost_pair is not None:
                        rhost, _ = rhost_pair
                        with contextlib.suppress(Exception):
                            if data_str in ("\r", "\n"):
                                rhost.send_key(remote_target, "Enter")
                            elif data_str == "\x1b":
                                rhost.send_key(remote_target, "Escape")
                            elif data_str == "\x03":
                                rhost.send_key(remote_target, "C-c")
                            else:
                                sub = data_str.endswith(("\r", "\n"))
                                body_s = data_str.rstrip("\r\n") if sub else data_str
                                rhost.send_input(remote_target, body_s, bracketed_paste=True, submit=sub, submit_delay=0.05)

                try:
                    last_snap, last_cursor = _capture_live_snap()
                    init_payload: dict[str, Any] = {
                        "type": "snapshot",
                        "session": {
                            "name": session_ref,
                            "pane_id": cli_pane or remote_target,
                            "window_id": cli_win or (rhost_pair[1] if rhost_pair else ""),
                        },
                        "data": compose_tmux_pty_snapshot(last_snap, last_cursor),
                    }
                    if last_cursor is not None:
                        init_payload["cursor"] = last_cursor
                    ws.send_json(init_payload)
                    base_poll_interval = 0.25 if cli_pane else 0.8
                    idle_poll_interval = 0.5 if cli_pane else 1.2
                    input_echo_delay = 0.03 if cli_pane else 0.08
                    idle_unchanged = 0
                    next_poll = time.monotonic() + base_poll_interval
                    force_snap = False
                    while not ws.closed and not daemon._stop_event.is_set():
                        wait_s = max(0.015, min(0.25, next_poll - time.monotonic()))
                        try:
                            raw = ws.recv_message(timeout=wait_s)
                        except WebSocketClosed:
                            break
                        if raw is not None:
                            try:
                                cmd = json.loads(raw)
                            except ValueError:
                                _forward_live_input(raw)
                                idle_unchanged = 0
                                next_poll = min(next_poll, time.monotonic() + input_echo_delay)
                            else:
                                if isinstance(cmd, dict):
                                    ctype = cmd.get("type")
                                    if ctype == "input":
                                        _forward_live_input(str(cmd.get("data") or ""))
                                        idle_unchanged = 0
                                        next_poll = min(next_poll, time.monotonic() + input_echo_delay)
                                    elif ctype == "key":
                                        k = str(cmd.get("key") or "")
                                        if k:
                                            if cli_pane:
                                                _tmux_cli_run(cli_sock, "send-keys", "-t", cli_pane, k, timeout=3.0)
                                            elif rhost_pair is not None:
                                                with contextlib.suppress(Exception):
                                                    rhost_pair[0].send_key(remote_target, k)
                                            idle_unchanged = 0
                                            next_poll = min(next_poll, time.monotonic() + input_echo_delay)
                                    elif ctype == "resize":
                                        force_snap = True
                                        idle_unchanged = 0
                                        next_poll = min(next_poll, time.monotonic() + input_echo_delay)
                        if time.monotonic() >= next_poll:
                            cur_snap, cur_cursor = _capture_live_snap()
                            changed = (cur_snap and cur_snap != last_snap) or (
                                cur_cursor is not None and cur_cursor != last_cursor
                            )
                            if changed or force_snap:
                                if cur_snap:
                                    last_snap = cur_snap
                                if cur_cursor is not None:
                                    last_cursor = cur_cursor
                                force_snap = False
                                idle_unchanged = 0
                                upd_payload: dict[str, Any] = {
                                    "type": "snapshot",
                                    "data": compose_tmux_pty_snapshot(last_snap, last_cursor),
                                }
                                if last_cursor is not None:
                                    upd_payload["cursor"] = last_cursor
                                ws.send_json(upd_payload)
                            else:
                                idle_unchanged += 1
                            cur_interval = idle_poll_interval if idle_unchanged >= 3 else base_poll_interval
                            next_poll = time.monotonic() + cur_interval
                finally:
                    ws.close()
                    with daemon._ws_lock:
                        with contextlib.suppress(ValueError):
                            daemon._pty_clients.remove(ws)

            def _handle_ws_shell(self, shell_id: str, query: dict[str, list[str]]) -> None:
                sid = str(shell_id or "").strip()
                if not _SHELL_ID_RE.fullmatch(sid):
                    self._send_json({"error": f"invalid shell id: {shell_id!r}"}, status=HTTPStatus.BAD_REQUEST)
                    return
                sh = daemon.shell_manager.get_shell(sid)
                if sh is None:
                    self._send_json({"error": f"unknown interactive shell: {sid}"}, status=HTTPStatus.NOT_FOUND)
                    return

                ws = self._upgrade_websocket()
                if ws is None:
                    return
                with daemon._ws_lock:
                    daemon._shell_clients.append(ws)

                cols_q = (query.get("cols") or [None])[0]
                rows_q = (query.get("rows") or [None])[0]
                if cols_q and rows_q:
                    with contextlib.suppress(Exception):
                        daemon.shell_manager.resize_shell(sh.id, int(cols_q), int(rows_q))

                replay_q = (query.get("replay") or ["1"])[0].strip().lower()
                want_replay = replay_q not in ("0", "false", "no")

                stream_lock = threading.Lock()
                live_ready = False
                pending_live: list[bytes] = []

                def _on_chunk(_sid: str, chunk: bytes) -> None:
                    if not chunk:
                        return
                    with stream_lock:
                        if not live_ready:
                            pending_live.append(chunk)
                            return
                    with contextlib.suppress(WebSocketClosed, OSError):
                        ws.send_bytes(chunk)

                def _on_exit(pty_sess: Any) -> None:
                    with contextlib.suppress(WebSocketClosed, OSError):
                        ws.send_json({
                            "type": "exit",
                            "shell_id": sh.id,
                            "exit_code": pty_sess.exit_code,
                        })

                snap_bytes, detach_out = sh.pty.snapshot_and_attach(_on_chunk)
                detach_exit = sh.pty.on_exit(_on_exit)
                try:
                    send_snap = snap_bytes if want_replay else b""
                    ws.send_json({
                        "type": "ready",
                        "shell": sh.to_dict(),
                        "snapshot_bytes": len(send_snap),
                    })
                    if send_snap:
                        ws.send_bytes(send_snap)
                    while True:
                        with stream_lock:
                            if not pending_live:
                                live_ready = True
                                break
                            batch = b"".join(pending_live)
                            pending_live.clear()
                        ws.send_bytes(batch)

                    if not sh.pty.is_alive():
                        ws.send_json({
                            "type": "exit",
                            "shell_id": sh.id,
                            "exit_code": sh.pty.exit_code,
                        })

                    while not ws.closed and not daemon._stop_event.is_set():
                        try:
                            frame_msg = ws.recv_frame_message(timeout=0.5)
                        except WebSocketClosed:
                            break
                        if frame_msg is None:
                            continue
                        opcode, payload = frame_msg
                        if opcode == 0x2:
                            if payload and sh.pty.is_alive():
                                with contextlib.suppress(Exception):
                                    sh.pty.write(payload)
                            continue
                        text = payload.decode("utf-8", errors="replace")
                        parsed_cmd: Optional[dict[str, Any]] = None
                        if text.startswith("{"):
                            try:
                                obj = json.loads(text)
                                if isinstance(obj, dict) and "type" in obj:
                                    parsed_cmd = obj
                            except ValueError:
                                parsed_cmd = None
                        if parsed_cmd is not None:
                            ctype = parsed_cmd.get("type")
                            if ctype == "input" and sh.pty.is_alive():
                                with contextlib.suppress(Exception):
                                    sh.pty.write(str(parsed_cmd.get("data") or ""))
                            elif ctype == "input_b64" and sh.pty.is_alive():
                                with contextlib.suppress(Exception):
                                    sh.pty.write(base64.b64decode(str(parsed_cmd.get("data") or "")))
                            elif ctype == "resize":
                                with contextlib.suppress(Exception):
                                    c_i = int(parsed_cmd.get("cols") or 120)
                                    r_i = int(parsed_cmd.get("rows") or 36)
                                    daemon.shell_manager.resize_shell(sh.id, c_i, r_i)
                            elif ctype == "ping":
                                with contextlib.suppress(WebSocketClosed, OSError):
                                    ws.send_json({"type": "pong", "at": _utc_now_iso()})
                        elif payload and sh.pty.is_alive():
                            with contextlib.suppress(Exception):
                                sh.pty.write(payload)
                except (WebSocketClosed, OSError):
                    pass
                finally:
                    # Keep the interactive shell PTY alive across WebSocket disconnects!
                    # Termination only happens on DELETE /api/shells/<id> or daemon shutdown.
                    detach_out()
                    detach_exit()
                    ws.close()
                    with daemon._ws_lock:
                        with contextlib.suppress(ValueError):
                            daemon._shell_clients.remove(ws)

            # ---------- OPTIONS (Loopback CORS Preflight) ----------

            def do_OPTIONS(self) -> None:
                if not self._check_origin():
                    return
                self.send_response(int(HTTPStatus.NO_CONTENT))
                self._add_cors_headers()
                self.send_header("Content-Length", "0")
                self.end_headers()

            # ---------- GET ----------

            def do_GET(self) -> None:
                path, query = self._parsed()
                if path in ("/", "/index.html"):
                    if daemon._cockpit_path.is_file():
                        self._send_html(daemon._cockpit_path.read_text(encoding="utf-8"))
                    else:
                        self._send_html("<h1>Agent Secretary Cockpit</h1>")
                    return
                if path == "/api/health":
                    if not self._check_origin():
                        return
                    self._send_json({"ok": True, "version": DAEMON_API_VERSION, "pid": os.getpid()})
                    return

                if not self._check_origin():
                    return
                if not self._require_auth(query):
                    return

                # WebSocket upgrades
                if path == "/ws/events":
                    self._handle_ws_events(query)
                    return
                if path.startswith("/ws/pty/"):
                    ref = urllib.parse.unquote(path[len("/ws/pty/"):])
                    self._handle_ws_pty(ref, query)
                    return
                if path.startswith("/ws/shell/"):
                    ref = urllib.parse.unquote(path[len("/ws/shell/"):])
                    self._handle_ws_shell(ref, query)
                    return

                try:
                    # Unified Daemon v1 GET routes
                    if path == "/api/shells":
                        if not self._require_auth(query, allow_query=False):
                            return
                        self._send_json({"ok": True, "shells": daemon.list_shells()})
                        return
                    if path == "/api/server/info":
                        self._send_json(daemon.server_info())
                        return
                    if path == "/api/state":
                        full_raw = (query.get("full") or [""])[0].strip().lower()
                        full_mode = full_raw in ("1", "true", "yes")
                        self._send_json(daemon.state_snapshot(full=full_mode))
                        return
                    if path == "/api/models":
                        if not self._require_auth(query, allow_query=False):
                            return
                        eng_val = (query.get("engine") or [""])[0].strip()
                        ref_raw = (query.get("refresh") or [""])[0].strip().lower()
                        force_refresh = ref_raw in ("1", "true", "yes")
                        self._send_json(daemon.get_models(engine=eng_val or None, refresh=force_refresh))
                        return
                    if path == "/api/locales":
                        if not self._require_auth(query, allow_query=False):
                            return
                        inc_raw = (query.get("include_messages") or [""])[0].strip().lower()
                        include_messages = inc_raw in ("1", "true", "yes")
                        self._send_json(daemon.list_locales(include_messages=include_messages))
                        return
                    if path.startswith("/api/locales/"):
                        if not self._require_auth(query, allow_query=False):
                            return
                        lid = urllib.parse.unquote(path[len("/api/locales/"):])
                        self._send_json(daemon.get_locale(lid))
                        return
                    if path == "/api/files/content":
                        fpath = (query.get("path") or [""])[0]
                        self._send_json(daemon.read_safe_file(fpath))
                        return
                    if path == "/api/files/image":
                        fpath = (query.get("path") or [""])[0]
                        img = daemon.read_safe_image(fpath)
                        self._send_bytes(img["data"], img["mime_type"])
                        return
                    if path == "/api/memory":
                        if not self._require_auth(query, allow_query=False):
                            return
                        q_val = (query.get("q") or [""])[0]
                        proj_val = (query.get("project") or [""])[0]
                        type_val = (query.get("type") or [""])[0]
                        limit_raw = (query.get("limit") or [""])[0].strip()
                        limit_val = int(limit_raw) if limit_raw else 200
                        self._send_json(
                            daemon.query_memory(q=q_val, project=proj_val, mem_type=type_val, limit=limit_val)
                        )
                        return
                    if path == "/api/memory/item":
                        if not self._require_auth(query, allow_query=False):
                            return
                        fname = (query.get("file") or [""])[0]
                        self._send_json(daemon.read_memory_item(fname))
                        return
                    if path == "/api/insights":
                        if not self._require_auth(query, allow_query=False):
                            return
                        ref_raw = (query.get("refresh") or [""])[0].strip().lower()
                        force_refresh = ref_raw in ("1", "true", "yes")
                        self._send_json(daemon.get_user_insights(refresh=force_refresh))
                        return
                    if path == "/api/reviews/drafts":
                        target = (query.get("target") or [""])[0].strip()
                        if target:
                            self._send_json(daemon.get_review_draft(target))
                        else:
                            self._send_json({"drafts": daemon.reviews.list_drafts()})
                        return

                    m_turns = re.match(r"^/api/sessions/([^/]+)/turns$", path)
                    if m_turns:
                        sname = urllib.parse.unquote(m_turns.group(1))
                        after = (query.get("after") or [None])[0]
                        limit_raw = (query.get("limit") or [None])[0]
                        limit = int(limit_raw) if limit_raw not in (None, "") else None
                        self._send_json(daemon.get_session_turns(sname, after=after, limit=limit))
                        return

                    m_insp = re.match(r"^/api/sessions/([^/]+)/inspector$", path)
                    if m_insp:
                        sname = urllib.parse.unquote(m_insp.group(1))
                        self._send_json(daemon.get_session_inspector(sname))
                        return

                    m_cmds = re.match(r"^/api/sessions/([^/]+)/commands$", path)
                    if m_cmds:
                        sname = urllib.parse.unquote(m_cmds.group(1))
                        self._send_json(daemon.get_session_commands(sname))
                        return

                    # Phase-1 compatible GET routes
                    if path == "/api/workers":
                        self._send_json({"workers": daemon.list_workers()})
                        return
                    if path == "/api/decisions":
                        self._send_json({"decisions": daemon.list_decisions()})
                        return
                    if path == "/api/todos":
                        self._send_json({"todos": daemon.list_todos()})
                        return
                    if path == "/api/reminders":
                        self._send_json({"reminders": _read_reminders(daemon.home)})
                        return
                    if path == "/api/events":
                        target = (query.get("target") or [None])[0]
                        status = (query.get("status") or [None])[0]
                        limit = int((query.get("limit") or ["100"])[0])
                        since_id = int((query.get("since_id") or ["0"])[0])
                        daemon.umb.sync_from_legacy_events(daemon.home, target="secretary")
                        evs = daemon.umb.list_events(target=target, status=status, since_id=since_id, limit=limit)
                        self._send_json({"events": evs})
                        return
                    if path == "/api/secretary":
                        if daemon.secretary is None:
                            self._send_json({"runtime": "external", "messages": [], "pending_decisions": []})
                        else:
                            self._send_json(daemon.secretary.status_snapshot())
                        return

                    m_steps = re.match(r"^/api/workers/([^/]+)/steps$", path)
                    if m_steps:
                        name = urllib.parse.unquote(m_steps.group(1))
                        _validate_worker_name(name)
                        self._send_json(_read_worker_steps(daemon.home, name))
                        return

                    m_peek = re.match(r"^/api/workers/([^/]+)/peek$", path)
                    if m_peek:
                        name = urllib.parse.unquote(m_peek.group(1))
                        _validate_worker_name(name)
                        lines = int((query.get("lines") or ["80"])[0])
                        text = daemon.pty_host.capture_screen(name, lines=lines)
                        self._send_json({"worker": name, "lines": lines, "text": text})
                        return

                    self._send_json({"error": "not found"}, status=HTTPStatus.NOT_FOUND)
                except PathAccessError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.FORBIDDEN)
                except OverflowError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                except FileNotFoundError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.NOT_FOUND)
                except (ValueError, PermissionError) as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.INTERNAL_SERVER_ERROR)

            # ---------- DELETE ----------

            def do_DELETE(self) -> None:
                path, query = self._parsed()
                if not self._check_origin():
                    return
                if not self._require_auth(query, allow_query=False):
                    return
                try:
                    self._parse_content_length()
                    if path.startswith("/api/locales/"):
                        lid = urllib.parse.unquote(path[len("/api/locales/"):])
                        self._send_json(daemon.delete_locale(lid))
                        return
                    m_rem = re.match(r"^/api/reminders/([^/]+)$", path)
                    if m_rem:
                        rid = urllib.parse.unquote(m_rem.group(1))
                        res = daemon.cancel_reminder(rid, allow_legacy=False)
                        self._send_json(res)
                        return
                    m_shell = re.match(r"^/api/shells/([^/]+)$", path)
                    if m_shell:
                        sid = urllib.parse.unquote(m_shell.group(1))
                        self._send_json(daemon.delete_shell(sid))
                        return
                    self._send_json({"error": "not found"}, status=HTTPStatus.NOT_FOUND)
                except PathAccessError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.FORBIDDEN)
                except (KeyError, FileNotFoundError) as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.NOT_FOUND)
                except (ValueError, PermissionError) as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.INTERNAL_SERVER_ERROR)

            # ---------- PUT ----------

            def do_PUT(self) -> None:
                path, query = self._parsed()
                if not self._check_origin():
                    return
                if not self._require_auth(query, allow_query=False):
                    return
                ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                try:
                    length = self._parse_content_length()
                except ValueError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                    return
                if (ctype and ctype != "application/json") or (length > 0 and ctype != "application/json"):
                    self._send_json({"error": "Content-Type must be application/json"}, status=HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
                    return

                try:
                    if path.startswith("/api/locales/"):
                        lid = urllib.parse.unquote(path[len("/api/locales/"):])
                        body = self._read_strict_json_body(max_bytes=MAX_LOCALE_JSON_BYTES)
                        self._send_json(daemon.save_locale(lid, body))
                        return
                    body = self._read_json_body()
                    m_draft = re.match(r"^/api/reviews/drafts/([^/]+)$", path)
                    if m_draft:
                        target = urllib.parse.unquote(m_draft.group(1))
                        self._send_json(daemon.save_review_draft(target, body))
                        return
                    self._send_json({"error": "not found"}, status=HTTPStatus.NOT_FOUND)
                except PathAccessError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.FORBIDDEN)
                except SessionConflictError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.CONFLICT)
                except OverflowError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                except KeyError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.NOT_FOUND)
                except (ValueError, PermissionError) as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.INTERNAL_SERVER_ERROR)

            # ---------- POST ----------

            def do_POST(self) -> None:
                path, query = self._parsed()
                if not self._check_origin():
                    return
                if not self._require_auth(query, allow_query=False):
                    return
                ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                try:
                    length = self._parse_content_length()
                except ValueError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                    return
                if (ctype and ctype != "application/json") or (length > 0 and ctype != "application/json"):
                    self._send_json({"error": "Content-Type must be application/json"}, status=HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
                    return

                try:
                    max_cap = MAX_ATTACHMENT_BODY_BYTES if path == "/api/attachments" else MAX_JSON_BODY_BYTES
                    body = self._read_json_body(max_bytes=max_cap)

                    # ----- Unified Daemon v1 POST routes -----

                    m_qdec = re.match(r"^/api/queue/(\d+)/decide$", path)
                    if m_qdec:
                        num = int(m_qdec.group(1))
                        res = daemon.decide_queue_item(
                            num,
                            str(body.get("answer") or ""),
                            target_worker=body.get("target_worker"),
                            move_to=str(body.get("move_to") or "done"),
                        )
                        self._send_json({"ok": True, "decision": res})
                        return

                    m_ndone = re.match(r"^/api/notices/(\d+)/done$", path)
                    if m_ndone:
                        num = int(m_ndone.group(1))
                        res = daemon.complete_notice(num)
                        self._send_json({"ok": True, **res})
                        return

                    if path == "/api/sessions/spawn":
                        res = daemon.spawn_session(body)
                        status_code = HTTPStatus.CREATED if res.get("ok") else HTTPStatus.BAD_REQUEST
                        self._send_json(res, status=status_code)
                        return

                    m_ssend = re.match(r"^/api/sessions/([^/]+)/send$", path)
                    if m_ssend:
                        sname = urllib.parse.unquote(m_ssend.group(1))
                        res = daemon.send_session_message(
                            sname,
                            text=str(body.get("text") or ""),
                            attachment_ids=body.get("attachment_ids"),
                            attachments=body.get("attachments"),
                            submit=bool(body.get("submit", True)),
                            force=bool(body.get("force", False)),
                        )
                        status_code = HTTPStatus.OK if res.get("ok") else HTTPStatus.CONFLICT
                        self._send_json(res, status=status_code)
                        return

                    m_stui = re.match(r"^/api/sessions/([^/]+)/tui-action$", path)
                    if m_stui:
                        sname = urllib.parse.unquote(m_stui.group(1))
                        keys = body.get("keys") if "keys" in body else body.get("key")
                        res = daemon.send_tui_action(sname, keys)
                        self._send_json(res)
                        return

                    m_sdlg = re.match(r"^/api/sessions/([^/]+)/dialog$", path)
                    if m_sdlg:
                        sname = urllib.parse.unquote(m_sdlg.group(1))
                        res = daemon.answer_dialog(sname, body)
                        self._send_json(res)
                        return

                    m_sctrl = re.match(r"^/api/sessions/([^/]+)/control$", path)
                    if m_sctrl:
                        sname = urllib.parse.unquote(m_sctrl.group(1))
                        res = daemon.control_session(sname, str(body.get("action") or ""), body)
                        self._send_json(res)
                        return

                    m_svoice = re.match(r"^/api/sessions/([^/]+)/voice$", path)
                    if m_svoice:
                        sname = urllib.parse.unquote(m_svoice.group(1))
                        res = daemon.voice_session(
                            sname,
                            action=str(body.get("action") or "toggle"),
                            mode=str(body.get("mode") or "default"),
                            force=bool(body.get("force", False)),
                        )
                        status_code = HTTPStatus.OK if res.get("ok") else HTTPStatus.CONFLICT
                        self._send_json(res, status=status_code)
                        return

                    if path == "/api/reviews/submit":
                        res = daemon.submit_review(body)
                        self._send_json(res)
                        return

                    if path == "/api/attachments":
                        res = daemon.upload_attachment(body)
                        self._send_json(res, status=HTTPStatus.CREATED)
                        return

                    if path == "/api/reminders/parse":
                        res = daemon.parse_reminder_nl(body)
                        self._send_json(res)
                        return

                    if path == "/api/reminders":
                        res = daemon.create_reminder(body)
                        self._send_json(res, status=HTTPStatus.CREATED)
                        return

                    if path == "/api/memory/brief":
                        res = daemon.build_memory_brief(body)
                        self._send_json(res)
                        return

                    if path == "/api/sim/run":
                        res = daemon.run_simulation(body)
                        self._send_json(res, status=HTTPStatus.CREATED)
                        return

                    if path == "/api/shells":
                        res = daemon.create_shell(body)
                        self._send_json({"ok": True, "shell": res}, status=HTTPStatus.CREATED)
                        return

                    # ----- Phase-1 compatible POST routes -----

                    if path == "/api/workers":
                        name = _validate_worker_name(str(body.get("name") or "").strip())
                        cmd = body.get("cmd")
                        cwd = str(body.get("cwd") or daemon.home)
                        if not name or not cmd:
                            self._send_json({"error": "name and cmd are required"}, status=HTTPStatus.BAD_REQUEST)
                            return
                        env = body.get("env") if isinstance(body.get("env"), dict) else None
                        cols = int(body.get("cols") or 120)
                        rows = int(body.get("rows") or 36)
                        handle = daemon.pty_host.spawn(name, cwd, cmd, env=env, cols=cols, rows=rows)
                        sess = daemon.pty_host.get_session(handle)
                        self._send_json({"ok": True, "session": sess.to_dict() if sess else {"id": handle.id, "name": name}}, status=HTTPStatus.CREATED)
                        return

                    if path == "/api/events":
                        text = str(body.get("text") or "").strip()
                        if not text:
                            self._send_json({"error": "text is required"}, status=HTTPStatus.BAD_REQUEST)
                            return
                        ev = daemon.umb.publish(
                            text,
                            source=str(body.get("source") or "system"),
                            target=str(body.get("target") or "secretary"),
                            kind=str(body.get("kind") or "report"),
                            subtype=str(body.get("subtype") or ""),
                            priority=str(body.get("priority") or "normal"),
                            wake_policy=body.get("wake_policy"),
                            key=body.get("key"),
                            enforce_acl=bool(body.get("enforce_acl", False)),
                        )
                        self._send_json({"ok": True, "event": ev}, status=HTTPStatus.CREATED)
                        return

                    if path == "/api/secretary/chat":
                        text = str(body.get("text") or "").strip()
                        if not text:
                            self._send_json({"error": "text is required"}, status=HTTPStatus.BAD_REQUEST)
                            return
                        if daemon.secretary is not None:
                            result = daemon.secretary.handle_user_message(text)
                            self._send_json({"ok": True, "reply": result})
                        else:
                            res = daemon._deliver_text(
                                "secretary",
                                text,
                                force=bool(body.get("force", False)),
                                source="user:cockpit",
                                kind="user_message",
                            )
                            status_code = HTTPStatus.OK if res.get("ok") else HTTPStatus.CONFLICT
                            self._send_json(
                                {"ok": bool(res.get("ok")), **res, "queued_event": res.get("event")},
                                status=status_code,
                            )
                        return

                    if path == "/api/secretary/model":
                        if daemon.secretary is None:
                            self._send_json({"error": "direct secretary is not active"}, status=HTTPStatus.BAD_REQUEST)
                            return
                        provider = str(body.get("provider") or daemon.secretary.provider.provider_name)
                        model = body.get("model")
                        info = daemon.secretary.switch_model(
                            provider,
                            model=str(model) if model else None,
                            api_key=body.get("api_key"),
                            base_url=body.get("base_url"),
                        )
                        self._send_json({"ok": True, **info})
                        return

                    m_dec = re.match(r"^/api/decisions/([^/]+)/answer$", path)
                    if m_dec:
                        dec_id = urllib.parse.unquote(m_dec.group(1))
                        res = daemon.answer_decision(dec_id, str(body.get("answer") or ""))
                        self._send_json({"ok": True, "decision": res})
                        return

                    m_todo = re.match(r"^/api/todos/([^/]+)/done$", path)
                    if m_todo:
                        num = int(urllib.parse.unquote(m_todo.group(1)))
                        if _has_legacy_checkbox_line(daemon.home / "notices.md", num):
                            ok = _mark_notice_done(daemon.home, num)
                            if not ok:
                                self._send_json({"error": f"todo #{num} not found"}, status=HTTPStatus.NOT_FOUND)
                                return
                            daemon.broadcast_event("todo_done", {"number": num})
                            self._send_json({"ok": True, "number": num})
                        else:
                            res = daemon.complete_notice(num)
                            self._send_json({"ok": True, **res})
                        return

                    m_rem = re.match(r"^/api/reminders/([^/]+)/cancel$", path)
                    if m_rem:
                        rid = urllib.parse.unquote(m_rem.group(1))
                        res = daemon.cancel_reminder(rid, allow_legacy=True)
                        self._send_json(res)
                        return

                    m_wact = re.match(r"^/api/workers/([^/]+)/(send|interrupt|wake|shelve|kill|resize)$", path)
                    if m_wact:
                        name = _validate_worker_name(urllib.parse.unquote(m_wact.group(1)))
                        action = m_wact.group(2)
                        if action == "send":
                            text = str(body.get("text") or "")
                            sess = daemon.pty_host.get_session(name)
                            if sess is not None and sess.is_alive():
                                meta_w = daemon._session_meta(name)
                                eng_w = str(meta_w.get("engine") or meta_w.get("agent") or "claude").strip().lower()
                                pty_screen: Optional[str] = None
                                if hasattr(sess, "capture_screen"):
                                    with contextlib.suppress(Exception):
                                        pty_screen = sess.capture_screen(lines=80)
                                blocked = daemon._pane_guard(
                                    name,
                                    pty_screen,
                                    engine=eng_w,
                                    meta=meta_w,
                                    force=bool(body.get("force", False)),
                                    via="pty",
                                )
                                if blocked is not None:
                                    self._send_json(blocked, status=HTTPStatus.CONFLICT)
                                    return
                                sess.send_input(
                                    text,
                                    bracketed_paste=bool(body.get("bracketed_paste", True)),
                                    submit=bool(body.get("submit", True)),
                                )
                                self._send_json({"ok": True, "via": "pty", "worker": name})
                            else:
                                ev = daemon.umb.publish(
                                    text,
                                    source="secretary",
                                    target=f"worker:{name}",
                                    kind="send",
                                    wake_policy="immediate",
                                    enforce_acl=False,
                                )
                                self._send_json({"ok": True, "via": "umb", "worker": name, "event": ev})
                            return
                        if action == "interrupt":
                            key = str(body.get("key") or "Escape")
                            sess = daemon.pty_host.get_session(name)
                            if sess is not None and sess.is_alive():
                                sess.send_key(key)
                                self._send_json({"ok": True, "via": "pty", "worker": name, "key": key})
                            else:
                                self._send_json(daemon._run_cli_action(["interrupt", name]))
                            return
                        if action == "resize":
                            daemon.pty_host.resize(name, int(body.get("cols") or 120), int(body.get("rows") or 36))
                            self._send_json({"ok": True, "worker": name})
                            return
                        if action == "kill":
                            daemon.pty_host.kill(name)
                            self._send_json({"ok": True, "worker": name})
                            return
                        if action == "shelve":
                            sess = daemon.pty_host.get_session(name)
                            if sess is not None and sess.is_alive():
                                sess.kill()
                                daemon.broadcast_event("worker_shelved", {"worker": name})
                                self._send_json({"ok": True, "worker": name, "via": "pty"})
                            else:
                                self._send_json(daemon._run_cli_action(["shelve", name]))
                            return
                        if action == "wake":
                            self._send_json(daemon._run_cli_action(["wake", name]))
                            return

                    self._send_json({"error": "not found"}, status=HTTPStatus.NOT_FOUND)
                except PathAccessError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.FORBIDDEN)
                except SessionConflictError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.CONFLICT)
                except OverflowError as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                except (KeyError, FileNotFoundError) as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.NOT_FOUND)
                except (ValueError, PermissionError) as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=HTTPStatus.INTERNAL_SERVER_ERROR)

        return DaemonHandler

    def start(self, *, background: bool = True) -> dict[str, Any]:
        """Start the HTTP/WS server (and Path B secretary / event poller background loops)."""
        handler_cls = self._build_handler_cls()

        class _ReuseThreadingServer(ThreadingHTTPServer):
            allow_reuse_address = True
            daemon_threads = True

        self._stop_event.clear()
        self._httpd = _ReuseThreadingServer((self.host, self.port), handler_cls)
        self.port = int(self._httpd.server_address[1])
        self._started_at = _utc_now_iso()
        self._started_monotonic = time.monotonic()
        self._write_pid_info()

        if self.secretary is not None:
            self.secretary.start_background_loop()

        if self._enable_event_poller:
            self._poller_thread = threading.Thread(
                target=self._event_poller_loop,
                name="curia-daemon-poller",
                daemon=True,
            )
            self._poller_thread.start()
            threading.Thread(
                target=self._prewarm_models_cache,
                name="curia-daemon-models-prewarm",
                daemon=True,
            ).start()

        if background:
            self._server_thread = threading.Thread(
                target=self._httpd.serve_forever,
                kwargs={"poll_interval": 0.2},
                name="curia-daemon-http",
                daemon=True,
            )
            self._server_thread.start()
        else:
            try:
                self._httpd.serve_forever(poll_interval=0.2)
            except KeyboardInterrupt:
                pass
            finally:
                self.stop()

        return {
            "host": self.host,
            "port": self.port,
            "url": self.url,
            "cockpit_url": f"{self.url}/?token={self.token}",
            "pid": os.getpid(),
        }

    def stop(self) -> None:
        with self._stop_lock:
            if self._stopped:
                return
            self._stopped = True
            self._stop_event.set()
            self._poll_wake_event.set()
            for unsub in self._tmux_event_unsubs:
                with contextlib.suppress(Exception):
                    unsub()
            self._tmux_event_unsubs.clear()
            if self._sec_unsub is not None:
                self._sec_unsub()
                self._sec_unsub = None
            if self._umb_unsub is not None:
                self._umb_unsub()
                self._umb_unsub = None
            if self.secretary is not None:
                self.secretary.stop_background_loop()
            with self._ws_lock:
                for sub in list(self._event_clients):
                    sub.ws.close()
                self._event_clients.clear()
                for ws in list(self._pty_clients):
                    ws.close()
                self._pty_clients.clear()
                for ws in list(self._shell_clients):
                    ws.close()
                self._shell_clients.clear()
            with self._pty_bridge_lock:
                pool_bridges = [entry["bridge"] for entry in self._pty_tmux_bridges.values()]
                self._pty_tmux_bridges.clear()
            for br in pool_bridges:
                with contextlib.suppress(Exception):
                    br.stop(timeout=1.0)
            self.pty_host.shutdown_all()
            self.shell_manager.shutdown_all()
            if self._httpd is not None:
                with contextlib.suppress(Exception):
                    self._httpd.shutdown()
                with contextlib.suppress(Exception):
                    self._httpd.server_close()
                self._httpd = None
            if self._poller_thread is not None and self._poller_thread.is_alive():
                if threading.current_thread() is not self._poller_thread:
                    self._poller_thread.join(timeout=2.0)
            if self._server_thread is not None and self._server_thread.is_alive():
                if threading.current_thread() is not self._server_thread:
                    self._server_thread.join(timeout=2.0)
            self._remove_pid_info()


# ---------- Daemon Process Management Helpers (for CLI) ----------


def _pid_alive(pid: int) -> bool:
    """Return True if `pid` is alive and NOT a Linux zombie."""
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            txt = stat_path.read_text(encoding="utf-8", errors="replace")
            rparen = txt.rfind(")")
            if rparen != -1:
                fields = txt[rparen + 2 :].split()
                if fields and fields[0] == "Z":
                    return False
    return True


def read_daemon_info(home: Path) -> Optional[dict[str, Any]]:
    info = _read_json_file(Path(home) / "daemon.json", None)
    if not isinstance(info, dict):
        return None
    pid = info.get("pid")
    if not isinstance(pid, int) or not _pid_alive(pid):
        return None
    return info


def read_daemon_token(home: Path) -> Optional[str]:
    p = Path(home) / "daemon.token"
    if not p.is_file():
        return None
    tok = p.read_text(encoding="utf-8").strip()
    return tok or None


def daemon_status(home: Path) -> dict[str, Any]:
    info = read_daemon_info(home)
    if not info:
        return {"running": False, "home": str(home)}
    tok = read_daemon_token(home)
    url = str(info.get("url") or f"http://{info.get('host', DEFAULT_DAEMON_HOST)}:{info.get('port', DEFAULT_DAEMON_PORT)}")
    healthy = False
    with contextlib.suppress(Exception):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"{url}/api/health", timeout=2.0) as resp:
            healthy = resp.status == 200
    return {
        "running": True,
        "healthy": healthy,
        "pid": info["pid"],
        "host": info.get("host"),
        "port": info.get("port"),
        "url": url,
        "cockpit_url": f"{url}/?token={tok}" if tok else url,
        "started_at": info.get("started_at"),
    }


def stop_daemon(home: Path, *, timeout: float = 5.0) -> bool:
    info = read_daemon_info(home)
    if not info:
        return False
    pid = int(info["pid"])
    with contextlib.suppress(OSError):
        os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _pid_alive(pid):
            with contextlib.suppress(OSError):
                (Path(home) / "daemon.json").unlink(missing_ok=True)
            return True
        time.sleep(0.1)
    with contextlib.suppress(OSError):
        os.kill(pid, signal.SIGKILL)
    with contextlib.suppress(OSError):
        (Path(home) / "daemon.json").unlink(missing_ok=True)
    return True
