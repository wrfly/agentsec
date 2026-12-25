"""Structured, lock-safe storage for AgentSec `queue.md` and `notices.md`.

Fully compatible with the real checkbox-free markdown format maintained by
`bin/agentsec`:
- `queue.md` sections: 记录 (ideas) / 搁置 (later/backlog) / 待问 (todo) /
  待答 (doing) / 已处理 (done), plus legacy aliases (`已问未答`, English headings).
- `notices.md` sections: 待办 (open) / 已完成 (done).
- Shared auto-incrementing number sequence (`queue.last`) with configurable
  wrap cap (`queue_max_number`, default 999) skipping all open items across both
  files and retiring reused closed entries to `#<num>@<YYYY-MM-DD>` (or `@old`).
- Cross-process (`fcntl.flock`) + in-process (`threading.RLock`) locking and
  atomic temp-file + `os.replace` writes.
"""
from __future__ import annotations

import contextlib
import datetime as dt
import json
import os
from pathlib import Path
import re
import stat
import threading
import time
import uuid
from typing import Any, Iterator, Optional, Sequence, Union

try:
    import fcntl as _fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    _fcntl = None


# Canonical section keys returned by QueueStore.load_queue():
# "ideas" (记录), "later" (搁置/backlog), "todo" (待问), "doing" (待答), "done" (已处理)
QUEUE_SECTION_ORDER: tuple[str, ...] = ("ideas", "later", "todo", "doing", "done")

QUEUE_SECTIONS: dict[str, tuple[str, str]] = {
    "ideas": ("记录", "Ideas"),
    "later": ("搁置", "Backlog"),
    "todo": ("待问", "To ask"),
    "doing": ("待答", "Waiting"),
    "done": ("已处理", "Done"),
}

QUEUE_ALIASES: dict[str, tuple[str, ...]] = {
    "ideas": ("idea", "notes"),
    "later": ("backlog", "later"),
    "todo": ("todo",),
    "doing": ("已问未答", "doing", "asked"),
    "done": ("已决定",),
}

NOTICE_SECTION_ORDER: tuple[str, ...] = ("open", "done")
NOTICE_SECTIONS: dict[str, tuple[str, str]] = {
    "open": ("待办", "To do"),
    "done": ("已完成", "Done"),
}
NOTICE_ALIASES: dict[str, tuple[str, ...]] = {
    "open": ("未完成", "open", "todo"),
    "done": ("done",),
}

QUEUE_INTRO_ZH = """# 决策队列

秘书维护。worker 的 NEED_DECISION、要用户定的 TODO 先进这里，按重要程度排序，一次只问用户一件。
像 backlog → todo → doing → done：「搁置」用户说以后再说的，不主动问；「待问」接下来一件件问的；
「待答」问过了、等用户回答；「已处理」定了的，新的在上。「记录」是用户只让记下的想法，不是要问的问题。
每条一行 `- #编号 [worker] 问题（高|中|低）`。编号用 `agentsec queue add` 拿，跟着条目走，不改；满上限
（默认 999）后从 1 轮转跳过未处理的号，复用已处理的号时旧条目改为 `#编号@日期`；
在块之间挪用 `agentsec queue move 编号 backlog|todo|doing|done`。用户看着面板用编号回答。
"""

QUEUE_INTRO_EN = """# Decision queue

Kept by the secretary. Workers' NEED_DECISIONs and TODOs the user has to decide land here, most
important first; the user is asked one at a time.
Like backlog -> todo -> doing -> done: Backlog, what the user put off (not asked about); To ask,
asked next, one by one; Waiting, asked and waiting for the answer; Done, decided, newest first.
Ideas holds what the user only asked to note down: not questions.
One line an item: `- #number [worker] question (high|medium|low)`. Numbers come from
`agentsec queue add` and stay with the item; past the cap (default 999) they wrap back to 1,
skipping open items and rewriting reused Done entries to `#number@YYYY-MM-DD`;
`agentsec queue move N backlog|todo|doing|done` moves one. The user answers by number from the panel.
"""

NOTICE_INTRO_ZH = """# 待办事项

秘书维护。要用户去做、但不用用户拍板的事：去某个 worker 窗口说 push、在 VNC 里装扩展、登录一下。
要用户定的仍然进决策队列。每条一行 `- #编号 [worker] 要做什么`；`agentsec notice add` 登记（编号和
决策队列共用一个序列），用户做完 `agentsec notice done 编号`。
"""

NOTICE_INTRO_EN = """# To do

Kept by the secretary: things the user has to do that need no decision (say push in a worker's
window, install the extension over VNC, log in somewhere). Decisions still go to the queue. One line
each, `- #number [worker] what to do`; `agentsec notice add` files one (numbers shared with the
decision queue), `agentsec notice done number` once the user has done it.
"""

# Line-number prefixes left by pasting Read's numbered output ("  12\t"), once per paste.
LINE_NUMBER_RE = re.compile(r"^(?: *\d+\t)+")

