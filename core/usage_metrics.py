"""Real-time session & daily token / context / cache-hit metrics for AgentSec Daemon.

Strictly aligns with CLI `agentsec status` / `agentsec cost` (`bin/agentsec`, `agents/agy.py`,
`bin/agentsec-agy-statusline`) formulas:
- Cache hit rate: `cache_read / (input + cache_creation + cache_read)` * 100.0 (0..100 float),
  or `None` when prompt tokens == 0.
  - Claude Code: `input_tokens`, `cache_creation_input_tokens` (5m + 1h), `cache_read_input_tokens`,
    deduplicated per streaming `message.id`; subagent transcripts contribute to session totals &
    cache hit rate, while `context_tokens` tracks the main conversation's latest prompt size.
  - agy: SQLite `conversations/<sid>.db` (`steps.metadata` protobuf field 9, deduplicated by
    `resp_id`) or `brain/<sid>/.system_generated/logs/transcript.jsonl` (`PLANNER_RESPONSE`),
    where `input_tokens` is non-cached input and `cache_read_tokens` is cached input
    (`context_tokens = input_tokens + cache_read_tokens`).
  - Codex: `rollout-*-<sid>.jsonl` `event_msg` `token_count` events, where OpenAI's
    `input_tokens` already includes `cached_input_tokens` (normalized to
    `uncached_input = max(0, input_tokens - cached_input_tokens)` and `cache_read = cached_input_tokens`,
    so `cache_read / (uncached_input + cache_read) == cached_input_tokens / input_tokens`),
    and `model_context_window` is read directly when present.
- Never fabricates values: returns `None` whenever no real usage data is available.

Pure Python standard library; zero third-party dependencies.
"""
from __future__ import annotations

import contextlib
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import threading
import time
from typing import Any, Mapping, Optional, Sequence
from urllib.parse import quote as url_quote


# Matches bin/agentsec PRICES (USD per 1M tokens: input, cache_w5m, cache_w1h, cache_read, output)
PRICES: dict[str, list[float]] = {
    "claude-fable-5-1": [10, 12.5, 20, 0.25, 50],
    "claude-mythos-5-1": [10, 12.5, 20, 0.25, 50],
    "claude-fable-5": [10, 12.5, 20, 1, 50],
    "claude-mythos-5": [10, 12.5, 20, 1, 50],
    "claude-opus-5-5": [4, 5, 8, 0.20, 20],
    "claude-opus-5-5 fast": [8, 10, 16, 0.40, 40],
    "claude-opus-5": [5, 6.25, 10, 0.50, 25],
    "claude-opus-5 fast": [10, 12.5, 20, 1, 50],
    "claude-opus-4-8": [5, 6.25, 10, 0.50, 25],
    "claude-opus-4-8 fast": [10, 12.5, 20, 1, 50],
    "claude-opus-4-7": [5, 6.25, 10, 0.50, 25],
    "claude-opus-4-6": [5, 6.25, 10, 0.50, 25],
    "claude-opus-4-5": [5, 6.25, 10, 0.50, 25],
    "claude-opus-4-1": [15, 18.75, 30, 1.50, 75],
    "claude-opus-4": [15, 18.75, 30, 1.50, 75],
    "claude-sonnet-5-5": [2, 2.5, 4, 0.10, 10],
    "claude-sonnet-5": [2, 2.5, 4, 0.20, 10],
    "claude-sonnet-4-6": [3, 3.75, 6, 0.30, 15],
    "claude-sonnet-4-5": [3, 3.75, 6, 0.30, 15],
    "claude-sonnet-4": [3, 3.75, 6, 0.30, 15],
    "claude-haiku-5-5": [0.10, 0.125, 0.20, 0.01, 0.50],
    "claude-haiku-4-5": [1, 1.25, 2, 0.10, 5],
    "gemini-4-neon": [3.00, 3.00, 3.00, 0.15, 15.00],
    "gemini-4-hydrogen": [1.50, 1.50, 1.50, 0.075, 7.50],
    "gemini-4-carbon": [0.50, 0.50, 0.50, 0.025, 3.00],
    "gemini-4-argon": [0.30, 0.30, 0.30, 0.015, 2.50],
}

USAGE_PARTS = 5  # [input, cache_w5m, cache_w1h, cache_read, output]

_EXPLICIT_CTX_WINDOW_RE = re.compile(
    r"(?:\[|\bcontext=)(\d+(?:\.\d+)?)\s*([km])(?:\]|,|[\s)]|$)",
    re.I,
)

# Known model context windows (tokens). Longest prefix match after normalization.
_MODEL_CONTEXT_WINDOWS: list[tuple[str, int]] = [
    ("gemini-4", 1_000_000),
    ("gemini-3", 1_000_000),
    ("gemini-2.5", 1_000_000),
    ("gemini-2", 1_000_000),
    ("gemini-pro-orchestrator", 1_000_000),
    ("gemini neon", 1_000_000),
    ("gemini carbon", 1_000_000),
    ("gemini hydrogen", 1_000_000),
    ("gemini helium", 1_000_000),
    ("gemini argon", 1_000_000),
    ("orchestrator", 1_000_000),
    ("claude-opus", 200_000),
    ("claude-sonnet", 200_000),
    ("claude-haiku", 200_000),
    ("claude-fable", 200_000),
    ("claude-mythos", 200_000),
    ("claude opus", 200_000),
    ("claude sonnet", 200_000),
    ("claude haiku", 200_000),
    ("gpt-4.1", 1_047_576),
    ("gpt-4o", 128_000),
    ("gpt-5.4", 272_000),
    ("gpt-5.3-codex", 272_000),
    ("gpt-5.2-codex", 272_000),
    ("gpt-5.1-codex", 272_000),
    ("gpt-5-codex", 272_000),
    ("gpt-5.6-sol", 272_000),
    ("gpt-6", 272_000),
    ("gpt-5", 400_000),
    ("o4-mini", 200_000),
    ("o3", 200_000),
    ("o1", 200_000),
    ("deepseek", 128_000),
    ("kimi", 256_000),
    ("glm", 128_000),
    ("qwen", 128_000),
]

_CLAUDE_ALIASES = frozenset({"opus", "sonnet", "haiku", "fable", "mythos"})
_UNSAFE_SID_CHARS = frozenset("/\\*?[]#%\x00\n\r")
_BLOCKED_SECRET_DIR_NAMES = frozenset({".ssh", ".aws", ".gnupg", ".kube", ".docker"})
_HIST_MONTH_DIR_RE = re.compile(r"^(\d{4})-(\d{2})$")
_HIST_DAY_DIR_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_HIST_FILE_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[^0-9]|$)")
DEFAULT_TODAY_SUMMARY_TTL_SEC = 30.0
DEFAULT_HISTORY_CACHE_MAX = 256


def safe_int(val: Any, default: int = 0) -> int:
    """Safely parse a non-negative-friendly integer from arbitrary JSON values without raising."""
    if val is None or isinstance(val, bool):
        return default
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        return int(val) if math.isfinite(val) else default
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return default
        try:
            f = float(s)
            return int(f) if math.isfinite(f) else default
        except ValueError:
            return default
    return default


def _is_safe_session_id(session_id: str) -> bool:
    sid = str(session_id or "").strip()
    if not sid or sid in (".", "..") or ".." in sid:
        return False
    return not any(ch in _UNSAFE_SID_CHARS for ch in sid)


def _safe_file_in_roots(path: Optional[Path], allowed_roots: Sequence[Path]) -> Optional[Path]:
    """Resolve `path` via `os.path.realpath` and verify it is a regular file strictly contained
    within at least one existing directory in `allowed_roots` (prevents symlink escapes)."""
    if path is None:
        return None
    raw = str(path)
    if not raw or "\x00" in raw:
        return None
    resolved_roots: list[Path] = []
    for r in allowed_roots:
        if r is None:
            continue
        try:
            rr = Path(os.path.realpath(os.path.expanduser(str(r))))
            if rr.is_dir():
                resolved_roots.append(rr)
        except OSError:
            continue
    if not resolved_roots:
        return None
    try:
        real_path = Path(os.path.realpath(os.path.expanduser(raw)))
    except OSError:
        return None
    if any(part.lower() in _BLOCKED_SECRET_DIR_NAMES for part in real_path.parts):
        return None
    contained = False
    for root in resolved_roots:
        try:
            real_path.relative_to(root)
            contained = True
            break
        except ValueError:
            continue
    if not contained:
        return None
    try:
        if not real_path.is_file():
            return None
    except OSError:
        return None
    return real_path


