"""Zero-subscription, full-fidelity interactive CLI agent simulator & test harness.

Simulates all four AgentSec CLI engines (`claude`, `agy`, `codex`, `cursor`) using
only the Python standard library — zero external dependencies, zero network calls,
and zero API/subscription usage:

1. Interactive CLI (`python3 -m core.sim_agents --engine ... --scenario ...`) and
   drop-in PATH executable shims (`claude`, `agy`, `codex`, `agent`) via
   `install_sim_shims(bin_dir)` for real `tmux` and `agentsec` execution.
2. Realistic TUI screen rendering (matching `TuiStateProjector` & `bin/agentsec`
   screen classifiers, including ANSI `\\x1b[2m` / `\\x1b[90m` ghost placeholders,
   braille spinners, streaming token counters, modal permission/trust dialogs,
   and clean Cursor terminal prose for `extract_clean_body_blocks` fallback).
3. Real-time incremental local transcript JSONL writers matching `TranscriptStreamer`:
   - `claude`: `<claude_dir>/projects/<slug>/<session_id>.jsonl`
     (raw Markdown, `tool_use`, cross-turn `tool_result`)
   - `agy`: `<agy_dir>/brain/<conv_id>/.system_generated/logs/transcript.jsonl`
     + `transcript_full.jsonl` (`truncated_fields` hydration + `update_steps`)
     and optional `agentsec report` / `reports/<worker>.log` + notification protocol
   - `codex`: `<codex_dir>/sessions/YYYY/MM/DD/rollout-<ts>-<session_id>.jsonl`
   - `cursor`: no open JSONL; clean structured terminal paragraphs for capture fallback
4. Five deterministic scenarios (`normal_lifecycle`, `agy_trust_dialog`,
   `claude_permission_gui_approve`, `inline_batch_review_roundtrip`,
   `api_retry_recovery`) with interactive stdin/PTY keystroke & `BatchReviewBundle`
   round-trip handling.
5. High-level `SimHarness` orchestrator for launching, inspecting, and cleanly
   tearing down simulated sessions in isolated `tmux -L <sock>` servers.
"""
from __future__ import annotations

import argparse
from collections import deque
import contextlib
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import select
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import termios
import time
import uuid
from typing import Any, Mapping, Optional, Sequence

from core.tmux_control import TmuxControlBridge
from core.tui_projector import TuiStateProjector


VALID_ENGINES: tuple[str, ...] = ("claude", "agy", "codex", "cursor")
VALID_SCENARIOS: tuple[str, ...] = (
    "normal_lifecycle",
    "agy_trust_dialog",
    "claude_permission_gui_approve",
    "inline_batch_review_roundtrip",
    "api_retry_recovery",
)

# Maps engine name -> executable name expected in PATH by AgentSec / tmux
ENGINE_SHIM_NAMES: dict[str, str] = {
    "claude": "claude",
    "agy": "agy",
    "codex": "codex",
    "cursor": "agent",
}

DEFAULT_MODELS: dict[str, str] = {
    "claude": "claude-opus-4-7-sim",
    "agy": "gemini-4-neon-high",
    "codex": "gpt-6.1-sol",
    "cursor": "Gemini 4 Neon 1M High",
}

_BRAILLE_FRAMES: tuple[str, ...] = ("⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏")
_RULE_LINE = "─" * 56

# Environment variable prefixes scrubbed for clean, zero-leak subprocess/tmux launches
_SCRUB_ENV_PREFIXES: tuple[str, ...] = (
    "ANTIGRAVITY_",
    "AGENTSEC_",
    "CLAUDE_CODE_",
    "CLAUDE_CONFIG_",
    "CURSOR_",
    "OPENAI_API_",
    "ANTHROPIC_API_",
    "GEMINI_API_",
)

_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\Z")
_SOCKET_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")

_BATCH_REVIEW_HEADER_RE = re.compile(
    r"^\s*\[(?:BatchReview\s+[^\]]+|agentsec\s+划词批注[^\]]*)\]",
    re.I | re.M,
)
_BATCH_ITEM_HEAD_RE = re.compile(r"^\s*###\s+(?:批注\s*)?#(\d+)\b(.*)$")
_SUMMARY_HEAD_RE = re.compile(r"^\s*###\s+(?:总体补充|Summary|补充说明)\s*$", re.I)
_COMMENT_PREFIX_RE = re.compile(r"^\s*(?:\*\*批注/指令\*\*|批注/指令|批注|指令)\s*[:：]\s*(.*)$")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _slugify_path(path: str | Path) -> str:
    raw = str(path or "sim-project").strip()
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", raw).strip("-")
    return slug or "sim-project"


def sanitize_sim_env(
    base_env: Optional[Mapping[str, str]] = None,
    *,
    overrides: Optional[Mapping[str, str]] = None,
) -> dict[str, str]:
    """Return a clean environment dict with inherited `ANTIGRAVITY_*`/`AGENTSEC_*`/API vars removed."""
    src = dict(os.environ if base_env is None else base_env)
    cleaned: dict[str, str] = {}
    for k, v in src.items():
        if any(k.startswith(pref) for pref in _SCRUB_ENV_PREFIXES):
            continue
        if k in ("TMUX", "TMUX_PANE", "AGY_DATA_DIR", "CODEX_HOME"):
            continue
        cleaned[k] = v
    if overrides:
        for k, v in overrides.items():
            if v is not None:
                cleaned[k] = str(v)
    return cleaned


# ---------- BatchReviewBundle Message Parser ----------


@dataclass
class ParsedReviewItem:
    index: int
    location: str
    quote: str
    comment: str


@dataclass
class ParsedBatchReview:
    header: str
    items: list[ParsedReviewItem]
    summary_note: str = ""
    raw_text: str = ""


def parse_batch_review_message(text: str) -> Optional[ParsedBatchReview]:
    """Parse either `ReviewBundleService` (`[BatchReview ...]`, `### #1 ...`) or
    AgentSec inline review format (`[agentsec 划词批注回复 · 共 N 处]`, `### 批注 #1 ...`).

    Returns `None` if `text` is not a batch review bundle.
    """
    raw = (text or "").strip()
    if not raw:
        return None
    lines = raw.splitlines()
    has_header = bool(_BATCH_REVIEW_HEADER_RE.search(raw))
    has_items = any(_BATCH_ITEM_HEAD_RE.match(l) for l in lines)
    if not has_header and not has_items:
        return None

    # Handle spilled >32 KiB pointer prompt if the referenced markdown file is readable
    spill_m = re.search(r"已落盘至：`([^`]+\.md)`", raw)
    if spill_m and not has_items:
        spill_path = Path(spill_m.group(1))
        if spill_path.is_file():
            with contextlib.suppress(OSError):
                return parse_batch_review_message(spill_path.read_text(encoding="utf-8", errors="replace"))

    header_line = lines[0].strip()
    items: list[ParsedReviewItem] = []
    summary_lines: list[str] = []

    cur_idx: Optional[int] = None
    cur_loc = ""
    cur_quotes: list[str] = []
    cur_comments: list[str] = []
    in_summary = False

    def _flush_item() -> None:
        nonlocal cur_idx, cur_loc, cur_quotes, cur_comments
        if cur_idx is None:
            return
        items.append(
            ParsedReviewItem(
                index=cur_idx,
                location=cur_loc.strip(),
                quote="\n".join(cur_quotes).strip(),
                comment="\n".join(cur_comments).strip(),
            )
        )
        cur_idx = None
        cur_loc = ""
        cur_quotes = []
        cur_comments = []

    for line in lines[1:]:
        if _SUMMARY_HEAD_RE.match(line):
            _flush_item()
            in_summary = True
            continue
        item_m = _BATCH_ITEM_HEAD_RE.match(line)
        if item_m:
            _flush_item()
            in_summary = False
            cur_idx = int(item_m.group(1))
            cur_loc = item_m.group(2).strip(" ·:-")
            continue
        if in_summary:
            if line.strip():
                summary_lines.append(line.strip())
            continue
        if cur_idx is not None:
            stripped = line.strip()
            if not stripped:
                continue
            if stripped.startswith(">"):
                q = stripped[1:].strip()
                if q:
                    cur_quotes.append(q)
                continue
            cm = _COMMENT_PREFIX_RE.match(stripped)
            if cm:
                if cm.group(1).strip():
                    cur_comments.append(cm.group(1).strip())
                continue
            cur_comments.append(stripped)

    _flush_item()
    if not items and has_header:
        # Fallback: parse compact preview bullet lines `- #1 ...`
        for line in lines:
            bm = re.match(r"^\s*[-*]\s+#(\d+)\s+(.+)$", line)
            if bm:
                items.append(
                    ParsedReviewItem(
                        index=int(bm.group(1)),
                        location="",
                        quote="",
                        comment=bm.group(2).strip(),
                    )
                )
    if not items:
        return None
    return ParsedBatchReview(
        header=header_line,
        items=items,
        summary_note="\n".join(summary_lines).strip(),
        raw_text=raw,
    )