# Matches real checkbox-free AgentSec items:
#   - #104 [worker] question（中）
#   - #12@2026-10-20 [worker] 用户答：...
#   - [worker] unnumbered item
#   1. #12 ... / * #12 ... / 0d. ...
# Also tolerates legacy checkbox prefix `- [ ] #104 ...` / `- [x] #104 ...` ONLY when
# immediately followed by `#<num>`, so `[x]` worker tags after `#<num>` are never confused.
_BULLET_RE = re.compile(
    r"^\s*(?:[0-9A-Za-z]{1,4}\.|[-*])\s+"
    r"(?:(?:\[[ xX]\]\s+)?#(\d+)(?:@(\S+))?\s+)?(\S.*)$"
)
# Exact matchers mirroring bin/agentsec for bare vs retired items.
QUEUE_ITEM_RE = re.compile(
    r"^\s*(?:[0-9A-Za-z]{1,4}\.|[-*])\s+(?:(?:\[[ xX]\]\s+)?#(\d+)\s+)?(\S.*)$"
)
RETIRED_ITEM_RE = re.compile(
    r"^\s*(?:[0-9A-Za-z]{1,4}\.|[-*])\s+(?:\[[ xX]\]\s+)?#(\d+)@(\S+)(?:\s+(\S.*))?$"
)

DONE_DATE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})(?:\s+(.*))?$")
ASKED_ON_RE = re.compile(r"(\d{4}-\d{2}-\d{2})\s*(?:已问|asked)[:：]\s*", re.I)
WORKER_TAG_RE = re.compile(r"^\[([^\]]+)\]\s*")
TRAILING_PAREN_RE = re.compile(r"\s*[（(]([^（）()]*)[）)]\s*$")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")

PRIORITY_MAP: dict[str, str] = {
    "高": "high",
    "high": "high",
    "中": "medium",
    "medium": "medium",
    "med": "medium",
    "低": "low",
    "low": "low",
}
PRIORITY_DISPLAY_ZH: dict[str, str] = {"high": "高", "medium": "中", "low": "低"}
PRIORITY_DISPLAY_EN: dict[str, str] = {"high": "high", "medium": "medium", "low": "low"}

_ANSWER_PREFIX_RE = re.compile(r"^(?:用户答|选择框|user\s+answered|choice\s+box)\s*[:：，,]?", re.I)

_PROCESS_LOCK_MAP_GUARD = threading.Lock()
_PROCESS_LOCKS: dict[Path, threading.RLock] = {}
_FLOCK_STATE = threading.local()


def _get_thread_lock(home: Path) -> threading.RLock:
    resolved = home.resolve()
    with _PROCESS_LOCK_MAP_GUARD:
        lock = _PROCESS_LOCKS.get(resolved)
        if lock is None:
            lock = threading.RLock()
            _PROCESS_LOCKS[resolved] = lock
        return lock


def _unique_tmp_path(path: Path) -> Path:
    return path.with_name(
        f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp"
    )


def _atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = _unique_tmp_path(path)
    try:
        tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise


def queue_section_of(heading: str) -> Optional[str]:
    """Map a `## ...` heading to canonical queue section key or None."""
    low = heading.lower()
    for key, words in QUEUE_SECTIONS.items():
        if any(w.lower() in low for w in (*words, *QUEUE_ALIASES[key])):
            return key
    return None


def notice_section_of(heading: str) -> Optional[str]:
    """Map a `## ...` heading to canonical notice section key (`open`/`done`) or None."""
    low = heading.lower()
    for key, words in NOTICE_SECTIONS.items():
        if any(w.lower() in low for w in (*words, *NOTICE_ALIASES[key])):
            return key
    return None


def normalize_section_key(name: str) -> str:
    """Normalize any section name or alias (`backlog`, `搁置`, `todo`, `待问`, etc.) to canonical key."""
    s = str(name or "").strip()
    low = s.lower()
    if low in QUEUE_SECTIONS:
        return low
    for key, words in QUEUE_SECTIONS.items():
        if any(low == w.lower() or w.lower() in low for w in (*words, *QUEUE_ALIASES[key])):
            return key
    raise ValueError(f"unknown queue section: {name!r}")


def _extract_priority(note: str) -> Optional[str]:
    m = re.match(r"^\s*([^\s,，;；]+)", note or "")
    if not m:
        return None
    return PRIORITY_MAP.get(m.group(1).lower())


def _normalize_priority_arg(priority: Optional[str]) -> Optional[str]:
    if priority is None or str(priority).strip() == "":
        return None
    norm = PRIORITY_MAP.get(str(priority).strip().lower())
    if norm is None:
        raise ValueError(f"invalid priority: {priority!r}")
    return norm


def repair_queue_lines(lines: Sequence[str], *, zh: bool = True) -> tuple[list[str], list[str]]:
    """Repair damaged `queue.md` lines (line-number prefixes and duplicated sections).

    Returns `(repaired_lines, problems)` without mutating disk.
    """
    problems: list[str] = []
    out_lines = list(lines)
    numbered = sum(1 for line in out_lines if LINE_NUMBER_RE.match(line))
    if numbered:
        out_lines = [LINE_NUMBER_RE.sub("", line) for line in out_lines]
        problems.append(
            f"{numbered} 行前面有行号" if zh else f"{numbered} lines had line numbers in front"
        )

    heads = [i for i, line in enumerate(out_lines) if line.startswith("## ") and queue_section_of(line)]
    keys = [queue_section_of(out_lines[i]) for i in heads]
    twice = [k for k in QUEUE_SECTION_ORDER if keys.count(k) > 1]
    if not twice:
        return out_lines, problems

    label_idx = 0 if zh else 1
    sep = "、" if zh else ", "
    prefix = "分区重复：" if zh else "sections twice: "
    problems.append(prefix + sep.join(QUEUE_SECTIONS[k][label_idx] for k in twice))

    blocks: dict[str, tuple[str, list[str]]] = {}
    for n, i in enumerate(heads):
        key = keys[n]
        assert key is not None
        end = heads[n + 1] if n + 1 < len(heads) else len(out_lines)
        body = out_lines[i + 1:end]
        while body and not body[0].strip():
            body = body[1:]
        while body and not body[-1].strip():
            body = body[:-1]
        if key not in blocks:
            blocks[key] = (out_lines[i], body)
        elif key == "done":  # newest first
            blocks["done"] = (blocks["done"][0], body + [""] + blocks["done"][1])
        else:
            blocks[key] = (blocks[key][0], blocks[key][1] + body)

    merged = out_lines[:heads[0]]
    for key in QUEUE_SECTION_ORDER:
        if key in blocks:
            head, body = blocks[key]
            merged += [head, ""] + body + ([""] if body else [])
    return merged, problems


