"""Semantic Transcript Streamer & Security-Hardened Session Inspector.

Implements Battlefront B §1 for AgentSec Desktop:
- `TranscriptStreamer`: incremental byte-offset streaming & lossless normalization
  of four transcript/log sources into unified `TurnCard` structures:
  1. `agy`: `brain/<conv-id>/.system_generated/logs/transcript.jsonl`
     (with on-demand line hydration from `transcript_full.jsonl` on `truncated_fields`)
     plus live `update_steps` / tool action extraction.
  2. `claude`: `~/.claude/projects/<slug>/<session-id>.jsonl`
     (user prompt, raw unrendered assistant Markdown, consecutive `tool_use` /
     `tool_result` merged into collapsible `tool_group` blocks).
  3. `codex`: `~/.codex/sessions/.../rollout-*.jsonl`
     (both modern `response_item` / `event_msg` envelopes and flat legacy items).
  4. `agentsec`: `reports/<worker>.log`
     (`=== <ts> task / secretary→worker / worker→secretary` milestone blocks).
- `split_markdown_blocks`: deterministic top-level Markdown block splitter producing
  stable `block_index` and nearest preceding ATX `section_heading` for inline
  annotation compound anchors.
- `SessionInspector`: safe `git diff` extraction (capped & structured per file),
  session report `.md` discovery, and `read_safe_file(path, allowed_roots)` with
  strict `realpath` containment and credential/secret denylist enforcement.

Pure Python standard library; zero third-party dependencies.
"""
from __future__ import annotations

import contextlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import stat
import subprocess
import threading
import time
from typing import Any, Mapping, Optional, Sequence

from core.usage_metrics import (
    calc_cache_hit_pct,
    calc_context_pct,
    resolve_context_window,
    safe_int,
)


# ---------- Constants & Regexes ----------

_AGY_USER_REQUEST_RE = re.compile(r"<USER_REQUEST>(.*?)</USER_REQUEST>", re.S)
_AGY_ADDITIONAL_METADATA_RE = re.compile(r"<ADDITIONAL_METADATA>(.*?)</ADDITIONAL_METADATA>", re.S)
_AGY_USER_SETTINGS_CHANGE_RE = re.compile(r"<USER_SETTINGS_CHANGE>(.*?)</USER_SETTINGS_CHANGE>", re.S)
_AGY_SYSTEM_PREAMBLE_BLOCK_RE = re.compile(
    r"(?:The following is a <SYSTEM_MESSAGE> not actually sent by the user[^\n]*\n*\s*)?"
    r"<SYSTEM_MESSAGE>.*?</SYSTEM_MESSAGE>",
    re.S,
)
_AGY_MODEL_SELECTION_RE = re.compile(
    r"changed setting `Model Selection` from .*? to ([^.\n]+)\.",
    re.I,
)
_AGY_UPLOADED_IMAGES_SECTION_RE = re.compile(
    r"The user has uploaded \d+ image\(s\):\s*((?:[ \t]*-\s+\S[^\n]*\n?)+)",
    re.I,
)
_AGY_SLUG_MODEL_RE = re.compile(
    r"^gemini-(?:\d+-)?(neon|carbon|helium|hydrogen|argon)-(xhigh|high|medium|low|minimal)$",
    re.I,
)
_AGY_CLAUDE_SLUG_RE = re.compile(
    r"^claude-(opus|sonnet|haiku)-(\d+)-(\d+)-(xhigh|high|medium|low)$",
    re.I,
)
_AGY_SILENT_CMD_RE = re.compile(
    r"(?:^|[\s/\"'&;|(])agentsec['\"]?\s+silent(?:\s|$|['\"&;|)])"
)
_AGY_WORKER_REPORT_RE = re.compile(
    r"(?:worker\s+的汇报|汇报)「([^」]+)」"
)
_AGY_FORWARDED_MSG_RE = re.compile(
    r"\[agentsec\]\s*(?:秘书转来的消息|(?:worker\s+\S+|\S+)\s*(?:的消息|委托给你的任务))"
    r"(?:（不是用户在你窗口里打的字）)?[：:]?\s*(.*)",
    re.S,
)
_AGY_DESKTOP_USER_MSG_RE = re.compile(
    r"\[agentsec\]\s*用户从桌面端发来的消息[：:]\s*(.*)",
    re.S,
)
_AGY_BG_TASK_ID_RE = re.compile(
    r"^\s*(?:Created At:[^\n]*\n)?Tool is running as a background task with task id:\s*([^\s\"'<>]+)",
    re.I,
)
_AGY_TASK_DESC_RE = re.compile(
    r"(?m)^Task Description:\s*(.+?)(?=\nTask logs are available at:|\Z)",
    re.S,
)
_AGY_TASK_FINISHED_RE = re.compile(
    r'Task id "([^"]+)" (finished|was cancel(?:l)?ed) with result:',
    re.I,
)
_AGY_SENDER_RE = re.compile(r"\bsender=([^\s\]]+)")
_AGY_CONV_ID_RE = re.compile(
    r'["\']?(?:conversationId|conversation_id)["\']?\s*[:=]\s*["\']?([A-Za-z0-9_.:/-]+)["\']?'
)
_AGY_INTERNAL_WATCH_RE = re.compile(
    r"^\s*(?:cd\s+(?:'[^']+'|\"[^\"]+\"|[^\s&;|()<>`]+)\s*&&\s*)?"
    r"(?:(?:nohup|env|exec)\s+)*(?:(?:-u\s+[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*=\S+)\s+)*"
    r"(?:['\"]?(?:[^\s'\"&;|()]*/)?python3?(?:\.\d+)?['\"]?\s+)?"
    r"['\"]?(?:[^\s'\"&;|()]*/)?(?:agentsec|claudesec)['\"]?\s+watch"
    r"(?:\s+[^\s&;|()<>`]+)*\s*(?:(?:[0-9]*>>?|&>>?|<)\s*(?:&[0-9]+|[^\s&;|()<>`]+)\s*)*&?\s*$"
)
_AGY_WATCH_OUTPUT_RE = re.compile(
    r"(?:\[agentsec(?:\s+通知|\s+提醒)?\]|agentsec-shim:\s*empty response|已有一个\s*watch\s*在运行|another\s+watch\s+is\s+already)",
    re.I,
)
_AGY_BG_CAPABLE_TOOLS = frozenset({"", "run_command", "schedule", "run_workflow"})
_CODEX_BG_SESSION_RE = re.compile(
    r"(?:Process|Background terminal)\s+running\s+with\s+session\s+ID\s+([A-Za-z0-9_.:-]+)",
    re.I,
)
_CODEX_BG_EXIT_RE = re.compile(
    r"Process\s+exited\s+with\s+code\s+(-?\d+)",
    re.I,
)
_CLAUDE_TASK_NOTIF_ID_RE = re.compile(r"<task-id>([^<]+)</task-id>")
_CLAUDE_TASK_NOTIF_STATUS_RE = re.compile(r"<status>([^<]+)</status>")
_CLAUDE_TASK_NOTIF_SUMMARY_RE = re.compile(r"<summary>(.*?)</summary>", re.S)
_ATX_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_FENCE_OPEN_RE = re.compile(r"^\s{0,3}(`{3,}|~{3,})(.*)$")
_REPORT_HEADER_RE = re.compile(r"^===\s+(\S+)\s+(.+?)\s*$")
_REPORT_FIELD_RE = re.compile(r"^([A-Z_]+):\s?(.*)$")

DEFAULT_MAX_DIFF_BYTES = 512 * 1024        # 512 KiB total diff cap
DEFAULT_MAX_FILE_DIFF_BYTES = 128 * 1024   # 128 KiB per-file patch cap
DEFAULT_MAX_DIFF_FILES = 200
DEFAULT_MAX_READ_BYTES = 1024 * 1024       # 1 MiB safe file read cap
DEFAULT_MAX_IMAGE_BYTES = 25 * 1024 * 1024  # 25 MiB safe image preview cap
ALLOWED_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
DEFAULT_GIT_TIMEOUT_SECS = 10.0
_MAX_GIT_STDERR_BYTES = 64 * 1024          # 64 KiB captured stderr cap (excess drained)
_SAFE_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._:@-]+$")
_GLOB_WILDCARD_CHARS = frozenset({"*", "?", "[", "]"})
_ALLOWED_ENV_TEMPLATE_NAMES = frozenset({
    ".env.example",
    ".env.sample",
    ".env.template",
})

# Blocked directory components (checked case-insensitively on every path segment)
_BLOCKED_DIR_PARTS = frozenset({
    "secrets",
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
})

# Blocked exact filenames (case-insensitive)
_BLOCKED_FILENAMES = frozenset({
    "telegram.json",
    "daemon.token",
    "auth.json",
    "credentials",
    "credentials.json",
    "token.json",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "secrets.toml",
    ".env",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    "id_rsa",
    "id_rsa.pub",
    "id_ed25519",
    "id_ed25519.pub",
    "id_ecdsa",
    "id_ecdsa.pub",
    "id_dsa",
    "id_dsa.pub",
    "authorized_keys",
    "known_hosts",
    "shadow",
    "master.key",
})

# Blocked file extensions (case-insensitive)
_BLOCKED_SUFFIXES = frozenset({
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".kdbx",
    ".keystore",
})

# Directories skipped when scanning for report .md files
_SCAN_SKIP_DIRS = frozenset({
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    "dist",
    "build",
}) | _BLOCKED_DIR_PARTS


class PathAccessError(PermissionError):
    """Raised when a requested file path violates whitelist or secret denylist rules."""


# ---------- Markdown Top-Level Block Parser ----------


def _is_fence_close(line: str, fence_char: str, fence_len: int) -> bool:
    stripped = line.lstrip(" ")
    if len(line) - len(stripped) > 3:
        return False
    if not stripped or stripped[0] != fence_char:
        return False
    count = 0
    for ch in stripped:
        if ch == fence_char:
            count += 1
        else:
            break
    if count < fence_len:
        return False
    return stripped[count:].strip() == ""


def split_markdown_blocks(
    text: str,
    *,
    initial_heading: str = "",
    start_index: int = 0,
) -> tuple[list[dict[str, Any]], str]:
    """Split raw Markdown into deterministic top-level blocks with stable `block_index`
    and nearest preceding ATX `section_heading`.

    Returns `(blocks, final_heading)`. Each block conforms to the `TurnCard` block schema:
    `{"block_index": int, "type": "markdown"|"code", "section_heading": str,
      "raw_markdown": str, "tool_calls": []}`.
    """
    if not text or not text.strip():
        return [], initial_heading

    lines = text.splitlines()
    blocks: list[dict[str, Any]] = []
    heading = initial_heading
    idx = start_index

    buf: list[str] = []
    in_fence = False
    fence_char = ""
    fence_len = 0

    def flush_markdown() -> None:
        nonlocal idx
        if not buf:
            return
        raw = "\n".join(buf).strip("\n")
        buf.clear()
        if not raw.strip():
            return
        blocks.append({
            "block_index": idx,
            "type": "markdown",
            "section_heading": heading,
            "raw_markdown": raw,
            "tool_calls": [],
        })
        idx += 1

    def flush_code() -> None:
        nonlocal idx
        if not buf:
            return
        raw = "\n".join(buf)
        buf.clear()
        blocks.append({
            "block_index": idx,
            "type": "code",
            "section_heading": heading,
            "raw_markdown": raw,
            "tool_calls": [],
        })
        idx += 1

    for line in lines:
        if in_fence:
            buf.append(line)
            if _is_fence_close(line, fence_char, fence_len):
                in_fence = False
                fence_char = ""
                fence_len = 0
                flush_code()
            continue

        fence_m = _FENCE_OPEN_RE.match(line)
        if fence_m:
            marker = fence_m.group(1)
            info = fence_m.group(2)
            # Backtick info strings cannot contain backticks per CommonMark.
            if not (marker[0] == "`" and "`" in info):
                flush_markdown()
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
                buf.append(line)
                continue

        if not line.strip():
            flush_markdown()
            continue

        heading_m = _ATX_HEADING_RE.match(line)
        if heading_m:
            flush_markdown()
            heading = heading_m.group(2).strip()
            buf.append(line)
            flush_markdown()
            continue

        buf.append(line)

    if in_fence:
        flush_code()
    else:
        flush_markdown()

    return blocks, heading


def _make_tool_group_summary(tool_calls: Sequence[Mapping[str, Any]]) -> str:
    names = [str(tc.get("name") or "tool") for tc in tool_calls]
    if not names:
        return "[tool calls]"
    preview = ", ".join(names[:5])
    if len(names) > 5:
        preview += f", +{len(names) - 5} more"
    return f"[{len(names)} tool call{'s' if len(names) != 1 else ''}: {preview}]"


def _unwrap_agy_arg(val: Any) -> Any:
    if isinstance(val, str):
        s = val.strip()
        if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] in "[{" and s[-1] in "]}")):
            with contextlib.suppress(ValueError):
                return json.loads(s)
        return val
    return val


def _summarize_tool_detail(name: str, args: Any) -> str:
    if isinstance(args, str):
        with contextlib.suppress(ValueError):
            parsed = json.loads(args)
            if isinstance(parsed, dict):
                args = parsed
    if not isinstance(args, dict):
        return " ".join(str(args or "").split())[:64]
    unwrapped = {k: _unwrap_agy_arg(v) for k, v in args.items()}
    lname = name.lower()
    if lname in ("read_file", "edit_file", "write_file", "read", "edit", "write", "view_file"):
        p = unwrapped.get("Path") or unwrapped.get("path") or unwrapped.get("file_path") or ""
        return Path(str(p)).name if p else ""
    if lname in ("run_command", "bash", "shell", "exec_command", "local_shell_call"):
        cmd = unwrapped.get("toolSummary") or unwrapped.get("CommandLine") or unwrapped.get("command") or unwrapped.get("cmd") or ""
        if isinstance(cmd, list):
            cmd = " ".join(str(x) for x in cmd)
        return " ".join(str(cmd).split())[:64]
    if lname in ("search_web", "grep", "grep_search", "glob", "find_by_name"):
        q = unwrapped.get("query") or unwrapped.get("pattern") or unwrapped.get("Pattern") or ""
        return " ".join(str(q).split())[:64]
    if lname == "invoke_subagent":
        role = str(unwrapped.get("Role") or "").strip()
        tname = str(unwrapped.get("TypeName") or "").strip()
        label = f"{role} ({tname})" if role and tname and role.lower() != tname.lower() else (role or tname)
        return " ".join(label.split())[:64]
    if lname in ("agent", "task", "spawn_agent", "subagent"):
        desc = str(unwrapped.get("description") or unwrapped.get("role") or "").strip()
        stype = str(unwrapped.get("subagent_type") or unwrapped.get("type") or "").strip()
        label = desc or stype or str(unwrapped.get("prompt") or "")
        return " ".join(label.split())[:64]
    if lname == "swarm":
        act = str(unwrapped.get("action") or "").strip()
        nm = str(unwrapped.get("name") or "").strip()
        return " ".join(f"{act} {nm}".split())[:64]
    if lname in ("todowrite", "update_steps", "update_plan"):
        items = unwrapped.get("todos") or unwrapped.get("steps") or unwrapped.get("plan")
        if isinstance(items, list):
            return f"{len(items)} steps"
    if lname in ("taskcreate", "taskupdate"):
        subj = str(unwrapped.get("subject") or unwrapped.get("description") or unwrapped.get("status") or "")
        return " ".join(subj.split())[:64]
    for v in unwrapped.values():
        if isinstance(v, str) and v.strip():
            return " ".join(v.split())[:64]
    return ""


def _normalize_step_status(raw_status: Any) -> str:
    st = str(raw_status or "pending").strip().lower()
    if st in ("done", "completed", "complete"):
        return "done"
    if st in ("in_progress", "running", "active"):
        return "in_progress"
    if st in ("failed", "error"):
        return "failed"
    if st in ("skipped", "cancelled", "canceled"):
        return "skipped"
    return "pending"