def calc_cache_hit_pct(inp: int, cache_creation: int, cache_read: int) -> Optional[float]:
    """Return cache hit rate percentage (0.0..100.0, rounded to 1 decimal), or None if no prompt tokens."""
    denom = int(inp or 0) + int(cache_creation or 0) + int(cache_read or 0)
    if denom <= 0:
        return None
    rate = max(0.0, min(1.0, int(cache_read or 0) / denom))
    return round(rate * 100.0, 1)


def calc_context_pct(context_tokens: Optional[int], context_window: Optional[int]) -> Optional[float]:
    """Return context usage percentage (0.0..100.0, rounded to 1 decimal), or None if unknown."""
    if not context_tokens or context_tokens <= 0 or not context_window or context_window <= 0:
        return None
    pct = (context_tokens / context_window) * 100.0
    return round(max(0.0, min(100.0, pct)), 1)


def _read_claude_settings_window(
    settings_path: Optional[Path],
    model: str,
    *,
    allowed_roots: Optional[Sequence[Path]] = None,
) -> Optional[int]:
    if settings_path is None:
        return None
    target = (
        _safe_file_in_roots(settings_path, allowed_roots)
        if allowed_roots is not None
        else (settings_path if settings_path.is_file() else None)
    )
    if target is None:
        return None
    try:
        data = json.loads(target.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return None
    ms = data.get("modelSettings") if isinstance(data, dict) else None
    if not isinstance(ms, dict):
        return None
    clean = re.sub(r"\[[^\]]+\]$", "", str(model or "").strip(), flags=re.I)
    if not clean:
        return None
    for cand in (clean, clean.lower()):
        entry = ms.get(cand)
        if isinstance(entry, dict):
            w = entry.get("autoCompactWindow") or entry.get("contextWindow")
            if isinstance(w, (int, float)) and not isinstance(w, bool) and math.isfinite(float(w)) and w > 0:
                return int(w)
    return None


def resolve_context_window(
    model: Optional[str],
    engine: Optional[str],
    *,
    reported_window: Optional[int] = None,
    claude_settings_path: Optional[Path] = None,
    observed_context_tokens: int = 0,
) -> Optional[int]:
    """Resolve context window size (tokens) for a model/engine, or None when genuinely unknown."""
    if isinstance(reported_window, int) and reported_window > 0:
        return reported_window

    raw_model = str(model or "").strip()
    low_model = raw_model.lower()
    eng = str(engine or "").strip().lower()

    # 1. Explicit annotation in model name (e.g. `opus[1m]`, `gemini-4-neon[context=1m]`)
    if raw_model:
        em = _EXPLICIT_CTX_WINDOW_RE.search(raw_model)
        if em:
            num = float(em.group(1))
            mult = 1_000_000 if em.group(2).lower() == "m" else 1_000
            val = int(round(num * mult))
            if val > 0:
                return val

    # 2. Claude Code per-model autoCompactWindow override in settings.json
    if eng in ("claude", "ttadk") and claude_settings_path is not None:
        sw = _read_claude_settings_window(claude_settings_path, raw_model)
        if sw:
            return sw

    # 3. Known model table (longest prefix match)
    if low_model and low_model != "default":
        base_model = re.sub(r"\[[^\]]+\]$", "", low_model).strip()
        if base_model in _CLAUDE_ALIASES:
            return 1_000_000 if observed_context_tokens > 200_000 else 200_000
        best_len = -1
        best_win: Optional[int] = None
        for prefix, win in _MODEL_CONTEXT_WINDOWS:
            if base_model == prefix or base_model.startswith(prefix) or prefix in base_model:
                if len(prefix) > best_len:
                    best_len = len(prefix)
                    best_win = win
        if best_win is not None:
            # Claude 4/5 models running on a 1M gateway may omit `[1m]` from the transcript model ID
            if best_win == 200_000 and observed_context_tokens > 200_000 and "claude" in base_model:
                return 1_000_000
            return best_win

    # 4. Engine defaults when model is empty / "default"
    if eng == "agy":
        return 1_000_000
    if eng == "claude":
        return 1_000_000 if observed_context_tokens > 200_000 else 200_000
    if eng == "codex":
        return 272_000

    return None


def price_of(
    model: str,
    speed: str = "standard",
    *,
    prices: Optional[Mapping[str, Sequence[float]]] = None,
) -> Optional[Sequence[float]]:
    """Return USD/1M price tuple for model+speed (matches bin/agentsec price_of)."""
    table = prices if prices is not None else PRICES
    low = str(model or "").strip().lower()
    if not low:
        return None
    hits = [k for k in table if not k.endswith(" fast") and (low == k or low.startswith(k + "-"))]
    if not hits:
        return None
    best = max(hits, key=len)
    return table.get(f"{best} fast") if speed == "fast" else table[best]


def cost_of(
    parts: Sequence[int],
    model: str,
    speed: str = "standard",
    *,
    prices: Optional[Mapping[str, Sequence[float]]] = None,
) -> Optional[float]:
    price = price_of(model, speed, prices=prices)
    if price is None:
        return None
    return sum(n * p for n, p in zip(parts, price)) / 1e6


def _local_hour_from_iso(raw_ts: Any) -> str:
    if not raw_ts:
        return "unknown"
    try:
        t = dt.datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=dt.timezone.utc)
        return t.astimezone().strftime("%Y-%m-%dT%H")
    except ValueError:
        return "unknown"


def _local_hour_from_epoch(ts_sec: Optional[int]) -> str:
    if not ts_sec:
        return "unknown"
    try:
        return dt.datetime.fromtimestamp(int(ts_sec), tz=dt.timezone.utc).astimezone().strftime("%Y-%m-%dT%H")
    except (OSError, ValueError, OverflowError):
        return "unknown"


def _in_period(bucket_key: str, since: Optional[dt.datetime] = None, until: Optional[dt.datetime] = None) -> bool:
    hour = bucket_key.split("|", 1)[0]
    if hour == "unknown":
        return since is None and until is None
    try:
        start = dt.datetime.strptime(hour, "%Y-%m-%dT%H").astimezone()
    except ValueError:
        return False
    since_eff = (since.astimezone() if since.tzinfo is None else since).replace(minute=0, second=0, microsecond=0) if since is not None else None
    until_eff = (until.astimezone() if until.tzinfo is None else until) if until is not None else None
    return (since_eff is None or start >= since_eff) and (until_eff is None or start < until_eff)


# ---------- Lightweight Protobuf Decoder for agy SQLite DB ----------


def _pb_decode(buf: bytes) -> Optional[list[tuple[int, int, Any]]]:
    out: list[tuple[int, int, Any]] = []
    i, n = 0, len(buf)
    while i < n:
        tag = shift = 0
        while i < n:
            b = buf[i]
            i += 1
            tag |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
            if shift > 63:
                return None
        fn, wt = tag >> 3, tag & 7
        if fn == 0:
            return None
        if wt == 0:
            val = shift = 0
            while i < n:
                b = buf[i]
                i += 1
                val |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
                if shift > 63:
                    return None
            out.append((fn, 0, val))
        elif wt == 1:
            if i + 8 > n:
                return None
            out.append((fn, 1, int.from_bytes(buf[i : i + 8], "little")))
            i += 8
        elif wt == 2:
            ln = shift = 0
            while i < n:
                b = buf[i]
                i += 1
                ln |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
                if shift > 63:
                    return None
            if i + ln > n:
                return None
            out.append((fn, 2, buf[i : i + ln]))
            i += ln
        elif wt == 5:
            if i + 4 > n:
                return None
            out.append((fn, 5, int.from_bytes(buf[i : i + 4], "little")))
            i += 4
        else:
            return None
    return out