def format_batch_review_reply(parsed: ParsedBatchReview) -> str:
    """Generate a deterministic, structured single-turn Markdown reply addressing `#1..#N`."""
    lines: list[str] = [
        f"## 划词批注逐条修订回复（共 {len(parsed.items)} 处）",
        "",
        "已完整接收并解析本次批量批注，以下按编号逐条落实修订方案：",
    ]
    for item in parsed.items:
        lines.append("")
        loc_suffix = f"（{item.location}）" if item.location else ""
        lines.append(f"### 批注 #{item.index} 处理结果{loc_suffix}")
        if item.quote:
            first_q = item.quote.splitlines()[0][:140]
            lines.append(f"> 原文引用：{first_q}")
        if item.comment:
            lines.append(f"- **已采纳意见**：{item.comment}")
            lines.append(f"- **修订措施**：针对 #{item.index} 已更新对应章节规格与边界条件，补充可执行验证点。")
        else:
            lines.append(f"- **修订措施**：已按 #{item.index} 标定位置完成文字与结构核对。")

    if parsed.summary_note:
        lines.extend([
            "",
            "### 总体补充回应",
            f"已同步纳入总体要求：{parsed.summary_note}",
        ])

    lines.extend([
        "",
        "```python",
        "# Verified revision checklist",
        f"APPLIED_REVIEW_ITEMS = {[it.index for it in parsed.items]}",
        "```",
    ])
    return "\n".join(lines)


# ---------- Standard Rich Markdown Fixtures ----------


_NORMAL_REPORT_MARKDOWN = """# Architecture & Verification Summary

All simulated analysis steps completed without external API calls.

## Component Matrix

| Module | Engine Role | Verification |
| --- | --- | --- |
| `core/tmux_control.py` | Control Mode `-CC` bridge | Passed |
| `core/tui_projector.py` | ANSI SGR & dialog state projector | Passed |
| `core/transcript_streamer.py` | Lossless JSONL incremental reader | Passed |

## Sample Integration Snippet

```python
from core.tui_projector import TuiStateProjector

projector = TuiStateProjector()
state = projector.project(pane_snapshot, engine="claude")
assert state["status"] == "idle"
```
"""

_PROPOSAL_MARKDOWN = """# AgentSec Desktop Architecture Proposal

## 1. Control Plane

Single-connection `tmux -CC -u` control bridge manages all pane captures, key forwarding, and atomic bracketed paste delivery.

## 2. Transcript Pipeline

Incremental byte-offset JSONL reader streams `claude`, `agy`, and `codex` logs into lossless `TurnCard` structures while keeping Cursor pane capture fallback denoised.

## 3. Security Model

Loopback-only HTTP/WS daemon (`127.0.0.1`) enforces per-user Bearer token authentication, strict `realpath` file allowlists, and credential denylist filtering.

```json
{"bind": "127.0.0.1", "auth": "bearer", "origin": "loopback-only"}
```
"""

_PERMISSION_APPROVED_MARKDOWN = """## Test Execution Summary

Approved Bash command executed cleanly after GUI confirmation.

| Suite | Passed | Failed |
| --- | --- | --- |
| `tests/test_core.py` | 12 | 0 |

```bash
pytest -q tests/test_core.py
# 12 passed in 0.14s
```
"""


# ---------- Transcript Writers (Claude / Agy / Codex) ----------


class _TranscriptWriter:
    """Engine-specific incremental JSONL transcript writer matching `TranscriptStreamer`."""

    def __init__(
        self,
        engine: str,
        session_id: str,
        *,
        work_dir: Path,
        claude_dir: Path,
        agy_dir: Path,
        codex_dir: Path,
        slug: Optional[str] = None,
        model: str = "",
    ) -> None:
        self.engine = engine
        self.session_id = session_id
        self.work_dir = work_dir
        self.model = model or DEFAULT_MODELS.get(engine, "sim-model")
        self._step_index = 0
        self._msg_seq = 0
        self._tool_seq = 0
        self.path: Optional[Path] = None
        self.full_path: Optional[Path] = None

        if engine == "claude":
            proj_slug = slug or _slugify_path(work_dir)
            self.path = claude_dir / "projects" / proj_slug / f"{session_id}.jsonl"
        elif engine == "agy":
            logs_dir = agy_dir / "brain" / session_id / ".system_generated" / "logs"
            self.path = logs_dir / "transcript.jsonl"
            self.full_path = logs_dir / "transcript_full.jsonl"
        elif engine == "codex":
            now = datetime.now(timezone.utc)
            ts_tag = now.strftime("%Y%m%dT%H%M%SZ")
            self.path = (
                codex_dir
                / "sessions"
                / f"{now.year:04d}"
                / f"{now.month:02d}"
                / f"{now.day:02d}"
                / f"rollout-{ts_tag}-{session_id}.jsonl"
            )
            self._append_jsonl(
                self.path,
                {
                    "timestamp": _utc_now_iso(),
                    "type": "session_meta",
                    "payload": {"id": session_id, "cwd": str(work_dir), "model": self.model},
                },
            )
        elif engine == "cursor":
            # Cursor has no open JSONL transcript; relies on terminal capture fallback.
            self.path = None

    @staticmethod
    def _append_jsonl(path: Path, entry: Mapping[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()

    def next_tool_id(self) -> str:
        self._tool_seq += 1
        prefix = {"claude": "tu", "agy": "agy-tc", "codex": "call"}.get(self.engine, "tc")
        return f"{prefix}_{self._tool_seq}"

    def write_user_message(self, text: str) -> None:
        if self.path is None:
            return
        ts = _utc_now_iso()
        if self.engine == "claude":
            self._msg_seq += 1
            self._append_jsonl(
                self.path,
                {
                    "type": "user",
                    "uuid": f"u-{self._msg_seq}-{uuid.uuid4().hex[:6]}",
                    "timestamp": ts,
                    "message": {"role": "user", "content": text},
                },
            )
        elif self.engine == "agy":
            idx = self._step_index
            self._step_index += 1
            wrapped = f"<USER_REQUEST>\n{text}\n</USER_REQUEST>"
            entry = {
                "step_index": idx,
                "type": "USER_INPUT",
                "created_at": ts,
                "content": wrapped,
            }
            self._append_jsonl(self.path, entry)
            if self.full_path is not None:
                self._append_jsonl(self.full_path, entry)
        elif self.engine == "codex":
            self._append_jsonl(
                self.path,
                {
                    "timestamp": ts,
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "input_text", "text": text}],
                    },
                },
            )

    def write_tool_use(
        self,
        tool_name: str,
        tool_input: Mapping[str, Any],
        *,
        tool_id: Optional[str] = None,
        thinking: str = "",
        steps: Optional[Sequence[Mapping[str, str]]] = None,
    ) -> str:
        tid = tool_id or self.next_tool_id()
        if self.path is None:
            return tid
        ts = _utc_now_iso()
        if self.engine == "claude":
            self._msg_seq += 1
            content: list[dict[str, Any]] = []
            if thinking:
                content.append({"type": "thinking", "thinking": thinking})
            content.append({
                "type": "tool_use",
                "id": tid,
                "name": tool_name,
                "input": dict(tool_input),
            })
            self._append_jsonl(
                self.path,
                {
                    "type": "assistant",
                    "uuid": f"a-{self._msg_seq}-{uuid.uuid4().hex[:6]}",
                    "timestamp": ts,
                    "message": {
                        "id": f"msg_{self._msg_seq}",
                        "model": self.model,
                        "content": content,
                    },
                },
            )
        elif self.engine == "agy":
            idx = self._step_index
            self._step_index += 1
            tool_calls: list[dict[str, Any]] = []
            if steps:
                steps_tid = f"agy-steps-{idx}"
                tool_calls.append({
                    "id": steps_tid,
                    "name": "update_steps",
                    "args": {"steps": json.dumps(list(steps), ensure_ascii=False)},
                })
            # Match agy's JSON-stringified arg convention for faithful parsing
            wrapped_args = {k: json.dumps(v, ensure_ascii=False) if isinstance(v, (str, list, dict)) else v for k, v in tool_input.items()}
            tool_calls.append({"id": tid, "name": tool_name, "args": wrapped_args})
            entry = {
                "step_index": idx,
                "type": "PLANNER_RESPONSE",
                "created_at": ts,
                "model": self.model,
                "thinking": thinking or f"Running {tool_name}",
                "status": "RUNNING",
                "tool_calls": tool_calls,
            }
            self._append_jsonl(self.path, entry)
            if self.full_path is not None:
                self._append_jsonl(self.full_path, entry)
            if steps:
                self.write_tool_result(steps_tid, "Steps updated")
        elif self.engine == "codex":
            self._append_jsonl(
                self.path,
                {
                    "timestamp": ts,
                    "type": "response_item",
                    "payload": {
                        "type": "function_call",
                        "call_id": tid,
                        "name": tool_name,
                        "arguments": json.dumps(dict(tool_input), ensure_ascii=False),
                    },
                },
            )
        return tid

    def write_tool_result(
        self,
        tool_id: str,
        output: str,
        *,
        is_error: bool = False,
    ) -> None:
        if self.path is None:
            return
        ts = _utc_now_iso()
        if self.engine == "claude":
            self._msg_seq += 1
            self._append_jsonl(
                self.path,
                {
                    "type": "user",
                    "uuid": f"u-tr-{self._msg_seq}-{uuid.uuid4().hex[:6]}",
                    "timestamp": ts,
                    "message": {
                        "role": "user",
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": tool_id,
                                "content": output,
                                "is_error": bool(is_error),
                            }
                        ],
                    },
                },
            )
        elif self.engine == "agy":
            idx = self._step_index
            self._step_index += 1
            entry = {
                "step_index": idx,
                "type": "GENERIC",
                "tool_call_id": tool_id,
                "status": "ERROR" if is_error else "DONE",
                "exit_code": 1 if is_error else 0,
                "created_at": ts,
                "content": output,
            }
            self._append_jsonl(self.path, entry)
            if self.full_path is not None:
                self._append_jsonl(self.full_path, entry)
        elif self.engine == "codex":
            self._append_jsonl(
                self.path,
                {
                    "timestamp": ts,
                    "type": "response_item",
                    "payload": {
                        "type": "function_call_output",
                        "call_id": tool_id,
                        "output": output,
                        "is_error": bool(is_error),
                    },
                },
            )

    def write_assistant_markdown(
        self,
        markdown: str,
        *,
        thinking: str = "",
        truncate_in_compact: bool = True,
    ) -> None:
        if self.path is None:
            return
        ts = _utc_now_iso()
        if self.engine == "claude":
            self._msg_seq += 1
            content: list[dict[str, Any]] = []
            if thinking:
                content.append({"type": "thinking", "thinking": thinking})
            content.append({"type": "text", "text": markdown})
            self._append_jsonl(
                self.path,
                {
                    "type": "assistant",
                    "uuid": f"a-{self._msg_seq}-{uuid.uuid4().hex[:6]}",
                    "timestamp": ts,
                    "message": {
                        "id": f"msg_{self._msg_seq}",
                        "model": self.model,
                        "content": content,
                    },
                },
            )
        elif self.engine == "agy":
            idx = self._step_index
            self._step_index += 1
            full_entry = {
                "step_index": idx,
                "type": "PLANNER_RESPONSE",
                "created_at": ts,
                "model": self.model,
                "thinking": thinking,
                "status": "DONE",
                "content": markdown,
            }
            if self.full_path is not None:
                self._append_jsonl(self.full_path, full_entry)
            if truncate_in_compact and len(markdown) > 120:
                compact_entry = {
                    "step_index": idx,
                    "type": "PLANNER_RESPONSE",
                    "created_at": ts,
                    "model": self.model,
                    "thinking": thinking,
                    "status": "DONE",
                    "content": markdown[:80].rstrip() + "… [truncated]",
                    "truncated_fields": ["content"],
                }
                self._append_jsonl(self.path, compact_entry)
            else:
                self._append_jsonl(self.path, full_entry)
        elif self.engine == "codex":
            self._append_jsonl(
                self.path,
                {
                    "timestamp": ts,
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": markdown}],
                    },
                },
            )


