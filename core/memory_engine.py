"""Structured Memory System v2 (`MemoryEngine`).

Provides structured indexing, hybrid bilingual BM25 + 1-hop graph search,
project-scoped dispatch briefs, health auditing (orphans, broken links,
near-duplicate detection), atomic recording, and lossless index rebuilding
for `<state_dir>/memory/`.

Hard constraints:
- Pure Python standard library; zero third-party dependencies.
- 100% backward compatible with `<state_dir>/memory/` (`INDEX.md` / legacy
  `MEMORY.md` + individual `*.md` memory files).
- NEVER reads, stats, or modifies `GEMINI.md` (either in `<state_dir>` or
  `<memory_dir>`) to preserve system-prompt prefix caching.
"""
from __future__ import annotations

from collections import Counter, defaultdict
import contextlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import stat
import threading
import uuid
from typing import Any, Iterator, Optional, Sequence, Union

try:
    import fcntl as _fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    _fcntl = None


INDEX_FILENAME = "INDEX.md"
LEGACY_INDEX_FILENAME = "MEMORY.md"
_INDEX_FILENAMES = frozenset({INDEX_FILENAME, LEGACY_INDEX_FILENAME})
_FORBIDDEN_FILENAMES_UPPER = frozenset({"GEMINI.MD"})

CANONICAL_TYPES: tuple[str, ...] = (
    "feedback",
    "project",
    "architecture",
    "preference",
    "reference",
)
_TYPE_DISPLAY_HEADINGS: dict[str, str] = {
    "feedback": "Feedback & Hard Rules",
    "project": "Project Context",
    "architecture": "Architecture",
    "preference": "Preferences",
    "reference": "References",
}

# Compatible with bin/curia's MEMORY_LINK_RE plus `* ` bullets.
MEMORY_LINK_RE = re.compile(
    r"^[-*]\s+\[([^\]]+)\]\(([^)]+)\)(?:\s*[—\-–:：]\s*(.*))?$"
)
WIKILINK_RE = re.compile(r"\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]")
MD_LINK_RE = re.compile(r"(?<!!)\[([^\]]*)\]\(([^)]+)\)")

_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
_LATIN_WORD_RE = re.compile(r"[A-Za-z0-9]+")
_CAMEL_SPLIT_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_SLUG_SAFE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_WORKTREE_SUFFIX_RE = re.compile(r"(?:-wt-[A-Za-z0-9._-]+|\.worktree-[A-Za-z0-9._-]+)$", re.I)

# Known cross-name aliases for projects in the Curia ecosystem (including historical names).
DEFAULT_PROJECT_ALIASES: dict[str, tuple[str, ...]] = {
    "curia": ("claudesec", "agentsec", "curia"),
    "agentsec": ("claudesec", "agentsec", "curia"),
    "claudesec": ("claudesec", "agentsec", "curia"),
    "agentlodge": ("agentlodge", "agent-lodge", "lodge"),
    "agent-lodge": ("agentlodge", "agent-lodge", "lodge"),
    "kfd": ("kfd",),
    "xixitv": ("xixitv", "xixi"),
    "tether": ("tether",),
}

_EN_STOPWORDS = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
    "in", "is", "it", "of", "on", "or", "that", "the", "this", "to",
    "was", "were", "with",
})

_PROCESS_LOCK_GUARD = threading.Lock()
_PROCESS_LOCKS: dict[Path, threading.RLock] = {}
_FLOCK_STATE = threading.local()


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _iso_from_mtime(mtime: float) -> str:
    return datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _get_thread_lock(mem_dir: Path) -> threading.RLock:
    resolved = mem_dir.resolve()
    with _PROCESS_LOCK_GUARD:
        lock = _PROCESS_LOCKS.get(resolved)
        if lock is None:
            lock = threading.RLock()
            _PROCESS_LOCKS[resolved] = lock
        return lock


def _is_forbidden_filename(name: str) -> bool:
    return name.strip().upper() in _FORBIDDEN_FILENAMES_UPPER


def _is_safe_regular_file(path: Path, base_dir: Path) -> bool:
    """Return True iff `path` is a non-symlink regular file strictly inside `base_dir`
    whose name and resolved target are never forbidden (e.g. `GEMINI.md`).
    """
    if _is_forbidden_filename(path.name):
        return False
    try:
        if base_dir.is_symlink() or path.is_symlink():
            return False
    except OSError:
        return False
    try:
        rel_parts = path.relative_to(base_dir).parts
    except ValueError:
        return False
    if not rel_parts or ".." in rel_parts:
        return False
    cur = base_dir
    for part in rel_parts[:-1]:
        cur = cur / part
        try:
            if cur.is_symlink():
                return False
        except OSError:
            return False
    try:
        resolved_base = base_dir.resolve()
        resolved_path = path.resolve()
    except OSError:
        return False
    if not resolved_path.is_relative_to(resolved_base):
        return False
    if _is_forbidden_filename(resolved_path.name):
        return False
    try:
        st = path.lstat()
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode)


def _safe_read_text_and_mtime(path: Path, base_dir: Path) -> Optional[tuple[str, float]]:
    """Read UTF-8 text and mtime from a verified non-symlink regular file inside `base_dir`."""
    if not _is_safe_regular_file(path, base_dir):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            os.close(fd)
            return None
        mtime = st.st_mtime
    except OSError:
        with contextlib.suppress(OSError):
            os.close(fd)
        return None
    try:
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read(), mtime
    except OSError:
        return None


def _safe_read_text(path: Path, base_dir: Path) -> Optional[str]:
    res = _safe_read_text_and_mtime(path, base_dir)
    return res[0] if res is not None else None


def _sanitize_index_title(title: str, fallback: str = "") -> str:
    """Sanitize a title for single-line `INDEX.md` link rendering.

    Collapses CR/LF and runs of whitespace to single spaces and replaces
    square brackets so `[title](file.md)` stays parseable by `MEMORY_LINK_RE`
    in both `MemoryEngine` and `bin/curia`.
    """
    cleaned = " ".join(str(title or "").split())
    cleaned = cleaned.replace("[", "(").replace("]", ")")
    cleaned = " ".join(cleaned.split())
    if cleaned:
        return cleaned
    fb = " ".join(str(fallback or "").split()).replace("[", "(").replace("]", ")")
    return " ".join(fb.split()) or "untitled"