def _pb_str(b: Any) -> str:
    if not isinstance(b, (bytes, bytearray)) or not b:
        return ""
    try:
        s = b.decode("utf-8")
    except UnicodeDecodeError:
        return ""
    return s if all(32 <= ord(ch) < 127 for ch in s) else ""


def _agy_model_map(conn: sqlite3.Connection) -> dict[int, str]:
    models: dict[int, str] = {}
    with contextlib.suppress(sqlite3.Error):
        for (blob,) in conn.execute("SELECT data FROM gen_metadata WHERE data IS NOT NULL"):
            top = _pb_decode(blob)
            if not top:
                continue
            by_fn = {fn: val for fn, wt, val in top if wt == 2 and fn in (1, 3)}
            enum_id: Optional[int] = None
            slug = ""
            if 1 in by_fn:
                for fn, wt, val in (_pb_decode(by_fn[1]) or []):
                    if fn == 4 and wt == 2:
                        for ufn, uwt, uval in (_pb_decode(val) or []):
                            if ufn == 1 and uwt == 0:
                                enum_id = uval
                    elif fn == 19 and wt == 2 and not slug:
                        slug = _pb_str(val)
            if 3 in by_fn:
                for fn, wt, val in (_pb_decode(by_fn[3]) or []):
                    if fn == 28 and wt == 2:
                        s = _pb_str(val)
                        if s:
                            slug = s
            if enum_id is not None and slug:
                models[enum_id] = slug
    return models


# ---------- UsageMetricsCollector (Incremental & Thread-Safe) ----------


def _empty_session_metrics() -> dict[str, Any]:
    return {
        "context_pct": None,
        "context_tokens": None,
        "context_window": None,
        "cache_hit_rate": None,
        "tokens_total": None,
        "token_breakdown": None,
    }


def _claude_response_parts(usage: Mapping[str, Any]) -> list[int]:
    write = safe_int(usage.get("cache_creation_input_tokens"))
    split = usage.get("cache_creation")
    if isinstance(split, dict) and split:
        w1h = safe_int(split.get("ephemeral_1h_input_tokens"))
        w5m = safe_int(split.get("ephemeral_5m_input_tokens"))
        if w5m == 0 and w1h == 0 and write > 0:
            w5m = write
    else:
        w5m, w1h = write, 0
    return [
        safe_int(usage.get("input_tokens")),
        w5m,
        w1h,
        safe_int(usage.get("cache_read_input_tokens")),
        safe_int(usage.get("output_tokens")),
    ]