# ---------- Hook / Report Protocol Helper ----------


class _ReportEmitter:
    """Emits AgentSec worker reports (`agentsec report` or direct `reports/<worker>.log`)."""

    def __init__(
        self,
        *,
        state_dir: Optional[Path],
        worker_name: Optional[str],
        session_id: str,
        agentsec_bin: Optional[Path] = None,
        enabled: bool = False,
    ) -> None:
        self.state_dir = state_dir
        self.worker_name = worker_name
        self.session_id = session_id
        self.agentsec_bin = agentsec_bin
        self.enabled = bool(enabled and state_dir and worker_name)

    def emit(self, report_type: str, did: str, *, next_step: str = "", result: str = "") -> None:
        if not self.enabled or not self.state_dir or not self.worker_name:
            return
        lines = [f"TYPE: {report_type}", f"DID: {did}"]
        if next_step:
            lines.append(f"NEXT: {next_step}")
        if result:
            lines.append(f"RESULT: {result}")
        payload = "\n".join(lines) + "\n"

        # Prefer real `agentsec report <worker>` when available & registered
        if self.agentsec_bin and self.agentsec_bin.is_file():
            env = sanitize_sim_env(
                overrides={
                    "AGENTSEC_HOME": str(self.state_dir),
                    "ANTIGRAVITY_CONVERSATION_ID": self.session_id,
                }
            )
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc = subprocess.run(
                    [sys.executable, str(self.agentsec_bin), "report", self.worker_name],
                    input=payload,
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=5.0,
                    check=False,
                )
                if proc.returncode == 0:
                    return

        # Direct canonical `reports/<worker>.log` + notification queue fallback
        rep_path = self.state_dir / "reports" / f"{self.worker_name}.log"
        rep_path.parent.mkdir(parents=True, exist_ok=True)
        entry = f"=== {_utc_now_iso()} worker→secretary\n{payload}"
        with open(rep_path, "a", encoding="utf-8") as fh:
            fh.write(entry)
            fh.flush()

        # Also drop a lightweight pending notification file for watch/consume parity
        events_dir = self.state_dir / "events"
        events_dir.mkdir(parents=True, exist_ok=True)
        ev_file = events_dir / f"sim-{self.worker_name}-{int(time.time() * 1000)}.json"
        with contextlib.suppress(OSError):
            ev_file.write_text(
                json.dumps(
                    {
                        "source": f"worker:{self.worker_name}",
                        "target": "secretary",
                        "kind": "report",
                        "type": report_type,
                        "body": payload.strip(),
                        "at": _utc_now_iso(),
                    },
                    ensure_ascii=False,
                )
                + "\n",
                encoding="utf-8",
            )


# ---------- Raw PTY / Stdin Event Reader ----------


class _TerminalInput:
    """Non-blocking keystroke + bracketed-paste reader for both PTYs and pipes."""

    _PASTE_START = b"\x1b[200~"
    _PASTE_END = b"\x1b[201~"

    def __init__(self, stream: Any = None) -> None:
        self._stream = stream if stream is not None else sys.stdin
        self._fd: Optional[int] = None
        with contextlib.suppress(Exception):
            self._fd = self._stream.fileno()
        self._is_tty = bool(self._fd is not None and os.isatty(self._fd))
        self._orig_termios: Optional[list[Any]] = None
        self._buf = bytearray()
        self._events: deque[tuple[str, str]] = deque()
        self._in_paste = False
        self._paste_buf = bytearray()
        self._eof = False

    @property
    def is_tty(self) -> bool:
        return self._is_tty

    def open(self) -> None:
        if self._is_tty and self._fd is not None:
            try:
                self._orig_termios = termios.tcgetattr(self._fd)
                attrs = termios.tcgetattr(self._fd)
                # Disable canonical buffering & echo; keep OPOST so '\n' -> '\r\n'.
                attrs[0] &= ~(termios.IXON | termios.IXOFF)
                attrs[3] &= ~(
                    termios.ICANON
                    | termios.ECHO
                    | termios.ECHOE
                    | termios.ECHOK
                    | termios.ECHONL
                    | termios.ISIG
                )
                attrs[6][termios.VMIN] = 1
                attrs[6][termios.VTIME] = 0
                termios.tcsetattr(self._fd, termios.TCSANOW, attrs)
                # Enable bracketed paste so `tmux paste-buffer -p` wraps multi-line text
                sys.stdout.write("\x1b[?2004h")
                sys.stdout.flush()
            except Exception:
                self._orig_termios = None

    def close(self) -> None:
        if self._is_tty and self._fd is not None and self._orig_termios is not None:
            with contextlib.suppress(Exception):
                sys.stdout.write("\x1b[?2004l")
                sys.stdout.flush()
            with contextlib.suppress(Exception):
                termios.tcsetattr(self._fd, termios.TCSADRAIN, self._orig_termios)
            self._orig_termios = None

    def __enter__(self) -> "_TerminalInput":
        self.open()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def _read_more(self, timeout: float) -> bool:
        if self._eof or self._fd is None:
            return False
        try:
            rlist, _, _ = select.select([self._fd], [], [], max(0.0, timeout))
        except (OSError, ValueError):
            return False
        if not rlist:
            return False
        try:
            chunk = os.read(self._fd, 4096)
        except OSError:
            self._eof = True
            return False
        if not chunk:
            self._eof = True
            return False
        self._buf.extend(chunk)
        return True

    def _parse_buffer(self) -> None:
        while self._buf:
            if self._in_paste:
                end_pos = self._buf.find(self._PASTE_END)
                if end_pos >= 0:
                    self._paste_buf.extend(self._buf[:end_pos])
                    del self._buf[: end_pos + len(self._PASTE_END)]
                    self._in_paste = False
                    raw_text = bytes(self._paste_buf).decode("utf-8", errors="replace")
                    self._paste_buf.clear()
                    # tmux paste-buffer converts LF to CR; restore clean LF lines
                    normalized = raw_text.replace("\r\n", "\n").replace("\r", "\n")
                    self._events.append(("paste", normalized))
                    continue
                # Keep trailing 5 bytes in case PASTE_END is split across reads
                keep = min(len(self._buf), len(self._PASTE_END) - 1)
                if len(self._buf) > keep:
                    self._paste_buf.extend(self._buf[:-keep])
                    del self._buf[:-keep]
                return

            b0 = self._buf[0]
            if b0 == 0x1B:  # ESC or escape sequence
                if self._buf.startswith(self._PASTE_START):
                    del self._buf[: len(self._PASTE_START)]
                    self._in_paste = True
                    self._paste_buf.clear()
                    continue
                # Check if buffer could be a prefix of PASTE_START or arrow CSI
                if len(self._buf) < len(self._PASTE_START) and self._PASTE_START.startswith(bytes(self._buf)):
                    # Wait briefly (30ms) for remaining bytes of CSI sequence
                    if self._read_more(0.03):
                        continue
                if len(self._buf) >= 3 and self._buf[1] in (ord("["), ord("O")):
                    seq3 = bytes(self._buf[:3])
                    key_map = {
                        b"\x1b[A": "Up",
                        b"\x1b[B": "Down",
                        b"\x1b[C": "Right",
                        b"\x1b[D": "Left",
                        b"\x1bOA": "Up",
                        b"\x1bOB": "Down",
                        b"\x1bOC": "Right",
                        b"\x1bOD": "Left",
                    }
                    if seq3 in key_map:
                        del self._buf[:3]
                        self._events.append(("key", key_map[seq3]))
                        continue
                    # Consume generic CSI sequence `\x1b[...<final>`
                    j = 2
                    while j < len(self._buf) and not (0x40 <= self._buf[j] <= 0x7E):
                        j += 1
                    if j < len(self._buf):
                        del self._buf[: j + 1]
                        continue
                    if self._read_more(0.02):
                        continue
                if len(self._buf) == 1:
                    if self._read_more(0.03):
                        continue
                del self._buf[:1]
                self._events.append(("key", "Escape"))
                continue

            if b0 in (0x0D, 0x0A):  # CR / LF
                del self._buf[:1]
                # Swallow LF immediately following CR
                if b0 == 0x0D and self._buf[:1] == b"\n":
                    del self._buf[:1]
                self._events.append(("key", "Enter"))
                continue
            if b0 == 0x03:
                del self._buf[:1]
                self._events.append(("key", "C-c"))
                continue
            if b0 == 0x04:
                del self._buf[:1]
                self._events.append(("key", "C-d"))
                continue
            if b0 in (0x7F, 0x08):
                del self._buf[:1]
                self._events.append(("key", "Backspace"))
                continue
            if b0 == 0x09:
                del self._buf[:1]
                self._events.append(("key", "Tab"))
                continue

            # Decode one UTF-8 character
            if b0 < 0x80:
                ch = chr(b0)
                del self._buf[:1]
                self._events.append(("char", ch))
                continue
            need = 2 if (b0 & 0xE0) == 0xC0 else (3 if (b0 & 0xF0) == 0xE0 else 4)
            if len(self._buf) < need:
                if self._read_more(0.02):
                    continue
                # Incomplete UTF-8 byte; drop to avoid stall
                del self._buf[:1]
                continue
            ch = bytes(self._buf[:need]).decode("utf-8", errors="replace")
            del self._buf[:need]
            self._events.append(("char", ch))

    def read_event(self, timeout: Optional[float] = None) -> Optional[tuple[str, str]]:
        """Read next decoded `(kind, value)` input event or `None` on timeout."""
        self._parse_buffer()
        if self._events:
            return self._events.popleft()
        if self._eof:
            return ("eof", "")

        deadline = None if timeout is None else (time.monotonic() + max(0.0, timeout))
        while True:
            rem = 0.2 if deadline is None else max(0.0, deadline - time.monotonic())
            self._read_more(rem)
            self._parse_buffer()
            if self._events:
                return self._events.popleft()
            if self._eof:
                if self._in_paste and self._paste_buf:
                    raw_text = bytes(self._paste_buf).decode("utf-8", errors="replace")
                    self._paste_buf.clear()
                    self._in_paste = False
                    return ("paste", raw_text.replace("\r\n", "\n").replace("\r", "\n"))
                return ("eof", "")
            if deadline is not None and time.monotonic() >= deadline:
                return None