def _queue_heading(key: str, *, zh: bool) -> str:
    label = QUEUE_SECTIONS[key][0 if zh else 1]
    if key == "todo":
        return f"## {label}" + ("（按优先级）" if zh else " (by priority)")
    return f"## {label}"


def queue_template(*, zh: bool = True) -> str:
    intro = QUEUE_INTRO_ZH if zh else QUEUE_INTRO_EN
    return intro + "".join(f"\n{_queue_heading(key, zh=zh)}\n" for key in QUEUE_SECTION_ORDER)


def notice_template(*, zh: bool = True) -> str:
    intro = NOTICE_INTRO_ZH if zh else NOTICE_INTRO_EN
    idx = 0 if zh else 1
    return intro + "".join(f"\n## {NOTICE_SECTIONS[key][idx]}\n" for key in NOTICE_SECTION_ORDER)


def normalize_queue_lines(lines: Sequence[str], *, default_zh: bool = True) -> list[str]:
    """Repair lines and ensure all five canonical queue sections exist in order."""
    repaired, _ = repair_queue_lines(lines, zh=default_zh)
    heads = [i for i, line in enumerate(repaired) if line.startswith("## ")]
    old = [i for i in heads if "已问未答" in repaired[i]]
    for i in old:
        repaired[i] = "## 待答"
    if old and heads:
        title = next((i for i, line in enumerate(repaired[:heads[0]]) if line.startswith("# ")), None)
        if title is not None:
            repaired[title:heads[0]] = QUEUE_INTRO_ZH.splitlines() + [""]
    zh = any(CJK_RE.search(repaired[i]) for i in heads) if heads else default_zh

    for key in QUEUE_SECTION_ORDER:
        have = {queue_section_of(line): i for i, line in enumerate(repaired) if line.startswith("## ")}
        if key in have:
            continue
        later = [have[k] for k in QUEUE_SECTION_ORDER[QUEUE_SECTION_ORDER.index(key) + 1:] if k in have]
        at = min(later) if later else len(repaired)
        head = f"## {QUEUE_SECTIONS[key][0 if zh else 1]}"
        repaired[at:at] = [head, ""] if later else ["", head]
    return [line for i, line in enumerate(repaired) if line.strip() or i == 0 or repaired[i - 1].strip()]


def _section_span(lines: list[str], key: str, section_fn) -> tuple[int, int]:
    heads = [i for i, line in enumerate(lines) if line.startswith("## ")]
    at = next(i for i in heads if section_fn(lines[i]) == key)
    end = next((i for i in heads if i > at), len(lines))
    return at, end


def _section_append(lines: list[str], key: str, item_line: str, section_fn, *, done_key: str = "done") -> None:
    at, end = _section_span(lines, key, section_fn)
    if key == done_key:
        lines[at + 1:at + 1] = ["", item_line]
        return
    while end > at + 1 and not lines[end - 1].strip():
        end -= 1
    lines[end:end] = ([""] if end == at + 1 else []) + [item_line]


def _with_asked_date(text: str, *, zh: bool, today: Optional[str] = None) -> str:
    if ASKED_ON_RE.search(text):
        return text
    tag = WORKER_TAG_RE.match(text)
    at = tag.end() if tag else 0
    date_str = today or dt.date.today().isoformat()
    label = "已问：" if zh else "asked: "
    return f"{text[:at]}{date_str} {label}{text[at:]}"


def _without_asked_date(text: str) -> str:
    return ASKED_ON_RE.sub("", text, count=1)


def retire_closed_lines(
    lines: list[str],
    num: Union[int, str],
    section_of,
    *,
    done_key: str = "done",
    fallback_date: Optional[str] = None,
) -> bool:
    """Rewrite closed entries carrying bare `#num` to `#num@YYYY-MM-DD` (or `#num@old`)."""
    target = str(num)
    section: Optional[str] = None
    changed = False
    for i, line in enumerate(lines):
        clean = LINE_NUMBER_RE.sub("", line)
        if clean.startswith("## "):
            section = section_of(clean)
            continue
        if section != done_key:
            continue
        m = QUEUE_ITEM_RE.match(clean)
        if not (m and m.group(1) == target):
            continue
        body = m.group(2).strip()
        tag = WORKER_TAG_RE.match(body)
        prefix, rest = (tag.group(0), body[tag.end():]) if tag else ("", body)
        dm = DONE_DATE_RE.match(rest)
        if dm:
            stamp, rest = dm.group(1), (dm.group(2) or "").strip()
        else:
            stamp = fallback_date or "old"
        lines[i] = f"- #{target}@{stamp} {prefix}{rest}".rstrip()
        changed = True
    return changed


