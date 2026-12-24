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
import os
from pathlib import Path
import re
import sqlite3
import threading
from typing import Any, Mapping, Optional, Sequence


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


def _read_claude_settings_window(settings_path: Optional[Path], model: str) -> Optional[int]:
    if not settings_path or not settings_path.is_file():
        return None
    try:
        data = json.loads(settings_path.read_text(encoding="utf-8", errors="replace"))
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
            if isinstance(w, (int, float)) and w > 0:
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
    return (since is None or start >= since.replace(minute=0, second=0, microsecond=0)) and (
        until is None or start < until
    )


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
    write = int(usage.get("cache_creation_input_tokens") or 0)
    split = usage.get("cache_creation")
    if isinstance(split, dict) and split:
        w1h = int(split.get("ephemeral_1h_input_tokens") or 0)
        w5m = int(split.get("ephemeral_5m_input_tokens") or 0)
    else:
        w5m, w1h = write, 0
    return [
        int(usage.get("input_tokens") or 0),
        w5m,
        w1h,
        int(usage.get("cache_read_input_tokens") or 0),
        int(usage.get("output_tokens") or 0),
    ]


class UsageMetricsCollector:
    """Thread-safe incremental usage & context collector for `agy`, `claude`, and `codex`."""

    def __init__(self, *, max_cache_entries: int = 256):
        self._lock = threading.RLock()
        self._max_cache = max(32, int(max_cache_entries))
        self._agy_db_cache: dict[str, dict[str, Any]] = {}
        self._agy_jsonl_cache: dict[str, dict[str, Any]] = {}
        self._claude_jsonl_cache: dict[str, dict[str, Any]] = {}
        self._codex_jsonl_cache: dict[str, dict[str, Any]] = {}
        self._history_cache: dict[str, tuple[tuple[int, int, int], Optional[tuple[str, str]]]] = {}

    def _trim_cache(self, cache: dict[str, Any]) -> None:
        if len(cache) > self._max_cache:
            # Drop oldest inserted keys
            excess = len(cache) - self._max_cache
            for k in list(cache.keys())[:excess]:
                cache.pop(k, None)

    # ----- Low-level cached readers -----

    def _read_agy_db(self, db_path: Path) -> Optional[dict[str, Any]]:
        if not db_path.is_file():
            return None
        try:
            st = db_path.stat()
            wal = db_path.with_name(db_path.name + "-wal")
            wal_sig = (wal.stat().st_mtime_ns, wal.stat().st_size) if wal.exists() else (0, 0)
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
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=0.5)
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

    def _read_agy_jsonl(self, path: Path) -> Optional[dict[str, Any]]:
        if not path.is_file():
            return None
        try:
            st = path.stat()
        except OSError:
            return None

        key = str(path)
        with self._lock:
            seen = self._agy_jsonl_cache.get(key)
            if seen and seen["ino"] == st.st_ino and seen["offset"] == st.st_size:
                return seen
            if not seen or seen["ino"] != st.st_ino or seen["offset"] > st.st_size:
                seen = {
                    "ino": st.st_ino,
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
            with contextlib.suppress(ValueError):
                e = json.loads(line)
                if not isinstance(e, dict) or e.get("type") != "PLANNER_RESPONSE":
                    continue
                inp = int(e.get("input_tokens") or 0)
                w = int(e.get("cache_creation_tokens") or e.get("cache_creation_input_tokens") or 0)
                cr = int(e.get("cache_read_tokens") or e.get("cache_read_input_tokens") or 0)
                out = int(e.get("output_tokens") or 0)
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

    def _read_claude_jsonl(self, path: Path) -> Optional[dict[str, Any]]:
        if not path.is_file():
            return None
        try:
            st = path.stat()
        except OSError:
            return None

        key = str(path)
        with self._lock:
            seen = self._claude_jsonl_cache.get(key)
            if seen and seen["ino"] == st.st_ino and seen["offset"] == st.st_size:
                return seen
            if not seen or seen["ino"] != st.st_ino or seen["offset"] > st.st_size:
                seen = {
                    "ino": st.st_ino,
                    "offset": 0,
                    "buckets": {},
                    "last_id": None,
                    "last_key": None,
                    "last": [0] * USAGE_PARTS,
                    "latest_ctx": 0,
                    "latest_model": "",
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
            with contextlib.suppress(ValueError):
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

    def _read_codex_jsonl(self, path: Path) -> Optional[dict[str, Any]]:
        if not path.is_file():
            return None
        try:
            st = path.stat()
        except OSError:
            return None

        key = str(path)
        with self._lock:
            seen = self._codex_jsonl_cache.get(key)
            if seen and seen["ino"] == st.st_ino and seen["offset"] == st.st_size:
                return seen
            if not seen or seen["ino"] != st.st_ino or seen["offset"] > st.st_size:
                seen = {
                    "ino": st.st_ino,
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
            with contextlib.suppress(ValueError):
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
                if isinstance(cw, (int, float)) and cw > 0:
                    reported_window = int(cw)
                last_u = info.get("last_token_usage")
                if isinstance(last_u, dict):
                    li = int(last_u.get("input_tokens") or 0)
                    lc = int(last_u.get("cached_input_tokens") or 0)
                    if li or lc:
                        latest_ctx = max(li, lc)
                tot_u = info.get("total_token_usage")
                if isinstance(tot_u, dict):
                    ti = int(tot_u.get("input_tokens") or 0)
                    tc = int(tot_u.get("cached_input_tokens") or 0)
                    to = int(tot_u.get("output_tokens") or 0)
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
                    li = int(last_u.get("input_tokens") or 0)
                    lc = int(last_u.get("cached_input_tokens") or 0)
                    lo = int(last_u.get("output_tokens") or 0)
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

    # ----- Path discovery helpers -----

    @staticmethod
    def _find_claude_main(session_id: str, claude_dirs: Sequence[Path]) -> Optional[Path]:
        if not session_id or any(ch in session_id for ch in ("/", "\\", "..", "*", "?", "[")):
            return None
        for cdir in claude_dirs:
            projects = cdir / "projects"
            if not projects.is_dir():
                continue
            for cand in sorted(projects.glob(f"*/{session_id}.jsonl")):
                if cand.is_file():
                    return cand
        return None

    @staticmethod
    def _find_codex_rollout(session_id: str, codex_dirs: Sequence[Path]) -> Optional[Path]:
        if not session_id or any(ch in session_id for ch in ("/", "\\", "..", "*", "?", "[")):
            return None
        for cdir in codex_dirs:
            sessions = cdir / "sessions"
            if not sessions.is_dir():
                continue
            matches = sorted(sessions.glob(f"*/*/*/rollout-*-{session_id}.jsonl"))
            if not matches:
                matches = sorted(sessions.rglob(f"*{session_id}*.jsonl"))
            for cand in reversed(matches):
                if cand.is_file():
                    return cand
        return None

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
    ) -> Optional[dict[str, Any]]:
        eng = str(engine or "").strip().lower()
        sid = str(session_id or "").strip()

        # 1. agy
        if eng == "agy":
            db_rec = None
            if sid and not any(ch in sid for ch in ("/", "\\", "..")):
                db_path = agy_dir / "conversations" / f"{sid}.db"
                if db_path.is_file():
                    db_rec = self._read_agy_db(db_path)
            if db_rec and db_rec.get("has_usage"):
                return {
                    "buckets": db_rec["buckets"],
                    "totals": db_rec["totals"],
                    "latest_ctx": db_rec["latest_ctx"],
                    "latest_model": db_rec["latest_model"],
                    "reported_window": None,
                }
            tpath = transcript_path
            if (tpath is None or not tpath.is_file()) and sid and not any(ch in sid for ch in ("/", "\\", "..")):
                cand = agy_dir / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
                if cand.is_file():
                    tpath = cand
            if tpath is not None and tpath.is_file():
                jrec = self._read_agy_jsonl(tpath)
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
            main = transcript_path if (transcript_path and transcript_path.is_file()) else self._find_claude_main(sid, claude_dirs)
            if main is None or not main.is_file():
                return None
            main_rec = self._read_claude_jsonl(main)
            if not main_rec:
                return None
            merged_buckets = {k: list(v) for k, v in main_rec["buckets"].items()}
            totals = list(main_rec["totals"])
            eff_sid = sid or main.stem
            sub_dir = main.parent / eff_sid / "subagents"
            if sub_dir.is_dir():
                for sf in sorted(sub_dir.glob("*.jsonl")):
                    srec = self._read_claude_jsonl(sf)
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
            rpath = transcript_path if (transcript_path and transcript_path.is_file()) else self._find_codex_rollout(sid, codex_dirs)
            if rpath is None or not rpath.is_file():
                return None
            crec = self._read_codex_jsonl(rpath)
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
    ) -> dict[str, Any]:
        """Collect per-session context & cache-hit metrics. Returns None fields when no data."""
        raw = self._collect_raw_session(
            engine=engine,
            session_id=session_id,
            transcript_path=transcript_path,
            agy_dir=agy_dir,
            claude_dirs=claude_dirs,
            codex_dirs=codex_dirs,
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
        ctx_window = (
            resolve_context_window(
                eff_model or model,
                engine,
                reported_window=raw.get("reported_window"),
                claude_settings_path=claude_settings_path,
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

    def _archived_history_sessions(self, home: Path) -> list[tuple[str, str]]:
        """Return list of `(session_id, engine_hint)` from `<home>/history/*/*.md` frontmatter."""
        hist_root = home / "history"
        if not hist_root.is_dir():
            return []
        found: list[tuple[str, str]] = []
        with contextlib.suppress(OSError):
            with os.scandir(hist_root) as day_it:
                for day_entry in day_it:
                    if not day_entry.is_dir():
                        continue
                    with contextlib.suppress(OSError):
                        with os.scandir(day_entry.path) as file_it:
                            for f in file_it:
                                if not f.name.endswith(".md") or f.name == "INDEX.md":
                                    continue
                                try:
                                    st = f.stat()
                                    sig = (st.st_ino, st.st_mtime_ns, st.st_size)
                                except OSError:
                                    continue
                                with self._lock:
                                    cached = self._history_cache.get(f.path)
                                if cached and cached[0] == sig:
                                    pair = cached[1]
                                else:
                                    pair = None
                                    with contextlib.suppress(OSError, ValueError):
                                        text = Path(f.path).read_text(encoding="utf-8", errors="replace")
                                        if text.startswith("---\n"):
                                            meta: dict[str, Any] = {}
                                            for line in text.split("\n---\n", 1)[0].splitlines()[1:]:
                                                k, _, v = line.partition(": ")
                                                with contextlib.suppress(ValueError):
                                                    meta[k] = json.loads(v)
                                            sid = str(meta.get("session") or "").strip()
                                            worker = meta.get("worker")
                                            if sid and worker not in (None, "subagent"):
                                                eng = str(meta.get("agent") or "").strip().lower()
                                                pair = (sid, eng)
                                    with self._lock:
                                        self._history_cache[f.path] = (sig, pair)
                                        self._trim_cache(self._history_cache)
                                if pair:
                                    found.append(pair)
        return found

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
    ) -> dict[str, Any]:
        """Compute today's global token total, cache hit rate, breakdown, and USD spend.

        Matches `bin/agentsec` `spend_today_line()` / `usage_by_owner(since=today)`.
        """
        now_local = now_dt.astimezone() if now_dt is not None else dt.datetime.now().astimezone()
        today = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
        prices = {**PRICES, **(custom_prices or {})}

        # Deduplicate sessions by canonical key so active + archived never double-count
        seen_ids: set[str] = set()
        seen_paths: set[str] = set()
        candidates: list[tuple[str, str, Optional[Path], Sequence[Path]]] = []

        for item in session_sources:
            eng = str(item.get("engine") or "").strip().lower()
            sid = str(item.get("session_id") or "").strip()
            raw_tp = item.get("transcript_path")
            tp = Path(str(raw_tp)) if raw_tp else None
            extra_codex = list(codex_dirs)
            if item.get("codex_dir"):
                extra_codex.insert(0, Path(str(item["codex_dir"])))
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

        for sid, eng_hint in self._archived_history_sessions(home):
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

        return {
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