# ---------- Interactive Full-Fidelity CLI Agent Simulator ----------


class SimulatedAgentCLI:
    """Full-fidelity simulated CLI runtime for `claude`, `agy`, `codex`, and `cursor`."""

    def __init__(
        self,
        *,
        engine: str = "claude",
        scenario: str = "normal_lifecycle",
        session_id: Optional[str] = None,
        work_dir: Optional[Path] = None,
        state_dir: Optional[Path] = None,
        claude_dir: Optional[Path] = None,
        agy_dir: Optional[Path] = None,
        codex_dir: Optional[Path] = None,
        slug: Optional[str] = None,
        model: Optional[str] = None,
        task: Optional[str] = None,
        worker_name: Optional[str] = None,
        agentsec_bin: Optional[Path] = None,
        emit_reports: bool = False,
        step_delay: float = 0.05,
        retry_delay: float = 0.6,
        non_interactive: bool = False,
    ) -> None:
        eng = str(engine or "claude").strip().lower()
        if eng == "agent":
            eng = "cursor"
        if eng not in VALID_ENGINES:
            raise ValueError(f"unsupported engine: {engine!r} (expected one of {VALID_ENGINES})")
        scen = str(scenario or "normal_lifecycle").strip().lower()
        if scen not in VALID_SCENARIOS:
            raise ValueError(f"unsupported scenario: {scenario!r} (expected one of {VALID_SCENARIOS})")

        self.engine = eng
        self.scenario = scen
        self.session_id = session_id or f"sim-{eng}-{secrets.token_hex(4)}"
        self.work_dir = Path(work_dir) if work_dir else Path.cwd()
        self.state_dir = Path(state_dir) if state_dir else None
        self.claude_dir = Path(claude_dir) if claude_dir else Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
        self.agy_dir = Path(agy_dir) if agy_dir else Path(os.environ.get("AGY_DATA_DIR") or Path.home() / ".gemini" / "antigravity-cli")
        self.codex_dir = Path(codex_dir) if codex_dir else Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        self.model = model or DEFAULT_MODELS[eng]
        self.task = (task or "").strip()
        self.step_delay = max(0.0, float(step_delay))
        self.retry_delay = max(0.05, float(retry_delay))
        self.non_interactive = bool(non_interactive)

        self.transcript = _TranscriptWriter(
            eng,
            self.session_id,
            work_dir=self.work_dir,
            claude_dir=self.claude_dir,
            agy_dir=self.agy_dir,
            codex_dir=self.codex_dir,
            slug=slug,
            model=self.model,
        )
        self.reporter = _ReportEmitter(
            state_dir=self.state_dir,
            worker_name=worker_name,
            session_id=self.session_id,
            agentsec_bin=agentsec_bin,
            enabled=emit_reports,
        )

        self._body_lines: list[str] = []
        self._draft_text: str = ""
        self._spinner_idx: int = 0
        self._stop_requested: bool = False
        self._is_tty = sys.stdout.isatty()

    # ----- TUI Screen Rendering -----

    def _clear_and_write(self, frame: str) -> None:
        if self._is_tty:
            sys.stdout.write("\x1b[2J\x1b[H")
        sys.stdout.write(frame)
        if not frame.endswith("\n"):
            sys.stdout.write("\n")
        sys.stdout.flush()

    def _header_lines(self) -> list[str]:
        if self.engine == "claude":
            return [f"Claude Code v2.1.0 ({self.model})"]
        if self.engine == "agy":
            return [f"Antigravity CLI v1.5.0 · {self.model} · {self.work_dir.name}"]
        if self.engine == "codex":
            return [f"OpenAI Codex (v0.10.0 · {self.model})"]
        # cursor
        return [
            "╭────────────────────────────────────────╮",
            "│ Cursor Agent v1.2 (sim)                │",
            "╰────────────────────────────────────────╯",
        ]

    def _prompt_box_lines(self, *, busy: bool = False, draft: str = "") -> list[str]:
        if self.engine == "claude":
            if draft:
                input_lines = [f"❯ {line}" if i == 0 else line for i, line in enumerate(draft.splitlines())]
            else:
                input_lines = ['❯ \x1b[2mTry "run the unit tests"\x1b[0m']
            footer = "  esc to interrupt" if busy else "  ⏵⏵ auto mode on (shift+tab to cycle)"
            return [_RULE_LINE, *input_lines, _RULE_LINE, footer]

        if self.engine == "agy":
            if draft:
                input_lines = [f"> {line}" if i == 0 else line for i, line in enumerate(draft.splitlines())]
            else:
                # Non-regex-matched placeholder styled in ANSI \x1b[90m to genuinely exercise gray stripping
                input_lines = ["> \x1b[90mAsk Antigravity anything... (shift+tab to cycle)\x1b[0m"]
            return [
                _RULE_LINE,
                *input_lines,
                _RULE_LINE,
                f"auto · {self.model} │ ctx 8% │ ⛁ 92%",
                "5h ▰▰▰▰▰▰▱▱ 71% ⟳3h19m │ 7d ▰▰▰▰▰▱▱▱ 58% ⟳6d12h │ ↑14.2k ↓4.8k ⛁92.0k │ $0.00",
            ]

        if self.engine == "codex":
            prompt_line = (
                f"› {draft.splitlines()[0]}"
                if draft
                else "› \x1b[2mAsk Codex to do anything\x1b[0m"
            )
            return [prompt_line, f"  {self.model} default · {self.work_dir}"]

        # cursor
        if draft:
            hint = "   ctrl+c to stop" if busy else ""
            prompt_line = f"  → {draft.splitlines()[0]}{hint}"
        else:
            suffix = "                                  ctrl+c to stop" if busy else ""
            prompt_line = f"  → \x1b[2mAdd a follow-up\x1b[0m{suffix}"
        return [prompt_line, f"  {self.model} · MAX · 42.0%"]

    def _render_idle(self, *, interrupted: bool = False) -> None:
        lines = [*self._header_lines(), *self._body_lines[-26:]]
        if interrupted:
            who = {"claude": "Claude", "agy": "Antigravity CLI", "codex": "Codex", "cursor": "Cursor"}[self.engine]
            lines.append(f"Interrupted · What should {who} do instead?")
        lines.extend(self._prompt_box_lines(busy=False, draft=self._draft_text))
        self._clear_and_write("\n".join(lines))

    def _render_thinking(self, phase: str = "Cerebrating…", tokens: str = "14.2k") -> None:
        spin = _BRAILLE_FRAMES[self._spinner_idx % len(_BRAILLE_FRAMES)]
        self._spinner_idx += 1
        lines = [*self._header_lines(), *self._body_lines[-24:]]
        if self.engine == "claude":
            lines.append(f"{spin} {phase} (0m 03s · ↑{tokens} tokens)")
            lines.append("  └ Tip: Use /compact to free context")
        elif self.engine == "agy":
            lines.append(f"{spin} Generating... (0m 02s · ↑{tokens} tokens)")
            lines.append("└ Tip: You can switch conversations with /resume.")
        elif self.engine == "codex":
            lines.append(f"• Working (0m 02s • esc to interrupt)")
        else:
            lines.append(f" {spin} Waiting  {tokens} tokens")
        lines.extend(self._prompt_box_lines(busy=True, draft=""))
        self._clear_and_write("\n".join(lines))

    def _render_retry(self, attempt: int = 1, total: int = 3) -> None:
        lines = [*self._header_lines(), *self._body_lines[-24:]]
        if self.engine == "claude":
            lines.append(f"✻ API Error: 429 Too Many Requests - retrying in 2s... (attempt {attempt}/{total})")
        elif self.engine == "agy":
            lines.append(f"⣯ API Error: 429 Too Many Requests - retrying in 2s... (attempt {attempt}/{total})")
        elif self.engine == "codex":
            lines.append(f"• Reconnecting... 429 Too Many Requests - retrying in 2s... (attempt {attempt}/{total})")
        else:
            lines.append(f"  API Error: 429 Too Many Requests - retrying in 2s... (attempt {attempt}/{total})")
        lines.extend(self._prompt_box_lines(busy=True, draft=""))
        self._clear_and_write("\n".join(lines))

    def _render_agy_trust_dialog(self, selected_index: int = 0) -> None:
        yes_line = "> Yes, I trust this folder" if selected_index == 0 else "  Yes, I trust this folder"
        no_line = "> No, exit" if selected_index == 1 else "  No, exit"
        lines = [
            *self._header_lines(),
            "",
            "Accessing workspace:",
            str(self.work_dir),
            "Do you trust the contents of this project?",
            yes_line,
            no_line,
            "↑/↓ Navigate · enter Confirm",
        ]
        self._clear_and_write("\n".join(lines))

    def _render_claude_permission_dialog(self, command: str, selected_index: int = 0) -> None:
        opts = [
            "1. Yes",
            "2. Yes, and don't ask again",
            "3. No",
        ]
        opt_lines = [
            f" ❯ {opt}" if i == selected_index else f"   {opt}"
            for i, opt in enumerate(opts)
        ]
        lines = [
            *self._header_lines(),
            *self._body_lines[-14:],
            f"● Bash({command})",
            "",
            " Bash command",
            f"   {command}",
            " Do you want to proceed?",
            *opt_lines,
            "",
            " Esc to cancel · Tab to amend",
        ]
        self._clear_and_write("\n".join(lines))

    def _append_body_user(self, text: str) -> None:
        first = (text.strip().splitlines() or [""])[0][:100]
        if self.engine == "claude":
            self._body_lines.append(f"❯ {first}")
        elif self.engine == "agy":
            self._body_lines.append(f"> {first}")
        elif self.engine == "codex":
            self._body_lines.append(f"› {first}")
        else:
            self._body_lines.append(f"  → {first}")

    def _append_body_tool(self, tool_name: str, summary: str, result_line: str = "") -> None:
        if self.engine == "cursor":
            self._body_lines.append(f"  {tool_name} {summary}")
        elif self.engine == "codex":
            self._body_lines.append(f"• {tool_name} {summary}")
            if result_line:
                self._body_lines.append(f"  └ {result_line}")
        else:
            self._body_lines.append(f"● {tool_name}({summary})")
            if result_line:
                self._body_lines.append(f"  ⎿  {result_line}")

    def _append_body_assistant(self, paragraphs: Sequence[str]) -> None:
        for idx, para in enumerate(paragraphs):
            clean = para.strip()
            if not clean:
                continue
            if self.engine == "cursor":
                if idx > 0:
                    self._body_lines.append("")
                for li, line in enumerate(clean.splitlines()):
                    self._body_lines.append(f"  ● {line}" if li == 0 else f"  {line}")
            elif self.engine == "codex":
                self._body_lines.append(f"• {clean}")
            else:
                self._body_lines.append(f"● {clean}")

    # ----- Helper Steps -----

    def _sleep_step(self, delay: Optional[float] = None) -> None:
        d = self.step_delay if delay is None else delay
        if d > 0:
            time.sleep(d)

    def _run_standard_work_turn(self, task_text: str, *, emit_done_report: bool = True) -> None:
        self._append_body_user(task_text)
        self.transcript.write_user_message(task_text)

        self._render_thinking("Reading workspace…", tokens="6.4k")
        self._sleep_step()

        read_tool = {"claude": "Read", "agy": "read_file", "codex": "shell", "cursor": "Read"}[self.engine]
        read_args = (
            {"file_path": str(self.work_dir / "core" / "daemon.py")}
            if self.engine == "claude"
            else (
                {"Path": str(self.work_dir / "core" / "daemon.py")}
                if self.engine == "agy"
                else {"cmd": "sed -n '1,40p' core/daemon.py"}
            )
        )
        steps = [
            {"title": "Inspect core modules", "status": "in_progress"},
            {"title": "Run verification suite", "status": "pending"},
            {"title": "Emit Markdown report", "status": "pending"},
        ]
        tid1 = self.transcript.write_tool_use(
            read_tool,
            read_args,
            thinking="Inspecting core modules before generating report",
            steps=steps if self.engine == "agy" else None,
        )
        self._render_thinking("Cerebrating…", tokens="14.2k")
        self._sleep_step()
        self.transcript.write_tool_result(tid1, "Read 120 lines from core/daemon.py")
        self._append_body_tool(
            "Read" if self.engine != "codex" else "Explored",
            "core/daemon.py" if self.engine != "codex" else "2 files",
            "Read 120 lines",
        )

        # Second tool step
        run_tool = {"claude": "Bash", "agy": "run_command", "codex": "shell", "cursor": "Edit"}[self.engine]
        run_args = (
            {"command": "pytest -q tests/test_core.py"}
            if self.engine == "claude"
            else (
                {"CommandLine": "pytest -q tests/test_core.py", "toolSummary": "Run unit tests"}
                if self.engine == "agy"
                else {"cmd": "pytest -q tests/test_core.py"}
            )
        )
        steps_done = [
            {"title": "Inspect core modules", "status": "done"},
            {"title": "Run verification suite", "status": "done"},
            {"title": "Emit Markdown report", "status": "done"},
        ]
        tid2 = self.transcript.write_tool_use(
            run_tool,
            run_args,
            thinking="Executing verification checks",
            steps=steps_done if self.engine == "agy" else None,
        )
        self._sleep_step()
        self.transcript.write_tool_result(tid2, "12 passed in 0.14s")
        self._append_body_tool(
            "Edit" if self.engine == "cursor" else ("Bash" if self.engine != "codex" else "Ran"),
            "core/sim_agents.py" if self.engine == "cursor" else "pytest -q tests/test_core.py",
            "12 passed in 0.14s",
        )

        self.transcript.write_assistant_markdown(
            _NORMAL_REPORT_MARKDOWN,
            thinking="All checks green; emitting structured Markdown report.",
            truncate_in_compact=(self.engine == "agy"),
        )
        if self.engine == "cursor":
            self._append_body_assistant([
                "Completed inspection of core/daemon.py and updated core/sim_agents.py.\nAll 12 verification checks passed without errors.",
                "Summary: Control Mode bridge, ANSI projector, and fallback capture extraction are aligned and ready for follow-up.",
            ])
        else:
            self._append_body_assistant([
                "Completed simulated analysis and verification (12 passed). Full Markdown report with GFM table and code snippet written to transcript.",
            ])
        if emit_done_report:
            self.reporter.emit(
                "DONE",
                "Completed simulated lifecycle and emitted Markdown report",
                result="12 passed in 0.14s",
            )
        self._render_idle()

    # ----- Five Built-in Deterministic Scenarios -----

    def _run_normal_lifecycle(self) -> int:
        initial = self.task or "Audit core modules and summarize verification results."
        self._run_standard_work_turn(initial)
        return 0

    def _run_agy_trust_dialog(self, term_in: _TerminalInput) -> int:
        selected = 0
        self._render_agy_trust_dialog(selected)
        while not self._stop_requested:
            ev = term_in.read_event(timeout=0.1)
            if ev is None:
                continue
            kind, val = ev
            if kind == "eof":
                return 0
            if kind == "key" and val in ("Escape", "C-c", "C-d"):
                self._clear_and_write("Exited: workspace trust cancelled.")
                return 0
            if kind == "key" and val == "Down":
                selected = 1
                self._render_agy_trust_dialog(selected)
                continue
            if kind == "key" and val == "Up":
                selected = 0
                self._render_agy_trust_dialog(selected)
                continue
            if kind == "char" and val in ("1", "y", "Y"):
                selected = 0
                break
            if kind == "char" and val in ("2", "n", "N"):
                self._clear_and_write("Exited: workspace not trusted.")
                return 0
            if kind == "key" and val == "Enter":
                if selected == 0:
                    break
                self._clear_and_write("Exited: workspace not trusted.")
                return 0

        if self._stop_requested:
            return 0
        # Unlocked! Run working turn and land on idle prompt with gray placeholder
        initial = self.task or "Workspace trusted. Inspect project status."
        self._run_standard_work_turn(initial)
        return 0

    def _run_claude_permission_gui_approve(self, term_in: _TerminalInput) -> int:
        initial = self.task or "Inspect core module and run pytest verification."
        self._append_body_user(initial)
        self.transcript.write_user_message(initial)

        # Step 1: non-gated Read tool
        self._render_thinking("Reading core/daemon.py…", tokens="5.1k")
        self._sleep_step()
        tid_read = self.transcript.write_tool_use(
            "Read",
            {"file_path": str(self.work_dir / "core" / "daemon.py")},
            thinking="Reading daemon implementation before running tests",
        )
        self.transcript.write_tool_result(tid_read, "Read 210 lines from core/daemon.py")
        self._append_body_tool("Read", "core/daemon.py", "Read 210 lines")

        # Step 2: gated Bash command -> emit tool_use & pause on GUI permission modal
        cmd = "pytest -q tests/test_core.py"
        tid_bash = self.transcript.write_tool_use(
            "Bash",
            {"command": cmd},
            thinking="Requesting user permission to run pytest",
        )
        selected = 0
        self._render_claude_permission_dialog(cmd, selected)

        approved: Optional[bool] = None
        while not self._stop_requested and approved is None:
            ev = term_in.read_event(timeout=0.1)
            if ev is None:
                continue
            kind, val = ev
            if kind == "eof":
                return 0
            if kind == "key" and val in ("Escape", "C-c"):
                approved = False
                break
            if kind == "key" and val == "Down":
                selected = min(2, selected + 1)
                self._render_claude_permission_dialog(cmd, selected)
                continue
            if kind == "key" and val == "Up":
                selected = max(0, selected - 1)
                self._render_claude_permission_dialog(cmd, selected)
                continue
            if kind == "char" and val in ("1", "2", "y", "Y"):
                approved = True
                break
            if kind == "char" and val in ("3", "n", "N"):
                approved = False
                break
            if kind == "key" and val == "Enter":
                approved = selected in (0, 1)
                break

        if self._stop_requested or approved is None:
            return 0

        if not approved:
            self.transcript.write_tool_result(tid_bash, "Permission denied by user", is_error=True)
            self._append_body_tool("Bash", cmd, "Cancelled by user")
            self._render_idle(interrupted=True)
            return 0

        # Approved! Finish Bash tool & emit lossless Markdown report
        self._render_thinking("Running approved command…", tokens="14.2k")
        self._sleep_step()
        self.transcript.write_tool_result(tid_bash, "12 passed in 0.14s", is_error=False)
        self._append_body_tool("Bash", cmd, "12 passed in 0.14s")
        self.transcript.write_assistant_markdown(
            _PERMISSION_APPROVED_MARKDOWN,
            thinking="Permission granted and tests succeeded.",
            truncate_in_compact=(self.engine == "agy"),
        )
        self._append_body_assistant(["Approved command succeeded (12 passed)."])
        self.reporter.emit("DONE", "Permission approved and pytest passed", result="12 passed")
        self._render_idle()
        return 0

    def _run_inline_batch_review_roundtrip(self) -> int:
        initial = self.task or "Draft the AgentSec Desktop architecture proposal for inline review."
        self._append_body_user(initial)
        self.transcript.write_user_message(initial)
        self._render_thinking("Drafting architecture proposal…", tokens="11.8k")
        self._sleep_step()
        self.transcript.write_assistant_markdown(
            _PROPOSAL_MARKDOWN,
            thinking="Presenting multi-section architecture proposal for inline review.",
            truncate_in_compact=(self.engine == "agy"),
        )
        self._append_body_assistant([
            "Published AgentSec Desktop Architecture Proposal (3 sections). Ready for inline review annotations.",
        ])
        self._render_idle()
        return 0

    def _run_api_retry_recovery(self) -> int:
        initial = self.task or "Run diagnostics with simulated API 429 retry recovery."
        self._append_body_user(initial)
        self.transcript.write_user_message(initial)

        self._render_thinking("Connecting to model…", tokens="2.4k")
        self._sleep_step()

        # Show transient 429 retry status line long enough for observers/projectors to catch it
        self._render_retry(attempt=1, total=3)
        deadline = time.monotonic() + self.retry_delay
        while time.monotonic() < deadline and not self._stop_requested:
            time.sleep(min(0.05, max(0.0, deadline - time.monotonic())))

        if self._stop_requested:
            return 0

        # Recover automatically and complete cleanly
        tid = self.transcript.write_tool_use(
            "Bash" if self.engine == "claude" else ("run_command" if self.engine == "agy" else "shell"),
            {"command": "echo recovered"} if self.engine == "claude" else {"cmd": "echo recovered"},
            thinking="Recovered from transient HTTP 429 rate limit",
        )
        self._render_thinking("Recovering after 429…", tokens="14.2k")
        self._sleep_step()
        self.transcript.write_tool_result(tid, "recovered")
        self._append_body_tool("Bash" if self.engine != "cursor" else "Run", "echo recovered", "recovered")

        recovery_md = (
            "## Retry Recovery Report\n\n"
            "Transient `429 Too Many Requests` was automatically retried and recovered.\n\n"
            "```text\nstatus: recovered\nattempts: 2\n```\n"
        )
        self.transcript.write_assistant_markdown(
            recovery_md,
            thinking="Completed after automatic retry recovery.",
            truncate_in_compact=(self.engine == "agy"),
        )
        self._append_body_assistant(["Recovered cleanly after HTTP 429 retry and completed task."])
        self.reporter.emit("DONE", "Recovered automatically from 429 retry")
        self._render_idle()
        return 0

    # ----- Interactive Follow-Up & BatchReview Loop -----

    def _handle_user_submission(self, text: str) -> None:
        clean = text.strip()
        if not clean:
            return
        self._append_body_user(clean)
        self.transcript.write_user_message(clean)

        parsed_review = parse_batch_review_message(clean)
        if parsed_review is not None:
            self._render_thinking(
                f"Processing {len(parsed_review.items)} inline review annotations…",
                tokens="16.8k",
            )
            self._sleep_step()
            reply_md = format_batch_review_reply(parsed_review)
            self.transcript.write_assistant_markdown(
                reply_md,
                thinking=f"Addressed {len(parsed_review.items)} review annotations in a single turn.",
                truncate_in_compact=(self.engine == "agy"),
            )
            nums = ", ".join(f"#{it.index}" for it in parsed_review.items)
            self._append_body_assistant([
                f"Processed batch review ({len(parsed_review.items)} items: {nums}) in a single turn.",
            ])
            self.reporter.emit("PROGRESS", f"Addressed inline review items {nums}")
            self._render_idle()
            return

        # Standard follow-up message
        self._render_thinking("Processing follow-up…", tokens="15.4k")
        self._sleep_step()
        reply_md = (
            "## Follow-Up Response\n\n"
            f"Received follow-up instruction:\n\n> {clean.splitlines()[0][:200]}\n\n"
            "Simulated verification complete; standing by for further instructions.\n"
        )
        self.transcript.write_assistant_markdown(
            reply_md,
            thinking="Handled follow-up request.",
            truncate_in_compact=(self.engine == "agy"),
        )
        self._append_body_assistant([f"Handled follow-up: {clean.splitlines()[0][:120]}"])
        self._render_idle()

    def _interactive_idle_loop(self, term_in: _TerminalInput) -> int:
        if self.non_interactive:
            return 0
        while not self._stop_requested:
            ev = term_in.read_event(timeout=0.1)
            if ev is None:
                continue
            kind, val = ev
            if kind == "eof":
                if self._draft_text.strip():
                    pending = self._draft_text
                    self._draft_text = ""
                    self._handle_user_submission(pending)
                return 0
            if kind == "key" and val in ("C-c", "C-d"):
                return 0
            if kind == "key" and val == "Escape":
                if self._draft_text:
                    self._draft_text = ""
                    self._render_idle()
                continue
            if kind == "key" and val == "Backspace":
                if self._draft_text:
                    self._draft_text = self._draft_text[:-1]
                    self._render_idle()
                continue
            if kind == "paste":
                self._draft_text += val
                # Wait briefly for a trailing Enter (e.g. from inject_text submit=True)
                # without flickering a huge draft on screen unnecessarily
                next_ev = term_in.read_event(timeout=0.15)
                if next_ev is not None and next_ev == ("key", "Enter"):
                    submitted = self._draft_text
                    self._draft_text = ""
                    self._handle_user_submission(submitted)
                else:
                    self._render_idle()
                    if next_ev is not None:
                        term_in._events.appendleft(next_ev)
                continue
            if kind == "char":
                self._draft_text += val
                self._render_idle()
                continue
            if kind == "key" and val == "Enter":
                if self._draft_text.strip():
                    submitted = self._draft_text
                    self._draft_text = ""
                    self._handle_user_submission(submitted)
                continue
        return 0

    def run(self) -> int:
        """Execute the configured scenario and then enter the interactive follow-up loop."""
        prev_sigterm = signal.getsignal(signal.SIGTERM)
        prev_sigint = signal.getsignal(signal.SIGINT)

        def _on_signal(_signum: int, _frame: Any) -> None:
            self._stop_requested = True

        with contextlib.suppress(ValueError):
            signal.signal(signal.SIGTERM, _on_signal)
            signal.signal(signal.SIGINT, _on_signal)

        try:
            with _TerminalInput() as term_in:
                if self.scenario == "normal_lifecycle":
                    rc = self._run_normal_lifecycle()
                elif self.scenario == "agy_trust_dialog":
                    rc = self._run_agy_trust_dialog(term_in)
                    # If user rejected trust dialog, exit immediately (do not enter idle loop)
                    if not self._body_lines:
                        return rc
                elif self.scenario == "claude_permission_gui_approve":
                    rc = self._run_claude_permission_gui_approve(term_in)
                elif self.scenario == "inline_batch_review_roundtrip":
                    rc = self._run_inline_batch_review_roundtrip()
                elif self.scenario == "api_retry_recovery":
                    rc = self._run_api_retry_recovery()
                else:
                    raise ValueError(f"unknown scenario: {self.scenario!r}")

                if rc != 0 or self._stop_requested:
                    return rc
                return self._interactive_idle_loop(term_in)
        finally:
            with contextlib.suppress(ValueError):
                signal.signal(signal.SIGTERM, prev_sigterm)
                signal.signal(signal.SIGINT, prev_sigint)