def _atomic_write_text(
    path: Path,
    content: str,
    *,
    mode: int = 0o600,
    base_dir: Optional[Path] = None,
) -> None:
    if _is_forbidden_filename(path.name):
        raise ValueError(f"refusing to write forbidden file: {path.name!r}")
    if path.is_symlink():
        raise ValueError(f"refusing to write symlink target: {path}")
    if base_dir is not None:
        if base_dir.is_symlink():
            raise ValueError(f"refusing to write inside symlinked directory: {base_dir}")
        try:
            rel_parts = path.relative_to(base_dir).parts
        except ValueError as exc:
            raise ValueError(f"refusing to write outside base_dir: {path}") from exc
        if not rel_parts or ".." in rel_parts:
            raise ValueError(f"refusing to write unsafe relative path: {path}")
        cur = base_dir
        for part in rel_parts[:-1]:
            cur = cur / part
            if cur.is_symlink():
                raise ValueError(f"refusing to traverse symlinked directory: {cur}")
    path.parent.mkdir(parents=True, exist_ok=True)
    if base_dir is not None:
        if not path.parent.resolve().is_relative_to(base_dir.resolve()):
            raise ValueError(f"refusing to write outside resolved base_dir: {path}")
        if path.exists() and _is_forbidden_filename(path.resolve().name):
            raise ValueError(f"refusing to write resolved forbidden file: {path}")
    tmp = path.with_name(
        f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp"
    )
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(str(tmp), str(path))
        with contextlib.suppress(OSError):
            os.chmod(path, mode)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


def _stem_english(word: str) -> str:
    """Lightweight, deterministic English suffix stemmer (stdlib only)."""
    w = word.lower()
    if len(w) <= 3 or w.isdigit():
        return w
    if len(w) > 5 and w.endswith("ies"):
        return w[:-3] + "y"
    if len(w) > 5 and w.endswith("ing"):
        base = w[:-3]
        if len(base) >= 3 and base[-1] == base[-2] and base[-1] not in "lsz":
            base = base[:-1]
        return base
    if len(w) > 4 and w.endswith("ed"):
        base = w[:-2]
        if len(base) >= 3 and base[-1] == base[-2] and base[-1] not in "lsz":
            base = base[:-1]
        return base
    if len(w) > 4 and w.endswith(("ches", "shes", "sses", "xes", "zes")):
        return w[:-2]
    if len(w) > 3 and w.endswith("s") and not w.endswith(("ss", "us", "is")):
        return w[:-1]
    return w


def tokenize_bilingual(text: str) -> list[str]:
    """Tokenize mixed English/Chinese text for BM25 retrieval.

    - English: camelCase-aware lowercase tokens + lightweight stemming.
    - Chinese: unigrams + adjacent 2-grams for both broad recall and
      high-IDF phrase precision.
    """
    if not text:
        return []
    tokens: list[str] = []

    # Latin / alphanumeric words (with camelCase split)
    for m in _LATIN_WORD_RE.finditer(text):
        raw = m.group(0)
        low = raw.lower()
        if low and low not in _EN_STOPWORDS:
            tokens.append(_stem_english(low))
        parts = _CAMEL_SPLIT_RE.split(raw)
        if len(parts) > 1:
            for part in parts:
                pl = part.lower()
                if pl and pl != low and pl not in _EN_STOPWORDS:
                    tokens.append(_stem_english(pl))

    # CJK runs: 2-grams + single chars
    for m in _CJK_RUN_RE.finditer(text):
        run = m.group(0)
        n = len(run)
        for ch in run:
            tokens.append(ch)
        for i in range(n - 1):
            tokens.append(run[i:i + 2])

    return tokens


def body_shingles(text: str) -> set[str]:
    """Extract normalized shingles for bilingual near-duplicate Jaccard comparison."""
    if not text:
        return set()
    # Strip markdown links/formatting noise while preserving semantic text
    cleaned = re.sub(r"```[\s\S]*?```", " ", text)
    cleaned = re.sub(r"`([^`]*)`", r"\1", cleaned)
    cleaned = re.sub(r"https?://\S+", " ", cleaned)
    cleaned = WIKILINK_RE.sub(r"\1", cleaned)
    cleaned = MD_LINK_RE.sub(r"\1", cleaned)

    shingles: set[str] = set()

    # CJK character 2-grams (strong signal for Chinese near-duplicates)
    cjk_chars = "".join(_CJK_RUN_RE.findall(cleaned))
    if len(cjk_chars) >= 2:
        for i in range(len(cjk_chars) - 1):
            shingles.add(f"c:{cjk_chars[i:i + 2]}")
    elif len(cjk_chars) == 1:
        shingles.add(f"c:{cjk_chars}")

    # English stemmed word 2-shingles (and 1-shingles if short)
    en_words: list[str] = []
    for m in _LATIN_WORD_RE.finditer(cleaned):
        w = _stem_english(m.group(0).lower())
        if len(w) >= 2 and w not in _EN_STOPWORDS:
            en_words.append(w)
    if len(en_words) >= 2:
        for i in range(len(en_words) - 1):
            shingles.add(f"e:{en_words[i]}|{en_words[i + 1]}")
    elif en_words:
        shingles.add(f"e:{en_words[0]}")

    return shingles


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    union = len(a | b)
    return inter / union if union else 0.0


def _unquote_yaml_scalar(val: str) -> str:
    s = val.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
        if s[0] == '"':
            try:
                parsed = json.loads(s)
                if isinstance(parsed, str):
                    return parsed
            except ValueError:
                pass
        return s[1:-1]
    return s