def _clean_subtasks(subtasks: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in subtasks:
        entry: dict[str, Any] = {
            "id": str(item.get("id") or ""),
            "title": str(item.get("title") or ""),
            "kind": str(item.get("kind") or "subagent"),
            "status": str(item.get("status") or "running"),
            "engine": str(item.get("engine") or ""),
        }
        if item.get("agent_type"):
            entry["agent_type"] = str(item["agent_type"])
        if item.get("detail"):
            entry["detail"] = str(item["detail"])
        if item.get("timestamp"):
            entry["timestamp"] = str(item["timestamp"])
        out.append(entry)
    return out


def _is_internal_watch_command(cmd_line: str, task_desc: str = "") -> bool:
    """Return True if a background command is internal `agentsec watch` / `claudesec watch` plumbing."""
    for candidate in (cmd_line, task_desc):
        s = str(candidate or "").strip()
        if s and _AGY_INTERNAL_WATCH_RE.search(s):
            return True
    return False


def _format_bg_cmd_title(
    summary: str,
    cmd_line: str = "",
    task_desc: str = "",
    *,
    limit: int = 76,
) -> tuple[str, str, bool]:
    """Derive a concise user-facing `(title, detail, is_unknown_fallback)` for a background command."""
    clean_summary = " ".join(str(summary or "").split())
    clean_cmd = " ".join(str(cmd_line or "").split())
    clean_desc = " ".join(str(task_desc or "").split())
    raw_cmd = clean_cmd or clean_desc
    if clean_summary:
        title = clean_summary if len(clean_summary) <= limit else clean_summary[: limit - 1].rstrip() + "…"
        detail = raw_cmd[:140] if raw_cmd and raw_cmd != clean_summary else ""
        return title, detail, False
    if raw_cmd:
        title = raw_cmd if len(raw_cmd) <= limit else raw_cmd[: limit - 1].rstrip() + "…"
        detail = raw_cmd[:140] if len(raw_cmd) > limit else ""
        return title, detail, False
    return "Background command", "", True


def _upsert_subtask(
    state: "_StreamState",
    *,
    subtask_id: str,
    title: str,
    kind: str,
    status: str,
    engine: str,
    agent_type: str = "",
    detail: str = "",
    timestamp: str = "",
    call_id: str = "",
    unknown_cmd: bool = False,
) -> None:
    sid = str(subtask_id or call_id or "").strip()
    if not sid:
        return
    existing_idx: Optional[int] = None
    if sid in state.subtask_index_by_id:
        existing_idx = state.subtask_index_by_id[sid]
    elif call_id and call_id in state.subtask_id_by_call_id:
        mapped = state.subtask_id_by_call_id[call_id]
        existing_idx = state.subtask_index_by_id.get(mapped)

    clean_title = " ".join(str(title or "").split())[:100] or sid
    clean_detail = " ".join(str(detail or "").split())[:180]
    if existing_idx is not None and 0 <= existing_idx < len(state.live_subtasks):
        cur = state.live_subtasks[existing_idx]
        if clean_title and (not cur.get("title") or cur["title"] == cur["id"] or (cur.get("_unknown_cmd") and not unknown_cmd)):
            cur["title"] = clean_title
            if not unknown_cmd:
                cur.pop("_unknown_cmd", None)
        if status:
            cur["status"] = status
        if agent_type and not cur.get("agent_type"):
            cur["agent_type"] = agent_type
        if clean_detail:
            cur["detail"] = clean_detail
        if timestamp:
            cur["timestamp"] = timestamp
        state.subtask_index_by_id[sid] = existing_idx
        if call_id:
            state.subtask_id_by_call_id[call_id] = cur["id"]
        return

    entry: dict[str, Any] = {
        "id": sid,
        "title": clean_title,
        "kind": kind or "subagent",
        "status": status or "running",
        "engine": engine,
        "agent_type": agent_type,
        "detail": clean_detail,
        "timestamp": timestamp,
    }
    if unknown_cmd:
        entry["_unknown_cmd"] = True
    state.live_subtasks.append(entry)
    # Keep bounded history while preserving indices and all registered aliases
    if len(state.live_subtasks) > 60:
        drop = len(state.live_subtasks) - 50
        state.live_subtasks = state.live_subtasks[drop:]
        shifted: dict[str, int] = {}
        for alias_k, old_idx in state.subtask_index_by_id.items():
            new_idx = old_idx - drop
            if 0 <= new_idx < len(state.live_subtasks):
                shifted[alias_k] = new_idx
        for i, item in enumerate(state.live_subtasks):
            shifted[item["id"]] = i
        state.subtask_index_by_id = shifted
        state.subtask_id_by_call_id = {
            cid: target
            for cid, target in state.subtask_id_by_call_id.items()
            if target in state.subtask_index_by_id
        }
    else:
        state.subtask_index_by_id[sid] = len(state.live_subtasks) - 1
    if call_id:
        state.subtask_id_by_call_id[call_id] = sid


def _remove_subtask(state: "_StreamState", key: str) -> bool:
    k = str(key or "").strip()
    if not k:
        return False
    canonical = state.subtask_id_by_call_id.get(k, k)
    idx = state.subtask_index_by_id.get(canonical)
    if idx is None or not (0 <= idx < len(state.live_subtasks)):
        return False
    removed_id = state.live_subtasks[idx]["id"]
    state.live_subtasks.pop(idx)
    rebuilt: dict[str, int] = {}
    for alias_k, old_idx in state.subtask_index_by_id.items():
        if old_idx == idx:
            continue
        rebuilt[alias_k] = old_idx - 1 if old_idx > idx else old_idx
    for i, item in enumerate(state.live_subtasks):
        rebuilt[item["id"]] = i
    state.subtask_index_by_id = rebuilt
    state.subtask_id_by_call_id = {
        cid: target
        for cid, target in state.subtask_id_by_call_id.items()
        if target != removed_id and target in state.subtask_index_by_id
    }
    return True


def _get_subtask_entry(state: "_StreamState", key: str) -> Optional[dict[str, Any]]:
    k = str(key or "").strip()
    if not k:
        return None
    canonical = state.subtask_id_by_call_id.get(k, k)
    idx = state.subtask_index_by_id.get(canonical)
    if idx is None or not (0 <= idx < len(state.live_subtasks)):
        return None
    return state.live_subtasks[idx]


def _alias_subtask_id(state: "_StreamState", old_key: str, new_id: str) -> bool:
    nk = str(new_id or "").strip()
    ok = str(old_key or "").strip()
    if not nk or not ok:
        return False
    canonical = state.subtask_id_by_call_id.get(ok, ok)
    idx = state.subtask_index_by_id.get(canonical)
    if idx is None or not (0 <= idx < len(state.live_subtasks)):
        return False
    state.subtask_index_by_id[nk] = idx
    return True


def _update_subtask_status(
    state: "_StreamState",
    key: str,
    status: str,
    *,
    detail: str = "",
    timestamp: str = "",
) -> bool:
    k = str(key or "").strip()
    if not k:
        return False
    canonical = state.subtask_id_by_call_id.get(k, k)
    idx = state.subtask_index_by_id.get(canonical)
    if idx is None or not (0 <= idx < len(state.live_subtasks)):
        return False
    cur = state.live_subtasks[idx]
    cur["status"] = status
    clean_detail = " ".join(str(detail or "").split())[:180]
    if clean_detail:
        cur["detail"] = clean_detail
    if timestamp:
        cur["timestamp"] = timestamp
    return True


def _truncate_preview(val: Any, limit: int = 300) -> str:
    if val is None:
        return ""
    if isinstance(val, (dict, list)):
        text = json.dumps(val, ensure_ascii=False)
    else:
        text = str(val)
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + "…"


def _parse_report_fields(text: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    key: Optional[str] = None
    for line in text.splitlines():
        m = _REPORT_FIELD_RE.match(line)
        if m:
            key = m.group(1)
            fields[key] = m.group(2)
        elif key is not None:
            fields[key] += "\n" + line
    return {k: v.strip() for k, v in fields.items()}


def _reindex_turn_blocks(turn: dict[str, Any]) -> None:
    for i, blk in enumerate(turn["blocks"]):
        blk["block_index"] = i


def _append_tool_call_to_turn(
    turn: dict[str, Any],
    call: dict[str, Any],
    section_heading: str,
) -> None:
    """Append `call` into the trailing `tool_group` block if consecutive, else create one."""
    blocks = turn["blocks"]
    if blocks and blocks[-1]["type"] == "tool_group":
        blocks[-1]["tool_calls"].append(call)
        blocks[-1]["raw_markdown"] = _make_tool_group_summary(blocks[-1]["tool_calls"])
    else:
        blocks.append({
            "block_index": len(blocks),
            "type": "tool_group",
            "section_heading": section_heading,
            "raw_markdown": _make_tool_group_summary([call]),
            "tool_calls": [call],
        })


def _attach_tool_result_to_turn(
    turn: dict[str, Any],
    *,
    call_id: Optional[str],
    output: Any,
    status: str = "DONE",
    is_error: bool = False,
) -> bool:
    """Match a tool result to a pending tool call in `turn` (by call_id or first pending)."""
    preview = _truncate_preview(output)
    # Pass 1: exact call_id match
    if call_id:
        for blk in reversed(turn["blocks"]):
            if blk["type"] != "tool_group":
                continue
            for tc in reversed(blk["tool_calls"]):
                if tc.get("id") and tc["id"] == call_id:
                    tc["_resolved"] = True
                    tc["status"] = "ERROR" if is_error else status
                    tc["is_error"] = bool(is_error)
                    if preview:
                        tc["result_preview"] = preview
                    return True
    # Pass 2: first uncompleted tool call in the most recent tool_group
    for blk in reversed(turn["blocks"]):
        if blk["type"] != "tool_group":
            continue
        for tc in blk["tool_calls"]:
            if not tc.get("_resolved"):
                tc["_resolved"] = True
                tc["status"] = "ERROR" if is_error else status
                tc["is_error"] = bool(is_error)
                if preview:
                    tc["result_preview"] = preview
                return True
    return False


def _clean_turn(turn: Mapping[str, Any]) -> dict[str, Any]:
    """Return a clean deep-ish copy of one turn with internal helper keys stripped."""
    new_blocks: list[dict[str, Any]] = []
    for idx, blk in enumerate(turn.get("blocks") or []):
        tcs = []
        for tc in blk.get("tool_calls") or []:
            tcs.append({k: v for k, v in tc.items() if not k.startswith("_")})
        new_blk = {
            "block_index": idx,
            "type": blk["type"],
            "section_heading": blk.get("section_heading", ""),
            "raw_markdown": blk.get("raw_markdown", ""),
            "tool_calls": tcs,
        }
        for extra_key in ("direction", "report_type", "report_fields"):
            if extra_key in blk:
                new_blk[extra_key] = blk[extra_key]
        new_blocks.append(new_blk)
    return {
        "turn_id": turn["turn_id"],
        "role": turn["role"],
        "timestamp": turn.get("timestamp", ""),
        "blocks": new_blocks,
    }


def _strip_internal_tool_keys(turns: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Return a clean deep-ish copy of turns with internal helper keys stripped."""
    return [_clean_turn(turn) for turn in turns]


def _turn_fingerprint(turn: Mapping[str, Any]) -> str:
    """Deterministic SHA-256 content fingerprint covering every block's markdown,
    report fields, and every tool call's id/status/is_error/result_preview."""
    cleaned = _clean_turn(turn)
    encoded = json.dumps(cleaned, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def format_agy_model_display(raw_model: str, display_hint: str = "") -> str:
    """Convert internal agy model slugs (e.g. `gemini-4-carbon-high`) into
    human-readable display names (`Gemini Carbon (High)`)."""
    raw = str(raw_model or "").strip()
    hint = str(display_hint or "").strip()
    if raw:
        low = raw.lower()
        if low == "gemini-pro-orchestrator-neon":
            return "Orchestrator (Neon)"
        if low == "gemini-pro-orchestrator":
            return "Orchestrator (Carbon)"
        m = _AGY_SLUG_MODEL_RE.match(raw)
        if m:
            family = m.group(1).capitalize()
            tier_low = m.group(2).lower()
            tier = "XHigh" if tier_low == "xhigh" else tier_low.capitalize()
            return f"Gemini {family} ({tier})"
        mc = _AGY_CLAUDE_SLUG_RE.match(raw)
        if mc:
            family = mc.group(1).capitalize()
            tier_low = mc.group(4).lower()
            tier = "XHigh" if tier_low == "xhigh" else tier_low.capitalize()
            return f"Claude {family} {mc.group(2)}.{mc.group(3)} ({tier})"
    if hint:
        return hint
    return raw


def _purify_agy_user_input(
    raw_content: str,
    media: Any = None,
) -> tuple[str, list[str], str, bool]:
    """Purify an agy `USER_INPUT` payload:
    - Extracts ALL `<USER_REQUEST>...</USER_REQUEST>` segments (or strips `<SYSTEM_MESSAGE>`,
      `<USER_SETTINGS_CHANGE>`, and `<ADDITIONAL_METADATA>` when tags are absent).
    - Preserves uploaded image paths from `<ADDITIONAL_METADATA>` / `media` cleanly.
    - Extracts any human-readable `Model Selection` change from `<USER_SETTINGS_CHANGE>`.
    - Detects internal `[agentsec] 秘书会话启动 / 重启 / 恢复初始化` bootstrap prompts.
    """
    raw = str(raw_content or "")
    model_display = ""
    for usc in _AGY_USER_SETTINGS_CHANGE_RE.findall(raw):
        mm = _AGY_MODEL_SELECTION_RE.search(usc)
        if mm:
            model_display = mm.group(1).strip()

    img_paths: list[str] = []
    for am in _AGY_ADDITIONAL_METADATA_RE.findall(raw):
        im = _AGY_UPLOADED_IMAGES_SECTION_RE.search(am)
        if im:
            for ln in im.group(1).splitlines():
                s = ln.strip()
                if s.startswith("- "):
                    p = s[2:].strip()
                    if p and p not in img_paths:
                        img_paths.append(p)
    if isinstance(media, list):
        for item in media:
            if isinstance(item, Mapping):
                uri = str(item.get("uri") or item.get("path") or "").strip()
                if uri and uri not in img_paths:
                    img_paths.append(uri)

    ur_matches = _AGY_USER_REQUEST_RE.findall(raw)
    if ur_matches:
        parts = [seg.strip() for seg in ur_matches if seg.strip()]
        clean_text = "\n\n".join(parts)
    else:
        stripped = _AGY_SYSTEM_PREAMBLE_BLOCK_RE.sub("", raw)
        stripped = _AGY_USER_SETTINGS_CHANGE_RE.sub("", stripped)
        stripped = _AGY_ADDITIONAL_METADATA_RE.sub("", stripped)
        clean_text = stripped.strip()

    is_bootstrap = clean_text.startswith("[agentsec] 秘书会话启动 / 重启 / 恢复初始化（不是用户说的话）")
    if img_paths and not is_bootstrap:
        att_md = "\n".join(f"- `{p}`" for p in img_paths)
        clean_text = f"{clean_text}\n\n附图：\n{att_md}" if clean_text else f"附图：\n{att_md}"

    return clean_text, img_paths, model_display, is_bootstrap


def _extract_agy_system_inner(raw_content: str) -> str:
    s = str(raw_content or "").strip()
    s = re.sub(
        r"^The following is a <SYSTEM_MESSAGE> not actually sent by the user[^\n]*\n*",
        "",
        s,
    ).strip()
    m = re.search(r"<SYSTEM_MESSAGE>(.*)</SYSTEM_MESSAGE>", s, re.S)
    return (m.group(1) if m else s).strip()


def _classify_agy_system_message(raw_content: str) -> tuple[str, str]:
    """Classify an agy `SYSTEM_MESSAGE` into `("hook"|"forwarded"|"bg_event", compact_label)`.

    Never returns raw multi-thousand-character hook manuals or task wrapper logs.
    """
    inner = _extract_agy_system_inner(raw_content)
    if not inner:
        return "hook", ""

    # Strip trailing `Log: file:///...` lines from background task notifications
    cleaned_inner = re.sub(r"\n+Log:\s*file://\S+\s*$", "", inner.replace("\r\n", "\n")).strip()

    # 0. Direct user message delivered via AgentSec Desktop event queue
    dm = _AGY_DESKTOP_USER_MSG_RE.search(cleaned_inner)
    if dm:
        body = dm.group(1).strip()
        if body:
            return "desktop_user", body

    # 1. Forwarded message from secretary / delegating worker (`agentsec send`)
    fm = _AGY_FORWARDED_MSG_RE.search(cleaned_inner)
    if fm:
        body = fm.group(1).strip()
        if body:
            return "forwarded", f"[秘书转达] {body}"

    # 2. Worker report notification (`agentsec report` delivered via watch or PreInvocation rescue)
    wm = _AGY_WORKER_REPORT_RE.search(cleaned_inner)
    if wm:
        wname = wm.group(1).strip()
        tm = re.search(r"(?m)^TYPE:\s*([A-Z_]+)\b", cleaned_inner)
        rtype = tm.group(1).upper() if tm else ""
        suffix = f"（{wname} · {rtype}）" if rtype else f"（{wname}）"
        return "bg_event", f"[后台事件] 收到 worker 汇报{suffix}"

    # 3. Scheduled reminder fired
    if "[agentsec 提醒]" in cleaned_inner or "定时提醒" in cleaned_inner:
        return "bg_event", "[后台事件] 定时提醒触发"

    # 4. SessionStart / PreInvocation / PostInvocation hook injections
    if re.match(r"^The following system message was injected by a \w+ hook:", cleaned_inner):
        return "hook", ""

    # 5. Generic background task completion / cancellation callback
    if "Task id " in cleaned_inner and (
        "finished with result:" in cleaned_inner
        or "was canceled with result:" in cleaned_inner
        or "was cancelled with result:" in cleaned_inner
    ):
        return "bg_event", "[后台事件] 后台任务完成"

    return "bg_event", "[后台事件] 系统后台唤醒"


def _agy_tool_calls_have_silent(tool_calls: Any) -> bool:
    if not isinstance(tool_calls, list):
        return False
    for tc in tool_calls:
        if not isinstance(tc, Mapping):
            continue
        tname = str(tc.get("name") or "").lower()
        if tname not in ("run_command", "bash", "shell", "exec_command"):
            continue
        args = tc.get("args")
        if isinstance(args, Mapping):
            cmd = str(
                _unwrap_agy_arg(args.get("CommandLine"))
                or _unwrap_agy_arg(args.get("command"))
                or ""
            )
            if _AGY_SILENT_CMD_RE.search(cmd):
                return True
    return False


# ---------- Agy Full Transcript Line Hydration ----------


class _AgyFullTranscriptIndex:
    """Lazy byte-offset index for `transcript_full.jsonl` supporting O(1) lookup
    by `step_index` or 0-based `line_no` without loading the entire file into memory."""

    def __init__(self, full_path: Path):
        self.path = full_path
        self._ino: Optional[int] = None
        self._size: int = 0
        self._scanned_offset: int = 0
        self._line_count: int = 0
        self._by_line: dict[int, tuple[int, int]] = {}
        self._by_step: dict[int, tuple[int, int]] = {}

    def _sync_stat(self) -> bool:
        try:
            st = self.path.stat()
        except OSError:
            return False
        if self._ino is not None and (st.st_ino != self._ino or st.st_size < self._scanned_offset):
            self._scanned_offset = 0
            self._line_count = 0
            self._by_line.clear()
            self._by_step.clear()
        self._ino = st.st_ino
        self._size = st.st_size
        return True

    def _scan_until(self, target_step: Optional[int], target_line: Optional[int]) -> None:
        if not self._sync_stat():
            return
        if self._scanned_offset >= self._size:
            return
        with open(self.path, "rb") as fh:
            fh.seek(self._scanned_offset)
            while True:
                pos = fh.tell()
                raw = fh.readline()
                if not raw:
                    break
                if not raw.endswith(b"\n"):
                    # Incomplete line still being written; stop before it.
                    break
                length = len(raw)
                line_no = self._line_count
                self._by_line[line_no] = (pos, length)
                self._line_count += 1
                self._scanned_offset = pos + length
                # Cheaply extract step_index without full JSON decode when possible
                step_m = re.search(rb'"step_index"\s*:\s*(\d+)', raw[:256]) or re.search(rb'"step_index"\s*:\s*(\d+)', raw)
                step_idx: Optional[int] = None
                if step_m:
                    step_idx = int(step_m.group(1))
                    self._by_step[step_idx] = (pos, length)
                if target_step is not None and step_idx == target_step:
                    break
                if target_step is None and target_line is not None and line_no >= target_line:
                    break

    def fetch(self, *, step_index: Optional[int] = None, line_no: Optional[int] = None) -> Optional[dict[str, Any]]:
        if not self.path.is_file():
            return None
        loc: Optional[tuple[int, int]] = None
        if step_index is not None:
            loc = self._by_step.get(step_index)
            if loc is None:
                self._scan_until(target_step=step_index, target_line=line_no)
                loc = self._by_step.get(step_index)
        if loc is None and line_no is not None:
            loc = self._by_line.get(line_no)
            if loc is None:
                self._scan_until(target_step=None, target_line=line_no)
                loc = self._by_line.get(line_no)
        if loc is None:
            return None
        offset, length = loc
        try:
            with open(self.path, "rb") as fh:
                fh.seek(offset)
                raw = fh.read(length)
            parsed = json.loads(raw.decode("utf-8", errors="replace"))
            return parsed if isinstance(parsed, dict) else None
        except (OSError, ValueError):
            return None


# ---------- Per-Source Stream State ----------


@dataclass
class _StreamState:
    source: str
    path: Path
    ino: Optional[int] = None
    offset: int = 0
    line_no: int = 0
    turns: list[dict[str, Any]] = field(default_factory=list)
    heading_by_turn: dict[str, str] = field(default_factory=dict)
    # Engine-specific incremental state
    live_steps: list[dict[str, Any]] = field(default_factory=list)
    live_subtasks: list[dict[str, Any]] = field(default_factory=list)
    subtask_index_by_id: dict[str, int] = field(default_factory=dict)
    subtask_id_by_call_id: dict[str, str] = field(default_factory=dict)
    ignored_subtask_ids: set[str] = field(default_factory=set)
    agy_pending_cmds: dict[str, tuple[str, str]] = field(default_factory=dict)
    agy_pending_tool_calls: list[dict[str, Any]] = field(default_factory=list)
    claude_pending_cmds: dict[str, tuple[str, str]] = field(default_factory=dict)
    codex_pending_cmds: dict[str, tuple[str, str]] = field(default_factory=dict)
    live_thinking: str = ""
    live_model: str = ""
    live_model_display: str = ""
    live_actions: list[dict[str, Any]] = field(default_factory=list)
    # Claude message grouping & TaskCreate/TaskUpdate step state
    last_claude_msg_id: Optional[str] = None
    claude_tasks: dict[str, dict[str, str]] = field(default_factory=dict)
    claude_task_order: list[str] = field(default_factory=list)
    claude_next_task_id: int = 1
    claude_has_todowrite: bool = False
    # Codex duplicate suppression between response_item and event_msg
    last_codex_text: tuple[str, str] = ("", "")
    # Report log active entry state
    report_open: Optional[dict[str, Any]] = None
    report_body_lines: list[str] = field(default_factory=list)
    # Agy full transcript index & round purification state
    agy_full_index: Optional[_AgyFullTranscriptIndex] = None
    agy_round_kind: str = ""
    agy_user_round_done: bool = False
    agy_bg_round_done: bool = False
    agy_bg_promoted: bool = False
    agy_bg_trigger_label: str = ""
    agy_bg_trigger_ts: str = ""
    agy_bg_step_key: Any = 0
    agy_bg_pending_turn: Optional[dict[str, Any]] = None
    agy_bg_pending_heading: str = ""
    # Live token / context / cache metrics
    metrics_input: int = 0
    metrics_cache_creation: int = 0
    metrics_cache_read: int = 0
    metrics_output: int = 0
    metrics_last_ctx: int = 0
    metrics_reported_window: Optional[int] = None
    metrics_claude_last_id: Optional[str] = None
    metrics_claude_last_parts: tuple[int, int, int, int] = (0, 0, 0, 0)
    metrics_codex_has_tot: bool = False


def _build_stream_live_metrics(state: _StreamState) -> dict[str, Any]:
    inp = state.metrics_input
    cc = state.metrics_cache_creation
    cr = state.metrics_cache_read
    out = state.metrics_output
    total = inp + cc + cr + out
    ctx_tokens = state.metrics_last_ctx if state.metrics_last_ctx > 0 else None
    ctx_window = (
        resolve_context_window(
            state.live_model or state.live_model_display,
            state.source,
            reported_window=state.metrics_reported_window,
            observed_context_tokens=state.metrics_last_ctx,
        )
        if ctx_tokens is not None
        else None
    )
    return {
        "context_pct": calc_context_pct(ctx_tokens, ctx_window),
        "context_tokens": ctx_tokens,
        "context_window": ctx_window,
        "cache_hit_rate": calc_cache_hit_pct(inp, cc, cr),
        "tokens_total": total if total > 0 else None,
        "token_breakdown": (
            {
                "input_tokens": inp,
                "cache_creation_tokens": cc,
                "cache_read_tokens": cr,
                "output_tokens": out,
            }
            if total > 0
            else None
        ),
    }


# ---------- TranscriptStreamer ----------


class TranscriptStreamer:
    """Incremental byte-offset transcript streamer normalizing `agy`, `claude`, `codex`,
    and `agentsec` report logs into unified `TurnCard` sequences."""

    def __init__(
        self,
        *,
        state_dir: Optional[Path] = None,
        agy_dir: Optional[Path] = None,
        claude_dir: Optional[Path] = None,
        codex_dir: Optional[Path] = None,
    ):
        self.state_dir = Path(state_dir) if state_dir else Path(os.environ.get("AGENTSEC_HOME") or Path.home() / ".agentsec")
        self.agy_dir = Path(agy_dir) if agy_dir else Path(os.environ.get("AGY_DATA_DIR") or Path.home() / ".gemini" / "antigravity-cli")
        self.claude_dir = Path(claude_dir) if claude_dir else Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
        self.codex_dir = Path(codex_dir) if codex_dir else Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        self._lock = threading.RLock()
        self._states: dict[tuple[str, str], _StreamState] = {}

    # ----- Path Discovery Helpers -----

    def _source_root(self, src: str) -> Path:
        if src == "agy":
            return self.agy_dir
        if src == "claude":
            return self.claude_dir
        if src == "codex":
            return self.codex_dir
        if src == "agentsec":
            return self.state_dir
        raise ValueError(f"unsupported transcript source: {src!r}")

    def resolve_source_path(
        self,
        source: str,
        identifier: str,
        *,
        allowed_roots: Optional[Sequence[str | Path]] = None,
    ) -> Optional[Path]:
        """Resolve a transcript/log file path from `(source, identifier)`.

        `identifier` may be a safe session/conversation ID, worker name, or an explicit
        path strictly contained within `allowed_roots` (defaults to the configured root
        directory for `source`). Glob wildcards (`*`, `?`, `[`, `]`) and `..` are always
        rejected to prevent unintended or cross-boundary matches.
        """
        src = str(source or "").strip().lower()
        if src in ("report", "reports"):
            src = "agentsec"
        if src not in ("agy", "claude", "codex", "agentsec"):
            raise ValueError(f"unsupported transcript source: {source!r}")

        ident = str(identifier or "").strip()
        if (
            not ident
            or any(ch in ident for ch in ("\x00", "\n", "\r"))
            or any(ch in _GLOB_WILDCARD_CHARS for ch in ident)
            or ".." in ident
        ):
            return None

        roots: list[str | Path] = list(allowed_roots) if allowed_roots is not None else [self._source_root(src)]

        # Explicit path lookup: only allowed if verified inside allowed_roots & non-secret
        if "/" in ident or "\\" in ident:
            try:
                return validate_safe_file_path(ident, roots)
            except (PathAccessError, OSError):
                return None

        # Session ID / worker name lookup: enforce strict safe ID grammar
        if ident in (".", "..") or not _SAFE_SESSION_ID_RE.fullmatch(ident):
            return None

        candidates: list[Path] = []
        if src == "agy":
            p = self.agy_dir / "brain" / ident / ".system_generated" / "logs" / "transcript.jsonl"
            if p.is_file():
                candidates.append(p)
        elif src == "claude":
            projects = self.claude_dir / "projects"
            if projects.is_dir():
                candidates.extend(sorted(projects.glob(f"*/{ident}.jsonl")))
        elif src == "codex":
            sessions = self.codex_dir / "sessions"
            if sessions.is_dir():
                matches = sorted(sessions.glob(f"*/*/*/rollout-*-{ident}.jsonl"))
                if not matches:
                    matches = sorted(sessions.rglob(f"*{ident}*.jsonl"))
                candidates.extend(reversed(matches))
        elif src == "agentsec":
            p = self.state_dir / "reports" / f"{ident}.log"
            if p.is_file():
                candidates.append(p)

        for cand in candidates:
            try:
                return validate_safe_file_path(cand, roots)
            except (PathAccessError, OSError):
                continue
        return None

    def reset(self, source: Optional[str] = None, path: Optional[Path] = None) -> None:
        """Clear cached incremental stream state (all, or for one source/path)."""
        with self._lock:
            if source is None and path is None:
                self._states.clear()
                return
            key_path = str(Path(path).resolve()) if path is not None else None
            for k in list(self._states):
                if (source is None or k[0] == source) and (key_path is None or k[1] == key_path):
                    self._states.pop(k, None)

    # ----- Public Streaming API -----

    def read_turns(
        self,
        source: str,
        path_or_id: str | Path,
        *,
        since_offset: Optional[int] = None,
        since_turn_id: Optional[str] = None,
        limit: Optional[int] = None,
        include_system: bool = True,
    ) -> dict[str, Any]:
        """Incrementally read & normalize turns from `source` (`agy|claude|codex|agentsec`).

        Aligns with `GET /api/sessions/<name>/turns`.
        - `since_offset is None`: uses cached incremental byte offset and returns all turns
          (optionally filtered by `since_turn_id` / `limit`).
        - `since_offset == 0`: forces a clean re-parse from byte 0 and returns all turns.
        - `since_offset > 0`: returns only turns created or modified after `since_offset`
          (if `since_offset` exceeds current file size due to rotation/truncation, resets
          and returns all turns from byte 0 so callers resync cleanly).
        - Returns `{"source", "path", "offset", "total_turns", "turns", "has_more",
          "live_steps", "live_thinking", "live_model", "live_actions"}`.
        """
        src = str(source or "").strip().lower()
        if src in ("report", "reports"):
            src = "agentsec"
        if src not in ("agy", "claude", "codex", "agentsec"):
            raise ValueError(f"unsupported transcript source: {source!r}")
        if since_offset is not None and (isinstance(since_offset, bool) or not isinstance(since_offset, int) or since_offset < 0):
            raise ValueError(f"invalid since_offset: {since_offset!r}")

        resolved = Path(path_or_id) if isinstance(path_or_id, Path) else self.resolve_source_path(src, path_or_id)
        if resolved is None or not resolved.is_file():
            return {
                "source": src,
                "path": str(resolved) if resolved else "",
                "offset": 0,
                "total_turns": 0,
                "turns": [],
                "has_more": False,
                "live_steps": [],
                "live_subtasks": [],
                "live_thinking": "",
                "live_model": "",
                "live_actions": [],
            }

        real_path = resolved.resolve()
        key = (src, str(real_path))

        with self._lock:
            state = self._states.get(key)
            try:
                st = real_path.stat()
            except OSError:
                return {
                    "source": src,
                    "path": str(real_path),
                    "offset": 0,
                    "total_turns": 0,
                    "turns": [],
                    "has_more": False,
                    "live_steps": [],
                    "live_subtasks": [],
                    "live_thinking": "",
                    "live_model": "",
                    "live_actions": [],
                }

            def _new_state() -> _StreamState:
                fresh = _StreamState(source=src, path=real_path, ino=st.st_ino)
                if src == "agy":
                    full_p = real_path.with_name("transcript_full.jsonl")
                    fresh.agy_full_index = _AgyFullTranscriptIndex(full_p)
                return fresh

            need_reset = (
                state is None
                or state.ino != st.st_ino
                or st.st_size < state.offset
                or since_offset == 0
            )
            before_fps: Optional[dict[str, str]] = None

            if since_offset is not None and since_offset > 0:
                if since_offset > st.st_size:
                    # File was rotated/truncated past caller's cursor; resync from 0.
                    state = _new_state()
                    self._states[key] = state
                    if st.st_size > 0:
                        self._advance_state(state, st.st_size)
                elif not need_reset and state is not None and state.offset == since_offset:
                    before_fps = {t["turn_id"]: _turn_fingerprint(t) for t in state.turns}
                    if st.st_size > state.offset:
                        self._advance_state(state, st.st_size)
                else:
                    # Cold streamer or caller passed an earlier offset: rebuild to since_offset,
                    # snapshot fingerprints, then advance to EOF so exact deltas are returned.
                    state = _new_state()
                    self._states[key] = state
                    self._advance_state(state, since_offset)
                    before_fps = {t["turn_id"]: _turn_fingerprint(t) for t in state.turns}
                    if st.st_size > state.offset:
                        self._advance_state(state, st.st_size)
            else:
                if need_reset:
                    state = _new_state()
                    self._states[key] = state
                assert state is not None
                if st.st_size > state.offset:
                    self._advance_state(state, st.st_size)

            assert state is not None
            all_turns = _strip_internal_tool_keys(state.turns)
            if not include_system:
                all_turns = [t for t in all_turns if t["role"] != "system"]

            selected = all_turns
            if before_fps is not None:
                selected = [t for t in selected if before_fps.get(t["turn_id"]) != _turn_fingerprint(t)]
            is_incremental = bool(before_fps is not None)
            if since_turn_id:
                found_idx = next((i for i, t in enumerate(selected) if t["turn_id"] == since_turn_id), None)
                if found_idx is not None:
                    selected = selected[found_idx + 1:]
                    is_incremental = True

            has_more = False
            if limit is not None and limit > 0 and len(selected) > limit:
                if is_incremental:
                    selected = selected[:limit]
                else:
                    selected = selected[-limit:]
                has_more = True

            return {
                "source": src,
                "path": str(real_path),
                "offset": state.offset,
                "total_turns": len(all_turns),
                "turns": selected,
                "has_more": has_more,
                "live_steps": list(state.live_steps),
                "live_subtasks": _clean_subtasks(state.live_subtasks),
                "live_thinking": state.live_thinking,
                "live_model": state.live_model,
                "live_model_display": state.live_model_display or format_agy_model_display(state.live_model),
                "live_actions": list(state.live_actions[-10:]),
                "live_metrics": _build_stream_live_metrics(state),
            }

    def read_delta_turns(
        self,
        source: str,
        path_or_id: str | Path,
        *,
        include_system: bool = True,
    ) -> dict[str, Any]:
        """Advance stream by byte offset and return ONLY turns created or modified
        by the newly appended bytes (for WebSocket / polling incremental pushes)."""
        src = str(source or "").strip().lower()
        if src in ("report", "reports"):
            src = "agentsec"
        resolved = Path(path_or_id) if isinstance(path_or_id, Path) else self.resolve_source_path(src, path_or_id)
        if resolved is None or not resolved.is_file():
            return {
                "source": src,
                "path": "",
                "offset": 0,
                "turns": [],
                "live_steps": [],
                "live_subtasks": [],
                "live_metrics": _build_stream_live_metrics(_StreamState(source=src, path=Path(""))),
            }

        real_path = resolved.resolve()
        key = (src, str(real_path))
        with self._lock:
            state = self._states.get(key)
            before_fps: dict[str, str] = {}
            if state is not None:
                try:
                    st = real_path.stat()
                    same_stream = state.ino == st.st_ino and st.st_size >= state.offset
                except OSError:
                    same_stream = False
                if same_stream and st.st_size == state.offset:
                    total_turns = (
                        len(state.turns)
                        if include_system
                        else sum(1 for t in state.turns if t["role"] != "system")
                    )
                    return {
                        "source": src,
                        "path": str(real_path),
                        "offset": state.offset,
                        "total_turns": total_turns,
                        "turns": [],
                        "live_steps": list(state.live_steps),
                        "live_subtasks": _clean_subtasks(state.live_subtasks),
                        "live_metrics": _build_stream_live_metrics(state),
                    }
                if same_stream:
                    before_fps = {t["turn_id"]: _turn_fingerprint(t) for t in state.turns}

            res = self.read_turns(src, real_path, include_system=include_system)
            delta = [t for t in res["turns"] if before_fps.get(t["turn_id"]) != _turn_fingerprint(t)]
            return {
                "source": src,
                "path": res["path"],
                "offset": res["offset"],
                "total_turns": res["total_turns"],
                "turns": delta,
                "live_steps": res["live_steps"],
                "live_subtasks": res["live_subtasks"],
                "live_metrics": res["live_metrics"],
            }

    # ----- Incremental Reader Core -----

    def _advance_state(self, state: _StreamState, file_size: int) -> None:
        with open(state.path, "rb") as fh:
            fh.seek(state.offset)
            raw = fh.read(file_size - state.offset)
        if not raw:
            return
        last_nl = raw.rfind(b"\n")
        if last_nl == -1:
            # Wait for trailing newline so partial JSON/log lines are never torn.
            return
        complete = raw[: last_nl + 1]
        state.offset += len(complete)

        if state.source == "agentsec":
            self._consume_report_lines(state, complete.decode("utf-8", errors="replace").splitlines())
            return

        for raw_line in complete.splitlines():
            cur_line_no = state.line_no
            state.line_no += 1
            line = raw_line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line.decode("utf-8", errors="replace"))
            except ValueError:
                continue
            if not isinstance(entry, dict):
                continue
            if state.source == "agy":
                self._consume_agy_entry(state, entry, cur_line_no)
            elif state.source == "claude":
                self._consume_claude_entry(state, entry, cur_line_no)
            elif state.source == "codex":
                self._consume_codex_entry(state, entry, cur_line_no)

    # ----- Source 1: agy -----

    def _hydrate_agy_entry(self, state: _StreamState, entry: dict[str, Any], line_no: int) -> dict[str, Any]:
        trunc = entry.get("truncated_fields")
        if not trunc or not isinstance(trunc, list) or state.agy_full_index is None:
            return entry
        step_idx = entry.get("step_index")
        full = state.agy_full_index.fetch(
            step_index=step_idx if isinstance(step_idx, int) else None,
            line_no=line_no,
        )
        if not full:
            return entry
        merged = dict(entry)
        for field_name in trunc:
            if isinstance(field_name, str) and field_name in full:
                merged[field_name] = full[field_name]
        merged.pop("truncated_fields", None)
        return merged

    def _consume_agy_entry(self, state: _StreamState, entry: dict[str, Any], line_no: int) -> None:
        entry = self._hydrate_agy_entry(state, entry, line_no)
        etype = str(entry.get("type") or "").upper()
        ts = str(entry.get("created_at") or entry.get("timestamp") or "")
        step_idx = entry.get("step_index")
        step_key = step_idx if isinstance(step_idx, int) else line_no

        if etype == "USER_INPUT":
            raw_content = str(entry.get("content") or "")
            text, _, model_disp, is_bootstrap = _purify_agy_user_input(
                raw_content,
                media=entry.get("media"),
            )
            if model_disp:
                state.live_model_display = model_disp

            # Reset any unpromoted background wakeup turn and stale pending tool calls
            state.agy_bg_pending_turn = None
            state.agy_bg_promoted = False
            state.agy_round_kind = "user"
            state.agy_user_round_done = False
            state.agy_pending_tool_calls = []

            if not text:
                return
            turn_id = f"agy-step-{step_key}"
            if is_bootstrap:
                state.turns.append({
                    "turn_id": turn_id,
                    "role": "system",
                    "timestamp": ts,
                    "blocks": [{
                        "block_index": 0,
                        "type": "markdown",
                        "section_heading": "",
                        "raw_markdown": "[后台事件] 秘书会话启动初始化",
                        "tool_calls": [],
                    }],
                })
                state.heading_by_turn[turn_id] = ""
                return

            blocks, heading = split_markdown_blocks(text)
            state.turns.append({
                "turn_id": turn_id,
                "role": "user",
                "timestamp": ts,
                "blocks": blocks,
            })
            state.heading_by_turn[turn_id] = heading
            return

        if etype == "SYSTEM_MESSAGE":
            raw_content = str(entry.get("content") or "").strip()
            if not raw_content:
                return

            # Always track background task & subagent completion/cancellation notifications regardless of round state
            inner_sys = _extract_agy_system_inner(raw_content)
            fin_tid = ""
            tm_fin = _AGY_TASK_FINISHED_RE.search(inner_sys)
            if tm_fin:
                fin_tid = tm_fin.group(1).strip()
                fin_action = tm_fin.group(2).strip().lower()
                is_canceled = fin_action.startswith("was cancel")
                if fin_tid and fin_tid not in state.ignored_subtask_ids:
                    cur_entry = _get_subtask_entry(state, fin_tid)
                    if (
                        cur_entry is not None
                        and cur_entry.get("_unknown_cmd")
                        and (is_canceled or _AGY_WATCH_OUTPUT_RE.search(inner_sys))
                    ):
                        _remove_subtask(state, fin_tid)
                        state.ignored_subtask_ids.add(fin_tid)
                    elif is_canceled:
                        _update_subtask_status(state, fin_tid, "done", timestamp=ts)
                    else:
                        exited_zero = bool(re.search(r"Command exited with code 0\b", inner_sys))
                        exited_nonzero = bool(re.search(r"Command exited with code [1-9]\d*\b", inner_sys))
                        is_err = exited_nonzero or (
                            not exited_zero
                            and bool(re.search(r"(?:^|\n)\s*(?:Status:\s*FAILED|Error:|Task failed\b)", inner_sys, re.I))
                        )
                        _update_subtask_status(
                            state,
                            fin_tid,
                            "error" if is_err else "done",
                            timestamp=ts,
                        )
            sm_sender = _AGY_SENDER_RE.search(inner_sys)
            if sm_sender:
                sender_id = sm_sender.group(1).strip()
                if sender_id and sender_id != fin_tid and sender_id not in state.ignored_subtask_ids:
                    cur_entry = _get_subtask_entry(state, sender_id)
                    if (
                        cur_entry is not None
                        and cur_entry.get("_unknown_cmd")
                        and _AGY_WATCH_OUTPUT_RE.search(inner_sys)
                    ):
                        _remove_subtask(state, sender_id)
                        state.ignored_subtask_ids.add(sender_id)
                    else:
                        is_err = bool(re.search(r"Command exited with code [1-9]\d*\b", inner_sys))
                        _update_subtask_status(
                            state,
                            sender_id,
                            "error" if is_err else "done",
                            timestamp=ts,
                        )

            sm_kind, sm_label = _classify_agy_system_message(raw_content)
            if sm_kind == "desktop_user" and sm_label:
                state.agy_bg_pending_turn = None
                state.agy_bg_promoted = False
                state.agy_round_kind = "user"
                state.agy_user_round_done = False
                blocks, heading = split_markdown_blocks(sm_label)
                turn_id = f"agy-step-{step_key}"
                state.turns.append({
                    "turn_id": turn_id,
                    "role": "user",
                    "timestamp": ts,
                    "blocks": blocks,
                })
                state.heading_by_turn[turn_id] = heading
                return

            # Hook / subagent notifications injected during an active user turn: never dump into stream.
            if state.agy_round_kind == "user" and not state.agy_user_round_done:
                return
            if state.agy_round_kind != "background" or state.agy_bg_round_done:
                state.agy_round_kind = "background"
                state.agy_bg_round_done = False
                state.agy_bg_promoted = False
                state.agy_bg_pending_turn = None
                state.agy_bg_pending_heading = ""
                state.agy_bg_trigger_label = sm_label
                state.agy_bg_trigger_ts = ts
                state.agy_bg_step_key = step_key
            else:
                if sm_label and (
                    not state.agy_bg_trigger_label
                    or state.agy_bg_trigger_label in ("[后台事件] 系统后台唤醒", "[后台事件] 后台任务完成")
                ):
                    state.agy_bg_trigger_label = sm_label
                    if ts:
                        state.agy_bg_trigger_ts = ts

            if sm_kind == "forwarded" and sm_label:
                blocks, _ = split_markdown_blocks(sm_label)
                for blk in blocks:
                    blk["section_heading"] = ""
                turn_id = f"agy-step-{step_key}"
                state.turns.append({
                    "turn_id": turn_id,
                    "role": "system",
                    "timestamp": ts,
                    "blocks": blocks,
                })
                state.heading_by_turn[turn_id] = ""
                state.agy_bg_promoted = True
                state.agy_bg_trigger_label = ""
            return

        if etype == "PLANNER_RESPONSE":
            if entry.get("model"):
                raw_m = str(entry["model"])
                prev_m = state.live_model
                state.live_model = raw_m
                disp = format_agy_model_display(raw_m)
                if disp != raw_m or prev_m != raw_m:
                    state.live_model_display = disp
            p_in = safe_int(entry.get("input_tokens"))
            p_cc = safe_int(entry.get("cache_creation_tokens") or entry.get("cache_creation_input_tokens"))
            p_cr = safe_int(entry.get("cache_read_tokens") or entry.get("cache_read_input_tokens"))
            p_out = safe_int(entry.get("output_tokens"))
            if p_in or p_cc or p_cr or p_out:
                state.metrics_input += p_in
                state.metrics_cache_creation += p_cc
                state.metrics_cache_read += p_cr
                state.metrics_output += p_out
                if p_in or p_cc or p_cr:
                    state.metrics_last_ctx = p_in + p_cc + p_cr
            th = " ".join(str(entry.get("thinking") or "").split())
            if th:
                state.live_thinking = th[:240]

            text = str(entry.get("content") or entry.get("response") or entry.get("text") or "")
            raw_tcs = entry.get("tool_calls") or []
            has_text = bool(text.strip())
            has_silent = _agy_tool_calls_have_silent(raw_tcs)

            # Always extract live update_steps & live_actions even in silent background rounds
            # Reset positional tool-call queue for this PLANNER_RESPONSE (real agy GENERIC entries
            # omit tool_call_id and arrive 1-to-1 in positional order).
            state.agy_pending_tool_calls = []
            parsed_calls: list[dict[str, Any]] = []
            for tc_i, tc in enumerate(raw_tcs):
                if not isinstance(tc, dict):
                    continue
                tname = str(tc.get("name") or "")
                targs = tc.get("args") if isinstance(tc.get("args"), dict) else {}
                unwrapped_args = {k: _unwrap_agy_arg(v) for k, v in targs.items()}

                if tname == "update_steps":
                    raw_steps = unwrapped_args.get("steps")
                    if isinstance(raw_steps, list):
                        parsed_steps = [
                            {
                                "status": _normalize_step_status(item.get("status")),
                                "title": str(item.get("title") or "").strip(),
                            }
                            for item in raw_steps
                            if isinstance(item, dict) and item.get("title")
                        ]
                        if parsed_steps:
                            state.live_steps = parsed_steps

                tc_id = str(tc.get("id") or f"agy-tc-{step_key}-{tc_i}")
                detail = _summarize_tool_detail(tname, unwrapped_args)
                status = str(entry.get("status") or "DONE").upper()
                pending_cmd_summary = ""
                pending_cmd_line = ""

                if tname == "invoke_subagent":
                    role = str(unwrapped_args.get("Role") or "").strip()
                    agent_type = str(unwrapped_args.get("TypeName") or "").strip()
                    prompt_prev = " ".join(str(unwrapped_args.get("Prompt") or "").split())[:140]
                    _upsert_subtask(
                        state,
                        subtask_id=tc_id,
                        call_id=tc_id,
                        title=role or agent_type or "Subagent",
                        kind="subagent",
                        status="running",
                        engine="agy",
                        agent_type=agent_type,
                        detail=prompt_prev,
                        timestamp=ts,
                    )
                elif tname == "swarm":
                    sw_action = str(unwrapped_args.get("action") or "").strip().lower()
                    sw_name = str(unwrapped_args.get("name") or "").strip()
                    sw_brief = " ".join(str(unwrapped_args.get("brief") or "").split())[:140]
                    if sw_action == "add" and sw_name:
                        sw_tasks = unwrapped_args.get("tasks")
                        sw_n = unwrapped_args.get("n")
                        if isinstance(sw_tasks, list) and sw_tasks:
                            for idx_sw, task_slice in enumerate(sw_tasks, start=1):
                                w_label = f"{sw_name}-{idx_sw}"
                                _upsert_subtask(
                                    state,
                                    subtask_id=f"swarm:{w_label}",
                                    call_id=tc_id if idx_sw == 1 else "",
                                    title=w_label,
                                    kind="swarm",
                                    status="running",
                                    engine="agy",
                                    agent_type="swarm",
                                    detail=f"{task_slice} — {sw_brief}"[:140] if sw_brief else str(task_slice)[:140],
                                    timestamp=ts,
                                )
                        elif isinstance(sw_n, int) and sw_n > 1:
                            for idx_sw in range(1, min(sw_n, 20) + 1):
                                w_label = f"{sw_name}-{idx_sw}"
                                _upsert_subtask(
                                    state,
                                    subtask_id=f"swarm:{w_label}",
                                    call_id=tc_id if idx_sw == 1 else "",
                                    title=w_label,
                                    kind="swarm",
                                    status="running",
                                    engine="agy",
                                    agent_type="swarm",
                                    detail=sw_brief,
                                    timestamp=ts,
                                )
                        else:
                            _upsert_subtask(
                                state,
                                subtask_id=f"swarm:{sw_name}",
                                call_id=tc_id,
                                title=sw_name,
                                kind="swarm",
                                status="running",
                                engine="agy",
                                agent_type="swarm",
                                detail=sw_brief,
                                timestamp=ts,
                            )
                    elif sw_action == "kill" and sw_name:
                        _update_subtask_status(state, f"swarm:{sw_name}", "done", timestamp=ts)
                elif tname == "manage_subagents":
                    ms_act = str(unwrapped_args.get("Action") or "").strip().lower()
                    if ms_act == "kill":
                        cids = unwrapped_args.get("ConversationIds")
                        if isinstance(cids, list):
                            for cid in cids:
                                _update_subtask_status(state, str(cid), "done", timestamp=ts)
                    elif ms_act == "kill_all":
                        for item in state.live_subtasks:
                            if item.get("kind") == "subagent" and item.get("status") == "running":
                                item["status"] = "done"
                elif tname == "manage_task":
                    mt_act = str(unwrapped_args.get("Action") or "").strip().lower()
                    mt_id = str(unwrapped_args.get("TaskId") or "").strip()
                    if mt_act == "kill" and mt_id:
                        _update_subtask_status(state, mt_id, "done", timestamp=ts)
                elif tname == "run_command":
                    pending_cmd_line = str(unwrapped_args.get("CommandLine") or "").strip()
                    pending_cmd_summary = str(unwrapped_args.get("toolSummary") or "").strip()
                    state.agy_pending_cmds[tc_id] = (pending_cmd_summary, pending_cmd_line)
                    if len(state.agy_pending_cmds) > 100:
                        oldest = next(iter(state.agy_pending_cmds))
                        state.agy_pending_cmds.pop(oldest, None)
                elif tname == "schedule":
                    sched_prompt = " ".join(str(unwrapped_args.get("Prompt") or "").split())
                    sched_dur = unwrapped_args.get("DurationSeconds")
                    sched_cron = unwrapped_args.get("CronExpression")
                    if sched_dur:
                        pending_cmd_summary = f"Timer {sched_dur}s: {sched_prompt}" if sched_prompt else f"Timer {sched_dur}s"
                    elif sched_cron:
                        pending_cmd_summary = f"Cron {sched_cron}: {sched_prompt}" if sched_prompt else f"Cron {sched_cron}"
                    else:
                        pending_cmd_summary = sched_prompt or "Scheduled task"
                    pending_cmd_line = sched_prompt
                    state.agy_pending_cmds[tc_id] = (pending_cmd_summary, pending_cmd_line)
                    if len(state.agy_pending_cmds) > 100:
                        oldest = next(iter(state.agy_pending_cmds))
                        state.agy_pending_cmds.pop(oldest, None)
                elif tname == "run_workflow":
                    wf_desc = " ".join(str(unwrapped_args.get("Description") or "").split())
                    wf_path = str(unwrapped_args.get("ScriptPath") or "").strip()
                    pending_cmd_summary = wf_desc or (Path(wf_path).name if wf_path else "Workflow")
                    pending_cmd_line = wf_path or wf_desc
                    state.agy_pending_cmds[tc_id] = (pending_cmd_summary, pending_cmd_line)
                    if len(state.agy_pending_cmds) > 100:
                        oldest = next(iter(state.agy_pending_cmds))
                        state.agy_pending_cmds.pop(oldest, None)

                state.agy_pending_tool_calls.append({
                    "id": tc_id,
                    "name": tname,
                    "cmd_summary": pending_cmd_summary,
                    "cmd_line": pending_cmd_line,
                })

                parsed_calls.append({
                    "id": tc_id,
                    "name": tname,
                    "args": unwrapped_args,
                    "detail": detail,
                    "status": status,
                    "result_preview": "",
                    "is_error": False,
                })
                if tname and tname != "update_steps":
                    state.live_actions.append({"tool": tname, "detail": detail, "status": status})

            # Background wakeup round without user prompt: keep buffered until visible reply text exists.
            if state.agy_round_kind == "background" and not state.agy_bg_promoted:
                if not has_text:
                    if state.agy_bg_pending_turn is None:
                        state.agy_bg_pending_turn = {
                            "turn_id": f"agy-step-{step_key}",
                            "role": "assistant",
                            "timestamp": ts,
                            "blocks": [],
                        }
                        state.agy_bg_pending_heading = ""
                    pending = state.agy_bg_pending_turn
                    if ts:
                        pending["timestamp"] = ts
                    for call_obj in parsed_calls:
                        _append_tool_call_to_turn(pending, call_obj, state.agy_bg_pending_heading)
                    _reindex_turn_blocks(pending)
                    if not raw_tcs or has_silent:
                        state.agy_bg_round_done = True
                        state.agy_bg_pending_turn = None
                    return

                # Background round produced a user-facing response (e.g. formal worker report summary):
                if state.agy_bg_trigger_label:
                    sys_tid = f"agy-step-{state.agy_bg_step_key}"
                    state.turns.append({
                        "turn_id": sys_tid,
                        "role": "system",
                        "timestamp": state.agy_bg_trigger_ts or ts,
                        "blocks": [{
                            "block_index": 0,
                            "type": "markdown",
                            "section_heading": "",
                            "raw_markdown": state.agy_bg_trigger_label,
                            "tool_calls": [],
                        }],
                    })
                    state.heading_by_turn[sys_tid] = ""

                if state.agy_bg_pending_turn is not None:
                    turn = state.agy_bg_pending_turn
                    turn_id = turn["turn_id"]
                    if ts:
                        turn["timestamp"] = ts
                    state.turns.append(turn)
                    state.heading_by_turn[turn_id] = state.agy_bg_pending_heading
                    state.agy_bg_pending_turn = None
                else:
                    turn_id = f"agy-step-{step_key}"
                    turn = {
                        "turn_id": turn_id,
                        "role": "assistant",
                        "timestamp": ts,
                        "blocks": [],
                    }
                    state.turns.append(turn)
                    state.heading_by_turn[turn_id] = ""
                state.agy_bg_promoted = True
            else:
                # Reuse current open assistant turn if immediately preceding turn is assistant
                if state.turns and state.turns[-1]["role"] == "assistant":
                    turn = state.turns[-1]
                    turn_id = turn["turn_id"]
                    if ts:
                        turn["timestamp"] = ts
                else:
                    turn_id = f"agy-step-{step_key}"
                    turn = {
                        "turn_id": turn_id,
                        "role": "assistant",
                        "timestamp": ts,
                        "blocks": [],
                    }
                    state.turns.append(turn)
                    state.heading_by_turn[turn_id] = ""

            cur_heading = state.heading_by_turn.get(turn_id, "")
            if has_text:
                new_blocks, cur_heading = split_markdown_blocks(
                    text,
                    initial_heading=cur_heading,
                    start_index=len(turn["blocks"]),
                )
                turn["blocks"].extend(new_blocks)
                state.heading_by_turn[turn_id] = cur_heading

            for call_obj in parsed_calls:
                _append_tool_call_to_turn(turn, call_obj, cur_heading)

            _reindex_turn_blocks(turn)

            if state.agy_round_kind == "background":
                if not raw_tcs or has_silent:
                    state.agy_bg_round_done = True
            else:
                if not raw_tcs or has_silent:
                    state.agy_user_round_done = True
            return

        if etype == "GENERIC":
            status = str(entry.get("status") or "DONE").upper()
            exit_code = entry.get("exit_code")
            is_error = status in ("ERROR", "FAILED") or (isinstance(exit_code, int) and exit_code != 0)
            call_id = str(entry.get("tool_call_id") or "").strip()
            out_raw = entry.get("content") or ""
            out_text = _extract_text_from_content(out_raw)

            # Correlate GENERIC output to its PLANNER_RESPONSE tool call:
            # explicit tool_call_id if present, else exact Task Description match for background
            # commands when out-of-order/skipped, else positional FIFO (real agy transcripts).
            matched_tc: Optional[dict[str, Any]] = None
            if call_id:
                for i, ptc in enumerate(state.agy_pending_tool_calls):
                    if ptc["id"] == call_id:
                        matched_tc = state.agy_pending_tool_calls.pop(i)
                        break
            elif state.agy_pending_tool_calls:
                desc_probe = _AGY_TASK_DESC_RE.search(out_text) if _AGY_BG_TASK_ID_RE.match(out_text) else None
                probe_desc = desc_probe.group(1).strip() if desc_probe else ""
                if probe_desc:
                    head = state.agy_pending_tool_calls[0]
                    if head["name"] not in _AGY_BG_CAPABLE_TOOLS or head.get("cmd_line") != probe_desc:
                        for i, ptc in enumerate(state.agy_pending_tool_calls):
                            if ptc["name"] in _AGY_BG_CAPABLE_TOOLS and ptc.get("cmd_line") == probe_desc:
                                matched_tc = state.agy_pending_tool_calls.pop(i)
                                break
                if matched_tc is None:
                    matched_tc = state.agy_pending_tool_calls.pop(0)
            eff_call_id = call_id or (matched_tc["id"] if matched_tc else "")
            matched_tool_name = matched_tc["name"] if matched_tc else ""

            # Reconcile invoke_subagent conversationId / sync completion & background run_command tasks
            if eff_call_id and eff_call_id in state.subtask_id_by_call_id:
                mapped_id = state.subtask_id_by_call_id[eff_call_id]
                mapped_idx = state.subtask_index_by_id.get(mapped_id)
                mapped_kind = (
                    str(state.live_subtasks[mapped_idx].get("kind") or "")
                    if mapped_idx is not None and 0 <= mapped_idx < len(state.live_subtasks)
                    else ""
                )
                conv_m = _AGY_CONV_ID_RE.search(out_text)
                if conv_m:
                    _alias_subtask_id(state, eff_call_id, conv_m.group(1).strip())
                    if is_error:
                        _update_subtask_status(state, eff_call_id, "error", detail=_truncate_preview(out_text, 160), timestamp=ts)
                elif is_error:
                    _update_subtask_status(state, eff_call_id, "error", detail=_truncate_preview(out_text, 160), timestamp=ts)
                elif mapped_kind != "swarm" and status in ("DONE", "COMPLETED") and "background" not in out_text.lower():
                    _update_subtask_status(state, eff_call_id, "done", detail=_truncate_preview(out_text, 160), timestamp=ts)

            bg_m = _AGY_BG_TASK_ID_RE.match(out_text) if matched_tool_name in _AGY_BG_CAPABLE_TOOLS else None
            if bg_m:
                bg_tid = bg_m.group(1).strip()
                desc_m = _AGY_TASK_DESC_RE.search(out_text)
                task_desc = desc_m.group(1).strip() if desc_m else ""
                if matched_tc is not None and matched_tool_name in ("run_command", "schedule", "run_workflow"):
                    cmd_summary = str(matched_tc.get("cmd_summary") or "")
                    cmd_line = str(matched_tc.get("cmd_line") or "")
                else:
                    cmd_summary, cmd_line = state.agy_pending_cmds.get(eff_call_id, ("", ""))
                # Exclude internal agentsec/claudesec watch plumbing listeners from user-facing sub-tasks
                if _is_internal_watch_command(cmd_line, task_desc):
                    state.ignored_subtask_ids.add(bg_tid)
                    if eff_call_id:
                        state.ignored_subtask_ids.add(eff_call_id)
                else:
                    bg_title, bg_detail, is_unknown = _format_bg_cmd_title(cmd_summary, cmd_line, task_desc)
                    bg_kind = "monitor" if matched_tool_name == "schedule" else "background_task"
                    _upsert_subtask(
                        state,
                        subtask_id=bg_tid,
                        call_id=eff_call_id,
                        title=bg_title,
                        kind=bg_kind,
                        status="running",
                        engine="agy",
                        detail=bg_detail,
                        timestamp=ts,
                        unknown_cmd=is_unknown,
                    )

            # Tool execution output corresponding to preceding PLANNER_RESPONSE tool call
            if (
                state.agy_round_kind == "background"
                and not state.agy_bg_promoted
                and state.agy_bg_pending_turn is not None
            ):
                target_turn = state.agy_bg_pending_turn
            elif state.turns and state.turns[-1]["role"] == "assistant":
                target_turn = state.turns[-1]
            else:
                return
            _attach_tool_result_to_turn(
                target_turn,
                call_id=entry.get("tool_call_id"),
                output=out_raw,
                status=status,
                is_error=is_error,
            )
            if status == "RUNNING" and state.live_actions:
                state.live_actions[-1]["status"] = "RUNNING"

    # ----- Source 2: claude -----

    def _consume_claude_task_notification(self, state: _StreamState, text: str, ts: str) -> None:
        if "<task-notification>" not in text:
            return
        tm = _CLAUDE_TASK_NOTIF_ID_RE.search(text)
        if not tm:
            return
        tid = tm.group(1).strip()
        if tid in state.ignored_subtask_ids:
            return
        sm = _CLAUDE_TASK_NOTIF_STATUS_RE.search(text)
        raw_st = sm.group(1).strip().lower() if sm else "completed"
        if raw_st == "running":
            return
        cur_entry = _get_subtask_entry(state, tid)
        if cur_entry is not None and cur_entry.get("_unknown_cmd") and _AGY_WATCH_OUTPUT_RE.search(text):
            _remove_subtask(state, tid)
            state.ignored_subtask_ids.add(tid)
            return
        sum_m = _CLAUDE_TASK_NOTIF_SUMMARY_RE.search(text)
        summary = sum_m.group(1).strip() if sum_m else ""
        norm_st = "error" if raw_st in ("failed", "error") else "done"
        _update_subtask_status(state, tid, norm_st, detail=summary[:160], timestamp=ts)

    def _consume_claude_entry(self, state: _StreamState, entry: dict[str, Any], line_no: int) -> None:
        etype = str(entry.get("type") or "").lower()
        ts = str(entry.get("timestamp") or "")
        msg = entry.get("message")
        if etype == "queue-operation":
            raw_q = entry.get("content")
            if isinstance(raw_q, str) and "<task-notification>" in raw_q:
                self._consume_claude_task_notification(state, raw_q, ts)
            return
        if etype not in ("user", "assistant", "system"):
            return

        if etype == "system":
            raw = msg.get("content") if isinstance(msg, dict) else entry.get("content")
            text = _extract_text_from_content(raw)
            if not text.strip():
                return
            blocks, heading = split_markdown_blocks(text)
            tid = str(entry.get("uuid") or f"claude-sys-{line_no}")
            state.turns.append({"turn_id": tid, "role": "system", "timestamp": ts, "blocks": blocks})
            state.heading_by_turn[tid] = heading
            state.last_claude_msg_id = None
            return

        if etype == "user":
            raw_content = msg.get("content") if isinstance(msg, dict) else entry.get("content")
            # Separate tool_result blocks from real user text blocks
            tool_results: list[dict[str, Any]] = []
            text_parts: list[str] = []
            if isinstance(raw_content, str):
                if raw_content.strip():
                    text_parts.append(raw_content)
            elif isinstance(raw_content, list):
                for part in raw_content:
                    if isinstance(part, str) and part.strip():
                        text_parts.append(part)
                    elif isinstance(part, dict):
                        ptype = str(part.get("type") or "").lower()
                        if ptype == "tool_result":
                            tool_results.append(part)
                        elif ptype in ("text", "input_text"):
                            t = str(part.get("text") or "")
                            if t.strip():
                                text_parts.append(t)

            # Handle async subagent / background task / monitor results & sync tool_result resolution
            tu_result = entry.get("toolUseResult")
            async_resolved_calls: set[str] = set()
            first_tu_id = ""
            if tool_results:
                for tr in tool_results:
                    cand = str(tr.get("tool_use_id") or "")
                    if cand and (
                        cand in state.subtask_id_by_call_id
                        or cand in state.ignored_subtask_ids
                        or cand in state.claude_pending_cmds
                    ):
                        first_tu_id = cand
                        break
                if not first_tu_id:
                    first_tu_id = str(tool_results[0].get("tool_use_id") or "")
            if isinstance(tu_result, dict):
                if tu_result.get("isAsync") and tu_result.get("agentId"):
                    aid = str(tu_result["agentId"]).strip()
                    if first_tu_id and _alias_subtask_id(state, first_tu_id, aid):
                        async_resolved_calls.add(first_tu_id)
                        _update_subtask_status(
                            state,
                            aid,
                            "running",
                            detail=str(tu_result.get("description") or "")[:160],
                            timestamp=ts,
                        )
                    else:
                        _upsert_subtask(
                            state,
                            subtask_id=aid,
                            call_id=first_tu_id,
                            title=str(tu_result.get("description") or "Subagent"),
                            kind="subagent",
                            status="running",
                            engine="claude",
                            timestamp=ts,
                        )
                        if first_tu_id:
                            async_resolved_calls.add(first_tu_id)
                elif tu_result.get("resumedAgentId"):
                    rid = str(tu_result["resumedAgentId"]).strip()
                    if not _update_subtask_status(state, rid, "running", timestamp=ts):
                        _upsert_subtask(
                            state,
                            subtask_id=rid,
                            call_id=first_tu_id,
                            title=str(tu_result.get("description") or "Subagent"),
                            kind="subagent",
                            status="running",
                            engine="claude",
                            timestamp=ts,
                        )
                    if first_tu_id:
                        async_resolved_calls.add(first_tu_id)
                elif tu_result.get("backgroundTaskId"):
                    btid = str(tu_result["backgroundTaskId"]).strip()
                    pend_desc, pend_cmd = state.claude_pending_cmds.get(first_tu_id, ("", ""))
                    res_cmd = str(tu_result.get("command") or "").strip()
                    res_desc = str(tu_result.get("description") or "").strip()
                    if first_tu_id in state.ignored_subtask_ids or _is_internal_watch_command(
                        pend_cmd or res_cmd,
                    ):
                        state.ignored_subtask_ids.add(btid)
                        if first_tu_id:
                            state.ignored_subtask_ids.add(first_tu_id)
                            async_resolved_calls.add(first_tu_id)
                    elif first_tu_id and _alias_subtask_id(state, first_tu_id, btid):
                        async_resolved_calls.add(first_tu_id)
                    else:
                        bg_title, bg_detail, is_unknown = _format_bg_cmd_title(
                            res_desc or pend_desc,
                            pend_cmd or res_cmd,
                        )
                        _upsert_subtask(
                            state,
                            subtask_id=btid,
                            call_id=first_tu_id,
                            title=bg_title,
                            kind="background_task",
                            status="running",
                            engine="claude",
                            detail=bg_detail,
                            timestamp=ts,
                            unknown_cmd=is_unknown,
                        )
                        if first_tu_id:
                            async_resolved_calls.add(first_tu_id)
                elif tu_result.get("taskId") and tu_result.get("timeoutMs"):
                    mtid = str(tu_result["taskId"]).strip()
                    pend_desc, pend_cmd = state.claude_pending_cmds.get(first_tu_id, ("", ""))
                    res_cmd = str(tu_result.get("command") or "").strip()
                    res_desc = str(tu_result.get("description") or "").strip()
                    if first_tu_id in state.ignored_subtask_ids or _is_internal_watch_command(
                        pend_cmd or res_cmd,
                    ):
                        state.ignored_subtask_ids.add(mtid)
                        if first_tu_id:
                            state.ignored_subtask_ids.add(first_tu_id)
                            async_resolved_calls.add(first_tu_id)
                    else:
                        m_title, m_detail, is_unknown = _format_bg_cmd_title(
                            res_desc or pend_desc,
                            pend_cmd or res_cmd,
                        )
                        _upsert_subtask(
                            state,
                            subtask_id=mtid,
                            call_id=first_tu_id,
                            title="Monitor" if is_unknown else m_title,
                            kind="monitor",
                            status="running",
                            engine="claude",
                            detail=m_detail,
                            timestamp=ts,
                            unknown_cmd=is_unknown,
                        )
                        if first_tu_id:
                            async_resolved_calls.add(first_tu_id)

            if tool_results:
                assistant_turn = state.turns[-1] if (state.turns and state.turns[-1]["role"] == "assistant") else None
                for tr in tool_results:
                    out_text = _extract_text_from_content(tr.get("content"))
                    tu_id = str(tr.get("tool_use_id") or "")
                    is_err = bool(tr.get("is_error"))
                    if assistant_turn is not None:
                        _attach_tool_result_to_turn(
                            assistant_turn,
                            call_id=tu_id or None,
                            output=out_text,
                            status="DONE",
                            is_error=is_err,
                        )
                    if tu_id and tu_id not in async_resolved_calls and tu_id in state.subtask_id_by_call_id:
                        _update_subtask_status(
                            state,
                            tu_id,
                            "error" if is_err else "done",
                            detail=_truncate_preview(out_text, 160),
                            timestamp=ts,
                        )

            for tp in text_parts:
                if "<task-notification>" in tp:
                    self._consume_claude_task_notification(state, tp, ts)

            if text_parts:
                combined = "\n\n".join(text_parts)
                blocks, heading = split_markdown_blocks(combined)
                tid = str(entry.get("uuid") or f"claude-user-{line_no}")
                state.turns.append({
                    "turn_id": tid,
                    "role": "user",
                    "timestamp": ts,
                    "blocks": blocks,
                })
                state.heading_by_turn[tid] = heading
                state.last_claude_msg_id = None
            return

        if etype == "assistant":
            msg_dict = msg if isinstance(msg, dict) else {}
            msg_id = msg_dict.get("id")
            if msg_dict.get("model"):
                state.live_model = str(msg_dict["model"])
            usage_dict = msg_dict.get("usage")
            if isinstance(usage_dict, dict):
                c_in = safe_int(usage_dict.get("input_tokens"))
                c_cc = safe_int(usage_dict.get("cache_creation_input_tokens"))
                split_cc = usage_dict.get("cache_creation")
                if isinstance(split_cc, dict) and split_cc:
                    s_cc = safe_int(split_cc.get("ephemeral_5m_input_tokens")) + safe_int(
                        split_cc.get("ephemeral_1h_input_tokens")
                    )
                    if s_cc > 0 or c_cc == 0:
                        c_cc = s_cc
                c_cr = safe_int(usage_dict.get("cache_read_input_tokens"))
                c_out = safe_int(usage_dict.get("output_tokens"))
                if msg_id and str(msg_id) == state.metrics_claude_last_id:
                    pi, pcc, pcr, pout = state.metrics_claude_last_parts
                    state.metrics_input = max(0, state.metrics_input - pi)
                    state.metrics_cache_creation = max(0, state.metrics_cache_creation - pcc)
                    state.metrics_cache_read = max(0, state.metrics_cache_read - pcr)
                    state.metrics_output = max(0, state.metrics_output - pout)
                state.metrics_input += c_in
                state.metrics_cache_creation += c_cc
                state.metrics_cache_read += c_cr
                state.metrics_output += c_out
                state.metrics_claude_last_id = str(msg_id) if msg_id else None
                state.metrics_claude_last_parts = (c_in, c_cc, c_cr, c_out)
                if c_in or c_cc or c_cr:
                    state.metrics_last_ctx = c_in + c_cc + c_cr
            raw_content = msg_dict.get("content") if "content" in msg_dict else entry.get("content")

            # Merge into active assistant turn if same message.id OR consecutive assistant/tool loop
            if state.turns and state.turns[-1]["role"] == "assistant":
                turn = state.turns[-1]
                turn_id = turn["turn_id"]
                if ts:
                    turn["timestamp"] = ts
            else:
                turn_id = str(entry.get("uuid") or msg_id or f"claude-asst-{line_no}")
                turn = {
                    "turn_id": turn_id,
                    "role": "assistant",
                    "timestamp": ts,
                    "blocks": [],
                }
                state.turns.append(turn)
                state.heading_by_turn[turn_id] = ""

            if msg_id:
                state.last_claude_msg_id = str(msg_id)
            cur_heading = state.heading_by_turn.get(turn_id, "")

            items: list[Any]
            if isinstance(raw_content, str):
                items = [{"type": "text", "text": raw_content}]
            elif isinstance(raw_content, list):
                items = raw_content
            else:
                items = []

            for part_i, part in enumerate(items):
                if isinstance(part, str):
                    if part.strip():
                        new_blocks, cur_heading = split_markdown_blocks(
                            part, initial_heading=cur_heading, start_index=len(turn["blocks"])
                        )
                        turn["blocks"].extend(new_blocks)
                    continue
                if not isinstance(part, dict):
                    continue
                ptype = str(part.get("type") or "").lower()
                if ptype == "text":
                    t = str(part.get("text") or "")
                    if t.strip():
                        new_blocks, cur_heading = split_markdown_blocks(
                            t, initial_heading=cur_heading, start_index=len(turn["blocks"])
                        )
                        turn["blocks"].extend(new_blocks)
                elif ptype == "thinking":
                    th = " ".join(str(part.get("thinking") or "").split())
                    if th:
                        state.live_thinking = th[:240]
                elif ptype == "tool_use":
                    tname = str(part.get("name") or "")
                    tinput = part.get("input") if isinstance(part.get("input"), dict) else {}
                    tu_id = str(part.get("id") or f"claude-tu-{line_no}-{part_i}")
                    detail = _summarize_tool_detail(tname, tinput)

                    # Extract live steps from Claude Code TodoWrite / TaskCreate / TaskUpdate
                    if tname == "TodoWrite" and isinstance(tinput.get("todos"), list):
                        parsed_todos = []
                        for item in tinput["todos"]:
                            if isinstance(item, dict) and (item.get("content") or item.get("activeForm")):
                                parsed_todos.append({
                                    "status": _normalize_step_status(item.get("status")),
                                    "title": str(item.get("content") or item.get("activeForm")).strip(),
                                })
                        if parsed_todos:
                            state.live_steps = parsed_todos
                            state.claude_has_todowrite = True
                    elif tname == "TaskCreate":
                        tid = str(tinput.get("id") or state.claude_next_task_id)
                        state.claude_next_task_id += 1
                        title = str(tinput.get("subject") or tinput.get("description") or "").strip()
                        if title:
                            state.claude_tasks[tid] = {"status": "pending", "title": title}
                            if tid not in state.claude_task_order:
                                state.claude_task_order.append(tid)
                            if not state.claude_has_todowrite:
                                state.live_steps = [
                                    dict(state.claude_tasks[k])
                                    for k in state.claude_task_order
                                    if k in state.claude_tasks
                                ]
                    elif tname == "TaskUpdate":
                        tid = str(tinput.get("taskId") or tinput.get("id") or "")
                        if tid in state.claude_tasks:
                            raw_st = str(tinput.get("status") or "").strip().lower()
                            if raw_st == "deleted":
                                state.claude_tasks.pop(tid, None)
                            else:
                                if raw_st:
                                    state.claude_tasks[tid]["status"] = _normalize_step_status(raw_st)
                                if tinput.get("subject"):
                                    state.claude_tasks[tid]["title"] = str(tinput["subject"]).strip()
                            if not state.claude_has_todowrite:
                                state.live_steps = [
                                    dict(state.claude_tasks[k])
                                    for k in state.claude_task_order
                                    if k in state.claude_tasks
                                ]
                    elif tname in ("Agent", "Task"):
                        desc = str(tinput.get("description") or "").strip()
                        stype = str(tinput.get("subagent_type") or "").strip()
                        prompt_prev = " ".join(str(tinput.get("prompt") or "").split())[:140]
                        _upsert_subtask(
                            state,
                            subtask_id=tu_id,
                            call_id=tu_id,
                            title=desc or stype or "Subagent",
                            kind="subagent",
                            status="running",
                            engine="claude",
                            agent_type=stype,
                            detail=prompt_prev,
                            timestamp=ts,
                        )
                    elif tname == "Bash":
                        cmd_str = str(tinput.get("command") or "").strip()
                        cmd_desc = str(tinput.get("description") or "").strip()
                        state.claude_pending_cmds[tu_id] = (cmd_desc, cmd_str)
                        if len(state.claude_pending_cmds) > 100:
                            oldest = next(iter(state.claude_pending_cmds))
                            state.claude_pending_cmds.pop(oldest, None)
                        if _is_internal_watch_command(cmd_str):
                            state.ignored_subtask_ids.add(tu_id)
                        elif bool(tinput.get("run_in_background")):
                            bg_title, bg_detail, is_unknown = _format_bg_cmd_title(cmd_desc, cmd_str)
                            _upsert_subtask(
                                state,
                                subtask_id=tu_id,
                                call_id=tu_id,
                                title=bg_title,
                                kind="background_task",
                                status="running",
                                engine="claude",
                                detail=bg_detail,
                                timestamp=ts,
                                unknown_cmd=is_unknown,
                            )
                    elif tname == "Monitor":
                        cmd_str = str(tinput.get("command") or "").strip()
                        cmd_desc = str(tinput.get("description") or "").strip()
                        state.claude_pending_cmds[tu_id] = (cmd_desc, cmd_str)
                        if len(state.claude_pending_cmds) > 100:
                            oldest = next(iter(state.claude_pending_cmds))
                            state.claude_pending_cmds.pop(oldest, None)
                        if _is_internal_watch_command(cmd_str):
                            state.ignored_subtask_ids.add(tu_id)
                    elif tname in ("TaskStop", "KillShell"):
                        stop_id = str(tinput.get("task_id") or tinput.get("shell_id") or "").strip()
                        if stop_id:
                            _update_subtask_status(state, stop_id, "done", timestamp=ts)

                    call_obj = {
                        "id": tu_id,
                        "name": tname,
                        "args": tinput,
                        "detail": detail,
                        "status": "DONE",
                        "result_preview": "",
                        "is_error": False,
                    }
                    _append_tool_call_to_turn(turn, call_obj, cur_heading)
                    if tname:
                        state.live_actions.append({"tool": tname, "detail": detail, "status": "DONE"})

            state.heading_by_turn[turn_id] = cur_heading
            _reindex_turn_blocks(turn)

    # ----- Source 3: codex -----

    def _consume_codex_entry(self, state: _StreamState, entry: dict[str, Any], line_no: int) -> None:
        ts = str(entry.get("timestamp") or "")
        etype = str(entry.get("type") or "").lower()

        if etype == "response_item":
            payload = entry.get("payload")
            if isinstance(payload, dict):
                self._consume_codex_payload(state, payload, ts, line_no, is_event_msg=False)
            return

        if etype == "event_msg":
            payload = entry.get("payload")
            if isinstance(payload, dict):
                self._consume_codex_event(state, payload, ts, line_no)
            return

        if etype in ("session_meta", "turn_context"):
            payload = entry.get("payload")
            if isinstance(payload, dict) and payload.get("model"):
                state.live_model = str(payload["model"])
            return

        # Flat legacy rollout entry (`type` directly "message", "function_call", "function_call_output")
        self._consume_codex_payload(state, entry, ts, line_no, is_event_msg=False)

    def _consume_codex_payload(
        self,
        state: _StreamState,
        payload: dict[str, Any],
        ts: str,
        line_no: int,
        *,
        is_event_msg: bool,
    ) -> None:
        ptype = str(payload.get("type") or "").lower()

        if ptype == "message":
            raw_role = str(payload.get("role") or "").lower()
            role = "user" if raw_role == "user" else ("assistant" if raw_role == "assistant" else "system")
            text = _extract_text_from_content(payload.get("content"))
            if not text.strip():
                return
            state.last_codex_text = (role, text.strip())
            if role == "assistant" and state.turns and state.turns[-1]["role"] == "assistant":
                turn = state.turns[-1]
                turn_id = turn["turn_id"]
                if ts:
                    turn["timestamp"] = ts
                cur_heading = state.heading_by_turn.get(turn_id, "")
                new_blocks, cur_heading = split_markdown_blocks(
                    text, initial_heading=cur_heading, start_index=len(turn["blocks"])
                )
                turn["blocks"].extend(new_blocks)
                state.heading_by_turn[turn_id] = cur_heading
                _reindex_turn_blocks(turn)
            else:
                blocks, heading = split_markdown_blocks(text)
                tid = str(payload.get("id") or f"codex-{role}-{line_no}")
                state.turns.append({
                    "turn_id": tid,
                    "role": role,
                    "timestamp": ts,
                    "blocks": blocks,
                })
                state.heading_by_turn[tid] = heading
            return

        if ptype in ("function_call", "custom_tool_call", "local_shell_call"):
            if state.turns and state.turns[-1]["role"] == "assistant":
                turn = state.turns[-1]
                turn_id = turn["turn_id"]
                if ts:
                    turn["timestamp"] = ts
            else:
                turn_id = str(payload.get("id") or f"codex-asst-{line_no}")
                turn = {"turn_id": turn_id, "role": "assistant", "timestamp": ts, "blocks": []}
                state.turns.append(turn)
                state.heading_by_turn[turn_id] = ""

            tname = str(payload.get("name") or ptype)
            raw_args = payload.get("arguments") or payload.get("input") or payload.get("action") or {}
            parsed_args = raw_args
            if isinstance(raw_args, str):
                with contextlib.suppress(ValueError):
                    parsed_args = json.loads(raw_args)
            call_id = str(payload.get("call_id") or payload.get("id") or f"codex-tc-{line_no}")
            if isinstance(parsed_args, dict):
                if tname == "update_plan" and isinstance(parsed_args.get("plan"), list):
                    parsed_plan = [
                        {
                            "status": _normalize_step_status(item.get("status")),
                            "title": str(item.get("step") or item.get("title") or "").strip(),
                        }
                        for item in parsed_args["plan"]
                        if isinstance(item, dict) and (item.get("step") or item.get("title"))
                    ]
                    if parsed_plan:
                        state.live_steps = parsed_plan
                elif tname.lower() in ("spawn_agent", "subagent", "invoke_subagent", "agent", "task"):
                    title = str(
                        parsed_args.get("role")
                        or parsed_args.get("description")
                        or parsed_args.get("name")
                        or parsed_args.get("agent_type")
                        or "Subagent"
                    ).strip()
                    detail_txt = " ".join(str(parsed_args.get("prompt") or parsed_args.get("message") or "").split())[:140]
                    _upsert_subtask(
                        state,
                        subtask_id=call_id,
                        call_id=call_id,
                        title=title,
                        kind="subagent",
                        status="running",
                        engine="codex",
                        agent_type=str(parsed_args.get("agent_type") or ""),
                        detail=detail_txt,
                        timestamp=ts,
                    )
                elif tname.lower() in ("exec_command", "shell", "shell_command", "local_shell_call"):
                    raw_cmd = parsed_args.get("cmd") or parsed_args.get("command") or ""
                    if isinstance(raw_cmd, list):
                        raw_cmd = " ".join(str(x) for x in raw_cmd)
                    cmd_str = str(raw_cmd).strip()
                    cmd_desc = str(parsed_args.get("description") or parsed_args.get("justification") or "").strip()
                    state.codex_pending_cmds[call_id] = (cmd_desc, cmd_str)
                    if len(state.codex_pending_cmds) > 100:
                        oldest = next(iter(state.codex_pending_cmds))
                        state.codex_pending_cmds.pop(oldest, None)
                elif tname.lower() == "write_stdin":
                    raw_sid = parsed_args.get("session_id")
                    sid_val = "" if raw_sid is None else str(raw_sid).strip()
                    if sid_val:
                        state.codex_pending_cmds[call_id] = ("__write_stdin__", sid_val)
                        if len(state.codex_pending_cmds) > 100:
                            oldest = next(iter(state.codex_pending_cmds))
                            state.codex_pending_cmds.pop(oldest, None)
            detail = _summarize_tool_detail(tname, parsed_args)
            call_obj = {
                "id": call_id,
                "name": tname,
                "args": parsed_args if isinstance(parsed_args, dict) else {"raw": parsed_args},
                "detail": detail,
                "status": "DONE",
                "result_preview": "",
                "is_error": False,
            }
            cur_heading = state.heading_by_turn.get(turn_id, "")
            _append_tool_call_to_turn(turn, call_obj, cur_heading)
            _reindex_turn_blocks(turn)
            state.live_actions.append({"tool": tname, "detail": detail, "status": "DONE"})
            return

        if ptype in ("function_call_output", "custom_tool_call_output"):
            if state.turns and state.turns[-1]["role"] == "assistant":
                output = payload.get("output")
                raw_status = str(payload.get("status") or "DONE").upper()
                exit_code = payload.get("exit_code")
                if exit_code is None and isinstance(output, str):
                    s_out = output.strip()
                    if s_out.startswith("{") and s_out.endswith("}"):
                        with contextlib.suppress(ValueError):
                            parsed_out = json.loads(s_out)
                            if isinstance(parsed_out, dict):
                                meta = parsed_out.get("metadata")
                                if isinstance(meta, dict) and isinstance(meta.get("exit_code"), int):
                                    exit_code = meta["exit_code"]
                                elif isinstance(parsed_out.get("exit_code"), int):
                                    exit_code = parsed_out["exit_code"]
                elif exit_code is None and isinstance(output, dict):
                    meta = output.get("metadata")
                    if isinstance(meta, dict) and isinstance(meta.get("exit_code"), int):
                        exit_code = meta["exit_code"]
                    elif isinstance(output.get("exit_code"), int):
                        exit_code = output["exit_code"]
                is_error = (
                    bool(payload.get("is_error"))
                    or raw_status in ("ERROR", "FAILED")
                    or (isinstance(exit_code, int) and exit_code != 0)
                )
                _attach_tool_result_to_turn(
                    state.turns[-1],
                    call_id=payload.get("call_id"),
                    output=output,
                    status=raw_status or "DONE",
                    is_error=is_error,
                )
                codex_cid = str(payload.get("call_id") or "")
                if codex_cid and codex_cid in state.subtask_id_by_call_id:
                    _update_subtask_status(
                        state,
                        codex_cid,
                        "error" if is_error else "done",
                        detail=_truncate_preview(output, 160),
                        timestamp=ts,
                    )
                elif codex_cid and codex_cid in state.codex_pending_cmds:
                    c_desc, c_cmd = state.codex_pending_cmds.pop(codex_cid)
                    out_str = _extract_text_from_content(output)
                    if c_desc == "__write_stdin__" and c_cmd:
                        bg_sid = f"codex-session:{c_cmd}"
                        if bg_sid not in state.ignored_subtask_ids:
                            ex_m = _CODEX_BG_EXIT_RE.search(out_str)
                            if ex_m:
                                ec = int(ex_m.group(1))
                                _update_subtask_status(
                                    state,
                                    bg_sid,
                                    "error" if ec != 0 else "done",
                                    timestamp=ts,
                                )
                    else:
                        bg_m = _CODEX_BG_SESSION_RE.search(out_str)
                        if bg_m:
                            bg_sid = f"codex-session:{bg_m.group(1).strip()}"
                            if _is_internal_watch_command(c_cmd, c_desc):
                                state.ignored_subtask_ids.add(bg_sid)
                                state.ignored_subtask_ids.add(codex_cid)
                            else:
                                bg_title, bg_detail, is_unknown = _format_bg_cmd_title(c_desc, c_cmd)
                                _upsert_subtask(
                                    state,
                                    subtask_id=bg_sid,
                                    call_id=codex_cid,
                                    title=bg_title,
                                    kind="background_task",
                                    status="running",
                                    engine="codex",
                                    detail=bg_detail,
                                    timestamp=ts,
                                    unknown_cmd=is_unknown,
                                )
            return

        if ptype == "reasoning":
            summary = payload.get("summary")
            if isinstance(summary, list):
                parts = [str(s.get("text") or "") for s in summary if isinstance(s, dict) and s.get("text")]
                if parts:
                    state.live_thinking = " ".join(" ".join(parts).split())[:240]

    def _consume_codex_event(self, state: _StreamState, payload: dict[str, Any], ts: str, line_no: int) -> None:
        ptype = str(payload.get("type") or "").lower()
        if ptype == "token_count":
            info = payload.get("info")
            if isinstance(info, dict):
                cw = info.get("model_context_window")
                cw_int = safe_int(cw)
                if cw_int > 0:
                    state.metrics_reported_window = cw_int
                last_u = info.get("last_token_usage")
                if isinstance(last_u, dict):
                    li = safe_int(last_u.get("input_tokens"))
                    lc = safe_int(last_u.get("cached_input_tokens"))
                    if li or lc:
                        state.metrics_last_ctx = max(li, lc)
                tot_u = info.get("total_token_usage")
                if isinstance(tot_u, dict):
                    ti = safe_int(tot_u.get("input_tokens"))
                    tc = safe_int(tot_u.get("cached_input_tokens"))
                    to = safe_int(tot_u.get("output_tokens"))
                    uncached = max(0, ti - tc)
                    if uncached or tc or to:
                        state.metrics_codex_has_tot = True
                        state.metrics_input = max(state.metrics_input, uncached)
                        state.metrics_cache_read = max(state.metrics_cache_read, tc)
                        state.metrics_output = max(state.metrics_output, to)
                elif not state.metrics_codex_has_tot and isinstance(last_u, dict):
                    li = safe_int(last_u.get("input_tokens"))
                    lc = safe_int(last_u.get("cached_input_tokens"))
                    lo = safe_int(last_u.get("output_tokens"))
                    state.metrics_input += max(0, li - lc)
                    state.metrics_cache_read += lc
                    state.metrics_output += lo
            return
        if ptype == "agent_reasoning":
            th = " ".join(str(payload.get("text") or payload.get("message") or "").split())
            if th:
                state.live_thinking = th[:240]
            return
        if ptype in ("user_message", "agent_message"):
            role = "user" if ptype == "user_message" else "assistant"
            text = str(payload.get("message") or payload.get("text") or "").strip()
            if not text:
                return
            # Avoid duplicating an identical adjacent response_item message
            if state.last_codex_text == (role, text):
                return
            state.last_codex_text = (role, text)
            if role == "assistant" and state.turns and state.turns[-1]["role"] == "assistant":
                turn = state.turns[-1]
                turn_id = turn["turn_id"]
                if ts:
                    turn["timestamp"] = ts
                cur_heading = state.heading_by_turn.get(turn_id, "")
                new_blocks, cur_heading = split_markdown_blocks(
                    text, initial_heading=cur_heading, start_index=len(turn["blocks"])
                )
                turn["blocks"].extend(new_blocks)
                state.heading_by_turn[turn_id] = cur_heading
                _reindex_turn_blocks(turn)
            else:
                blocks, heading = split_markdown_blocks(text)
                tid = f"codex-ev-{role}-{line_no}"
                state.turns.append({
                    "turn_id": tid,
                    "role": role,
                    "timestamp": ts,
                    "blocks": blocks,
                })
                state.heading_by_turn[tid] = heading

    # ----- Source 4: agentsec reports/<worker>.log -----

    def _finalize_open_report(self, state: _StreamState) -> None:
        if state.report_open is None:
            return
        raw_body = "\n".join(state.report_body_lines).rstrip()
        direction = state.report_open["direction"]
        fields = _parse_report_fields(raw_body)
        rtype = ""
        if "TYPE" in fields:
            m = re.match(r"[A-Za-z_]+", fields["TYPE"])
            rtype = m.group(0).upper() if m else "UNTYPED"
        heading = f"{direction}" + (f" ({rtype})" if rtype else "")
        blk: dict[str, Any] = {
            "block_index": 0,
            "type": "report",
            "section_heading": heading,
            "raw_markdown": raw_body,
            "tool_calls": [],
            "direction": direction,
        }
        if rtype:
            blk["report_type"] = rtype
        if fields:
            blk["report_fields"] = fields
        state.report_open["turn"]["blocks"] = [blk]

    def _consume_report_lines(self, state: _StreamState, lines: Sequence[str]) -> None:
        for line in lines:
            m = _REPORT_HEADER_RE.match(line)
            if m:
                ts = m.group(1).strip()
                direction = m.group(2).strip()
                role = _report_direction_role(direction)
                turn_idx = len(state.turns)
                turn = {
                    "turn_id": f"report-{turn_idx}",
                    "role": role,
                    "timestamp": ts,
                    "blocks": [],
                }
                state.turns.append(turn)
                state.report_open = {"turn": turn, "direction": direction}
                state.report_body_lines = []
                self._finalize_open_report(state)
            elif state.report_open is not None:
                state.report_body_lines.append(line)
                self._finalize_open_report(state)


def _report_direction_role(direction: str) -> str:
    low = direction.lower().strip()
    if low == "task" or low.startswith("secretary→") or low.startswith("secretary->"):
        return "user"
    if low.endswith("→secretary") or low.endswith("->secretary") or "worker→" in low or "worker->" in low:
        return "assistant"
    return "system"


def _extract_text_from_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                t = item.get("text") or item.get("content")
                if isinstance(t, str):
                    parts.append(t)
        return "\n".join(parts)
    if isinstance(content, dict):
        t = content.get("text") or content.get("content")
        return str(t) if t is not None else ""
    return ""


# ---------- Security-Hardened Path Validation ----------


def _is_blocked_secret_path(real_path: Path) -> Optional[str]:
    """Return a rejection reason if `real_path` targets any sensitive credential file or dir."""
    parts = [p.lower() for p in real_path.parts]
    for seg in parts[:-1]:
        if seg in _BLOCKED_DIR_PARTS:
            return f"blocked sensitive directory component: {seg!r}"
    name = real_path.name.lower()
    if name in _BLOCKED_DIR_PARTS:
        return f"blocked sensitive path: {name!r}"
    if name in _BLOCKED_FILENAMES:
        return f"blocked sensitive credential file: {name!r}"
    if (name == ".env" or name.startswith(".env")) and name not in _ALLOWED_ENV_TEMPLATE_NAMES:
        return f"blocked environment secret file: {name!r}"
    if name.startswith(("id_rsa", "id_ed25519", "id_ecdsa", "id_dsa")):
        return f"blocked SSH private key file: {name!r}"
    if real_path.suffix.lower() in _BLOCKED_SUFFIXES:
        return f"blocked key/certificate extension: {real_path.suffix!r}"
    return None


def _resolve_allowed_roots(allowed_roots: Sequence[str | Path]) -> list[Path]:
    roots: list[Path] = []
    for root in allowed_roots:
        if not root:
            continue
        raw = str(root)
        if "\x00" in raw:
            continue
        rp = Path(os.path.realpath(os.path.expanduser(raw)))
        if rp.is_dir():
            roots.append(rp)
    return roots


def validate_safe_file_path(path: str | Path, allowed_roots: Sequence[str | Path]) -> Path:
    """Validate `path` against `allowed_roots` using `os.path.realpath` and enforce
    the sensitive credential denylist. Raises `PathAccessError` on any violation."""
    raw = str(path or "").strip()
    if not raw or "\x00" in raw:
        raise PathAccessError("empty or invalid path")

    roots = _resolve_allowed_roots(allowed_roots)
    if not roots:
        raise PathAccessError("no valid allowed_roots configured")

    real_str = os.path.realpath(os.path.expanduser(raw))
    real_path = Path(real_str)

    # 1. Always enforce sensitive directory/file denylist first (even if inside an allowed root)
    blocked_reason = _is_blocked_secret_path(real_path)
    if blocked_reason:
        raise PathAccessError(f"access denied ({blocked_reason}): {path}")

    # 2. Strict realpath containment within at least one allowed root
    contained = False
    for root in roots:
        try:
            real_path.relative_to(root)
            contained = True
            break
        except ValueError:
            continue
    if not contained:
        raise PathAccessError(f"path escapes allowed roots: {path}")

    if not real_path.exists():
        raise FileNotFoundError(f"file not found: {real_path}")
    if not real_path.is_file():
        raise PathAccessError(f"not a regular file: {real_path}")

    return real_path


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


# ---------- Unified Diff Parser ----------


def parse_unified_diff(
    diff_text: str,
    *,
    max_files: int = DEFAULT_MAX_DIFF_FILES,
    max_file_bytes: int = DEFAULT_MAX_FILE_DIFF_BYTES,
) -> tuple[list[dict[str, Any]], bool]:
    """Parse `git diff` output into structured per-file entries:
    `[{"path", "old_path", "status", "patch", "additions", "deletions", "truncated"}]`.
    Returns `(files, was_truncated)`.
    """
    if not diff_text:
        return [], False

    raw_sections = re.split(r"(?m)^(?=diff --git )", diff_text)
    files: list[dict[str, Any]] = []
    any_truncated = False

    for section in raw_sections:
        if not section.startswith("diff --git "):
            continue
        if len(files) >= max_files:
            any_truncated = True
            break

        lines = section.splitlines()
        header = lines[0]
        # Extract a/... b/... fallback paths from diff --git header
        hm = re.match(r'^diff --git (?:"?a/(.*?)"?) (?:"?b/(.*?)"?)$', header)
        old_path = hm.group(1) if hm else ""
        new_path = hm.group(2) if hm else ""
        status = "modified"
        additions = 0
        deletions = 0

        for ln in lines[1:]:
            if ln.startswith("new file mode "):
                status = "added"
            elif ln.startswith("deleted file mode "):
                status = "deleted"
            elif ln.startswith("rename from "):
                status = "renamed"
                old_path = ln[len("rename from "):].strip()
            elif ln.startswith("rename to "):
                status = "renamed"
                new_path = ln[len("rename to "):].strip()
            elif ln.startswith("--- a/"):
                old_path = ln[6:].strip()
            elif ln.startswith("+++ b/"):
                new_path = ln[6:].strip()
            elif ln.startswith("+") and not ln.startswith("+++ "):
                additions += 1
            elif ln.startswith("-") and not ln.startswith("--- "):
                deletions += 1

        patch_bytes = section.encode("utf-8", errors="replace")
        file_truncated = False
        patch_str = section
        if len(patch_bytes) > max_file_bytes:
            patch_str = patch_bytes[:max_file_bytes].decode("utf-8", errors="ignore") + "\n... [patch truncated]\n"
            file_truncated = True
            any_truncated = True

        display_path = new_path if status != "deleted" else (old_path or new_path)
        files.append({
            "path": display_path,
            "old_path": old_path if status == "renamed" and old_path != new_path else None,
            "status": status,
            "patch": patch_str,
            "additions": additions,
            "deletions": deletions,
            "truncated": file_truncated,
        })

    return files, any_truncated


def detect_image_magic_mime(header: bytes) -> Optional[str]:
    """Verify raster image magic bytes and return the canonical MIME type, or None."""
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(header) >= 12 and header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    return None


# ---------- SessionInspector ----------


class SessionInspector:
    """Inspector service aligning with `GET /api/sessions/<name>/inspector` and
    `GET /api/files/content`."""

    def __init__(
        self,
        *,
        max_diff_bytes: int = DEFAULT_MAX_DIFF_BYTES,
        max_file_diff_bytes: int = DEFAULT_MAX_FILE_DIFF_BYTES,
        max_diff_files: int = DEFAULT_MAX_DIFF_FILES,
        max_read_bytes: int = DEFAULT_MAX_READ_BYTES,
        git_timeout: float = DEFAULT_GIT_TIMEOUT_SECS,
    ):
        self.max_diff_bytes = max(4096, int(max_diff_bytes))
        self.max_file_diff_bytes = max(1024, int(max_file_diff_bytes))
        self.max_diff_files = max(1, int(max_diff_files))
        self.max_read_bytes = max(1024, int(max_read_bytes))
        self.git_timeout = float(git_timeout)

    def read_safe_file(
        self,
        path: str | Path,
        allowed_roots: Sequence[str | Path],
        *,
        max_bytes: Optional[int] = None,
    ) -> dict[str, Any]:
        """Safely read a whitelisted file after `realpath` and secret-denylist checks.

        Returns `{"path", "name", "size", "sha256", "content", "truncated", "line_count", "mtime"}`.
        Raises `PathAccessError` (subclass of `PermissionError`) on traversal or secret access.
        """
        real_path = validate_safe_file_path(path, allowed_roots)
        limit = self.max_read_bytes if max_bytes is None else max(1, int(max_bytes))

        st = real_path.stat()
        digest = _sha256_file(real_path)
        with open(real_path, "rb") as fh:
            raw = fh.read(limit + 1)
        truncated = len(raw) > limit
        if truncated:
            raw = raw[:limit]
        text = raw.decode("utf-8", errors="replace")
        mtime_iso = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(timespec="seconds")

        return {
            "path": str(real_path),
            "name": real_path.name,
            "size": st.st_size,
            "sha256": digest,
            "content": text,
            "truncated": truncated,
            "line_count": len(text.splitlines()),
            "mtime": mtime_iso,
        }

    def read_safe_image(
        self,
        path: str | Path,
        allowed_roots: Sequence[str | Path],
        *,
        max_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
    ) -> dict[str, Any]:
        """Safely read a whitelisted raster image file (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`).

        Strictly rejects `..` traversal segments, symlinks, non-image extensions, credential
        directories/filenames, oversized files, and payloads whose magic bytes do not match a
        supported raster image format.
        """
        raw = str(path or "").strip()
        if not raw or "\x00" in raw:
            raise PathAccessError("empty or invalid image path")

        expanded = Path(os.path.expanduser(raw))
        if ".." in expanded.parts:
            raise PathAccessError(f"path traversal '..' is forbidden: {path}")
        ext = expanded.suffix.lower()
        if ext not in ALLOWED_IMAGE_EXTENSIONS:
            raise PathAccessError(f"unsupported image extension: {ext!r}")
        try:
            if expanded.is_symlink():
                raise PathAccessError(f"symlink image path is forbidden: {path}")
        except OSError as exc:
            raise PathAccessError(f"unable to stat image path: {path}") from exc

        real_path = validate_safe_file_path(expanded, allowed_roots)
        if real_path.suffix.lower() not in ALLOWED_IMAGE_EXTENSIONS:
            raise PathAccessError(f"unsupported resolved image extension: {real_path.suffix!r}")

        limit = max(1024, int(max_bytes))
        open_flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(str(real_path), open_flags)
        except FileNotFoundError:
            raise
        except OSError as exc:
            raise PathAccessError(f"unable to safely open image file: {path}") from exc

        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise PathAccessError(f"not a regular image file: {real_path}")
            if st.st_size <= 0:
                raise PathAccessError(f"empty image file: {real_path}")
            if st.st_size > limit:
                raise PathAccessError(f"image exceeds size limit ({st.st_size} > {limit} bytes)")
            with os.fdopen(os.dup(fd), "rb") as fh:
                data = fh.read(limit + 1)
        finally:
            os.close(fd)

        if len(data) > limit:
            raise PathAccessError(f"image exceeds size limit ({len(data)} > {limit} bytes)")

        mime_type = detect_image_magic_mime(data[:16])
        if mime_type is None:
            raise PathAccessError("file content is not a valid raster image")

        return {
            "path": str(real_path),
            "name": real_path.name,
            "size": len(data),
            "mime_type": mime_type,
            "data": data,
        }

    def get_git_diff(
        self,
        workdir: str | Path,
        *,
        base_ref: str = "HEAD",
        max_bytes: Optional[int] = None,
    ) -> dict[str, Any]:
        """Safely extract `git diff` from `workdir` into structured per-file patches
        with size & timeout protection."""
        cap = self.max_diff_bytes if max_bytes is None else max(1024, int(max_bytes))
        wd = Path(os.path.realpath(os.path.expanduser(str(workdir))))
        if not wd.is_dir():
            return {
                "workdir": str(wd),
                "is_git_repo": False,
                "files": [],
                "total_additions": 0,
                "total_deletions": 0,
                "truncated": False,
                "error": f"working directory not found: {wd}",
            }

        # Verify git repository
        try:
            chk = subprocess.run(
                ["git", "-C", str(wd), "rev-parse", "--is-inside-work-tree"],
                capture_output=True,
                text=True,
                timeout=self.git_timeout,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return {
                "workdir": str(wd),
                "is_git_repo": False,
                "files": [],
                "total_additions": 0,
                "total_deletions": 0,
                "truncated": False,
                "error": str(exc),
            }

        if chk.returncode != 0 or chk.stdout.strip().lower() != "true":
            return {
                "workdir": str(wd),
                "is_git_repo": False,
                "files": [],
                "total_additions": 0,
                "total_deletions": 0,
                "truncated": False,
                "error": None,
            }

        # Validate base_ref against flag injection
        safe_ref = str(base_ref or "").strip()
        if safe_ref.startswith("-"):
            raise ValueError(f"invalid git base_ref: {base_ref!r}")

        # Check if base_ref resolves (unborn HEAD on fresh repo falls back to --cached)
        cmd = ["git", "-C", str(wd), "diff", "--no-ext-diff", "--no-color"]
        if safe_ref:
            try:
                ref_chk = subprocess.run(
                    ["git", "-C", str(wd), "rev-parse", "--verify", "--quiet", safe_ref],
                    capture_output=True,
                    text=True,
                    timeout=self.git_timeout,
                    check=False,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                return {
                    "workdir": str(wd),
                    "is_git_repo": True,
                    "files": [],
                    "total_additions": 0,
                    "total_deletions": 0,
                    "truncated": True,
                    "error": str(exc),
                }
            if ref_chk.returncode == 0:
                cmd.append(safe_ref)
            elif safe_ref == "HEAD":
                cmd.append("--cached")

        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            assert proc.stdout is not None and proc.stderr is not None
            chunks: list[bytes] = []
            err_chunks: list[bytes] = []
            read_total = 0
            err_total = 0
            stream_truncated = False
            timed_out = False
            deadline = time.monotonic() + max(0.01, self.git_timeout)

            if hasattr(os, "set_blocking"):
                os.set_blocking(proc.stdout.fileno(), False)
                os.set_blocking(proc.stderr.fileno(), False)

            sel = selectors.DefaultSelector()
            try:
                sel.register(proc.stdout, selectors.EVENT_READ, "stdout")
                sel.register(proc.stderr, selectors.EVENT_READ, "stderr")

                while sel.get_map():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        timed_out = True
                        break
                    events = sel.select(timeout=remaining)
                    if not events:
                        timed_out = True
                        break
                    for key, _ in events:
                        try:
                            chunk = os.read(key.fd, 65536)
                        except BlockingIOError:
                            continue
                        except OSError:
                            chunk = b""

                        if not chunk:
                            sel.unregister(key.fileobj)
                            continue

                        if key.data == "stdout":
                            need = (cap + 1) - read_total
                            if need > 0:
                                take = chunk[:need]
                                chunks.append(take)
                                read_total += len(take)
                            if read_total > cap:
                                stream_truncated = True
                                break
                        else:
                            if err_total < _MAX_GIT_STDERR_BYTES:
                                take = chunk[: _MAX_GIT_STDERR_BYTES - err_total]
                                err_chunks.append(take)
                                err_total += len(take)
                    if stream_truncated:
                        break
            finally:
                sel.close()
                with contextlib.suppress(OSError):
                    proc.stdout.close()
                with contextlib.suppress(OSError):
                    proc.stderr.close()

            if timed_out or stream_truncated:
                with contextlib.suppress(OSError):
                    proc.kill()
                with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                    proc.wait(timeout=2.0)
                if timed_out:
                    return {
                        "workdir": str(wd),
                        "is_git_repo": True,
                        "files": [],
                        "total_additions": 0,
                        "total_deletions": 0,
                        "truncated": True,
                        "error": "git diff timed out",
                    }
            else:
                wait_rem = max(0.05, deadline - time.monotonic())
                try:
                    proc.wait(timeout=wait_rem)
                except subprocess.TimeoutExpired:
                    with contextlib.suppress(OSError):
                        proc.kill()
                    with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                        proc.wait(timeout=2.0)
                    return {
                        "workdir": str(wd),
                        "is_git_repo": True,
                        "files": [],
                        "total_additions": 0,
                        "total_deletions": 0,
                        "truncated": True,
                        "error": "git diff timed out",
                    }
            err_bytes = b"".join(err_chunks)
        except OSError as exc:
            return {
                "workdir": str(wd),
                "is_git_repo": True,
                "files": [],
                "total_additions": 0,
                "total_deletions": 0,
                "truncated": False,
                "error": str(exc),
            }

        raw_bytes = b"".join(chunks)
        if stream_truncated:
            raw_bytes = raw_bytes[:cap]
        diff_text = raw_bytes.decode("utf-8", errors="replace")

        files, parse_truncated = parse_unified_diff(
            diff_text,
            max_files=self.max_diff_files,
            max_file_bytes=self.max_file_diff_bytes,
        )
        total_add = sum(f["additions"] for f in files)
        total_del = sum(f["deletions"] for f in files)

        err_msg = None
        if not stream_truncated and proc.returncode not in (0, 1):
            err_msg = err_bytes.decode("utf-8", errors="replace").strip() or f"git diff exited {proc.returncode}"

        return {
            "workdir": str(wd),
            "is_git_repo": True,
            "files": files,
            "total_additions": total_add,
            "total_deletions": total_del,
            "truncated": stream_truncated or parse_truncated,
            "error": err_msg,
        }

    def list_report_files(
        self,
        search_dirs: Sequence[str | Path],
        allowed_roots: Sequence[str | Path],
        *,
        max_files: int = 100,
        max_depth: int = 4,
    ) -> list[dict[str, Any]]:
        """List session-associated `.md` report files strictly within `allowed_roots`,
        skipping blocked credential directories and build caches."""
        roots = _resolve_allowed_roots(allowed_roots)
        if not roots:
            return []

        found: list[dict[str, Any]] = []
        seen_real: set[str] = set()

        for sdir in search_dirs:
            if not sdir:
                continue
            base = Path(os.path.realpath(os.path.expanduser(str(sdir))))
            if not base.is_dir():
                continue
            base_depth = len(base.parts)
            for cur_root, dirnames, filenames in os.walk(base, followlinks=False):
                cur_path = Path(cur_root)
                rel_depth = len(cur_path.parts) - base_depth
                # Prune blocked / noisy dirs and enforce max_depth
                dirnames[:] = sorted(
                    d for d in dirnames
                    if d.lower() not in _SCAN_SKIP_DIRS and rel_depth < max_depth
                )
                for fname in sorted(filenames):
                    if not fname.lower().endswith(".md"):
                        continue
                    candidate = cur_path / fname
                    try:
                        real_file = validate_safe_file_path(candidate, roots)
                    except (PathAccessError, OSError):
                        continue
                    real_str = str(real_file)
                    if real_str in seen_real:
                        continue
                    seen_real.add(real_str)
                    try:
                        st = real_file.stat()
                        digest = _sha256_file(real_file)
                    except OSError:
                        continue
                    found.append({
                        "path": real_str,
                        "name": real_file.name,
                        "size": st.st_size,
                        "sha256": digest,
                        "mtime": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(timespec="seconds"),
                    })
                    if len(found) >= max_files:
                        return found

        found.sort(key=lambda item: item["mtime"], reverse=True)
        return found

    def inspect_session(
        self,
        *,
        workdir: Optional[str | Path] = None,
        report_dirs: Sequence[str | Path] = (),
        include_workdir_reports: bool = True,
        allowed_roots: Optional[Sequence[str | Path]] = None,
        live_steps: Optional[Sequence[Mapping[str, Any]]] = None,
        live_subtasks: Optional[Sequence[Mapping[str, Any]]] = None,
    ) -> dict[str, Any]:
        """Build the combined payload for `GET /api/sessions/<name>/inspector`."""
        roots: list[str | Path] = list(allowed_roots) if allowed_roots is not None else []
        if not roots:
            if workdir:
                roots.append(workdir)
            roots.extend(report_dirs)

        diff_info = self.get_git_diff(workdir) if workdir else {
            "workdir": "",
            "is_git_repo": False,
            "files": [],
            "total_additions": 0,
            "total_deletions": 0,
            "truncated": False,
            "error": None,
        }
        search = list(report_dirs)
        if include_workdir_reports and workdir and workdir not in search:
            search.append(workdir)
        reports = self.list_report_files(search, roots) if (roots and search) else []

        return {
            "git_diff": diff_info,
            "report_files": reports,
            "live_steps": [dict(s) for s in (live_steps or [])],
            "live_subtasks": [dict(s) for s in (live_subtasks or [])],
        }