# ---------- PATH Shim Generator ----------


def install_sim_shims(
    bin_dir: str | Path,
    *,
    python_bin: str = sys.executable,
    repo_root: Optional[Path] = None,
    default_env: Optional[Mapping[str, str]] = None,
) -> dict[str, Path]:
    """Generate executable shim scripts (`claude`, `agy`, `codex`, `agent`) in `bin_dir`.

    Putting `bin_dir` at the front of `PATH` lets real `tmux` and `agentsec` launch
    the zero-subscription simulator transparently under the real CLI binary names.
    """
    validated_default_env: list[tuple[str, str]] = []
    if default_env:
        for k, v in default_env.items():
            if not isinstance(k, str) or not _ENV_KEY_RE.fullmatch(k):
                raise ValueError(f"invalid default_env key: {k!r}")
            if v is not None:
                validated_default_env.append((k, str(v)))

    target_dir = Path(bin_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    root = Path(repo_root) if repo_root else Path(__file__).resolve().parent.parent

    created: dict[str, Path] = {}
    for engine, bin_name in ENGINE_SHIM_NAMES.items():
        script_path = target_dir / bin_name
        env_exports: list[str] = [
            f'export PYTHONPATH={shlex.quote(str(root))}"${{PYTHONPATH:+:$PYTHONPATH}}"',
        ]
        for k, v in validated_default_env:
            env_exports.append(f'if [ -z "${{{k}:-}}" ]; then export {k}={shlex.quote(v)}; fi')
        content = (
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            + "\n".join(env_exports)
            + "\n"
            + f'exec {shlex.quote(str(python_bin))} -m core.sim_agents --engine {shlex.quote(engine)} "$@"\n'
        )
        script_path.write_text(content, encoding="utf-8")
        mode = script_path.stat().st_mode
        script_path.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        created[engine] = script_path
    return created


# ---------- High-Level Tmux Orchestrator (`SimHarness`) ----------


@dataclass
class SimSessionInfo:
    name: str
    engine: str
    scenario: str
    session_id: str
    socket_name: str
    tmux_session: str
    window_id: str
    pane_id: str
    transcript_path: str
    state_dir: str
    work_dir: str
    claude_dir: str
    agy_dir: str
    codex_dir: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class SimHarness:
    """High-level zero-subscription orchestrator for running simulated CLI agents in tmux."""

    def __init__(
        self,
        *,
        socket_name: Optional[str] = None,
        session_name: str = "agentsec-sim",
        state_dir: Optional[str | Path] = None,
        claude_dir: Optional[str | Path] = None,
        agy_dir: Optional[str | Path] = None,
        codex_dir: Optional[str | Path] = None,
        work_dir: Optional[str | Path] = None,
        bin_dir: Optional[str | Path] = None,
        tmux_bin: str = "tmux",
        python_bin: str = sys.executable,
    ) -> None:
        if socket_name is None:
            resolved_socket = f"agentsec-sim-{os.getpid()}-{secrets.token_hex(3)}"
        else:
            if (
                not isinstance(socket_name, str)
                or not _SOCKET_NAME_RE.fullmatch(socket_name)
                or ".." in socket_name
            ):
                raise ValueError(
                    f"invalid socket_name {socket_name!r}: must match ^[A-Za-z0-9][A-Za-z0-9._-]{{0,127}}$ without '..'"
                )
            resolved_socket = socket_name
        self.socket_name = resolved_socket
        self.session_name = session_name
        self.tmux_bin = tmux_bin
        self.python_bin = python_bin
        self.repo_root = Path(__file__).resolve().parent.parent

        self._owned_tmpdirs: list[tempfile.TemporaryDirectory[str]] = []
        if state_dir is None:
            td = tempfile.TemporaryDirectory(prefix="agentsec-sim-state-")
            self._owned_tmpdirs.append(td)
            self.state_dir = Path(td.name)
        else:
            self.state_dir = Path(state_dir)
            self.state_dir.mkdir(parents=True, exist_ok=True)

        self.claude_dir = Path(claude_dir) if claude_dir else (self.state_dir / "claude")
        self.agy_dir = Path(agy_dir) if agy_dir else (self.state_dir / "agy")
        self.codex_dir = Path(codex_dir) if codex_dir else (self.state_dir / "codex")
        self.work_dir = Path(work_dir) if work_dir else (self.state_dir / "workspace")
        self.bin_dir = Path(bin_dir) if bin_dir else (self.state_dir / "sim-bin")

        for d in (self.claude_dir, self.agy_dir, self.codex_dir, self.work_dir, self.bin_dir):
            d.mkdir(parents=True, exist_ok=True)

        self.sessions: dict[str, SimSessionInfo] = {}
        self._bridges: list[TmuxControlBridge] = []
        self._tmux_started = False
        self._shims_installed = False
        self._projector = TuiStateProjector()

    def _tmux_run(self, *args: str, check: bool = True, timeout: float = 10.0) -> subprocess.CompletedProcess[str]:
        cmd = [self.tmux_bin, "-L", self.socket_name, *args]
        return subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            env=sanitize_sim_env(),
            timeout=timeout,
            check=check,
        )

    def install_shims(self, bin_dir: Optional[str | Path] = None) -> dict[str, Path]:
        target = Path(bin_dir) if bin_dir else self.bin_dir
        shims = install_sim_shims(target, python_bin=self.python_bin, repo_root=self.repo_root)
        self._shims_installed = True
        return shims

    def _expected_transcript_path(
        self,
        engine: str,
        session_id: str,
        work_dir: Path,
        *,
        claude_dir: Path,
        agy_dir: Path,
        codex_dir: Path,
    ) -> str:
        if engine == "claude":
            return str(claude_dir / "projects" / _slugify_path(work_dir) / f"{session_id}.jsonl")
        if engine == "agy":
            return str(agy_dir / "brain" / session_id / ".system_generated" / "logs" / "transcript.jsonl")
        if engine == "codex":
            # Codex filename embeds rollout timestamp; TranscriptStreamer resolves by session_id
            return ""
        return ""

    def _register_worker(self, state_dir: Path, info: SimSessionInfo) -> None:
        cfg_path = state_dir / "config.json"
        cfg: dict[str, Any] = {}
        if cfg_path.is_file():
            with contextlib.suppress(OSError, ValueError):
                loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    cfg = loaded
        cfg.setdefault("tmux_session", self.session_name)
        cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

        reg_path = state_dir / "registry.json"
        reg: dict[str, Any] = {"workers": {}}
        if reg_path.is_file():
            with contextlib.suppress(OSError, ValueError):
                loaded = json.loads(reg_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    reg = loaded
        workers = reg.setdefault("workers", {})
        entry: dict[str, Any] = {
            "agent": info.engine,
            "engine": info.engine,
            "model": DEFAULT_MODELS.get(info.engine, "sim"),
            "dir": info.work_dir,
            "window": info.window_id,
            "pane_id": info.pane_id,
            "session": info.session_id,
            "status": "working",
            "started_at": _utc_now_iso(),
        }
        if info.transcript_path:
            entry["transcript_path"] = info.transcript_path
        if info.engine == "agy":
            entry["agy_conv_id"] = info.session_id
        elif info.engine == "claude":
            entry["claude_session_id"] = info.session_id
        elif info.engine == "codex":
            entry["codex_session_id"] = info.session_id
        workers[info.name] = entry
        reg_path.write_text(json.dumps(reg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    def launch_in_tmux(
        self,
        name: str,
        engine: str = "claude",
        scenario: str = "normal_lifecycle",
        state_dir: Optional[str | Path] = None,
        *,
        session_id: Optional[str] = None,
        work_dir: Optional[str | Path] = None,
        claude_dir: Optional[str | Path] = None,
        agy_dir: Optional[str | Path] = None,
        codex_dir: Optional[str | Path] = None,
        task: Optional[str] = None,
        step_delay: float = 0.05,
        retry_delay: float = 0.6,
        use_shim: bool = False,
        emit_reports: bool = False,
        register: bool = True,
        cols: int = 120,
        rows: int = 40,
        extra_env: Optional[Mapping[str, str]] = None,
    ) -> SimSessionInfo:
        """Launch a simulated CLI agent in a dedicated window on `tmux -L <socket_name>`."""
        eng = str(engine or "claude").strip().lower()
        if eng == "agent":
            eng = "cursor"
        if eng not in VALID_ENGINES:
            raise ValueError(f"unsupported engine: {engine!r}")
        if scenario not in VALID_SCENARIOS:
            raise ValueError(f"unsupported scenario: {scenario!r}")

        st_dir = Path(state_dir) if state_dir else self.state_dir
        st_dir.mkdir(parents=True, exist_ok=True)
        w_dir = Path(work_dir) if work_dir else self.work_dir
        w_dir.mkdir(parents=True, exist_ok=True)
        c_dir = Path(claude_dir) if claude_dir else self.claude_dir
        a_dir = Path(agy_dir) if agy_dir else self.agy_dir
        x_dir = Path(codex_dir) if codex_dir else self.codex_dir
        for d in (c_dir, a_dir, x_dir):
            d.mkdir(parents=True, exist_ok=True)

        sid = session_id or f"sim-{name}-{secrets.token_hex(4)}"

        sim_args: list[str] = [
            "--scenario", scenario,
            "--session-id", sid,
            "--work-dir", str(w_dir),
            "--state-dir", str(st_dir),
            "--claude-dir", str(c_dir),
            "--agy-dir", str(a_dir),
            "--codex-dir", str(x_dir),
            "--worker-name", name,
            "--step-delay", str(step_delay),
            "--retry-delay", str(retry_delay),
        ]
        if task:
            sim_args += ["--task", task]
        if emit_reports:
            sim_args.append("--emit-reports")
            agentsec_bin = self.repo_root / "bin" / "agentsec"
            if agentsec_bin.is_file():
                sim_args += ["--agentsec-bin", str(agentsec_bin)]

        env_parts: list[str] = [
            "env", "-u", "TMUX", "-u", "TMUX_PANE",
            f"PYTHONPATH={self.repo_root}",
            "TERM=xterm-256color",
        ]
        if use_shim:
            if not self._shims_installed:
                self.install_shims()
            base_path = os.environ.get("PATH", "/usr/bin:/bin")
            env_parts.append(f"PATH={self.bin_dir}:{base_path}")
            cmd_argv = [*env_parts, ENGINE_SHIM_NAMES[eng], *sim_args]
        else:
            cmd_argv = [*env_parts, self.python_bin, "-m", "core.sim_agents", "--engine", eng, *sim_args]

        if extra_env:
            for k, v in extra_env.items():
                env_parts.append(f"{k}={v}")
            # Rebuild with extra_env before executable
            if use_shim:
                cmd_argv = [*env_parts, ENGINE_SHIM_NAMES[eng], *sim_args]
            else:
                cmd_argv = [*env_parts, self.python_bin, "-m", "core.sim_agents", "--engine", eng, *sim_args]

        shell_cmd = " ".join(shlex.quote(a) for a in cmd_argv)

        if not self._tmux_started:
            res = self._tmux_run(
                "new-session", "-d",
                "-s", self.session_name,
                "-n", name,
                "-x", str(cols),
                "-y", str(rows),
                "-P", "-F", "#{window_id} #{pane_id}",
                shell_cmd,
            )
            self._tmux_started = True
        else:
            res = self._tmux_run(
                "new-window", "-d",
                "-t", self.session_name,
                "-n", name,
                "-P", "-F", "#{window_id} #{pane_id}",
                shell_cmd,
            )

        out_parts = res.stdout.strip().split()
        if len(out_parts) < 2:
            raise RuntimeError(f"unexpected tmux output launching {name!r}: {res.stdout!r} / {res.stderr!r}")
        window_id, pane_id = out_parts[0], out_parts[1]

        tpath = self._expected_transcript_path(
            eng,
            sid,
            w_dir,
            claude_dir=c_dir,
            agy_dir=a_dir,
            codex_dir=x_dir,
        )
        info = SimSessionInfo(
            name=name,
            engine=eng,
            scenario=scenario,
            session_id=sid,
            socket_name=self.socket_name,
            tmux_session=self.session_name,
            window_id=window_id,
            pane_id=pane_id,
            transcript_path=tpath,
            state_dir=str(st_dir),
            work_dir=str(w_dir),
            claude_dir=str(c_dir),
            agy_dir=str(a_dir),
            codex_dir=str(x_dir),
        )
        self.sessions[name] = info
        if register:
            self._register_worker(st_dir, info)
        return info

    def connect_bridge(self, **kwargs: Any) -> TmuxControlBridge:
        """Open a started `TmuxControlBridge` attached to this harness's tmux server."""
        bridge = TmuxControlBridge(
            session=self.session_name,
            socket_name=self.socket_name,
            tmux_bin=self.tmux_bin,
            **kwargs,
        )
        bridge.start()
        self._bridges.append(bridge)
        return bridge

    def capture_pane(
        self,
        target: str,
        *,
        keep_ansi: bool = True,
        join_wrapped: bool = True,
    ) -> str:
        args = ["capture-pane", "-p"]
        if keep_ansi:
            args.append("-e")
        if join_wrapped:
            args.append("-J")
        args += ["-t", target]
        res = self._tmux_run(*args, check=False)
        return res.stdout if res.returncode == 0 else ""

    def wait_for_tui_status(
        self,
        target: str,
        engine: str,
        expected: str | Sequence[str],
        *,
        timeout: float = 10.0,
        poll: float = 0.05,
    ) -> dict[str, Any]:
        """Poll `capture-pane -p -e -J` + `TuiStateProjector` until `status` matches `expected`."""
        wanted = {expected} if isinstance(expected, str) else set(expected)
        deadline = time.monotonic() + timeout
        last_state: dict[str, Any] = {}
        last_screen = ""
        while time.monotonic() < deadline:
            last_screen = self.capture_pane(target, keep_ansi=True, join_wrapped=True)
            last_state = self._projector.project(last_screen, engine=engine)
            if last_state.get("status") in wanted:
                return last_state
            time.sleep(poll)
        raise TimeoutError(
            f"timed out after {timeout}s waiting for {target} ({engine}) status in {sorted(wanted)}; "
            f"last_state={last_state!r}, screen=\n{last_screen}"
        )

    def cleanup(self) -> None:
        """Stop all bridges, kill the isolated tmux server, and remove owned temporary dirs."""
        for bridge in self._bridges:
            with contextlib.suppress(Exception):
                bridge.stop()
        self._bridges.clear()

        if self._tmux_started or shutil.which(self.tmux_bin):
            with contextlib.suppress(Exception):
                self._tmux_run("kill-server", check=False, timeout=5.0)
            self._tmux_started = False

        # Ensure socket file under <TMUX_TMPDIR|/tmp>/tmux-<uid>/<socket_name> is cleaned up if stale
        with contextlib.suppress(OSError):
            if _SOCKET_NAME_RE.fullmatch(self.socket_name) and ".." not in self.socket_name:
                sock_dir = Path(os.environ.get("TMUX_TMPDIR") or "/tmp") / f"tmux-{os.getuid()}"
                sock_file = sock_dir / self.socket_name
                if stat.S_ISSOCK(sock_file.lstat().st_mode):
                    sock_file.unlink(missing_ok=True)

        for td in self._owned_tmpdirs:
            with contextlib.suppress(Exception):
                td.cleanup()
        self._owned_tmpdirs.clear()

    def __enter__(self) -> "SimHarness":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.cleanup()


# ---------- CLI Entrypoint ----------


def _build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python3 -m core.sim_agents",
        description="Zero-subscription interactive CLI agent simulator for AgentSec",
    )
    p.add_argument(
        "--engine",
        default=os.environ.get("AGENTSEC_SIM_ENGINE", "claude"),
        choices=[*VALID_ENGINES, "agent"],
        help="Simulated CLI engine (claude|agy|codex|cursor)",
    )
    p.add_argument(
        "--scenario",
        default=os.environ.get("AGENTSEC_SIM_SCENARIO", "normal_lifecycle"),
        choices=list(VALID_SCENARIOS),
        help="Deterministic scenario to execute",
    )
    p.add_argument("--session-id", default=os.environ.get("AGENTSEC_SIM_SESSION_ID"))
    p.add_argument("--work-dir", "--cwd", dest="work_dir", default=os.environ.get("AGENTSEC_SIM_WORK_DIR"))
    p.add_argument("--state-dir", default=os.environ.get("AGENTSEC_SIM_STATE_DIR") or os.environ.get("AGENTSEC_HOME"))
    p.add_argument("--claude-dir", default=os.environ.get("AGENTSEC_SIM_CLAUDE_DIR") or os.environ.get("CLAUDE_CONFIG_DIR"))
    p.add_argument("--agy-dir", default=os.environ.get("AGENTSEC_SIM_AGY_DIR") or os.environ.get("AGY_DATA_DIR"))
    p.add_argument("--codex-dir", default=os.environ.get("AGENTSEC_SIM_CODEX_DIR") or os.environ.get("CODEX_HOME"))
    p.add_argument("--slug", default=os.environ.get("AGENTSEC_SIM_SLUG"))
    p.add_argument("--model", default=os.environ.get("AGENTSEC_SIM_MODEL"))
    p.add_argument("--task", default=os.environ.get("AGENTSEC_SIM_TASK"))
    p.add_argument("--worker-name", default=os.environ.get("AGENTSEC_SIM_WORKER_NAME"))
    p.add_argument("--agentsec-bin", default=os.environ.get("AGENTSEC_SIM_AGENTSEC_BIN"))
    p.add_argument(
        "--emit-reports",
        action="store_true",
        default=os.environ.get("AGENTSEC_SIM_EMIT_REPORTS", "").lower() in ("1", "true", "yes"),
    )
    p.add_argument(
        "--step-delay",
        type=float,
        default=float(os.environ.get("AGENTSEC_SIM_STEP_DELAY", "0.05")),
    )
    p.add_argument(
        "--retry-delay",
        type=float,
        default=float(os.environ.get("AGENTSEC_SIM_RETRY_DELAY", "0.6")),
    )
    p.add_argument(
        "--non-interactive",
        action="store_true",
        default=os.environ.get("AGENTSEC_SIM_NON_INTERACTIVE", "").lower() in ("1", "true", "yes"),
    )
    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = _build_arg_parser()
    # Tolerate real CLI passthrough flags (e.g. --dangerously-skip-permissions, --mode auto)
    args, _unknown = parser.parse_known_args(list(argv) if argv is not None else None)
    sim = SimulatedAgentCLI(
        engine=args.engine,
        scenario=args.scenario,
        session_id=args.session_id,
        work_dir=Path(args.work_dir) if args.work_dir else None,
        state_dir=Path(args.state_dir) if args.state_dir else None,
        claude_dir=Path(args.claude_dir) if args.claude_dir else None,
        agy_dir=Path(args.agy_dir) if args.agy_dir else None,
        codex_dir=Path(args.codex_dir) if args.codex_dir else None,
        slug=args.slug,
        model=args.model,
        task=args.task,
        worker_name=args.worker_name,
        agentsec_bin=Path(args.agentsec_bin) if args.agentsec_bin else None,
        emit_reports=args.emit_reports,
        step_delay=args.step_delay,
        retry_delay=args.retry_delay,
        non_interactive=args.non_interactive,
    )
    return sim.run()


if __name__ == "__main__":
    raise SystemExit(main())