class UsageMetricsCollector:
    """Thread-safe incremental usage & context collector for `agy`, `claude`, and `codex`."""

    def __init__(
        self,
        *,
        max_cache_entries: int = 512,
        max_history_cache_entries: int = DEFAULT_HISTORY_CACHE_MAX,
        today_summary_ttl_sec: float = DEFAULT_TODAY_SUMMARY_TTL_SEC,
    ):
        self._lock = threading.RLock()
        self._max_cache = max(32, int(max_cache_entries))
        self._max_history_cache = max(32, int(max_history_cache_entries))
        self._today_summary_ttl = max(0.0, float(today_summary_ttl_sec))
        self._agy_db_cache: dict[str, dict[str, Any]] = {}
        self._agy_jsonl_cache: dict[str, dict[str, Any]] = {}
        self._claude_jsonl_cache: dict[str, dict[str, Any]] = {}
        self._codex_jsonl_cache: dict[str, dict[str, Any]] = {}
        self._history_cache: dict[str, tuple[tuple[int, int, int], Optional[tuple[str, str]]]] = {}
        self._claude_proj_dir_cache: dict[str, tuple[int, dict[str, Path]]] = {}
        self._claude_dir_map_cache: dict[str, tuple[tuple[tuple[str, int], ...], dict[str, Path]]] = {}
        self._claude_subagents_cache: dict[tuple[str, tuple[str, ...]], tuple[tuple[int, int, int], list[Path]]] = {}
        self._codex_index_cache: dict[str, tuple[tuple[tuple[str, int], ...], list[tuple[str, Path]]]] = {}
        self._safe_path_cache: dict[
            tuple[str, tuple[str, ...]],
            tuple[Path, str, bool, tuple[int, int], tuple[tuple[str, int, int], ...], tuple[int, int]],
        ] = {}
        self._today_summary_cache: dict[Any, tuple[float, dict[str, Any]]] = {}

    def clear_today_summary_cache(self) -> None:
        """Invalidate the cached `collect_today_summary()` results."""
        with self._lock:
            self._today_summary_cache.clear()

    def clear_caches(self) -> None:
        """Reset all internal caches (useful for unit tests and manual refresh)."""
        with self._lock:
            self._agy_db_cache.clear()
            self._agy_jsonl_cache.clear()
            self._claude_jsonl_cache.clear()
            self._codex_jsonl_cache.clear()
            self._history_cache.clear()
            self._claude_proj_dir_cache.clear()
            self._claude_dir_map_cache.clear()
            self._claude_subagents_cache.clear()
            self._codex_index_cache.clear()
            self._safe_path_cache.clear()
            self._today_summary_cache.clear()

    def _trim_cache(self, cache: dict[Any, Any], max_entries: Optional[int] = None) -> None:
        limit = self._max_cache if max_entries is None else max(1, int(max_entries))
        if len(cache) > limit:
            # Drop oldest inserted keys
            excess = len(cache) - limit
            for k in list(cache.keys())[:excess]:
                cache.pop(k, None)

    def _resolve_safe_file_cached(
        self,
        path: Optional[Path],
        allowed_roots: Sequence[Path],
    ) -> tuple[Optional[Path], Optional[os.stat_result]]:
        """Symlink-safe file check that avoids redundant `realpath` calls for already-validated
        non-symlink regular files whose root, intermediate directory chain, and file `(dev, ino)`
        have not changed (blocks both leaf and parent-directory symlink swaps)."""
        if path is None:
            return None, None
        raw = str(path)
        if not raw or "\x00" in raw:
            return None, None
        roots_key = tuple(str(r) for r in allowed_roots if r is not None)
        cache_key = (raw, roots_key)
        expanded_raw = os.path.normpath(os.path.expanduser(raw))
        with self._lock:
            cached = self._safe_path_cache.get(cache_key)
        if cached is not None:
            cached_real, r_norm_str, r_lstat_is_dir, r_dev_ino, inter_checks, file_dev_ino = cached
            try:
                r_st = os.lstat(r_norm_str) if r_lstat_is_dir else os.stat(r_norm_str)
                if stat.S_ISDIR(r_st.st_mode) and (r_st.st_dev, r_st.st_ino) == r_dev_ino:
                    chain_ok = True
                    for d_path, d_dev, d_ino in inter_checks:
                        d_st = os.lstat(d_path)
                        if not stat.S_ISDIR(d_st.st_mode) or (d_st.st_dev, d_st.st_ino) != (d_dev, d_ino):
                            chain_ok = False
                            break
                    if chain_ok:
                        lst = os.lstat(expanded_raw)
                        if stat.S_ISREG(lst.st_mode) and (lst.st_dev, lst.st_ino) == file_dev_ino:
                            return cached_real, lst
            except OSError:
                pass
            with self._lock:
                self._safe_path_cache.pop(cache_key, None)

        safe_p = _safe_file_in_roots(path, allowed_roots)
        if safe_p is None:
            return None, None
        try:
            raw_parts = Path(os.path.expanduser(raw)).parts
            lst = os.lstat(expanded_raw)
            safe_st = safe_p.stat()
            if (
                ".." not in raw_parts
                and stat.S_ISREG(lst.st_mode)
                and (lst.st_dev, lst.st_ino) == (safe_st.st_dev, safe_st.st_ino)
            ):
                exp_path = Path(expanded_raw)
                for r in allowed_roots:
                    if r is None:
                        continue
                    r_norm = Path(os.path.normpath(os.path.expanduser(str(r))))
                    try:
                        rel = exp_path.relative_to(r_norm)
                    except ValueError:
                        continue
                    if not rel.parts:
                        continue
                    try:
                        r_lst = os.lstat(str(r_norm))
                        r_lstat_is_dir = stat.S_ISDIR(r_lst.st_mode)
                        r_st = r_lst if r_lstat_is_dir else os.stat(str(r_norm))
                        if not stat.S_ISDIR(r_st.st_mode):
                            continue
                        inter: list[tuple[str, int, int]] = []
                        cur = r_norm
                        inter_ok = True
                        for comp in rel.parts[:-1]:
                            cur = cur / comp
                            cst = os.lstat(str(cur))
                            if not stat.S_ISDIR(cst.st_mode):
                                inter_ok = False
                                break
                            inter.append((str(cur), cst.st_dev, cst.st_ino))
                        if not inter_ok:
                            continue
                        with self._lock:
                            self._safe_path_cache[cache_key] = (
                                safe_p,
                                str(r_norm),
                                r_lstat_is_dir,
                                (r_st.st_dev, r_st.st_ino),
                                tuple(inter),
                                (lst.st_dev, lst.st_ino),
                            )
                            self._trim_cache(self._safe_path_cache, self._max_cache * 2)
                        return safe_p, lst
                    except OSError:
                        continue
            return safe_p, safe_st
        except OSError:
            return None, None

    # ----- Low-level cached readers -----

    def _read_agy_db(self, db_path: Path, *, st: Optional[os.stat_result] = None) -> Optional[dict[str, Any]]:
        try:
            if st is None:
                st = db_path.stat()
            if not stat.S_ISREG(st.st_mode):
                return None
            wal = db_path.with_name(db_path.name + "-wal")
            try:
                wst = wal.stat()
                wal_sig = (wst.st_mtime_ns, wst.st_size)
            except OSError:
                wal_sig = (0, 0)
            sig = (st.st_ino, st.st_mtime_ns, st.st_size, wal_sig[0], wal_sig[1])
        except OSError:
            return None

        key = str(db_path)
        with self._lock:
            cached = self._agy_db_cache.get(key)
            if cached and cached.get("sig") == sig:
                return cached

        buckets: dict[str, list[int]] = {}
        totals = [0] * USAGE_PARTS
        latest_ctx = 0
        latest_model = ""
        seen_resp: set[bytes] = set()
        conn: Optional[sqlite3.Connection] = None
        try:
            uri = f"file:{url_quote(str(db_path), safe='/')}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=0.5)
            models = _agy_model_map(conn)
            for (meta,) in conn.execute("SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx"):
                mfs = _pb_decode(meta)
                if not mfs:
                    continue
                ts_sec: Optional[int] = None
                usage_blob: Optional[bytes] = None
                for fn, wt, val in mfs:
                    if fn == 1 and wt == 2 and ts_sec is None:
                        for tfn, twt, tval in (_pb_decode(val) or []):
                            if tfn == 1 and twt == 0:
                                ts_sec = int(tval)
                                break
                    elif fn == 9 and wt == 2:
                        usage_blob = val
                if not usage_blob:
                    continue
                ufs = _pb_decode(usage_blob)
                if not ufs:
                    continue
                enum_id: Optional[int] = None
                inp = out = cr = 0
                resp_id: Optional[bytes] = None
                for fn, wt, val in ufs:
                    if wt == 0:
                        if fn == 1:
                            enum_id = int(val)
                        elif fn == 2:
                            inp = int(val)
                        elif fn == 3:
                            out = int(val)
                        elif fn == 5:
                            cr = int(val)
                    elif wt == 2 and fn == 7:
                        resp_id = val
                if resp_id:
                    if resp_id in seen_resp:
                        continue
                    seen_resp.add(resp_id)
                if not (inp or out or cr):
                    continue
                model = models.get(enum_id, "") if enum_id is not None else ""
                if model:
                    latest_model = model
                bucket_model = model or (f"agy-model-{enum_id}" if enum_id is not None else "agy")
                hour = _local_hour_from_epoch(ts_sec)
                bkey = f"{hour}|{bucket_model}|standard"
                prev = buckets.get(bkey, [0] * USAGE_PARTS)
                buckets[bkey] = [prev[0] + inp, prev[1], prev[2], prev[3] + cr, prev[4] + out]
                totals[0] += inp
                totals[3] += cr
                totals[4] += out
                if inp or cr:
                    latest_ctx = inp + cr
        except sqlite3.Error:
            return None
        finally:
            if conn is not None:
                with contextlib.suppress(Exception):
                    conn.close()

        rec = {
            "sig": sig,
            "buckets": buckets,
            "totals": totals,
            "latest_ctx": latest_ctx,
            "latest_model": latest_model,
            "has_usage": any(totals),
        }
        with self._lock:
            self._agy_db_cache[key] = rec
            self._trim_cache(self._agy_db_cache)
        return rec

    def _read_agy_jsonl(self, path: Path, *, st: Optional[os.stat_result] = None) -> Optional[dict[str, Any]]:
        try:
            if st is None:
                st = path.stat()
            if not stat.S_ISREG(st.st_mode):
                return None
        except OSError:
            return None

        key = str(path)
        with self._lock:
            seen = self._agy_jsonl_cache.get(key)
            if (
                seen
                and seen["ino"] == st.st_ino
                and seen["mtime_ns"] == st.st_mtime_ns
                and seen["size"] == st.st_size
            ):
                return seen
            if (
                not seen
                or seen["ino"] != st.st_ino
                or seen["offset"] > st.st_size
                or (seen["offset"] == st.st_size and seen["mtime_ns"] != st.st_mtime_ns)
            ):
                seen = {
                    "ino": st.st_ino,
                    "mtime_ns": st.st_mtime_ns,
                    "size": st.st_size,
                    "offset": 0,
                    "buckets": {},
                    "totals": [0] * USAGE_PARTS,
                    "latest_ctx": 0,
                    "latest_model": "",
                    "has_usage": False,
                }
            start_offset = seen["offset"]
            buckets = {k: list(v) for k, v in seen["buckets"].items()}
            totals = list(seen["totals"])
            latest_ctx = int(seen["latest_ctx"])
            latest_model = str(seen["latest_model"])

        try:
            with open(path, "rb") as f:
                f.seek(start_offset)
                raw = f.read(st.st_size - start_offset)
        except OSError:
            return None

        nl = raw.rfind(b"\n")
        if nl == -1:
            return seen
        data = raw[: nl + 1]
        for line in data.splitlines():
            if b'"PLANNER_RESPONSE"' not in line:
                continue
            with contextlib.suppress(ValueError, TypeError):
                e = json.loads(line)
                if not isinstance(e, dict) or e.get("type") != "PLANNER_RESPONSE":
                    continue
                inp = safe_int(e.get("input_tokens"))
                w = safe_int(e.get("cache_creation_tokens") or e.get("cache_creation_input_tokens"))
                cr = safe_int(e.get("cache_read_tokens") or e.get("cache_read_input_tokens"))
                out = safe_int(e.get("output_tokens"))
                if not (inp or w or cr or out):
                    continue
                model = str(e.get("model") or "").strip()
                if model:
                    latest_model = model
                hour = _local_hour_from_iso(e.get("created_at") or e.get("timestamp"))
                bkey = f"{hour}|{model or 'agy'}|standard"
                prev = buckets.get(bkey, [0] * USAGE_PARTS)
                buckets[bkey] = [prev[0] + inp, prev[1] + w, prev[2], prev[3] + cr, prev[4] + out]
                totals[0] += inp
                totals[1] += w
                totals[3] += cr
                totals[4] += out
                if inp or w or cr:
                    latest_ctx = inp + w + cr

        rec = {
            "ino": st.st_ino,
            "mtime_ns": st.st_mtime_ns,
            "size": st.st_size,
            "offset": start_offset + len(data),
            "buckets": buckets,
            "totals": totals,
            "latest_ctx": latest_ctx,
            "latest_model": latest_model,
            "has_usage": any(totals),
        }
        with self._lock:
            self._agy_jsonl_cache[key] = rec
            self._trim_cache(self._agy_jsonl_cache)
        return rec

    def _read_claude_jsonl(self, path: Path, *, st: Optional[os.stat_result] = None) -> Optional[dict[str, Any]]:
        try:
            if st is None:
                st = path.stat()
            if not stat.S_ISREG(st.st_mode):
                return None
        except OSError:
            return None

        key = str(path)
        with self._lock:
            seen = self._claude_jsonl_cache.get(key)
            if (
                seen
                and seen["ino"] == st.st_ino
                and seen["mtime_ns"] == st.st_mtime_ns
                and seen["size"] == st.st_size
            ):
                return seen
            if (
                not seen
                or seen["ino"] != st.st_ino
                or seen["offset"] > st.st_size
                or (seen["offset"] == st.st_size and seen["mtime_ns"] != st.st_mtime_ns)
            ):
                seen = {
                    "ino": st.st_ino,
                    "mtime_ns": st.st_mtime_ns,
                    "size": st.st_size,
                    "offset": 0,
                    "buckets": {},
                    "totals": [0] * USAGE_PARTS,
                    "last_id": None,
                    "last_key": None,
                    "last": [0] * USAGE_PARTS,
                    "latest_ctx": 0,
                    "latest_model": "",
                    "has_usage": False,
                }
            start_offset = seen["offset"]
            buckets = {k: list(v) for k, v in seen["buckets"].items()}
            last_id = seen["last_id"]
            last_key = seen["last_key"]
            last = list(seen["last"])
            latest_ctx = int(seen["latest_ctx"])
            latest_model = str(seen["latest_model"])

        try:
            with open(path, "rb") as f:
                f.seek(start_offset)
                raw = f.read(st.st_size - start_offset)
        except OSError:
            return None

        nl = raw.rfind(b"\n")
        if nl == -1:
            return seen
        data = raw[: nl + 1]
        for line in data.splitlines():
            if b'"usage"' not in line:
                continue
            with contextlib.suppress(ValueError, TypeError):
                e = json.loads(line)
                if not isinstance(e, dict) or e.get("type") != "assistant":
                    continue
                m = e.get("message")
                if not isinstance(m, dict) or not isinstance(m.get("usage"), dict):
                    continue
                use = _claude_response_parts(m["usage"])
                model = str(m.get("model") or "unknown")
                speed = str((m.get("usage") or {}).get("speed") or "standard")
                hour = _local_hour_from_iso(e.get("timestamp"))
                bkey = f"{hour}|{model}|{speed}"
                if m.get("id") and m.get("id") == last_id and last_key in buckets:
                    buckets[last_key] = [t - l for t, l in zip(buckets[last_key], last)]
                buckets[bkey] = [t + u for t, u in zip(buckets.get(bkey, [0] * USAGE_PARTS), use)]
                last_id, last_key, last = m.get("id"), bkey, use
                if model and model != "unknown":
                    latest_model = model
                prompt_tok = use[0] + use[1] + use[2] + use[3]
                if prompt_tok > 0:
                    latest_ctx = prompt_tok

        totals = [0] * USAGE_PARTS
        for v in buckets.values():
            totals = [t + u for t, u in zip(totals, v)]

        rec = {
            "ino": st.st_ino,
            "mtime_ns": st.st_mtime_ns,
            "size": st.st_size,
            "offset": start_offset + len(data),
            "buckets": buckets,
            "totals": totals,
            "last_id": last_id,
            "last_key": last_key,
            "last": last,
            "latest_ctx": latest_ctx,
            "latest_model": latest_model,
            "has_usage": any(totals),
        }
        with self._lock:
            self._claude_jsonl_cache[key] = rec
            self._trim_cache(self._claude_jsonl_cache)
        return rec

    def _read_codex_jsonl(self, path: Path, *, st: Optional[os.stat_result] = None) -> Optional[dict[str, Any]]:
        try:
            if st is None:
                st = path.stat()
            if not stat.S_ISREG(st.st_mode):
                return None
        except OSError:
            return None

        key = str(path)
        with self._lock:
            seen = self._codex_jsonl_cache.get(key)
            if (
                seen
                and seen["ino"] == st.st_ino
                and seen["mtime_ns"] == st.st_mtime_ns
                and seen["size"] == st.st_size
            ):
                return seen
            if (
                not seen
                or seen["ino"] != st.st_ino
                or seen["offset"] > st.st_size
                or (seen["offset"] == st.st_size and seen["mtime_ns"] != st.st_mtime_ns)
            ):
                seen = {
                    "ino": st.st_ino,
                    "mtime_ns": st.st_mtime_ns,
                    "size": st.st_size,
                    "offset": 0,
                    "buckets": {},
                    "totals": [0] * USAGE_PARTS,
                    "prev_cum": (0, 0, 0),  # (uncached_in, cached_in, out)
                    "latest_ctx": 0,
                    "latest_model": "",
                    "reported_window": None,
                    "has_usage": False,
                }
            start_offset = seen["offset"]
            buckets = {k: list(v) for k, v in seen["buckets"].items()}
            totals = list(seen["totals"])
            prev_uncached, prev_cached, prev_out = seen["prev_cum"]
            latest_ctx = int(seen["latest_ctx"])
            latest_model = str(seen["latest_model"])
            reported_window = seen["reported_window"]

        try:
            with open(path, "rb") as f:
                f.seek(start_offset)
                raw = f.read(st.st_size - start_offset)
        except OSError:
            return None

        nl = raw.rfind(b"\n")
        if nl == -1:
            return seen
        data = raw[: nl + 1]
        for line in data.splitlines():
            if b'"token_count"' not in line and b'"session_meta"' not in line and b'"turn_context"' not in line:
                continue
            with contextlib.suppress(ValueError, TypeError):
                e = json.loads(line)
                if not isinstance(e, dict):
                    continue
                etype = str(e.get("type") or "").lower()
                payload = e.get("payload")
                if etype in ("session_meta", "turn_context") and isinstance(payload, dict):
                    m = str(payload.get("model") or "").strip()
                    if m:
                        latest_model = m
                    continue
                if etype != "event_msg" or not isinstance(payload, dict):
                    continue
                if str(payload.get("type") or "").lower() != "token_count":
                    continue
                info = payload.get("info")
                if not isinstance(info, dict):
                    continue
                cw = info.get("model_context_window")
                if isinstance(cw, (int, float)) and not isinstance(cw, bool) and math.isfinite(float(cw)) and cw > 0:
                    reported_window = int(cw)
                last_u = info.get("last_token_usage")
                if isinstance(last_u, dict):
                    li = safe_int(last_u.get("input_tokens"))
                    lc = safe_int(last_u.get("cached_input_tokens"))
                    if li or lc:
                        latest_ctx = max(li, lc)
                tot_u = info.get("total_token_usage")
                if isinstance(tot_u, dict):
                    ti = safe_int(tot_u.get("input_tokens"))
                    tc = safe_int(tot_u.get("cached_input_tokens"))
                    to = safe_int(tot_u.get("output_tokens"))
                    uncached = max(0, ti - tc)
                    if uncached or tc or to:
                        d_un = max(0, uncached - prev_uncached)
                        d_ca = max(0, tc - prev_cached)
                        d_out = max(0, to - prev_out)
                        if d_un or d_ca or d_out:
                            hour = _local_hour_from_iso(e.get("timestamp"))
                            bkey = f"{hour}|{latest_model or 'codex'}|standard"
                            prev = buckets.get(bkey, [0] * USAGE_PARTS)
                            buckets[bkey] = [prev[0] + d_un, 0, 0, prev[3] + d_ca, prev[4] + d_out]
                        prev_uncached = max(prev_uncached, uncached)
                        prev_cached = max(prev_cached, tc)
                        prev_out = max(prev_out, to)
                        totals = [prev_uncached, 0, 0, prev_cached, prev_out]
                elif isinstance(last_u, dict):
                    li = safe_int(last_u.get("input_tokens"))
                    lc = safe_int(last_u.get("cached_input_tokens"))
                    lo = safe_int(last_u.get("output_tokens"))
                    uncached = max(0, li - lc)
                    if uncached or lc or lo:
                        hour = _local_hour_from_iso(e.get("timestamp"))
                        bkey = f"{hour}|{latest_model or 'codex'}|standard"
                        prev = buckets.get(bkey, [0] * USAGE_PARTS)
                        buckets[bkey] = [prev[0] + uncached, 0, 0, prev[3] + lc, prev[4] + lo]
                        totals[0] += uncached
                        totals[3] += lc
                        totals[4] += lo

        rec = {
            "ino": st.st_ino,
            "mtime_ns": st.st_mtime_ns,
            "size": st.st_size,
            "offset": start_offset + len(data),
            "buckets": buckets,
            "totals": totals,
            "prev_cum": (prev_uncached, prev_cached, prev_out),
            "latest_ctx": latest_ctx,
            "latest_model": latest_model,
            "reported_window": reported_window,
            "has_usage": any(totals) or latest_ctx > 0,
        }
        with self._lock:
            self._codex_jsonl_cache[key] = rec
            self._trim_cache(self._codex_jsonl_cache)
        return rec

    # ----- Path discovery helpers (mtime-cached & symlink-safe) -----

    def _claude_dir_map(self, cdir: Path) -> dict[str, Path]:
        """Return `{session_id: real_path}` for `cdir/projects/*/*.jsonl`, cached by subdir mtime_ns."""
        projects = cdir / "projects"
        if not projects.is_dir():
            return {}
        try:
            real_cdir = Path(os.path.realpath(str(cdir)))
        except OSError:
            return {}
        key = str(real_cdir / "projects")
        dir_sigs: list[tuple[str, int]] = []
        per_dir: list[dict[str, Path]] = []
        try:
            with os.scandir(projects) as it:
                subdirs = sorted((e for e in it if e.is_dir(follow_symlinks=False)), key=lambda e: e.name)
        except OSError:
            return {}
        for d in subdirs:
            try:
                mtime_ns = d.stat().st_mtime_ns
            except OSError:
                continue
            dir_sigs.append((d.path, mtime_ns))
            with self._lock:
                cached = self._claude_proj_dir_cache.get(d.path)
            if cached and cached[0] == mtime_ns:
                per_dir.append(cached[1])
                continue
            found: dict[str, Path] = {}
            with contextlib.suppress(OSError):
                with os.scandir(d.path) as fit:
                    for f in fit:
                        if not f.name.endswith(".jsonl"):
                            continue
                        safe_p = _safe_file_in_roots(Path(f.path), [real_cdir])
                        if safe_p is not None:
                            found[f.name[:-6]] = safe_p
            with self._lock:
                self._claude_proj_dir_cache[d.path] = (mtime_ns, found)
                self._trim_cache(self._claude_proj_dir_cache)
            per_dir.append(found)
        sig_tuple = tuple(dir_sigs)
        with self._lock:
            prev = self._claude_dir_map_cache.get(key)
            if prev and prev[0] == sig_tuple:
                return prev[1]
        merged: dict[str, Path] = {}
        for dmap in per_dir:
            for sid_k, p in dmap.items():
                if sid_k not in merged:
                    merged[sid_k] = p
        with self._lock:
            self._claude_dir_map_cache[key] = (sig_tuple, merged)
            self._trim_cache(self._claude_dir_map_cache)
        return merged

    def _find_claude_main(self, session_id: str, claude_dirs: Sequence[Path]) -> Optional[Path]:
        if not _is_safe_session_id(session_id):
            return None
        for cdir in claude_dirs:
            hit = self._claude_dir_map(cdir).get(session_id)
            if hit is not None:
                return hit
        return None

    def _codex_dir_index(self, cdir: Path) -> list[tuple[str, Path]]:
        """Return sorted list of `(filename, real_path)` under `cdir/sessions`, cached by dir mtimes."""
        sessions = cdir / "sessions"
        if not sessions.is_dir():
            return []
        try:
            real_cdir = Path(os.path.realpath(str(cdir)))
            real_sessions = Path(os.path.realpath(str(sessions)))
            real_sessions.relative_to(real_cdir)
        except (OSError, ValueError):
            return []

        dir_sigs: list[tuple[str, int]] = []
        dirs_to_walk: list[str] = [str(real_sessions)]
        while dirs_to_walk:
            cur = dirs_to_walk.pop()
            try:
                st = os.stat(cur)
                dir_sigs.append((cur, st.st_mtime_ns))
                with os.scandir(cur) as it:
                    for entry in it:
                        if entry.is_dir(follow_symlinks=False):
                            dirs_to_walk.append(entry.path)
            except OSError:
                continue
        dir_sigs.sort()
        sig_tuple = tuple(dir_sigs)
        key = str(real_sessions)
        with self._lock:
            cached = self._codex_index_cache.get(key)
            if cached and cached[0] == sig_tuple:
                return cached[1]

        entries: list[tuple[str, Path]] = []
        for dpath, _ in dir_sigs:
            with contextlib.suppress(OSError):
                with os.scandir(dpath) as it:
                    for entry in it:
                        if not entry.name.endswith(".jsonl"):
                            continue
                        safe_p = _safe_file_in_roots(Path(entry.path), [real_cdir])
                        if safe_p is not None:
                            entries.append((entry.name, safe_p))
        entries.sort(key=lambda item: str(item[1]))
        with self._lock:
            self._codex_index_cache[key] = (sig_tuple, entries)
            self._trim_cache(self._codex_index_cache)
        return entries

    def _find_codex_rollout(self, session_id: str, codex_dirs: Sequence[Path]) -> Optional[Path]:
        if not _is_safe_session_id(session_id):
            return None
        suffix = f"-{session_id}.jsonl"
        for cdir in codex_dirs:
            entries = self._codex_dir_index(cdir)
            for fname, fpath in reversed(entries):
                if fname.startswith("rollout-") and fname.endswith(suffix):
                    return fpath
            for fname, fpath in reversed(entries):
                if session_id in fname:
                    return fpath
        return None

    def _list_claude_subagents(self, sub_dir: Path, sub_roots: Sequence[Path]) -> list[Path]:
        try:
            sub_st = sub_dir.stat()
            if not stat.S_ISDIR(sub_st.st_mode):
                return []
        except OSError:
            return []
        roots_key = tuple(str(r) for r in sub_roots if r is not None)
        skey = (str(sub_dir), roots_key)
        sub_sig = (sub_st.st_dev, sub_st.st_ino, sub_st.st_mtime_ns)
        is_racy = abs(time.time_ns() - sub_st.st_mtime_ns) < 50_000_000
        with self._lock:
            cached = self._claude_subagents_cache.get(skey)
        if not is_racy and cached and cached[0] == sub_sig:
            return list(cached[1])
        found: list[Path] = []
        with contextlib.suppress(OSError):
            for sf in sorted(sub_dir.glob("*.jsonl")):
                safe_sf = _safe_file_in_roots(sf, sub_roots)
                if safe_sf is not None:
                    found.append(safe_sf)
        post_racy = abs(time.time_ns() - sub_st.st_mtime_ns) < 50_000_000
        with self._lock:
            if post_racy:
                self._claude_subagents_cache.pop(skey, None)
            else:
                self._claude_subagents_cache[skey] = (sub_sig, list(found))
                self._trim_cache(self._claude_subagents_cache)
        return found

    # ----- Session-level collection -----

    def _collect_raw_session(
        self,
        *,
        engine: str,
        session_id: str,
        transcript_path: Optional[Path],
        agy_dir: Path,
        claude_dirs: Sequence[Path],
        codex_dirs: Sequence[Path],
        extra_roots: Sequence[Path] = (),
    ) -> Optional[dict[str, Any]]:
        eng = str(engine or "").strip().lower()
        sid = str(session_id or "").strip()

        # 1. agy
        if eng == "agy":
            db_rec = None
            if _is_safe_session_id(sid):
                db_cand, db_st = self._resolve_safe_file_cached(
                    agy_dir / "conversations" / f"{sid}.db",
                    [agy_dir],
                )
                if db_cand is not None:
                    db_rec = self._read_agy_db(db_cand, st=db_st)
            if db_rec and db_rec.get("has_usage"):
                return {
                    "buckets": db_rec["buckets"],
                    "totals": db_rec["totals"],
                    "latest_ctx": db_rec["latest_ctx"],
                    "latest_model": db_rec["latest_model"],
                    "reported_window": None,
                }
            tpath, tp_st = (
                self._resolve_safe_file_cached(transcript_path, [agy_dir, *extra_roots])
                if transcript_path
                else (None, None)
            )
            if tpath is None and _is_safe_session_id(sid):
                tpath, tp_st = self._resolve_safe_file_cached(
                    agy_dir / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl",
                    [agy_dir],
                )
            if tpath is not None:
                jrec = self._read_agy_jsonl(tpath, st=tp_st)
                if jrec and jrec.get("has_usage"):
                    return {
                        "buckets": jrec["buckets"],
                        "totals": jrec["totals"],
                        "latest_ctx": jrec["latest_ctx"],
                        "latest_model": jrec["latest_model"],
                        "reported_window": None,
                    }
            return None

        # 2. claude / ttadk
        if eng in ("claude", "ttadk"):
            allowed_claude = [*claude_dirs, *extra_roots]
            main, main_st = (
                self._resolve_safe_file_cached(transcript_path, allowed_claude)
                if transcript_path is not None
                else (None, None)
            )
            if main is None:
                main = self._find_claude_main(sid, claude_dirs)
                main_st = None
            if main is None:
                return None
            main_rec = self._read_claude_jsonl(main, st=main_st)
            if not main_rec:
                return None
            merged_buckets = {k: list(v) for k, v in main_rec["buckets"].items()}
            totals = list(main_rec["totals"])
            eff_sid = sid if _is_safe_session_id(sid) else (main.stem if _is_safe_session_id(main.stem) else "")
            if eff_sid:
                sub_dir = main.parent / eff_sid / "subagents"
                sub_roots = [main.parent, *allowed_claude]
                sub_files = self._list_claude_subagents(sub_dir, sub_roots)
                for sf in sub_files:
                    safe_sf, sf_st = self._resolve_safe_file_cached(sf, sub_roots)
                    if safe_sf is None:
                        continue
                    srec = self._read_claude_jsonl(safe_sf, st=sf_st)
                    if not srec:
                        continue
                    for k, v in srec["buckets"].items():
                        merged_buckets[k] = [t + u for t, u in zip(merged_buckets.get(k, [0] * USAGE_PARTS), v)]
                    totals = [t + u for t, u in zip(totals, srec["totals"])]
            if not any(totals) and not main_rec["latest_ctx"]:
                return None
            return {
                "buckets": merged_buckets,
                "totals": totals,
                "latest_ctx": main_rec["latest_ctx"],
                "latest_model": main_rec["latest_model"],
                "reported_window": None,
            }

        # 3. codex
        if eng == "codex":
            allowed_codex = [*codex_dirs, *extra_roots]
            rpath, r_st = (
                self._resolve_safe_file_cached(transcript_path, allowed_codex)
                if transcript_path is not None
                else (None, None)
            )
            if rpath is None:
                rpath = self._find_codex_rollout(sid, codex_dirs)
                r_st = None
            if rpath is None:
                return None
            crec = self._read_codex_jsonl(rpath, st=r_st)
            if not crec or not crec.get("has_usage"):
                return None
            return {
                "buckets": crec["buckets"],
                "totals": crec["totals"],
                "latest_ctx": crec["latest_ctx"],
                "latest_model": crec["latest_model"],
                "reported_window": crec["reported_window"],
            }

        return None

    def collect_session_metrics(
        self,
        *,
        engine: str,
        session_id: str = "",
        model: str = "",
        transcript_path: Optional[Path] = None,
        agy_dir: Path,
        claude_dirs: Sequence[Path],
        codex_dirs: Sequence[Path],
        claude_settings_path: Optional[Path] = None,
        extra_roots: Sequence[Path] = (),
    ) -> dict[str, Any]:
        """Collect per-session context & cache-hit metrics. Returns None fields when no data."""
        raw = self._collect_raw_session(
            engine=engine,
            session_id=session_id,
            transcript_path=transcript_path,
            agy_dir=agy_dir,
            claude_dirs=claude_dirs,
            codex_dirs=codex_dirs,
            extra_roots=extra_roots,
        )
        if raw is None:
            return _empty_session_metrics()

        totals = raw["totals"]
        inp = int(totals[0])
        cache_creation = int(totals[1]) + int(totals[2])
        cache_read = int(totals[3])
        output = int(totals[4])
        total_tokens = inp + cache_creation + cache_read + output

        latest_ctx = int(raw.get("latest_ctx") or 0)
        eff_model = str(raw.get("latest_model") or model or "").strip()
        ctx_tokens = latest_ctx if latest_ctx > 0 else None
        safe_settings = (
            _safe_file_in_roots(claude_settings_path, [*claude_dirs, *extra_roots])
            if claude_settings_path is not None
            else None
        )
        ctx_window = (
            resolve_context_window(
                eff_model or model,
                engine,
                reported_window=raw.get("reported_window"),
                claude_settings_path=safe_settings,
                observed_context_tokens=latest_ctx,
            )
            if ctx_tokens is not None
            else None
        )
        ctx_pct = calc_context_pct(ctx_tokens, ctx_window)
        hit_rate = calc_cache_hit_pct(inp, cache_creation, cache_read)

        return {
            "context_pct": ctx_pct,
            "context_tokens": ctx_tokens,
            "context_window": ctx_window,
            "cache_hit_rate": hit_rate,
            "tokens_total": total_tokens if total_tokens > 0 else None,
            "token_breakdown": (
                {
                    "input_tokens": inp,
                    "cache_creation_tokens": cache_creation,
                    "cache_read_tokens": cache_read,
                    "output_tokens": output,
                }
                if total_tokens > 0
                else None
            ),
        }

    # ----- Global today summary collection -----

    @staticmethod
    def _history_dir_before_cutoff(dir_name: str, cutoff: dt.date) -> bool:
        m_mon = _HIST_MONTH_DIR_RE.match(dir_name)
        if m_mon:
            y, m = int(m_mon.group(1)), int(m_mon.group(2))
            if 1 <= m <= 12:
                return (y, m) < (cutoff.year, cutoff.month)
            return False
        m_day = _HIST_DAY_DIR_RE.match(dir_name)
        if m_day:
            try:
                d = dt.date(int(m_day.group(1)), int(m_day.group(2)), int(m_day.group(3)))
                return d < cutoff
            except ValueError:
                return False
        return False

    @staticmethod
    def _history_file_before_cutoff(file_name: str, cutoff: dt.date) -> bool:
        m_file = _HIST_FILE_DATE_RE.match(file_name)
        if not m_file:
            return False
        try:
            d = dt.date(int(m_file.group(1)), int(m_file.group(2)), int(m_file.group(3)))
            return d < cutoff
        except ValueError:
            return False

    def _archived_history_sessions(
        self,
        home: Path,
        *,
        since_date: Optional[dt.date] = None,
    ) -> list[tuple[str, str]]:
        """Return list of `(session_id, engine_hint)` from `<home>/history/*/*.md` frontmatter.

        Prunes `YYYY-MM` / `YYYY-MM-DD` directories and `YYYY-MM-DD-*` files strictly older than
        `since_date` (defaults to `today - 1 day` for midnight-boundary safety).
        """
        hist_root = home / "history"
        if not hist_root.is_dir():
            return []
        try:
            real_hist = Path(os.path.realpath(str(hist_root)))
        except OSError:
            return []
        if any(part.lower() in _BLOCKED_SECRET_DIR_NAMES for part in real_hist.parts):
            return []
        cutoff = since_date if since_date is not None else (dt.datetime.now().astimezone().date() - dt.timedelta(days=1))
        found: list[tuple[str, str]] = []
        active_keys: set[str] = set()
        hist_prefix = str(real_hist) + os.sep
        with contextlib.suppress(OSError):
            with os.scandir(real_hist) as day_it:
                for day_entry in day_it:
                    if not day_entry.is_dir(follow_symlinks=False):
                        continue
                    if day_entry.name.lower() in _BLOCKED_SECRET_DIR_NAMES:
                        continue
                    if self._history_dir_before_cutoff(day_entry.name, cutoff):
                        continue
                    with contextlib.suppress(OSError):
                        with os.scandir(day_entry.path) as file_it:
                            for f in file_it:
                                if not f.name.endswith(".md") or f.name == "INDEX.md":
                                    continue
                                if self._history_file_before_cutoff(f.name, cutoff):
                                    continue
                                if f.name.lower() in _BLOCKED_SECRET_DIR_NAMES:
                                    continue
                                if f.is_symlink():
                                    safe_f = _safe_file_in_roots(Path(f.path), [real_hist])
                                    if safe_f is None:
                                        continue
                                    try:
                                        st = safe_f.stat()
                                    except OSError:
                                        continue
                                else:
                                    try:
                                        st = f.stat(follow_symlinks=False)
                                        if not stat.S_ISREG(st.st_mode):
                                            continue
                                    except OSError:
                                        continue
                                    safe_f = real_hist / day_entry.name / f.name
                                sig = (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)
                                fkey = str(safe_f)
                                active_keys.add(fkey)
                                with self._lock:
                                    cached = self._history_cache.get(fkey)
                                if cached and cached[0] == sig:
                                    pair = cached[1]
                                else:
                                    pair = None
                                    with contextlib.suppress(OSError, ValueError):
                                        text = safe_f.read_text(encoding="utf-8", errors="replace")
                                        if text.startswith("---\n"):
                                            meta: dict[str, Any] = {}
                                            for line in text.split("\n---\n", 1)[0].splitlines()[1:]:
                                                k, _, v = line.partition(": ")
                                                with contextlib.suppress(ValueError):
                                                    meta[k] = json.loads(v)
                                            sid = str(meta.get("session") or "").strip()
                                            worker = meta.get("worker")
                                            if sid and _is_safe_session_id(sid) and worker not in (None, "subagent"):
                                                eng = str(meta.get("agent") or "").strip().lower()
                                                pair = (sid, eng)
                                    with self._lock:
                                        self._history_cache[fkey] = (sig, pair)
                                        self._trim_cache(self._history_cache, self._max_history_cache)
                                if pair:
                                    found.append(pair)
        # Drop out-of-window entries for this history root so RSS stays bounded across day rollovers
        with self._lock:
            for k in [k for k in self._history_cache if k.startswith(hist_prefix) and k not in active_keys]:
                self._history_cache.pop(k, None)
        return found

    @staticmethod
    def _clone_today_summary(summary: Mapping[str, Any]) -> dict[str, Any]:
        bd = summary.get("token_breakdown_today")
        return {
            "computed_usd": summary.get("computed_usd"),
            "tokens_today": summary.get("tokens_today"),
            "cache_hit_rate": summary.get("cache_hit_rate"),
            "token_breakdown_today": dict(bd) if isinstance(bd, Mapping) else None,
        }

    def collect_today_summary(
        self,
        *,
        home: Path,
        session_sources: Sequence[Mapping[str, Any]],
        agy_dir: Path,
        claude_dirs: Sequence[Path],
        codex_dirs: Sequence[Path],
        custom_prices: Optional[Mapping[str, Sequence[float]]] = None,
        now_dt: Optional[dt.datetime] = None,
        force_refresh: bool = False,
        ttl_sec: Optional[float] = None,
    ) -> dict[str, Any]:
        """Compute today's global token total, cache hit rate, breakdown, and USD spend.

        Matches `bin/agentsec` `spend_today_line()` / `usage_by_owner(since=today)`.
        Results are cached in memory for `today_summary_ttl_sec` (default 30s); pass
        `force_refresh=True` or `ttl_sec=0` (or call `clear_today_summary_cache()`) to bypass.
        """
        now_local = now_dt.astimezone() if now_dt is not None else dt.datetime.now().astimezone()
        today = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
        cutoff_date = (today - dt.timedelta(days=1)).date()
        prices = {**PRICES, **(custom_prices or {})}

        # Deduplicate sessions by canonical key so active + archived never double-count
        seen_ids: set[str] = set()
        seen_paths: set[str] = set()
        candidates: list[tuple[str, str, Optional[Path], Sequence[Path]]] = []
        source_key_parts: list[tuple[str, str, str, str]] = []

        for item in session_sources:
            eng = str(item.get("engine") or "").strip().lower()
            sid = str(item.get("session_id") or "").strip()
            raw_tp = item.get("transcript_path")
            tp = Path(str(raw_tp)) if raw_tp else None
            raw_cdir = str(item.get("codex_dir") or "").strip()
            extra_codex = list(codex_dirs)
            if raw_cdir:
                extra_codex.insert(0, Path(raw_cdir))
            if sid:
                if sid in seen_ids:
                    continue
                seen_ids.add(sid)
            elif tp is not None:
                tp_key = str(tp)
                if tp_key in seen_paths:
                    continue
                seen_paths.add(tp_key)
            else:
                continue
            candidates.append((eng, sid, tp, extra_codex))
            source_key_parts.append((eng, sid, str(tp) if tp is not None else "", raw_cdir))

        eff_ttl = self._today_summary_ttl if ttl_sec is None else max(0.0, float(ttl_sec))
        prices_key = tuple(sorted((str(k), tuple(float(x) for x in v)) for k, v in (custom_prices or {}).items()))
        cache_key = (
            str(home),
            today.strftime("%Y-%m-%d"),
            str(agy_dir),
            tuple(str(d) for d in claude_dirs),
            tuple(str(d) for d in codex_dirs),
            prices_key,
            tuple(sorted(source_key_parts)),
        )
        now_mono = time.monotonic()
        if not force_refresh and eff_ttl > 0.0:
            with self._lock:
                cached_entry = self._today_summary_cache.get(cache_key)
            if cached_entry is not None and (now_mono - cached_entry[0]) < eff_ttl:
                return self._clone_today_summary(cached_entry[1])

        for sid, eng_hint in self._archived_history_sessions(home, since_date=cutoff_date):
            if sid in seen_ids:
                continue
            seen_ids.add(sid)
            candidates.append((eng_hint, sid, None, codex_dirs))

        tot_inp = tot_w5m = tot_w1h = tot_read = tot_out = 0
        total_usd = 0.0
        has_usd = False

        for eng, sid, tp, eff_codex_dirs in candidates:
            raw = None
            if eng in ("agy", "claude", "ttadk", "codex"):
                raw = self._collect_raw_session(
                    engine=eng,
                    session_id=sid,
                    transcript_path=tp,
                    agy_dir=agy_dir,
                    claude_dirs=claude_dirs,
                    codex_dirs=eff_codex_dirs,
                    extra_roots=[home],
                )
            else:
                # Archived session without explicit engine: probe Claude, then agy, then Codex
                for probe_eng in ("claude", "agy", "codex"):
                    raw = self._collect_raw_session(
                        engine=probe_eng,
                        session_id=sid,
                        transcript_path=tp,
                        agy_dir=agy_dir,
                        claude_dirs=claude_dirs,
                        codex_dirs=eff_codex_dirs,
                        extra_roots=[home],
                    )
                    if raw is not None:
                        break
            if raw is None:
                continue
            for bkey, v in (raw.get("buckets") or {}).items():
                if not _in_period(bkey, since=today) or not any(v):
                    continue
                parts = bkey.split("|")
                model = parts[1] if len(parts) > 1 else "unknown"
                speed = parts[2] if len(parts) > 2 else "standard"
                usd = cost_of(v, model, speed, prices=prices)
                if usd is not None:
                    total_usd += usd
                    has_usd = True
                tot_inp += int(v[0])
                tot_w5m += int(v[1])
                tot_w1h += int(v[2])
                tot_read += int(v[3])
                tot_out += int(v[4])

        tot_write = tot_w5m + tot_w1h
        tot_prompt = tot_inp + tot_write + tot_read
        tokens_today = tot_prompt + tot_out
        hit_rate = calc_cache_hit_pct(tot_inp, tot_write, tot_read)

        result = {
            "computed_usd": round(total_usd, 4) if has_usd else None,
            "tokens_today": tokens_today if tokens_today > 0 else None,
            "cache_hit_rate": hit_rate,
            "token_breakdown_today": (
                {
                    "input_tokens": tot_inp,
                    "cache_creation_tokens": tot_write,
                    "cache_read_tokens": tot_read,
                    "output_tokens": tot_out,
                }
                if tokens_today > 0
                else None
            ),
        }
        with self._lock:
            self._today_summary_cache[cache_key] = (time.monotonic(), result)
            self._trim_cache(self._today_summary_cache, 64)
        return self._clone_today_summary(result)