def _match_bullet(clean: str) -> Optional[tuple[Optional[int], Optional[str], str]]:
    rm = RETIRED_ITEM_RE.match(clean)
    if rm:
        return int(rm.group(1)), rm.group(2), (rm.group(3) or "").strip()
    m = _BULLET_RE.match(clean)
    if not m:
        return None
    num = int(m.group(1)) if m.group(1) else None
    archived_date = m.group(2) if m.group(2) else None
    return num, archived_date, m.group(3).strip()


def parse_queue_line(line: str, *, section: Optional[str] = None) -> Optional[dict[str, Any]]:
    """Parse a single `queue.md` item line into the canonical structured dict."""
    clean = LINE_NUMBER_RE.sub("", line).rstrip("\r\n")
    matched = _match_bullet(clean)
    if matched is None:
        return None
    num, archived_date, body = matched

    worker: Optional[str] = None
    tag = WORKER_TAG_RE.match(body)
    if tag:
        worker = tag.group(1)
        body = body[tag.end():]

    asked_at: Optional[str] = None
    priority: Optional[str] = None

    asked = ASKED_ON_RE.match(body)
    if asked:
        asked_at = asked.group(1)
        body = body[asked.end():]
    else:
        pm = TRAILING_PAREN_RE.search(body)
        if pm:
            prio = _extract_priority(pm.group(1))
            if prio is not None:
                priority = prio
                body = body[:pm.start()].rstrip()

    return {
        "num": num,
        "archived_date": archived_date,
        "worker": worker,
        "text": body,
        "priority": priority,
        "asked_at": asked_at,
        "raw_line": clean,
    }


def parse_notice_line(line: str, *, section: Optional[str] = None) -> Optional[dict[str, Any]]:
    """Parse a single `notices.md` item line into a structured dict."""
    clean = LINE_NUMBER_RE.sub("", line).rstrip("\r\n")
    matched = _match_bullet(clean)
    if matched is None:
        return None
    num, archived_date, body = matched

    worker: Optional[str] = None
    tag = WORKER_TAG_RE.match(body)
    if tag:
        worker = tag.group(1)
        body = body[tag.end():]

    done_date: Optional[str] = None
    if section == "done":
        dm = DONE_DATE_RE.match(body)
        if dm:
            done_date = dm.group(1)
            body = (dm.group(2) or "").strip()

    return {
        "num": num,
        "archived_date": archived_date,
        "worker": worker,
        "text": body,
        "done_date": done_date,
        "raw_line": clean,
    }