def _parse_yaml_list_value(raw: str) -> list[str]:
    s = raw.strip()
    if not s:
        return []
    if s.startswith("[") and s.endswith("]"):
        try:
            parsed = json.loads(s)
            if isinstance(parsed, list):
                return [str(x).strip() for x in parsed if str(x).strip()]
        except ValueError:
            pass
        inner = s[1:-1].strip()
        if not inner:
            return []
        return [_unquote_yaml_scalar(part) for part in inner.split(",") if _unquote_yaml_scalar(part)]
    # Comma-separated fallback
    if "," in s:
        return [_unquote_yaml_scalar(part) for part in s.split(",") if _unquote_yaml_scalar(part)]
    v = _unquote_yaml_scalar(s)
    return [v] if v else []


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    """Parse lightweight YAML/JSON frontmatter without external dependencies."""
    if not text.startswith("---"):
        return {}, text
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    end_idx: Optional[int] = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    if end_idx is None:
        return {}, text

    fm_lines = lines[1:end_idx]
    body = "\n".join(lines[end_idx + 1:]).lstrip("\n")
    meta: dict[str, Any] = {}
    i = 0
    while i < len(fm_lines):
        raw_line = fm_lines[i]
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue
        if ":" not in raw_line or raw_line.startswith((" ", "\t", "-")):
            i += 1
            continue
        key, rest = raw_line.split(":", 1)
        key = key.strip().lower()
        val_str = rest.strip()
        if not key:
            i += 1
            continue

        # Block list or multiline scalar
        if val_str == "" or val_str in ("|", ">", "|-", ">-"):
            is_block_scalar = val_str in ("|", ">", "|-", ">-")
            items: list[str] = []
            scalar_lines: list[str] = []
            j = i + 1
            while j < len(fm_lines):
                nxt = fm_lines[j]
                if not nxt.strip():
                    if is_block_scalar:
                        scalar_lines.append("")
                    j += 1
                    continue
                if nxt.startswith((" ", "\t")):
                    ns = nxt.strip()
                    if not is_block_scalar and ns.startswith("- "):
                        item_val = _unquote_yaml_scalar(ns[2:])
                        if item_val:
                            items.append(item_val)
                    else:
                        scalar_lines.append(ns)
                    j += 1
                else:
                    break
            if is_block_scalar:
                joiner = "\n" if val_str.startswith("|") else " "
                meta[key] = joiner.join(scalar_lines).strip()
            elif items:
                meta[key] = items
            elif scalar_lines:
                meta[key] = " ".join(scalar_lines).strip()
            else:
                meta[key] = ""
            i = j
            continue

        if key in ("tags", "related", "aliases", "projects"):
            meta[key] = _parse_yaml_list_value(val_str)
        elif val_str.startswith("[") and val_str.endswith("]"):
            meta[key] = _parse_yaml_list_value(val_str)
        else:
            meta[key] = _unquote_yaml_scalar(val_str)
        i += 1

    return meta, body


def _infer_type(frontmatter_type: Any, stem: str) -> str:
    if frontmatter_type:
        t = str(frontmatter_type).strip().lower()
        if t:
            return t
    low = stem.lower()
    if low.startswith(("feedback_", "feedback-", "rule_", "rule-")):
        return "feedback"
    if low.startswith(("project_", "project-", "proj_", "proj-")):
        return "project"
    if low.startswith(("arch_", "arch-", "architecture_", "architecture-")):
        return "architecture"
    if low.startswith(("pref_", "pref-", "preference_", "preference-", "user_", "user-")):
        return "preference"
    if low.startswith(("ref_", "ref-", "reference_", "reference-")):
        return "reference"
    return "reference"