class QueueStore:
    """Lock-safe, format-compatible reader/writer for AgentSec `queue.md` and `notices.md`."""

    def __init__(
        self,
        home: Union[str, Path],
        *,
        language: Optional[str] = None,
        queue_max_number: Optional[int] = None,
    ) -> None:
        self.home = Path(home)
        self._language_override = language
        self._max_number_override = queue_max_number
        self._thread_lock = _get_thread_lock(self.home)
        self._queue_cache: Optional[tuple[tuple[int, int, int, int, bool], dict[str, list[dict[str, Any]]]]] = None
        self._notices_cache: Optional[tuple[tuple[int, int, int, int], dict[str, list[dict[str, Any]]]]] = None

    @staticmethod
    def _clone_sections(data: dict[str, list[dict[str, Any]]]) -> dict[str, list[dict[str, Any]]]:
        return {k: [dict(item) for item in v] for k, v in data.items()}

    @property
    def queue_path(self) -> Path:
        return self.home / "queue.md"

    @property
    def notices_path(self) -> Path:
        return self.home / "notices.md"

    @property
    def last_number_path(self) -> Path:
        return self.home / "queue.last"

    @property
    def meta_path(self) -> Path:
        return self.home / "queue-meta.json"

    @property
    def config_path(self) -> Path:
        return self.home / "config.json"

    @property
    def lock_path(self) -> Path:
        return self.home / ".queue-store.lock"

    @contextlib.contextmanager
    def _locked(self) -> Iterator[None]:
        self.home.mkdir(parents=True, exist_ok=True)
        resolved = self.home.resolve()
        with self._thread_lock:
            if _fcntl is None:
                yield
                return
            depths: dict[Path, int] = getattr(_FLOCK_STATE, "depths", None)
            if depths is None:
                depths = {}
                _FLOCK_STATE.depths = depths
            depth = depths.get(resolved, 0)
            if depth > 0:
                depths[resolved] = depth + 1
                try:
                    yield
                finally:
                    depths[resolved] = depth
                return
            with self.lock_path.open("a+") as lf:
                _fcntl.flock(lf.fileno(), _fcntl.LOCK_EX)
                depths[resolved] = 1
                try:
                    yield
                finally:
                    depths.pop(resolved, None)
                    _fcntl.flock(lf.fileno(), _fcntl.LOCK_UN)

    def _read_config(self) -> dict[str, Any]:
        if not self.config_path.is_file():
            return {}
        with contextlib.suppress(OSError, ValueError):
            data = json.loads(self.config_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        return {}

    def _is_zh(self) -> bool:
        if self._language_override is not None:
            return self._language_override.lower().startswith("zh")
        lang = str(self._read_config().get("language", "zh") or "zh")
        return lang.lower().startswith("zh")

    def _queue_max_number(self) -> int:
        val = self._max_number_override
        if val is None:
            val = self._read_config().get("queue_max_number", 999)
        if val is None:
            return 999
        try:
            n = int(val)
        except (TypeError, ValueError):
            return 999
        return n if n > 0 else 0

    def _read_meta(self) -> dict[str, Any]:
        if not self.meta_path.is_file():
            return {}
        with contextlib.suppress(OSError, ValueError):
            data = json.loads(self.meta_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        return {}

    def _write_meta(self, meta: dict[str, Any]) -> None:
        _atomic_write_text(self.meta_path, json.dumps(meta, indent=1, ensure_ascii=False) + "\n")

    def _note_added(self, num: int) -> None:
        meta = self._read_meta()
        now = dt.datetime.now().astimezone()
        meta[str(num)] = {"added": now.date().isoformat(), "at": now.isoformat(timespec="seconds")}
        self._write_meta(meta)

    def _note_to_ask(self, num: int) -> None:
        meta = self._read_meta()
        meta.setdefault(str(num), {})["todo_at"] = (
            dt.datetime.now().astimezone().isoformat(timespec="seconds")
        )
        self._write_meta(meta)

    def _forget_number_state(self, num: int) -> None:
        stale_path = self.home / "stale.json"
        if stale_path.is_file():
            with contextlib.suppress(OSError, ValueError):
                told = json.loads(stale_path.read_text(encoding="utf-8"))
                if isinstance(told, dict):
                    dropped = sum(told.pop(k, None) is not None for k in (f"queue:{num}", f"notice:{num}"))
                    if dropped:
                        _atomic_write_text(stale_path, json.dumps(told, indent=1, ensure_ascii=False) + "\n")

        idle_path = self.home / "idle-nudges.json"
        if idle_path.is_file():
            with contextlib.suppress(OSError, ValueError):
                state = json.loads(idle_path.read_text(encoding="utf-8"))
                items = state.get("items") if isinstance(state, dict) else None
                if isinstance(items, list) and num in items:
                    state["items"] = [x for x in items if x != num]
                    _atomic_write_text(idle_path, json.dumps(state, ensure_ascii=False))

    def _backup_damaged_queue(self, raw_lines: Sequence[str]) -> Path:
        backups = self.home / "backups"
        backups.mkdir(parents=True, exist_ok=True)
        keep = backups / f"queue-{dt.datetime.now():%Y%m%d-%H%M%S}.md"
        keep.write_text("\n".join(raw_lines) + "\n", encoding="utf-8")
        return keep

    def _open_queue_numbers(self, lines: Sequence[str]) -> set[int]:
        nums: set[int] = set()
        section: Optional[str] = None
        for line in lines:
            clean = LINE_NUMBER_RE.sub("", line)
            if clean.startswith("## "):
                section = queue_section_of(clean)
                continue
            if section in (None, "done"):
                continue
            m = QUEUE_ITEM_RE.match(clean)
            if m and m.group(1):
                nums.add(int(m.group(1)))
        return nums

    def _open_notice_numbers(self, lines: Sequence[str]) -> set[int]:
        nums: set[int] = set()
        section: Optional[str] = None
        for line in lines:
            clean = LINE_NUMBER_RE.sub("", line)
            if clean.startswith("## "):
                section = notice_section_of(clean)
                continue
            if section != "open":
                continue
            m = QUEUE_ITEM_RE.match(clean)
            if m and m.group(1):
                nums.add(int(m.group(1)))
        return nums

    def _take_number_locked(
        self,
        queue_lines: Optional[Sequence[str]] = None,
        notice_lines: Optional[Sequence[str]] = None,
    ) -> int:
        """Allocate next shared queue/notice number (caller must hold `_locked()`)."""
        if queue_lines is None:
            q_lines = (
                repair_queue_lines(
                    self.queue_path.read_text(encoding="utf-8", errors="replace").splitlines(),
                    zh=self._is_zh(),
                )[0]
                if self.queue_path.is_file()
                else []
            )
        else:
            q_lines = list(queue_lines)

        if notice_lines is None:
            n_lines = (
                self.notices_path.read_text(encoding="utf-8", errors="replace").splitlines()
                if self.notices_path.is_file()
                else []
            )
        else:
            n_lines = list(notice_lines)

        in_use = self._open_queue_numbers(q_lines) | self._open_notice_numbers(n_lines)
        last_num: Optional[int] = None
        with contextlib.suppress(OSError, ValueError):
            last_num = int(self.last_number_path.read_text(encoding="utf-8").strip())

        cap = self._queue_max_number()
        if cap <= 0:
            all_seen = [
                int(m.group(1))
                for line in (*q_lines, *n_lines)
                if (m := QUEUE_ITEM_RE.match(LINE_NUMBER_RE.sub("", line))) and m.group(1)
            ]
            if last_num is not None:
                all_seen.append(last_num)
            n = max(all_seen, default=0) + 1
        else:
            if last_num is None:
                all_seen = [
                    int(m.group(1))
                    for line in (*q_lines, *n_lines)
                    if (m := QUEUE_ITEM_RE.match(LINE_NUMBER_RE.sub("", line))) and m.group(1)
                ]
                last_num = max(all_seen, default=0)
            start = last_num + 1 if 0 <= last_num < cap else 1
            n = None
            for offset in range(cap):
                cand = ((start - 1 + offset) % cap) + 1
                if cand not in in_use:
                    n = cand
                    break
            if n is None:
                n = max(in_use | {cap}) + 1

        _atomic_write_text(self.last_number_path, f"{n}\n")
        return n

    def _retire_closed_in_file_locked(
        self,
        path: Path,
        num: int,
        section_fn,
        *,
        fallback_date: Optional[str] = None,
    ) -> bool:
        if not path.is_file():
            return False
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        if not retire_closed_lines(lines, num, section_fn, fallback_date=fallback_date):
            return False
        _atomic_write_text(path, "\n".join(lines) + "\n")
        if path == self.queue_path:
            self._queue_cache = None
        elif path == self.notices_path:
            self._notices_cache = None
        return True

    def _claim_reused_number_locked(
        self,
        num: int,
        *,
        queue_lines: Optional[list[str]] = None,
        notice_lines: Optional[list[str]] = None,
    ) -> None:
        fallback = (self._read_meta().get(str(num)) or {}).get("added")
        if queue_lines is not None:
            retire_closed_lines(queue_lines, num, queue_section_of, fallback_date=fallback)
        else:
            self._retire_closed_in_file_locked(
                self.queue_path, num, queue_section_of, fallback_date=fallback
            )
        if notice_lines is not None:
            retire_closed_lines(notice_lines, num, notice_section_of, fallback_date=fallback)
        else:
            self._retire_closed_in_file_locked(
                self.notices_path, num, notice_section_of, fallback_date=fallback
            )
        self._forget_number_state(num)
        self._note_added(num)

    # ---------- Public Queue API ----------

    def load_queue(self) -> dict[str, list[dict[str, Any]]]:
        """Load all sections of `queue.md` into structured lists.

        Returns:
            `{"todo": [...], "doing": [...], "later": [...], "ideas": [...], "done": [...]}`
            where each entry has `{num, archived_date, worker, text, priority, asked_at, raw_line}`.
        """
        result: dict[str, list[dict[str, Any]]] = {
            "todo": [],
            "doing": [],
            "later": [],
            "ideas": [],
            "done": [],
        }
        try:
            st = self.queue_path.stat()
            if not stat.S_ISREG(st.st_mode):
                with self._thread_lock:
                    self._queue_cache = None
                return result
        except OSError:
            with self._thread_lock:
                self._queue_cache = None
            return result
        zh = self._is_zh()
        sig = (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size, zh)
        is_racy = abs(time.time_ns() - st.st_mtime_ns) < 50_000_000
        with self._thread_lock:
            cached = self._queue_cache
            if not is_racy and cached is not None and cached[0] == sig:
                return self._clone_sections(cached[1])
        try:
            with open(self.queue_path, "r", encoding="utf-8", errors="replace") as fh:
                fst = os.fstat(fh.fileno())
                raw_text = fh.read()
        except OSError:
            with self._thread_lock:
                self._queue_cache = None
            return result
        lines, _ = repair_queue_lines(raw_text.splitlines(), zh=zh)
        section: Optional[str] = None
        for line in lines:
            if line.startswith("## "):
                section = queue_section_of(line)
                continue
            if section is None:
                continue
            item = parse_queue_line(line, section=section)
            if item is not None:
                result[section].append(item)
        fsig = (fst.st_dev, fst.st_ino, fst.st_mtime_ns, fst.st_size, zh)
        post_racy = abs(time.time_ns() - fst.st_mtime_ns) < 50_000_000
        with self._thread_lock:
            if post_racy:
                self._queue_cache = None
            else:
                self._queue_cache = (fsig, self._clone_sections(result))
        return result

    def add_queue_item(
        self,
        text: str,
        *,
        worker: Optional[str] = None,
        section: str = "todo",
        priority: Optional[str] = None,
        today: Optional[str] = None,
    ) -> dict[str, Any]:
        """Add a new item to `queue.md` with shared numbering, wrap/retirement, and atomic write."""
        clean_text = " ".join(str(text or "").splitlines()).strip()
        if not clean_text:
            raise ValueError("queue item text must not be empty")
        sec_key = normalize_section_key(section)
        prio = _normalize_priority_arg(priority)

        with self._locked():
            zh = self._is_zh()
            if self.queue_path.is_file():
                raw = self.queue_path.read_text(encoding="utf-8", errors="replace").splitlines()
                _, problems = repair_queue_lines(raw, zh=zh)
                if problems:
                    self._backup_damaged_queue(raw)
                lines = normalize_queue_lines(raw, default_zh=zh)
            else:
                lines = normalize_queue_lines(queue_template(zh=zh).splitlines(), default_zh=zh)

            # Detect file's own language from headings for formatting consistency
            heads = [line for line in lines if line.startswith("## ")]
            file_zh = any(CJK_RE.search(h) for h in heads) if heads else zh

            body = clean_text
            if worker:
                w = str(worker).strip().strip("[]")
                if w and not WORKER_TAG_RE.match(body):
                    body = f"[{w}] {body}"

            if prio is not None:
                pm = TRAILING_PAREN_RE.search(body)
                if not (pm and _extract_priority(pm.group(1)) is not None):
                    if file_zh:
                        body = f"{body}（{PRIORITY_DISPLAY_ZH[prio]}）"
                    else:
                        body = f"{body} ({PRIORITY_DISPLAY_EN[prio]})"

            num = self._take_number_locked(queue_lines=lines)
            self._claim_reused_number_locked(num, queue_lines=lines)
            if sec_key == "todo":
                self._note_to_ask(num)

            date_str = today or dt.date.today().isoformat()
            if sec_key == "doing":
                formatted = _with_asked_date(body, zh=file_zh, today=date_str)
            elif sec_key == "done":
                tag = WORKER_TAG_RE.match(body)
                at = tag.end() if tag else 0
                formatted = f"{body[:at]}{date_str} {body[at:]}"
            else:
                formatted = body

            item_line = f"- #{num} {formatted}"
            _section_append(lines, sec_key, item_line, queue_section_of)
            lines = [l for i, l in enumerate(lines) if l.strip() or i == 0 or lines[i - 1].strip()]
            _atomic_write_text(self.queue_path, "\n".join(lines) + "\n")
            self._queue_cache = None

            parsed = parse_queue_line(item_line, section=sec_key)
            assert parsed is not None
            parsed["section"] = sec_key
            return parsed

    def decide_item(
        self,
        num: int,
        answer: str,
        move_to: str = "done",
        *,
        today: Optional[str] = None,
    ) -> dict[str, Any]:
        """Atomically move `#num` to `move_to` (default `done`) with answer note.

        When moving into `done` from an open section, any existing bare `#num`
        already in `done` is automatically retired to `#num@YYYY-MM-DD` (or `@old`).
        """
        target_key = normalize_section_key(move_to)
        target_num = str(int(num))
        clean_answer = " ".join(str(answer or "").splitlines()).strip()

        with self._locked():
            if not self.queue_path.is_file():
                if self.notices_path.is_file():
                    n_lines = self.notices_path.read_text(encoding="utf-8", errors="replace").splitlines()
                    if int(target_num) in self._open_notice_numbers(n_lines):
                        raise ValueError(
                            f"#{target_num} is an open notice in {self.notices_path}, not a queue decision; "
                            f"use complete_notice({target_num})"
                        )
                raise KeyError(f"queue item #{target_num} not found (queue.md does not exist)")

            zh = self._is_zh()
            raw = self.queue_path.read_text(encoding="utf-8", errors="replace").splitlines()
            _, problems = repair_queue_lines(raw, zh=zh)
            if problems:
                self._backup_damaged_queue(raw)
            lines = normalize_queue_lines(raw, default_zh=zh)

            heads = [line for line in lines if line.startswith("## ")]
            file_zh = any(CJK_RE.search(h) for h in heads) if heads else zh

            open_found: list[int] = []
            done_found: list[int] = []
            sec: Optional[str] = None
            for i, line in enumerate(lines):
                if line.startswith("## "):
                    sec = queue_section_of(line)
                    continue
                m = QUEUE_ITEM_RE.match(line)
                if m and m.group(1) == target_num:
                    (done_found if sec == "done" else open_found).append(i)

            open_notice = False
            if not open_found and self.notices_path.is_file():
                n_lines = self.notices_path.read_text(encoding="utf-8", errors="replace").splitlines()
                open_notice = int(target_num) in self._open_notice_numbers(n_lines)

            if not open_found and open_notice:
                raise ValueError(
                    f"#{target_num} is an open notice in {self.notices_path}, not a queue decision; "
                    f"use complete_notice({target_num})"
                )
            if not open_found and not done_found:
                raise KeyError(f"queue item #{target_num} not found in {self.queue_path}")

            idx = (open_found or done_found)[0]
            from_section = next(
                queue_section_of(lines[j])
                for j in range(idx, -1, -1)
                if lines[j].startswith("## ")
            )
            assert from_section is not None

            m_line = QUEUE_ITEM_RE.match(lines[idx])
            assert m_line is not None
            body = m_line.group(2).strip()
            date_str = today or dt.date.today().isoformat()

            if target_key == "doing":
                body = _with_asked_date(body, zh=file_zh, today=date_str)
            elif target_key in ("todo", "later"):
                body = _without_asked_date(body)

            if target_key == "done":
                tag = WORKER_TAG_RE.match(body)
                at = tag.end() if tag else 0
                if clean_answer:
                    if _ANSWER_PREFIX_RE.match(clean_answer):
                        rest = clean_answer
                    else:
                        rest = f"用户答：{clean_answer}" if file_zh else f"user answered: {clean_answer}"
                else:
                    rest = _without_asked_date(body[at:])
                body = f"{body[:at]}{date_str} {rest}"
            elif clean_answer:
                body = f"{body} {clean_answer}"

            del lines[idx]
            if idx < len(lines) and not lines[idx].strip() and idx > 0 and not lines[idx - 1].strip():
                del lines[idx]

            if target_key == "done" and from_section != "done":
                fallback = (self._read_meta().get(target_num) or {}).get("added")
                retire_closed_lines(lines, target_num, queue_section_of, fallback_date=fallback)

            new_line = f"- #{target_num} {body}"
            _section_append(lines, target_key, new_line, queue_section_of)
            lines = [l for i, l in enumerate(lines) if l.strip() or i == 0 or lines[i - 1].strip()]
            _atomic_write_text(self.queue_path, "\n".join(lines) + "\n")
            self._queue_cache = None

            if target_key == "todo" and from_section != "todo":
                self._note_to_ask(int(target_num))

            parsed = parse_queue_line(new_line, section=target_key)
            assert parsed is not None
            parsed["section"] = target_key
            parsed["previous_section"] = from_section
            return parsed

    # ---------- Public Notices API ----------

    def _ensure_notice_lines(self, *, zh: bool) -> list[str]:
        if self.notices_path.is_file():
            lines = self.notices_path.read_text(encoding="utf-8", errors="replace").splitlines()
        else:
            lines = (NOTICE_INTRO_ZH if zh else NOTICE_INTRO_EN).splitlines()
        heads = [line for line in lines if line.startswith("## ")]
        file_zh = any(CJK_RE.search(h) for h in heads) if heads else zh
        idx = 0 if file_zh else 1
        for key in NOTICE_SECTION_ORDER:
            if not any(line.startswith("## ") and notice_section_of(line) == key for line in lines):
                lines += ["", f"## {NOTICE_SECTIONS[key][idx]}"]
        return lines

    def load_notices(self) -> dict[str, list[dict[str, Any]]]:
        """Load `notices.md` into `{"open": [...], "done": [...]}`."""
        result: dict[str, list[dict[str, Any]]] = {"open": [], "done": []}
        try:
            st = self.notices_path.stat()
            if not stat.S_ISREG(st.st_mode):
                with self._thread_lock:
                    self._notices_cache = None
                return result
        except OSError:
            with self._thread_lock:
                self._notices_cache = None
            return result
        sig = (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)
        is_racy = abs(time.time_ns() - st.st_mtime_ns) < 50_000_000
        with self._thread_lock:
            cached = self._notices_cache
            if not is_racy and cached is not None and cached[0] == sig:
                return self._clone_sections(cached[1])
        try:
            with open(self.notices_path, "r", encoding="utf-8", errors="replace") as fh:
                fst = os.fstat(fh.fileno())
                raw_text = fh.read()
        except OSError:
            with self._thread_lock:
                self._notices_cache = None
            return result
        section: Optional[str] = None
        for raw_line in raw_text.splitlines():
            clean = LINE_NUMBER_RE.sub("", raw_line)
            if clean.startswith("## "):
                section = notice_section_of(clean)
                continue
            if section is None:
                continue
            item = parse_notice_line(clean, section=section)
            if item is not None:
                result[section].append(item)
        fsig = (fst.st_dev, fst.st_ino, fst.st_mtime_ns, fst.st_size)
        post_racy = abs(time.time_ns() - fst.st_mtime_ns) < 50_000_000
        with self._thread_lock:
            if post_racy:
                self._notices_cache = None
            else:
                self._notices_cache = (fsig, self._clone_sections(result))
        return result

    def add_notice(
        self,
        text: str,
        *,
        worker: Optional[str] = None,
    ) -> dict[str, Any]:
        """Add an open to-do item to `notices.md`, sharing the queue number sequence."""
        clean_text = " ".join(str(text or "").splitlines()).strip()
        if not clean_text:
            raise ValueError("notice text must not be empty")

        with self._locked():
            zh = self._is_zh()
            lines = self._ensure_notice_lines(zh=zh)
            num = self._take_number_locked(notice_lines=lines)
            self._claim_reused_number_locked(num, notice_lines=lines)

            body = clean_text
            if worker:
                w = str(worker).strip().strip("[]")
                if w and not WORKER_TAG_RE.match(body):
                    body = f"[{w}] {body}"
            item_line = f"- #{num} {body}"

            _section_append(lines, "open", item_line, notice_section_of, done_key="done")
            lines = [l for i, l in enumerate(lines) if l.strip() or i == 0 or lines[i - 1].strip()]
            _atomic_write_text(self.notices_path, "\n".join(lines) + "\n")
            self._notices_cache = None

            parsed = parse_notice_line(item_line, section="open")
            assert parsed is not None
            parsed["section"] = "open"
            return parsed

    def complete_notice(self, num: int, *, today: Optional[str] = None) -> dict[str, Any]:
        """Move open notice `#num` to `done` (newest first, dated after `[worker]`)."""
        target_num = str(int(num))
        with self._locked():
            if not self.notices_path.is_file():
                raise KeyError(f"notice #{target_num} not found (notices.md does not exist)")

            zh = self._is_zh()
            lines = self._ensure_notice_lines(zh=zh)
            open_found: list[int] = []
            done_found: list[int] = []
            sec: Optional[str] = None
            for i, line in enumerate(lines):
                clean = LINE_NUMBER_RE.sub("", line)
                if clean.startswith("## "):
                    sec = notice_section_of(clean)
                    continue
                m = QUEUE_ITEM_RE.match(clean)
                if m and m.group(1) == target_num:
                    (open_found if sec == "open" else done_found).append(i)

            if not open_found:
                if done_found:
                    raise ValueError(f"notice #{target_num} is already done")
                raise KeyError(f"notice #{target_num} not found in {self.notices_path}")

            idx = open_found[0]
            clean_src = LINE_NUMBER_RE.sub("", lines[idx])
            m_src = QUEUE_ITEM_RE.match(clean_src)
            assert m_src is not None
            body = m_src.group(2).strip()
            del lines[idx]

            fallback = (self._read_meta().get(target_num) or {}).get("added")
            retire_closed_lines(lines, target_num, notice_section_of, fallback_date=fallback)

            date_str = today or dt.date.today().isoformat()
            tag = WORKER_TAG_RE.match(body)
            at_tag = tag.end() if tag else 0
            dated_body = f"{body[:at_tag]}{date_str} {body[at_tag:]}"
            done_line = f"- #{target_num} {dated_body}"

            _section_append(lines, "done", done_line, notice_section_of, done_key="done")
            lines = [l for i, l in enumerate(lines) if l.strip() or i == 0 or lines[i - 1].strip()]
            _atomic_write_text(self.notices_path, "\n".join(lines) + "\n")
            self._notices_cache = None

            parsed = parse_notice_line(done_line, section="done")
            assert parsed is not None
            parsed["section"] = "done"
            return parsed