def _normalize_str_list(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        items = _parse_yaml_list_value(raw)
    elif isinstance(raw, (list, tuple, set)):
        items = [str(x).strip() for x in raw if str(x).strip()]
    else:
        items = [str(raw).strip()] if str(raw).strip() else []
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        key = item.lower()
        if key not in seen:
            seen.add(key)
            out.append(item)
    return out


def _first_heading(body: str) -> str:
    for line in body.splitlines():
        s = line.strip()
        if s.startswith("# "):
            return s[2:].strip()
    return ""


def _first_summary_line(body: str, max_len: int = 160) -> str:
    for raw in body.splitlines():
        s = raw.strip()
        if not s or s.startswith("#") or s.startswith("```") or s == "---":
            continue
        clean = " ".join(s.lstrip("-* ").split())
        if clean:
            return clean if len(clean) <= max_len else clean[:max_len - 1].rstrip() + "…"
    return ""


def _extract_excerpt(body: str, query_tokens: Sequence[str], fallback: str = "", max_len: int = 180) -> str:
    lines = []
    in_code = False
    for raw in body.splitlines():
        s = raw.strip()
        if s.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not s or s == "---":
            continue
        lines.append(s)

    if query_tokens and lines:
        qset = set(query_tokens)
        best_line = ""
        best_hits = 0
        for line in lines:
            if line.startswith("#"):
                continue
            ltoks = set(tokenize_bilingual(line))
            hits = len(ltoks & qset)
            if hits > best_hits:
                best_hits = hits
                best_line = line
        if best_line:
            clean = " ".join(best_line.split())
            return clean if len(clean) <= max_len else clean[:max_len - 1].rstrip() + "…"

    if fallback:
        clean = " ".join(fallback.split())
        return clean if len(clean) <= max_len else clean[:max_len - 1].rstrip() + "…"

    return _first_summary_line(body, max_len=max_len)


def _normalize_project_name(project_dir_or_name: Union[str, Path]) -> str:
    s = str(project_dir_or_name or "").strip().rstrip("/\\")
    if not s:
        return ""
    base = Path(s).name if ("/" in s or "\\" in s) else s
    # Strip worktree suffixes like claudesec-wt-mem-insights -> claudesec
    base = _WORKTREE_SUFFIX_RE.sub("", base).strip()
    return base


def _project_aliases(project_dir_or_name: Union[str, Path]) -> set[str]:
    base = _normalize_project_name(project_dir_or_name)
    if not base:
        return set()
    low = base.lower()
    compact = re.sub(r"[-_.\s]+", "", low)
    aliases: set[str] = {low, compact}
    for key in (low, compact):
        if key in DEFAULT_PROJECT_ALIASES:
            for a in DEFAULT_PROJECT_ALIASES[key]:
                aliases.add(a.lower())
                aliases.add(re.sub(r"[-_.\s]+", "", a.lower()))
    # Also include hyphen/underscore variants
    if "-" in low:
        aliases.add(low.replace("-", "_"))
    if "_" in low:
        aliases.add(low.replace("_", "-"))
    return {a for a in aliases if a}


def _extract_raw_links(body: str, fm_related: Sequence[str]) -> list[tuple[str, str]]:
    """Extract (kind, raw_target) pairs from body and frontmatter `related`."""
    links: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()

    for rel in fm_related:
        target = rel.strip()
        if target and ("frontmatter", target) not in seen:
            seen.add(("frontmatter", target))
            links.append(("frontmatter", target))

    # Ignore fenced code blocks when scanning links
    scrubbed = re.sub(r"```[\s\S]*?```", "", body)
    for m in WIKILINK_RE.finditer(scrubbed):
        target = m.group(1).strip()
        if target and ("wikilink", target) not in seen:
            seen.add(("wikilink", target))
            links.append(("wikilink", target))

    for m in MD_LINK_RE.finditer(scrubbed):
        target = m.group(2).strip()
        if not target or target.startswith(("#", "http://", "https://", "mailto:", "file://", "/")):
            continue
        target_no_anchor = target.split("#", 1)[0].strip()
        if not target_no_anchor or not target_no_anchor.lower().endswith(".md"):
            continue
        if ("markdown_link", target_no_anchor) not in seen:
            seen.add(("markdown_link", target_no_anchor))
            links.append(("markdown_link", target_no_anchor))

    return links


def sanitize_slug(slug: str) -> str:
    """Validate and normalize a memory slug (without `.md`)."""
    s = str(slug or "").strip()
    if s.lower().endswith(".md"):
        s = s[:-3]
    if (
        not s
        or s in (".", "..")
        or ".." in s
        or "/" in s
        or "\\" in s
        or "\x00" in s
        or not _SLUG_SAFE_RE.fullmatch(s)
    ):
        raise ValueError(f"invalid memory slug: {slug!r}")
    upper = s.upper()
    if upper in ("INDEX", "MEMORY", "GEMINI"):
        raise ValueError(f"reserved memory slug not allowed: {slug!r}")
    return s


@dataclass
class MemoryDoc:
    file: str
    path: Path
    stem: str
    name: str
    title: str
    description: str
    mem_type: str
    tags: list[str]
    scope: list[str]
    body: str
    mtime: float
    updated_at: str
    raw_links: list[tuple[str, str]] = field(default_factory=list)
    related: list[str] = field(default_factory=list)
    indexed: bool = False
    index_source: Optional[str] = None
    title_tokens: list[str] = field(default_factory=list)
    tag_tokens: list[str] = field(default_factory=list)
    body_tokens: list[str] = field(default_factory=list)
    shingles: set[str] = field(default_factory=set)

    @property
    def is_global_scope(self) -> bool:
        return any(s.lower() in ("global", "all", "*") for s in self.scope)

    @property
    def explicit_project_scopes(self) -> set[str]:
        out: set[str] = set()
        for s in self.scope:
            low = s.strip().lower()
            if low and low not in ("global", "all", "*", "local", "default"):
                out.update(_project_aliases(low))
        return out


@dataclass
class _IndexEntry:
    source: str
    title: str
    target: str
    filename: str
    description: str
    raw_line: str


class MemoryEngine:
    """Structured Memory System v2 for `<state_dir>/memory/`."""

    def __init__(
        self,
        state_dir: Union[str, Path],
        *,
        memory_dir: Optional[Union[str, Path]] = None,
        dup_threshold: float = 0.55,
    ) -> None:
        self.state_dir = Path(state_dir)
        self.memory_dir = Path(memory_dir) if memory_dir is not None else (self.state_dir / "memory")
        self.dup_threshold = float(dup_threshold)
        self._thread_lock = _get_thread_lock(self.memory_dir)

    @classmethod
    def from_memory_dir(cls, memory_dir: Union[str, Path], *, dup_threshold: float = 0.55) -> "MemoryEngine":
        mdir = Path(memory_dir)
        return cls(mdir.parent, memory_dir=mdir, dup_threshold=dup_threshold)

    @property
    def index_path(self) -> Path:
        return self.memory_dir / INDEX_FILENAME

    @property
    def legacy_index_path(self) -> Path:
        return self.memory_dir / LEGACY_INDEX_FILENAME

    @property
    def lock_path(self) -> Path:
        return self.memory_dir / ".memory-engine.lock"

    @contextlib.contextmanager
    def _locked(self) -> Iterator[None]:
        if self.memory_dir.is_symlink():
            raise ValueError(f"refusing to lock symlinked memory_dir: {self.memory_dir}")
        self.memory_dir.mkdir(parents=True, exist_ok=True)
        resolved = self.memory_dir.resolve()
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
            if self.lock_path.is_symlink():
                raise ValueError(f"refusing to open symlinked lock file: {self.lock_path}")
            flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
            lock_fd = os.open(str(self.lock_path), flags, 0o600)
            with os.fdopen(lock_fd, "a+", encoding="utf-8") as lock_fh:
                _fcntl.flock(lock_fh.fileno(), _fcntl.LOCK_EX)
                depths[resolved] = 1
                try:
                    yield
                finally:
                    depths.pop(resolved, None)
                    _fcntl.flock(lock_fh.fileno(), _fcntl.LOCK_UN)

    # ---------- Loading, Parsing & Graph Construction ----------

    def _read_index_entries(self) -> tuple[dict[str, _IndexEntry], list[_IndexEntry]]:
        """Parse `INDEX.md` and legacy `MEMORY.md` (strictly ignoring symlinks and `GEMINI.md`)."""
        by_file: dict[str, _IndexEntry] = {}
        all_entries: list[_IndexEntry] = []
        if self.memory_dir.is_symlink() or not self.memory_dir.is_dir():
            return by_file, all_entries

        for idx_name in (INDEX_FILENAME, LEGACY_INDEX_FILENAME):
            idx_path = self.memory_dir / idx_name
            text = _safe_read_text(idx_path, self.memory_dir)
            if text is None:
                continue
            for raw_line in text.splitlines():
                s = raw_line.strip()
                m = MEMORY_LINK_RE.match(s)
                if not m:
                    continue
                title = m.group(1).strip()
                target = m.group(2).strip()
                desc = (m.group(3) or "").strip()
                target_clean = target.split("#", 1)[0].strip()
                fname = Path(target_clean).name
                if _is_forbidden_filename(fname):
                    continue
                entry = _IndexEntry(
                    source=idx_name,
                    title=title,
                    target=target_clean,
                    filename=fname,
                    description=desc,
                    raw_line=s,
                )
                all_entries.append(entry)
                if fname not in by_file:
                    by_file[fname] = entry
        return by_file, all_entries

    def _load_corpus(self) -> tuple[list[MemoryDoc], dict[str, _IndexEntry], list[_IndexEntry], list[dict[str, str]]]:
        """Load all disk memories, build bidirectional graph, and collect broken links.

        Never reads or touches symlinks, out-of-directory paths, or `GEMINI.md`.
        """
        index_by_file, all_index_entries = self._read_index_entries()
        docs: list[MemoryDoc] = []
        broken_links: list[dict[str, str]] = []

        if self.memory_dir.is_symlink() or not self.memory_dir.is_dir():
            return docs, index_by_file, all_index_entries, broken_links

        # Scan disk `*.md` files (excluding symlinks, INDEX.md, MEMORY.md, GEMINI.md, hidden files)
        for path in sorted(self.memory_dir.glob("*.md")):
            name = path.name
            if name.startswith(".") or name in _INDEX_FILENAMES or _is_forbidden_filename(name):
                continue
            loaded = _safe_read_text_and_mtime(path, self.memory_dir)
            if loaded is None:
                continue
            text, mtime = loaded

            fm, body = parse_frontmatter(text)
            idx_entry = index_by_file.get(name)

            stem = path.stem
            fm_name = str(fm.get("name") or "").strip()
            fm_title = str(fm.get("title") or "").strip()
            heading = _first_heading(body)

            mem_name = fm_name or (idx_entry.title if idx_entry else "") or heading or stem
            title = (
                fm_title
                or (idx_entry.title if idx_entry else "")
                or heading
                or fm_name
                or stem
            )
            description = (
                str(fm.get("description") or "").strip()
                or (idx_entry.description if idx_entry else "")
                or _first_summary_line(body)
            )
            mem_type = _infer_type(fm.get("type"), stem)
            tags = _normalize_str_list(fm.get("tags"))
            scope = _normalize_str_list(fm.get("scope"))
            fm_related = _normalize_str_list(fm.get("related"))
            raw_links = _extract_raw_links(body, fm_related)

            title_blob = f"{stem} {mem_name} {title} {description}"
            tag_blob = " ".join([mem_type, *tags, *scope])

            doc = MemoryDoc(
                file=name,
                path=path,
                stem=stem,
                name=mem_name,
                title=title,
                description=description,
                mem_type=mem_type,
                tags=tags,
                scope=scope,
                body=body,
                mtime=mtime,
                updated_at=_iso_from_mtime(mtime),
                raw_links=raw_links,
                indexed=idx_entry is not None,
                index_source=idx_entry.source if idx_entry else None,
                title_tokens=tokenize_bilingual(title_blob),
                tag_tokens=tokenize_bilingual(tag_blob),
                body_tokens=tokenize_bilingual(body),
                shingles=body_shingles(body),
            )
            docs.append(doc)

        # Build lookup maps for link resolution
        by_filename: dict[str, MemoryDoc] = {}
        by_stem: dict[str, MemoryDoc] = {}
        by_norm: dict[str, MemoryDoc] = {}
        by_name: dict[str, MemoryDoc] = {}
        for d in docs:
            by_filename[d.file.lower()] = d
            by_stem[d.stem.lower()] = d
            by_norm[re.sub(r"[-_\s]+", "-", d.stem.lower())] = d
            by_name[d.name.lower()] = d

        def resolve_target(raw_target: str) -> Optional[MemoryDoc]:
            cleaned = raw_target.strip()
            if not cleaned:
                return None
            fname = Path(cleaned).name.lower()
            if fname in by_filename:
                return by_filename[fname]
            stem_cand = fname[:-3] if fname.endswith(".md") else fname
            if stem_cand in by_stem:
                return by_stem[stem_cand]
            norm_cand = re.sub(r"[-_\s]+", "-", stem_cand)
            if norm_cand in by_norm:
                return by_norm[norm_cand]
            if cleaned.lower() in by_name:
                return by_name[cleaned.lower()]
            return None

        # Detect dead links in INDEX.md / MEMORY.md
        seen_broken: set[tuple[str, str, str]] = set()
        for entry in all_index_entries:
            if entry.filename.lower() not in by_filename:
                key = (entry.source, entry.target, "index")
                if key not in seen_broken:
                    seen_broken.add(key)
                    broken_links.append({
                        "source": entry.source,
                        "target": entry.target,
                        "kind": "index",
                    })

        # Build bidirectional graph & detect broken wikilinks / markdown links
        adj: dict[str, set[str]] = defaultdict(set)
        for d in docs:
            for kind, raw_target in d.raw_links:
                fname_check = Path(raw_target).name
                if fname_check in _INDEX_FILENAMES or _is_forbidden_filename(fname_check):
                    continue
                target_doc = resolve_target(raw_target)
                if target_doc is None:
                    key = (d.file, raw_target, kind)
                    if key not in seen_broken:
                        seen_broken.add(key)
                        broken_links.append({
                            "source": d.file,
                            "target": raw_target,
                            "kind": kind,
                        })
                elif target_doc.file != d.file:
                    adj[d.stem].add(target_doc.stem)
                    adj[target_doc.stem].add(d.stem)

        for d in docs:
            d.related = sorted(adj.get(d.stem, ()))

        return docs, index_by_file, all_index_entries, broken_links

    # ---------- Project Matching & BM25 Hybrid Scoring ----------

    @staticmethod
    def _project_match_strength(doc: MemoryDoc, aliases: set[str]) -> float:
        """Return project relevance strength in [0.0, 3.0] for `doc` against `aliases`."""
        if not aliases:
            return 0.0
        # 1. Explicit frontmatter scope match (strongest)
        if doc.explicit_project_scopes & aliases:
            return 3.0
        # 2. Tag / filename / stem match
        tag_and_file = {t.lower() for t in doc.tags}
        tag_and_file.add(doc.stem.lower())
        tag_and_file.add(re.sub(r"[-_\s]+", "", doc.stem.lower()))
        for a in aliases:
            if a in tag_and_file or any(a in t for t in tag_and_file):
                return 2.2
        # 3. Title / name / description match
        header_low = f"{doc.name} {doc.title} {doc.description}".lower()
        header_compact = re.sub(r"[-_\s]+", "", header_low)
        for a in aliases:
            if len(a) >= 2 and (a in header_low or a in header_compact):
                return 1.6
        # 4. Body mention
        body_low = doc.body.lower()
        for a in aliases:
            if len(a) >= 3 and a in body_low:
                return 0.8
        return 0.0

    @staticmethod
    def _bm25_field_scores(
        docs: Sequence[MemoryDoc],
        query_tokens: Sequence[str],
        field_getter,
        *,
        k1: float = 1.5,
        b: float = 0.75,
    ) -> dict[str, float]:
        n_docs = len(docs)
        if n_docs == 0 or not query_tokens:
            return {}

        q_terms = list(dict.fromkeys(query_tokens))
        doc_tfs: dict[str, Counter[str]] = {}
        doc_lens: dict[str, int] = {}
        df: Counter[str] = Counter()

        for d in docs:
            toks = field_getter(d)
            tf = Counter(toks)
            doc_tfs[d.stem] = tf
            doc_lens[d.stem] = len(toks)
            for t in tf:
                df[t] += 1

        avg_dl = sum(doc_lens.values()) / max(1, n_docs)
        if avg_dl <= 0:
            return {d.stem: 0.0 for d in docs}

        scores: dict[str, float] = {}
        for d in docs:
            tf = doc_tfs[d.stem]
            dl = doc_lens[d.stem]
            s = 0.0
            for t in q_terms:
                f = tf.get(t, 0)
                if f <= 0:
                    continue
                n_t = df.get(t, 0)
                # Standard positive-safe BM25+ style IDF
                idf = math.log(1.0 + (n_docs - n_t + 0.5) / (n_t + 0.5))
                denom = f + k1 * (1.0 - b + b * (dl / avg_dl))
                s += idf * ((f * (k1 + 1.0)) / denom)
            scores[d.stem] = s
        return scores

    def _score_documents(
        self,
        docs: Sequence[MemoryDoc],
        *,
        query: str = "",
        project: str = "",
    ) -> dict[str, float]:
        """Compute hybrid BM25 + metadata boost + 1-hop graph diffusion scores."""
        if not docs:
            return {}

        q_clean = (query or "").strip()
        q_tokens = tokenize_bilingual(q_clean) if q_clean else []
        proj_aliases = _project_aliases(project) if project else set()

        base_scores: dict[str, float] = {d.stem: 0.0 for d in docs}

        if q_tokens:
            body_s = self._bm25_field_scores(docs, q_tokens, lambda d: d.body_tokens)
            title_s = self._bm25_field_scores(docs, q_tokens, lambda d: d.title_tokens)
            tag_s = self._bm25_field_scores(docs, q_tokens, lambda d: d.tag_tokens)

            q_low = q_clean.lower()
            for d in docs:
                raw = (
                    1.0 * body_s.get(d.stem, 0.0)
                    + 2.2 * title_s.get(d.stem, 0.0)
                    + 2.5 * tag_s.get(d.stem, 0.0)
                )
                # Exact phrase boost for verbatim matches in header/body
                if len(q_low) >= 2:
                    if q_low in f"{d.stem} {d.name} {d.title} {d.description}".lower():
                        raw += 2.0
                    elif q_low in d.body.lower():
                        raw += 0.8
                if raw > 0:
                    # Boost hard feedback rules and architectural/preference guidance
                    if d.mem_type == "feedback":
                        raw *= 1.28
                    elif d.mem_type in ("preference", "architecture"):
                        raw *= 1.08
                base_scores[d.stem] = raw

        # Add project relevance boost when project is specified
        if proj_aliases:
            for d in docs:
                p_strength = self._project_match_strength(d, proj_aliases)
                if p_strength > 0:
                    if q_clean:
                        # Only boost documents that already matched the non-empty query
                        if base_scores[d.stem] > 0:
                            base_scores[d.stem] += p_strength * 0.6
                    else:
                        base_scores[d.stem] += p_strength * (1.25 if d.mem_type == "feedback" else 1.0)

        # 1-hop bidirectional graph diffusion (only when there is an active query)
        final_scores = dict(base_scores)
        if q_tokens:
            doc_by_stem = {d.stem: d for d in docs}
            for d in docs:
                s = base_scores.get(d.stem, 0.0)
                if s <= 0 or not d.related:
                    continue
                damp = 0.25 / math.sqrt(max(1, len(d.related)))
                spread = s * damp
                for neighbor_stem in d.related:
                    if neighbor_stem in doc_by_stem:
                        final_scores[neighbor_stem] = final_scores.get(neighbor_stem, 0.0) + spread

        return final_scores

    @staticmethod
    def _doc_to_item(doc: MemoryDoc, *, score: float, query_tokens: Sequence[str]) -> dict[str, Any]:
        return {
            "name": doc.name,
            "file": doc.file,
            "title": doc.title,
            "description": doc.description,
            "type": doc.mem_type,
            "tags": list(doc.tags),
            "related": list(doc.related),
            "updated_at": doc.updated_at,
            "score": round(float(score), 4),
            "excerpt": _extract_excerpt(doc.body, query_tokens, fallback=doc.description),
        }

    # ---------- Public API ----------

    def _search_loaded(
        self,
        docs: Sequence[MemoryDoc],
        *,
        query: str = "",
        project: str = "",
        mem_type: str = "",
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        if not docs:
            return []

        q_clean = (query or "").strip()
        q_tokens = tokenize_bilingual(q_clean) if q_clean else []
        proj_aliases = _project_aliases(project) if project else set()
        want_type = (mem_type or "").strip().lower()

        scores = self._score_documents(docs, query=q_clean, project=project)

        matched: list[tuple[MemoryDoc, float]] = []
        for d in docs:
            if want_type and d.mem_type.lower() != want_type:
                continue
            if proj_aliases and self._project_match_strength(d, proj_aliases) <= 0.0:
                continue
            sc = scores.get(d.stem, 0.0)
            if q_clean and sc <= 0.0:
                continue
            matched.append((d, sc))

        if q_clean or proj_aliases:
            matched.sort(
                key=lambda pair: (
                    -pair[1],
                    0 if pair[0].mem_type == "feedback" else 1,
                    -pair[0].mtime,
                    pair[0].file,
                )
            )
        else:
            # Unfiltered browse: feedback first, then most recently updated
            matched.sort(
                key=lambda pair: (
                    0 if pair[0].mem_type == "feedback" else 1,
                    -pair[0].mtime,
                    pair[0].file,
                )
            )

        if limit and limit > 0:
            matched = matched[:limit]

        return [self._doc_to_item(d, score=sc, query_tokens=q_tokens) for d, sc in matched]

    def search(
        self,
        query: str = "",
        project: str = "",
        mem_type: str = "",
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        """Hybrid bilingual BM25 + metadata boost + 1-hop graph retrieval."""
        docs, _, _, _ = self._load_corpus()
        return self._search_loaded(docs, query=query, project=project, mem_type=mem_type, limit=limit)

    def build_project_brief(
        self,
        project_dir: Union[str, Path],
        prompt: str = "",
        top_k: int = 5,
    ) -> dict[str, Any]:
        """Build a compact, high-signal project memory brief for worker dispatch.

        Aligns with `POST /api/memory/brief`. Recalls global hard rules +
        project-specific + task-relevant memories up to `top_k`.
        """
        proj_dir_str = str(project_dir or "")
        proj_name = _normalize_project_name(proj_dir_str)
        proj_aliases = _project_aliases(proj_dir_str)
        k = max(0, int(top_k))

        docs, _, _, _ = self._load_corpus()
        if not docs or k == 0:
            return {
                "project_dir": proj_dir_str,
                "items": [],
                "markdown_brief": "",
            }

        prompt_clean = (prompt or "").strip()
        prompt_tokens = tokenize_bilingual(prompt_clean) if prompt_clean else []
        prompt_scores = self._score_documents(docs, query=prompt_clean, project=proj_name) if prompt_clean else {}

        global_candidates: list[tuple[float, MemoryDoc, str]] = []
        project_candidates: list[tuple[float, MemoryDoc, str]] = []

        for d in docs:
            p_strength = self._project_match_strength(d, proj_aliases)
            q_score = prompt_scores.get(d.stem, 0.0) if prompt_clean else 0.0

            # Exclude memories explicitly scoped to a different project unless directly prompt-matched
            other_scoped = bool(d.explicit_project_scopes) and not (d.explicit_project_scopes & proj_aliases)
            if other_scoped and q_score <= 0.0:
                continue

            is_global_rule = (
                (d.is_global_scope and d.mem_type in ("feedback", "preference", "architecture"))
                or (d.mem_type == "feedback" and not d.explicit_project_scopes and p_strength == 0.0)
            )

            if p_strength > 0.0:
                combined = p_strength * 2.0 + q_score * 1.4 + (0.8 if d.mem_type == "feedback" else 0.0)
                reason = "project_match" if p_strength >= 1.6 or q_score <= 0.0 else "prompt_match"
                project_candidates.append((combined, d, reason))
            elif is_global_rule:
                combined = 2.0 + (0.8 if d.is_global_scope else 0.0) + q_score * 1.2
                global_candidates.append((combined, d, "global_rule"))
            elif q_score > 0.0 and not other_scoped:
                project_candidates.append((q_score * 1.3, d, "prompt_match"))

        global_candidates.sort(key=lambda it: (-it[0], -it[1].mtime, it[1].file))
        project_candidates.sort(key=lambda it: (-it[0], -it[1].mtime, it[1].file))

        # Reserve slots for both global hard rules and project/prompt-specific memories
        selected: list[tuple[float, MemoryDoc, str]] = []
        seen_files: set[str] = set()

        def _take(pool: Sequence[tuple[float, MemoryDoc, str]], count: int) -> None:
            for item in pool:
                if len(selected) >= k or count <= 0:
                    break
                if item[1].file in seen_files:
                    continue
                seen_files.add(item[1].file)
                selected.append(item)
                count -= 1

        if global_candidates and project_candidates:
            global_quota = min(len(global_candidates), max(1, k // 3))
            project_quota = k - global_quota
            _take(global_candidates, global_quota)
            _take(project_candidates, project_quota)
            # Fill any leftover slots from remaining candidates
            remaining = sorted(
                [x for x in (*project_candidates, *global_candidates) if x[1].file not in seen_files],
                key=lambda it: (-it[0], -it[1].mtime, it[1].file),
            )
            _take(remaining, k - len(selected))
        else:
            merged = sorted(
                [*project_candidates, *global_candidates],
                key=lambda it: (-it[0], -it[1].mtime, it[1].file),
            )
            _take(merged, k)

        items: list[dict[str, Any]] = []
        for score, d, reason in selected:
            entry = self._doc_to_item(d, score=score, query_tokens=prompt_tokens)
            entry["scope"] = list(d.scope)
            entry["reason"] = reason
            items.append(entry)

        md_lines: list[str] = []
        if items:
            header_name = proj_name or proj_dir_str or "workspace"
            md_lines.append(f"## Memory Brief ({header_name})")
            md_lines.append("")
            global_items = [it for it in items if it["reason"] == "global_rule"]
            other_items = [it for it in items if it["reason"] != "global_rule"]
            if global_items:
                md_lines.append("### Global Hard Rules")
                for it in global_items:
                    summary = it["description"] or it["excerpt"]
                    md_lines.append(f"- **[{it['type']}] {it['title']}** (`{it['file']}`): {summary}")
                md_lines.append("")
            if other_items:
                md_lines.append("### Project & Task Context")
                for it in other_items:
                    summary = it["description"] or it["excerpt"]
                    md_lines.append(f"- **[{it['type']}] {it['title']}** (`{it['file']}`): {summary}")
                md_lines.append("")

        return {
            "project_dir": proj_dir_str,
            "items": items,
            "markdown_brief": "\n".join(md_lines).strip(),
        }

    def _health_from_loaded(
        self,
        docs: Sequence[MemoryDoc],
        broken_links: list[dict[str, str]],
    ) -> dict[str, Any]:
        orphans = sorted(d.file for d in docs if not d.indexed)

        # Pairwise Jaccard near-duplicate detection on body shingles
        duplicates: list[dict[str, Any]] = []
        n = len(docs)
        for i in range(n):
            sh_a = docs[i].shingles
            if len(sh_a) < 2:
                continue
            for j in range(i + 1, n):
                sh_b = docs[j].shingles
                if len(sh_b) < 2:
                    continue
                sim = _jaccard(sh_a, sh_b)
                if sim >= self.dup_threshold:
                    duplicates.append({
                        "files": [docs[i].file, docs[j].file],
                        "titles": [docs[i].title, docs[j].title],
                        "similarity": round(sim, 4),
                    })
        duplicates.sort(key=lambda d: (-d["similarity"], d["files"]))

        total = len(docs)
        indexed = total - len(orphans)
        return {
            "total": total,
            "indexed": indexed,
            "orphans": orphans,
            "broken_links": list(broken_links),
            "duplicates": duplicates,
        }

    def inspect_health(self) -> dict[str, Any]:
        """Audit memory health: orphans, dead index/wikilinks, and near-duplicates."""
        docs, _, _, broken_links = self._load_corpus()
        return self._health_from_loaded(docs, broken_links)

    def query_catalog(
        self,
        q: str = "",
        project: str = "",
        mem_type: str = "",
        limit: int = 200,
    ) -> dict[str, Any]:
        """Unified catalog query aligning with `GET /api/memory`."""
        docs, _, _, broken_links = self._load_corpus()
        categories: dict[str, int] = {}
        for d in docs:
            categories[d.mem_type] = categories.get(d.mem_type, 0) + 1
        categories = dict(sorted(categories.items()))

        items = self._search_loaded(docs, query=q, project=project, mem_type=mem_type, limit=limit)
        health = self._health_from_loaded(docs, broken_links)
        return {
            "items": items,
            "health": health,
            "categories": categories,
        }

    def record_memory(
        self,
        slug: str,
        title: str,
        summary: str,
        body: str,
        mem_type: str = "feedback",
        tags: Optional[Sequence[str]] = None,
        related: Optional[Sequence[str]] = None,
        scope: Optional[Union[str, Sequence[str]]] = None,
    ) -> dict[str, Any]:
        """Atomically write a normalized memory `.md` file and idempotently update `INDEX.md`."""
        clean_slug = sanitize_slug(slug)
        clean_title = " ".join(str(title or "").split()) or clean_slug
        index_title = _sanitize_index_title(clean_title, fallback=clean_slug)
        clean_summary = " ".join(str(summary or "").split())
        clean_type = str(mem_type or "feedback").strip().lower() or "feedback"
        clean_tags = _normalize_str_list(tags)
        clean_related = _normalize_str_list(related)
        clean_scope = _normalize_str_list(scope)

        filename = f"{clean_slug}.md"
        target_path = self.memory_dir / filename

        fm_lines = [
            "---",
            f"name: {json.dumps(clean_slug, ensure_ascii=False)}",
            f"title: {json.dumps(clean_title, ensure_ascii=False)}",
            f"description: {json.dumps(clean_summary, ensure_ascii=False)}",
            f"type: {clean_type}",
        ]
        if clean_tags:
            fm_lines.append(f"tags: {json.dumps(clean_tags, ensure_ascii=False)}")
        if clean_scope:
            if len(clean_scope) == 1:
                fm_lines.append(f"scope: {json.dumps(clean_scope[0], ensure_ascii=False)}")
            else:
                fm_lines.append(f"scope: {json.dumps(clean_scope, ensure_ascii=False)}")
        if clean_related:
            fm_lines.append(f"related: {json.dumps(clean_related, ensure_ascii=False)}")
        fm_lines.append("---")

        clean_body = str(body or "").strip()
        if clean_body and not clean_body.startswith("# "):
            content = "\n".join(fm_lines) + f"\n\n# {clean_title}\n\n{clean_body}\n"
        elif clean_body:
            content = "\n".join(fm_lines) + f"\n\n{clean_body}\n"
        else:
            content = "\n".join(fm_lines) + f"\n\n# {clean_title}\n"

        index_line = (
            f"- [{index_title}]({filename}) — {clean_summary}"
            if clean_summary
            else f"- [{index_title}]({filename})"
        )

        with self._locked():
            if self.index_path.is_symlink():
                raise ValueError(f"refusing to update symlinked index: {self.index_path}")
            if target_path.is_symlink():
                raise ValueError(f"refusing to overwrite symlinked memory file: {target_path}")
            _atomic_write_text(target_path, content, base_dir=self.memory_dir)
            self._upsert_index_line(filename, index_line)

        return {
            "slug": clean_slug,
            "file": filename,
            "path": str(target_path),
            "title": clean_title,
            "description": clean_summary,
            "type": clean_type,
            "tags": clean_tags,
            "related": clean_related,
            "indexed": True,
        }

    def _upsert_index_line(self, filename: str, index_line: str) -> None:
        """Idempotently insert or update a single memory link line in `INDEX.md`."""
        if self.memory_dir.is_symlink():
            raise ValueError(f"refusing to update index inside symlinked memory_dir: {self.memory_dir}")
        idx_path = self.index_path
        if idx_path.is_symlink():
            raise ValueError(f"refusing to update symlinked index: {idx_path}")
        if idx_path.exists():
            raw_text = _safe_read_text(idx_path, self.memory_dir)
            if raw_text is None:
                raise ValueError(f"refusing to update unsafe index path: {idx_path}")
            existing = raw_text.splitlines()
        else:
            existing = ["# Memory Index", ""]

        out: list[str] = []
        replaced = False
        for raw in existing:
            m = MEMORY_LINK_RE.match(raw.strip())
            if m and Path(m.group(2).split("#", 1)[0].strip()).name == filename:
                if not replaced:
                    out.append(index_line)
                    replaced = True
                # Drop any duplicate entries for the same filename
                continue
            out.append(raw)

        if not replaced:
            if out and out[-1].strip() != "":
                pass
            out.append(index_line)

        rendered = "\n".join(out).rstrip("\n") + "\n"
        _atomic_write_text(idx_path, rendered, base_dir=self.memory_dir)

    def rebuild_index(
        self,
        *,
        dry_run: bool = False,
        backup: bool = True,
    ) -> dict[str, Any]:
        """Losslessly rebuild `INDEX.md`, adopting orphans and pruning dead links."""
        if self.memory_dir.is_symlink():
            raise ValueError(f"refusing to rebuild index in symlinked memory_dir: {self.memory_dir}")
        if self.index_path.is_symlink():
            raise ValueError(f"refusing to rebuild symlinked index: {self.index_path}")
        if self.index_path.exists() and not _is_safe_regular_file(self.index_path, self.memory_dir):
            raise ValueError(f"refusing to rebuild unsafe index path: {self.index_path}")

        lock_ctx = contextlib.nullcontext() if (dry_run and not self.memory_dir.exists()) else self._locked()
        with lock_ctx:
            if self.index_path.is_symlink():
                raise ValueError(f"refusing to rebuild symlinked index: {self.index_path}")
            docs, _, all_index_entries, _ = self._load_corpus()
            disk_files = {d.file for d in docs}

            added_orphans = sorted(d.file for d in docs if not d.indexed)
            removed_broken = sorted({
                e.target for e in all_index_entries if e.filename not in disk_files
            })

            # Group memories cleanly by canonical type order, then custom types
            by_type: dict[str, list[MemoryDoc]] = defaultdict(list)
            for d in docs:
                by_type[d.mem_type].append(d)

            ordered_types = [t for t in CANONICAL_TYPES if t in by_type]
            extra_types = sorted(t for t in by_type if t not in CANONICAL_TYPES)

            lines: list[str] = ["# Memory Index", ""]
            for mtype in (*ordered_types, *extra_types):
                heading = _TYPE_DISPLAY_HEADINGS.get(mtype, mtype.replace("_", " ").title())
                lines.append(f"## {heading}")
                lines.append("")
                for d in sorted(by_type[mtype], key=lambda item: item.file):
                    idx_title = _sanitize_index_title(d.title, fallback=d.stem)
                    desc = " ".join((d.description or "").split())
                    if desc:
                        lines.append(f"- [{idx_title}]({d.file}) — {desc}")
                    else:
                        lines.append(f"- [{idx_title}]({d.file})")
                lines.append("")

            rendered = "\n".join(lines).rstrip("\n") + "\n"
            has_existing_index = self.index_path.exists()
            if has_existing_index:
                prev_loaded = _safe_read_text(self.index_path, self.memory_dir)
                if prev_loaded is None:
                    raise ValueError(f"refusing to read unsafe index path: {self.index_path}")
                prev_text = prev_loaded
            else:
                prev_text = ""
            changed = rendered != prev_text

            backup_path: Optional[str] = None
            if not dry_run and changed:
                if backup and has_existing_index:
                    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
                    bak = self.memory_dir / f"{INDEX_FILENAME}.bak.{stamp}"
                    suffix = 2
                    while bak.exists() or bak.is_symlink():
                        bak = self.memory_dir / f"{INDEX_FILENAME}.bak.{stamp}.{suffix}"
                        suffix += 1
                    _atomic_write_text(bak, prev_text, base_dir=self.memory_dir)
                    backup_path = str(bak)
                _atomic_write_text(self.index_path, rendered, base_dir=self.memory_dir)

            return {
                "dry_run": bool(dry_run),
                "changed": changed,
                "total_indexed": len(docs),
                "added_orphans": added_orphans,
                "removed_broken": removed_broken,
                "backup_path": backup_path,
                "index_path": str(self.index_path),
                "rendered": rendered,
            }
