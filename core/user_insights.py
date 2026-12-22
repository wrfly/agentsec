"""User Communication Habits, Decision Preference & Attention Insights Engine.

Pure-stdlib local analyzer (`UserInsightsAnalyzer`) over AgentSec state:
- `<state_dir>/history/YYYY-MM/*.md`: task prompts (`## 任务`/`## Task`),
  `status`, `tags`, `project`, `--discuss` vs autonomous workers, process turns
  (`## 过程`/`## Process`), user decisions (`## 用户决策`/`## User decisions`),
  and activity timestamps.
- `<state_dir>/queue.md`: `已处理` / `Done` decision adoption & delegation
  patterns (`用户答：...` / `User answered: ...`).
- `<state_dir>/lessons.md`: user correction categories and exact quotes.
- Optional read-only enrichment from `<state_dir>/memory/*.md` (`feedback` /
  `preference` entries only; strictly NEVER reads or touches `GEMINI.md`).

Persists:
- `<state_dir>/profile/communication_profile.json` (atomic `0600` write)
- `<state_dir>/reports/user-communication-and-attention.md` (atomic `0600` write)

Aligns strictly with `GET /api/insights` and degrades gracefully on empty or
newly initialized state directories without division-by-zero errors.
"""
from __future__ import annotations

from collections import Counter
import contextlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import threading
import uuid
from typing import Any, Optional, Sequence, Union

from core.memory_engine import (
    _is_forbidden_filename,
    _is_safe_regular_file,
    _safe_read_text,
    _safe_read_text_and_mtime,
    parse_frontmatter,
)
from core.queue_store import QueueStore


PROFILE_REL_PATH = Path("profile") / "communication_profile.json"
REPORT_REL_PATH = Path("reports") / "user-communication-and-attention.md"
_MONTH_DIR_RE = re.compile(r"^\d{4}-\d{2}$")
_WORKTREE_SUFFIX_RE = re.compile(r"(?:-wt-[A-Za-z0-9._-]+|\.worktree-[A-Za-z0-9._-]+)$", re.I)
_FORBIDDEN_FILENAMES_UPPER = frozenset({"GEMINI.MD"})

_CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff]")
_EN_TERM_RE = re.compile(r"\b[A-Za-z][A-Za-z0-9_-]{1,24}\b")
_URL_OR_PATH_RE = re.compile(r"https?://\S+|(?:/[\w.\-]+){2,}")
_CODE_FENCE_RE = re.compile(r"```[\s\S]*?```")
_INLINE_CODE_RE = re.compile(r"`([^`]+)`")

_LOG_HEADER_RE = re.compile(
    r"^===\s+(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:[+-]\d{2}:?\d{2}|Z)?)\s+(.*)$"
)
_ISO_HOUR_RE = re.compile(r"\d{4}-\d{2}-\d{2}[T ](\d{2}):\d{2}")

# Queue answer parsing
_QUEUE_ANSWER_RE = re.compile(
    r"(?:用户答|选择框|user\s+answered|choice\s+box)\s*[:：]\s*(.+)$",
    re.I,
)
_QUEUE_DATE_PREFIX_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\s+")

# Lessons line format: - 2026-12-20 · spawn · situation · 「correction」
_LESSON_BULLET_RE = re.compile(r"^\s*[-*]\s+(\d{4}-\d{2}-\d{2})\s*[·|]\s*(.+)$")

# Boilerplate prefixes that wrap the actual user prompt in history archives
_PROMPT_WRAPPER_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^用户想跟你讨论，秘书转来的原话[:：]\s*", re.M),
    re.compile(r"^秘书派给你的任务（用户原话）[:：]\s*", re.M),
    re.compile(r"^The user wants to talk this over with you; the secretary passes on their words:\s*", re.I | re.M),
)

_DISCUSS_MARKERS: tuple[str, ...] = (
    "讨论模式",
    "discussion mode",
    "用户想跟你讨论",
    "wants to talk this over",
    "--discuss",
)

_PROHIBITIVE_RE = re.compile(
    r"(?:禁止|严禁|不要|别再|别用|别发|别写|别问|不能|切勿|勿|少用|避免|don't|do not|never|avoid|stop|forbid|no\s+)",
    re.I,
)
_PREFERENCE_RE = re.compile(
    r"(?:喜欢|偏好|优先|结论先行|简短|直接|默认|推荐|一行|几行|先给|prefer|concise|brief|direct|bullet)",
    re.I,
)

# Adoption vs override patterns for queue.md `用户答：...`
_REJECT_OVERRIDE_RE = re.compile(
    r"(?:^|[\s，,。；;])(?:不要|不行|不同意|拒绝|否决|暂缓|搁置|取消|都不|改用|改成|换成|别做|别改|先不|不启用|"
    r"no\b|reject|cancel|don't|do not|instead|skip|hold off|none of)",
    re.I,
)
_ADOPT_RECOMMEND_RE = re.compile(
    r"(?:推荐|按推荐|选推荐|按建议|采纳|同意|全部同意|照办|照做|按你说的|按你|你定|你决定|默认|就按这个|"
    r"方案\s*[A1]|选\s*[A1]|直接做|直接上|直接合|直接发|行|好|好的|可以|没问题|通过|"
    r"\bok\b|\blgtm\b|\byes\b|\bapprove[d]?\b|\bproceed\b|\bgo ahead\b|\bdefault\b|\brecommended\b|\boption\s*[a1]\b)",
    re.I,
)
_AUTO_DELEGATE_RE = re.compile(
    r"(?:你定|你决定|按你说的|自行决定|自己定|自动|照办|照做|按推荐|选推荐|默认|都行|随便|直接|全部同意|同意|"
    r"好|好的|行|可以|批|\bok\b|\blgtm\b|\byes\b|\bgo\b|\bproceed\b|\bauto\b|\bapprove[d]?\b|\bdefault\b)",
    re.I,
)

_EN_STOPWORDS = frozenset({
    "the", "and", "for", "that", "this", "with", "from", "have", "are", "was",
    "were", "been", "not", "but", "you", "your", "all", "can", "will", "just",
    "more", "one", "two", "out", "use", "using", "used", "into", "when", "what",
    "how", "why", "who", "where", "which", "only", "also", "then", "than", "here",
    "there", "their", "them", "they", "some", "any", "each", "very", "make",
    "done", "none", "true", "false", "null", "todo", "user", "task", "result",
    "process", "decisions", "status", "date", "files", "tags", "md", "txt",
    "json", "py", "sh", "ts", "js", "http", "https", "com", "org", "net",
    "dev", "home", "tmp", "var", "etc", "usr",
})

_UPPERCASE_ACRONYMS = frozenset({
    "PR", "MR", "API", "UI", "UX", "CLI", "TUI", "SSH", "DB", "CI", "CD",
    "SQL", "JSON", "YAML", "HTML", "CSS", "WS", "HTTP", "HTTPS", "URL", "URI",
    "JWT", "TLS", "DNS", "VPS", "GPU", "CPU", "LLM", "MCP", "SDK", "DOM",
    "E2E", "QA", "K8S", "BM25", "PTY", "EOF", "PID", "RBAC", "CRUD", "SSE",
    "REST", "GRPC", "VNC", "TTL", "SLO", "SLA", "P99", "P95", "OOM", "CPU",
})


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _ensure_private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(path, 0o700)
    return path


def _atomic_write_private(
    path: Path,
    text: str,
    *,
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
    _ensure_private_dir(path.parent)
    if base_dir is not None:
        if not path.parent.resolve().is_relative_to(base_dir.resolve()):
            raise ValueError(f"refusing to write outside resolved base_dir: {path}")
        if path.exists() and _is_forbidden_filename(path.resolve().name):
            raise ValueError(f"refusing to write resolved forbidden file: {path}")
    tmp = path.with_name(
        f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp"
    )
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(str(tmp), str(path))
        with contextlib.suppress(OSError):
            os.chmod(path, 0o600)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


def _normalize_project_name(raw_project: str) -> str:
    s = str(raw_project or "").strip().rstrip("/\\")
    if not s:
        return ""
    name = Path(s).name if ("/" in s or "\\" in s) else s
    name = _WORKTREE_SUFFIX_RE.sub("", name).strip()
    return name


def _extract_sections(body: str) -> dict[str, str]:
    """Split markdown body into `{heading_lower: section_text}` by `## ` headings."""
    sections: dict[str, str] = {}
    current_key: Optional[str] = None
    buf: list[str] = []
    in_code = False
    for line in body.splitlines():
        if line.strip().startswith("```"):
            in_code = not in_code
        if not in_code and line.startswith("## "):
            if current_key is not None:
                sections[current_key] = "\n".join(buf).strip()
            current_key = line[3:].strip().lower()
            buf = []
        else:
            if current_key is not None:
                buf.append(line)
    if current_key is not None:
        sections[current_key] = "\n".join(buf).strip()
    return sections


def _clean_user_prompt(raw: str) -> str:
    text = str(raw or "").strip()
    for pat in _PROMPT_WRAPPER_PATTERNS:
        text = pat.sub("", text).strip()
    # Drop trailing system instructions appended to discuss prompts
    for cutoff in ("这是讨论模式：", "This is discussion mode:"):
        idx = text.find(cutoff)
        if idx > 0:
            text = text[:idx].strip()
    return text


def _parse_hour_from_iso(val: str) -> Optional[int]:
    s = str(val or "").strip()
    if not s:
        return None
    m = _ISO_HOUR_RE.search(s)
    if m:
        hour = int(m.group(1))
        if 0 <= hour <= 23:
            return hour
    return None


@dataclass
class _TaskRecord:
    file: str
    date: str
    project: str
    worker: str
    status: str
    tags: list[str]
    is_delegated: bool
    is_discuss: bool
    prompt_text: str
    user_decision_count: int
    process_turns: int
    worker_turns: int
    hour: Optional[int]


@dataclass
class _QueueDecisionRecord:
    text: str
    answer: str
    adopted: bool
    delegated: bool


@dataclass
class _LessonRecord:
    date: str
    category: str
    situation: str
    correction: str
    done: bool = False


class UserInsightsAnalyzer:
    """Analyze user communication habits, decision preferences & attention leverage."""

    def __init__(self, state_dir: Union[str, Path]) -> None:
        self.state_dir = Path(state_dir)

    @property
    def history_dir(self) -> Path:
        return self.state_dir / "history"

    @property
    def queue_path(self) -> Path:
        return self.state_dir / "queue.md"

    @property
    def lessons_path(self) -> Path:
        return self.state_dir / "lessons.md"

    @property
    def memory_dir(self) -> Path:
        return self.state_dir / "memory"

    @property
    def profile_path(self) -> Path:
        return self.state_dir / PROFILE_REL_PATH

    @property
    def report_path(self) -> Path:
        return self.state_dir / REPORT_REL_PATH

    # ---------- Parsers ----------

    def _scan_history(self) -> list[_TaskRecord]:
        records: list[_TaskRecord] = []
        hdir = self.history_dir
        if self.state_dir.is_symlink() or hdir.is_symlink() or not hdir.is_dir():
            return records
        try:
            resolved_state = self.state_dir.resolve()
            resolved_hdir = hdir.resolve()
        except OSError:
            return records
        if not resolved_hdir.is_relative_to(resolved_state):
            return records

        month_dirs: list[Path] = []
        for p in sorted(hdir.iterdir()):
            try:
                if p.is_symlink() or not p.is_dir() or not _MONTH_DIR_RE.match(p.name):
                    continue
                if not p.resolve().is_relative_to(resolved_hdir):
                    continue
            except OSError:
                continue
            month_dirs.append(p)
        for mdir in month_dirs:
            for path in sorted(mdir.glob("*.md")):
                if path.name == "INDEX.md" or path.name.startswith(".") or _is_forbidden_filename(path.name):
                    continue
                loaded = _safe_read_text_and_mtime(path, self.state_dir)
                if loaded is None:
                    continue
                text, mtime = loaded
                rec = self._parse_history_file(path, text, mtime=mtime)
                if rec is not None:
                    records.append(rec)
        return records

    def _parse_history_file(
        self,
        path: Path,
        text: str,
        *,
        mtime: Optional[float] = None,
    ) -> Optional[_TaskRecord]:
        fm, body = parse_frontmatter(text)
        sections = _extract_sections(body)

        # Require either valid frontmatter or known archive sections so hand-written notes don't crash
        if not fm and not any(k in sections for k in ("任务", "task", "结果", "result", "过程", "process")):
            return None

        date = str(fm.get("date") or path.name[:10])[:10]
        project = _normalize_project_name(str(fm.get("project") or ""))
        worker = str(fm.get("worker") or path.stem).strip()
        status = str(fm.get("status") or "DONE").strip().upper()
        raw_tags = fm.get("tags") or []
        if isinstance(raw_tags, str):
            tags = [t.strip() for t in raw_tags.split(",") if t.strip()]
        elif isinstance(raw_tags, list):
            tags = [str(t).strip() for t in raw_tags if str(t).strip()]
        else:
            tags = []
        tags_lower = {t.lower().lstrip("#") for t in tags}

        is_delegated = bool(fm.get("delegated_by")) or ("delegated" in tags_lower)

        raw_task = sections.get("任务") or sections.get("task") or ""
        prompt_text = _clean_user_prompt(raw_task)

        # Count user decisions in `## 用户决策` / `## User decisions`
        ud_sec = sections.get("用户决策") or sections.get("user decisions") or ""
        user_decision_count = 0
        for line in ud_sec.splitlines():
            s = line.strip()
            if not s or s.lower() in ("无", "none", "-", "n/a"):
                continue
            if s.startswith(("-", "*")) or "用户决策" in s or "user decision" in s.lower():
                user_decision_count += 1

        # Parse process turns & timestamps from `## 过程` / `## Process`
        proc_sec = sections.get("过程") or sections.get("process") or ""
        process_turns = 0
        worker_turns = 0
        first_log_hour: Optional[int] = None
        for line in proc_sec.splitlines():
            m = _LOG_HEADER_RE.match(line.strip())
            if m:
                process_turns += 1
                ts_str, direction = m.group(1), m.group(2)
                if first_log_hour is None:
                    first_log_hour = _parse_hour_from_iso(ts_str)
                if "worker→secretary" in direction or "worker->secretary" in direction:
                    worker_turns += 1

        # Detect discuss mode
        mode_val = str(fm.get("mode") or "").strip().lower()
        combined_hint = f"{raw_task}\n{proc_sec[:400]}".lower()
        is_discuss = (
            mode_val == "discuss"
            or "discuss" in tags_lower
            or any(marker in combined_hint for marker in _DISCUSS_MARKERS)
        )

        # Determine active hour (prefer archived/started ISO timestamp, then log header, then file mtime)
        hour = _parse_hour_from_iso(str(fm.get("archived") or ""))
        if hour is None:
            hour = _parse_hour_from_iso(str(fm.get("started_at") or ""))
        if hour is None:
            hour = first_log_hour
        if hour is None:
            if mtime is not None:
                hour = datetime.fromtimestamp(mtime).astimezone().hour
            else:
                with contextlib.suppress(OSError):
                    hour = datetime.fromtimestamp(path.lstat().st_mtime).astimezone().hour

        return _TaskRecord(
            file=path.name,
            date=date,
            project=project,
            worker=worker,
            status=status,
            tags=tags,
            is_delegated=is_delegated,
            is_discuss=is_discuss,
            prompt_text=prompt_text,
            user_decision_count=user_decision_count,
            process_turns=process_turns,
            worker_turns=worker_turns,
            hour=hour,
        )

    def _scan_queue(self) -> list[_QueueDecisionRecord]:
        if not _is_safe_regular_file(self.queue_path, self.state_dir):
            return []
        try:
            qs = QueueStore(self.state_dir)
            loaded = qs.load_queue()
        except Exception:
            return []

        records: list[_QueueDecisionRecord] = []
        for item in loaded.get("done", []):
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            cleaned = _QUEUE_DATE_PREFIX_RE.sub("", text).strip()
            m = _QUEUE_ANSWER_RE.search(cleaned)
            if not m:
                continue
            answer = m.group(1).strip()
            if not answer:
                continue

            rejected = bool(_REJECT_OVERRIDE_RE.search(answer))
            adopted = (not rejected) and bool(_ADOPT_RECOMMEND_RE.search(answer))
            # Short affirmative answers (<= 10 chars, not rejected) count as adoption/delegation
            if not rejected and not adopted and len(answer) <= 8:
                adopted = True
            delegated = (not rejected) and bool(_AUTO_DELEGATE_RE.search(answer))

            records.append(
                _QueueDecisionRecord(
                    text=cleaned,
                    answer=answer,
                    adopted=adopted,
                    delegated=delegated,
                )
            )
        return records

    def _scan_lessons(self) -> list[_LessonRecord]:
        text = _safe_read_text(self.lessons_path, self.state_dir)
        if text is None:
            return []

        records: list[_LessonRecord] = []
        in_done = False
        for raw_line in text.splitlines():
            s = raw_line.strip()
            if s.startswith("## "):
                low = s.lower()
                in_done = ("已处理" in s) or ("done" in low) or ("reviewed" in low)
                continue
            m = _LESSON_BULLET_RE.match(s)
            if not m:
                continue
            date_str = m.group(1)
            rest = m.group(2).strip()
            parts = [p.strip() for p in re.split(r"\s*[·|]\s*", rest) if p.strip()]
            if not parts:
                continue
            category = parts[0].lower()
            situation = parts[1] if len(parts) >= 2 else ""
            correction = " · ".join(parts[2:]) if len(parts) >= 3 else situation
            # Strip wrapping Chinese/English quotation marks around the user quote
            correction = correction.strip()
            # Keep quote before trailing annotation like `（已进规则...）`
            quote_m = re.search(r"[「\"]([^」\"]+)[」\"]", correction)
            if quote_m:
                correction = quote_m.group(1).strip()
            else:
                correction = correction.strip("「」\"' ")

            records.append(
                _LessonRecord(
                    date=date_str,
                    category=category,
                    situation=situation,
                    correction=correction,
                    done=in_done,
                )
            )
        return records

    def _scan_feedback_memories(self) -> tuple[list[str], list[str]]:
        """Read-only scan of `memory/*.md` feedback/preference titles & descriptions.

        Strictly skips symlinks, out-of-directory paths, `INDEX.md`, `MEMORY.md`, and `GEMINI.md`.
        """
        anti: list[str] = []
        prefs: list[str] = []
        mdir = self.memory_dir
        if self.state_dir.is_symlink() or mdir.is_symlink() or not mdir.is_dir():
            return anti, prefs
        try:
            if not mdir.resolve().is_relative_to(self.state_dir.resolve()):
                return anti, prefs
        except OSError:
            return anti, prefs

        for path in sorted(mdir.glob("*.md")):
            name = path.name
            if name.startswith(".") or name in ("INDEX.md", "MEMORY.md") or _is_forbidden_filename(name):
                continue
            text = _safe_read_text(path, mdir)
            if text is None:
                continue
            fm, _ = parse_frontmatter(text)
            mtype = str(fm.get("type") or "").strip().lower()
            if mtype not in ("feedback", "preference"):
                continue
            desc = str(fm.get("description") or fm.get("title") or "").strip()
            if not desc:
                continue
            if _PROHIBITIVE_RE.search(desc):
                anti.append(desc)
            elif mtype == "preference" or _PREFERENCE_RE.search(desc):
                prefs.append(desc)
        return anti, prefs

    # ---------- Metrics & Synthesis ----------

    @staticmethod
    def _classify_brevity(avg_chars: float, sample_count: int) -> str:
        if sample_count == 0:
            return "no_data"
        if avg_chars < 25.0:
            return "ultra_concise"
        if avg_chars <= 85.0:
            return "concise_imperative"
        if avg_chars <= 200.0:
            return "moderate_structured"
        return "detailed_contextual"

    @staticmethod
    def _extract_code_switching_terms(texts: Sequence[str], limit: int = 15) -> list[str]:
        """Extract top English technical terms used in Chinese-English mixed user utterances."""
        term_counts: Counter[str] = Counter()
        display_forms: dict[str, Counter[str]] = {}

        for raw in texts:
            if not raw:
                continue
            # Prefer mixed CJK+English utterances; still tolerate pure English if no CJK exists
            cleaned = _CODE_FENCE_RE.sub(" ", raw)
            cleaned = _URL_OR_PATH_RE.sub(" ", cleaned)
            has_cjk = bool(_CJK_CHAR_RE.search(cleaned))
            weight = 2 if has_cjk else 1

            for m in _EN_TERM_RE.finditer(cleaned):
                tok = m.group(0).strip("-_")
                if len(tok) < 2 or tok.isdigit():
                    continue
                low = tok.lower()
                if low in _EN_STOPWORDS:
                    continue
                # Skip hex hashes / pure ids like `2a48faa` or `r12`
                if re.fullmatch(r"[0-9a-f]{7,}", low) or re.fullmatch(r"[a-z]\d{1,4}", low):
                    continue
                term_counts[low] += weight
                display_forms.setdefault(low, Counter())
                canonical = tok.upper() if tok.upper() in _UPPERCASE_ACRONYMS else (
                    tok if (tok[0].isupper() and any(c.islower() for c in tok[1:]) and any(c.isupper() for c in tok[1:])) else low
                )
                display_forms[low][canonical] += 1

        ranked = sorted(term_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]
        out: list[str] = []
        for low, _ in ranked:
            best_form = display_forms[low].most_common(1)[0][0]
            out.append(best_form)
        return out

    @staticmethod
    def _dedup_preserve_order(items: Sequence[str], limit: int = 10) -> list[str]:
        seen: set[str] = set()
        out: list[str] = []
        for raw in items:
            s = " ".join(str(raw or "").split()).strip("。；; ")
            if not s:
                continue
            key = re.sub(r"[\s，,。；;：:「」\"'()（）]+", "", s.lower())
            if not key or key in seen:
                continue
            seen.add(key)
            out.append(s)
            if len(out) >= limit:
                break
        return out

    @staticmethod
    def _build_preferred_style(
        *,
        brevity_level: str,
        avg_prompt_chars: float,
        code_switching_terms: Sequence[str],
        recommend_adopt_rate: float,
        autonomous_ratio: float,
        memory_prefs: Sequence[str],
        total_tasks: int,
    ) -> list[str]:
        styles: list[str] = []
        if brevity_level in ("ultra_concise", "concise_imperative"):
            styles.append("结论先行、几行内给关键数字、变更点与路径")
        elif brevity_level == "moderate_structured":
            styles.append("结构化分段汇报，先给结论再附关键细节")
        elif brevity_level == "detailed_contextual":
            styles.append("提供完整上下文、依据与可验证路径")
        else:
            styles.append("默认简洁直接、结论先行（样本积累中）")

        if code_switching_terms:
            sample = "/".join(code_switching_terms[:4])
            styles.append(f"自然接受中英混排技术术语（如 {sample}），无需生硬翻译")

        if recommend_adopt_rate >= 0.7:
            styles.append("遇决策题直接给出明确推荐方案与 1 行理由，便于一键拍板")
        elif total_tasks > 0 and recommend_adopt_rate > 0:
            styles.append("遇决策题简明列出 2-3 个可选方案及权衡点")

        if autonomous_ratio >= 0.75:
            styles.append("高自主派单偏好：低风险细节直接执行，仅在不可逆或关键取舍时打断")
        elif total_tasks > 0:
            styles.append("探索与复杂架构问题适时切入讨论模式协作对齐")

        styles.extend(memory_prefs)
        return UserInsightsAnalyzer._dedup_preserve_order(styles, limit=8)

    @staticmethod
    def _build_anti_patterns(
        lessons: Sequence[_LessonRecord],
        memory_anti: Sequence[str],
    ) -> list[str]:
        patterns: list[str] = []
        # Prioritize explicit prohibitive corrections from lessons.md
        for les in lessons:
            text = les.correction or les.situation
            if not text:
                continue
            if _PROHIBITIVE_RE.search(text):
                patterns.append(text)
            elif les.situation and _PROHIBITIVE_RE.search(les.situation):
                patterns.append(f"{les.situation}：{les.correction}" if les.correction else les.situation)

        patterns.extend(memory_anti)

        # If lessons existed without prohibitive keywords, still surface top correction quotes
        if not patterns:
            for les in lessons[:5]:
                if les.correction:
                    patterns.append(f"避免 [{les.category}] 问题：{les.correction}")

        return UserInsightsAnalyzer._dedup_preserve_order(patterns, limit=10)

    @staticmethod
    def _build_recommendations(
        *,
        total_tasks: int,
        autonomous_ratio: float,
        discuss_ratio: float,
        attention_leverage: float,
        auto_decide_rate: float,
        recommend_adopt_rate: float,
        top_correction_categories: Sequence[dict[str, Any]],
        peak_hours: Sequence[Union[dict[str, Any], int]],
        top_projects: Sequence[dict[str, Any]],
        brevity_level: str,
    ) -> list[str]:
        recs: list[str] = []
        if total_tasks == 0:
            return [
                "当前历史样本较少，随着任务归档、queue 决策与 lessons 积累，系统会自动细化沟通与注意力画像。",
                "建议每次被纠正时用 `agentsec lesson` 记录原话，并在决策题中附带明确推荐选项以积累偏好基线。",
            ]

        if recommend_adopt_rate >= 0.75:
            recs.append(
                f"用户对推荐方案采纳率达 {recommend_adopt_rate:.0%}：可将同类低风险决策前置为默认策略或合并批量确认，进一步减少打断。"
            )
        elif recommend_adopt_rate > 0:
            recs.append(
                f"用户推荐方案采纳率为 {recommend_adopt_rate:.0%}：决策提问前先补充上下文对比与替代方案，减少来回追问。"
            )

        if auto_decide_rate >= 0.8:
            recs.append(
                f"自动决策/委托率达 {auto_decide_rate:.0%}：保持高自主执行，仅在涉及外部副作用、权限边界或方向取舍时升级给用户。"
            )

        if top_correction_categories:
            top_cat = top_correction_categories[0]
            recs.append(
                f"最高频纠正集中在 `{top_cat['category']}`（{top_cat['count']} 次）：在派单/执行前增加该类检查清单以降低重复摩擦。"
            )

        if peak_hours:
            hours_str = ", ".join(
                f"{int(item['hour']):02d}:00" if isinstance(item, dict) else f"{int(item):02d}:00"
                for item in peak_hours
            )
            recs.append(
                f"用户活跃高峰集中在 {hours_str}：可将需要拍板的汇总简报安排在高峰时段前，长耗时自主任务错峰后台执行。"
            )

        if discuss_ratio > 0.35:
            recs.append(
                f"讨论模式占比 {discuss_ratio:.0%}（注意力杠杆 {attention_leverage:.1f}x）：明确需求的子任务可先由自主 worker 产出草案再评审。"
            )
        elif autonomous_ratio >= 0.75:
            recs.append(
                f"自主执行占比 {autonomous_ratio:.0%}（注意力杠杆 {attention_leverage:.1f}x）：继续按项目自动注入 Memory Brief，放大单次指令产出。"
            )

        if top_projects:
            top_p = top_projects[0]
            recs.append(
                f"近期精力最集中在 `{top_p['project']}`（{top_p['count']} 个任务）：优先保持该项目的专属记忆索引整洁无过期条目。"
            )

        if brevity_level in ("ultra_concise", "concise_imperative"):
            recs.append("用户指令极简凝练：汇报控制在 3-5 行内，重点标出结论、文件路径与下一步阻塞点。")

        return recs[:6]

    @staticmethod
    def _render_communication_guide(
        *,
        profile: dict[str, Any],
        activity: dict[str, Any],
        recommendations: Sequence[str],
    ) -> str:
        lines: list[str] = [
            "## User Communication Guide",
            "",
            f"- **Brevity**: `{profile['brevity_level']}` (avg {profile['avg_prompt_chars']} chars/prompt)",
            f"- **Decision Style**: auto-decide `{profile['auto_decide_rate']:.0%}`, recommend-adopt `{profile['recommend_adopt_rate']:.0%}`",
            f"- **Execution Mode**: {activity['total_tasks']} tasks (`{activity['autonomous_ratio']:.0%}` autonomous / `{activity['discuss_ratio']:.0%}` discuss, leverage `{activity['attention_leverage']}x`)",
        ]
        if profile["code_switching_terms"]:
            lines.append(
                f"- **Code-Switching Terms**: {', '.join(f'`{t}`' for t in profile['code_switching_terms'][:10])}"
            )
        lines.append("")

        if profile["preferred_style"]:
            lines.append("### Preferred Style")
            for item in profile["preferred_style"]:
                lines.append(f"- {item}")
            lines.append("")

        if profile["anti_patterns"]:
            lines.append("### Anti-Patterns (Hard Don'ts)")
            for item in profile["anti_patterns"]:
                lines.append(f"- {item}")
            lines.append("")

        if recommendations:
            lines.append("### Attention & Workflow Recommendations")
            for rec in recommendations:
                lines.append(f"- {rec}")
            lines.append("")

        return "\n".join(lines).strip()

    @staticmethod
    def _render_full_report(
        *,
        generated_at: str,
        profile: dict[str, Any],
        activity: dict[str, Any],
        recommendations: Sequence[str],
        guide_md: str,
    ) -> str:
        peak_hours_fmt = (
            ", ".join(
                f"{int(item['hour']):02d}:00 ({int(item['count'])})"
                if isinstance(item, dict)
                else f"{int(item):02d}:00"
                for item in activity["peak_hours"]
            )
            if activity["peak_hours"]
            else "N/A"
        )
        lines: list[str] = [
            "# User Communication & Attention Insights",
            "",
            f"> Generated at `{generated_at}`",
            "",
            guide_md,
            "",
            "## Activity & Attention Breakdown",
            "",
            f"- **Total Tasks Analyzed**: {activity['total_tasks']}",
            f"- **Autonomous Ratio**: {activity['autonomous_ratio']:.1%}",
            f"- **Discuss Ratio**: {activity['discuss_ratio']:.1%}",
            f"- **Attention Leverage**: {activity['attention_leverage']}x",
            f"- **Peak Active Hours**: {peak_hours_fmt}",
            "",
        ]

        if activity["top_projects"]:
            lines.append("### Top Projects")
            lines.append("")
            lines.append("| Project | Tasks |")
            lines.append("| --- | ---: |")
            for item in activity["top_projects"]:
                lines.append(f"| `{item['project']}` | {item['count']} |")
            lines.append("")

        if profile["top_correction_categories"]:
            lines.append("### Top Correction Categories")
            lines.append("")
            lines.append("| Category | Count |")
            lines.append("| --- | ---: |")
            for item in profile["top_correction_categories"]:
                lines.append(f"| `{item['category']}` | {item['count']} |")
            lines.append("")

        return "\n".join(lines).rstrip("\n") + "\n"

    # ---------- Public API ----------

    def load_cached_profile(self) -> Optional[dict[str, Any]]:
        """Read the persisted JSON profile if available and valid."""
        raw = _safe_read_text(self.profile_path, self.state_dir)
        if raw is None:
            return None
        try:
            data = json.loads(raw)
            return data if isinstance(data, dict) else None
        except ValueError:
            return None

    def analyze(self, *, persist: bool = True) -> dict[str, Any]:
        """Run full local analysis and optionally persist JSON profile & Markdown report."""
        generated_at = _utc_now_iso()
        tasks = self._scan_history()
        queue_decisions = self._scan_queue()
        lessons = self._scan_lessons()
        memory_anti, memory_prefs = self._scan_feedback_memories()

        # 1. User utterances for prompt length & code-switching analysis
        direct_task_prompts = [
            t.prompt_text
            for t in tasks
            if t.prompt_text and not t.is_delegated and not t.worker.startswith("review-")
        ]
        if not direct_task_prompts:
            direct_task_prompts = [t.prompt_text for t in tasks if t.prompt_text]

        queue_answers = [q.answer for q in queue_decisions if q.answer]
        lesson_quotes = [les.correction for les in lessons if les.correction]

        prompt_samples = direct_task_prompts if direct_task_prompts else (queue_answers or lesson_quotes)
        if prompt_samples:
            avg_prompt_chars = round(
                sum(len(p) for p in prompt_samples) / len(prompt_samples),
                1,
            )
        else:
            avg_prompt_chars = 0.0

        brevity_level = self._classify_brevity(avg_prompt_chars, len(prompt_samples))
        all_user_texts = [*direct_task_prompts, *queue_answers, *lesson_quotes]
        code_switching_terms = self._extract_code_switching_terms(all_user_texts, limit=15)

        # 2. Decision preference metrics (graceful zero-safe math)
        total_tasks = len(tasks)
        tasks_without_user_decision = sum(1 for t in tasks if t.user_decision_count == 0 and not t.is_discuss)
        total_q_answers = len(queue_decisions)
        q_adopted = sum(1 for q in queue_decisions if q.adopted)
        q_delegated = sum(1 for q in queue_decisions if q.delegated)

        recommend_adopt_rate = (
            round(q_adopted / total_q_answers, 2) if total_q_answers > 0 else 0.0
        )

        auto_denom = total_tasks + total_q_answers
        if auto_denom > 0:
            auto_decide_rate = round((tasks_without_user_decision + q_delegated) / auto_denom, 2)
        else:
            auto_decide_rate = 0.0

        # 3. Lesson correction categories
        cat_counter: Counter[str] = Counter(les.category for les in lessons if les.category)
        top_correction_categories = [
            {"category": cat, "count": cnt}
            for cat, cnt in sorted(cat_counter.items(), key=lambda kv: (-kv[1], kv[0]))[:10]
        ]

        # 4. Activity & attention leverage
        discuss_count = sum(1 for t in tasks if t.is_discuss)
        autonomous_count = total_tasks - discuss_count
        if total_tasks > 0:
            autonomous_ratio = round(autonomous_count / total_tasks, 2)
            discuss_ratio = round(1.0 - autonomous_ratio, 2)
        else:
            autonomous_ratio = 0.0
            discuss_ratio = 0.0

        if total_tasks > 0:
            # Effective work units: each task contributes >=1 work unit plus autonomous turns
            work_units = 0.0
            total_hist_decisions = 0
            for t in tasks:
                turns = max(1, t.worker_turns or t.process_turns)
                if t.is_delegated:
                    work_units += turns
                elif t.is_discuss:
                    work_units += max(1.0, turns * 0.5)
                else:
                    work_units += turns
                total_hist_decisions += t.user_decision_count

            # User attention touchpoints: discuss sessions (high-touch) + explicit decisions
            # + lightweight prompt overhead for non-delegated autonomous launches.
            non_delegated_auto = sum(1 for t in tasks if not t.is_discuss and not t.is_delegated)
            attention_cost = (
                discuss_count * 2.0
                + total_hist_decisions
                + total_q_answers * 0.5
                + non_delegated_auto * 0.35
            )
            attention_leverage = round(work_units / max(1.0, attention_cost), 2)
        else:
            attention_leverage = 0.0

        proj_counter: Counter[str] = Counter(t.project for t in tasks if t.project)
        top_projects = [
            {"project": proj, "count": cnt}
            for proj, cnt in sorted(proj_counter.items(), key=lambda kv: (-kv[1], kv[0]))[:10]
        ]

        hour_counter: Counter[int] = Counter(t.hour for t in tasks if t.hour is not None)
        if hour_counter:
            top_hour_pairs = sorted(hour_counter.items(), key=lambda kv: (-kv[1], kv[0]))[:4]
            peak_hours = [
                {"hour": h, "count": cnt}
                for h, cnt in sorted(top_hour_pairs, key=lambda kv: kv[0])
            ]
        else:
            peak_hours = []

        # 5. Synthesize style, anti-patterns, recommendations & markdown outputs
        preferred_style = self._build_preferred_style(
            brevity_level=brevity_level,
            avg_prompt_chars=avg_prompt_chars,
            code_switching_terms=code_switching_terms,
            recommend_adopt_rate=recommend_adopt_rate,
            autonomous_ratio=autonomous_ratio,
            memory_prefs=memory_prefs,
            total_tasks=total_tasks,
        )
        anti_patterns = self._build_anti_patterns(lessons, memory_anti)
        recommendations = self._build_recommendations(
            total_tasks=total_tasks,
            autonomous_ratio=autonomous_ratio,
            discuss_ratio=discuss_ratio,
            attention_leverage=attention_leverage,
            auto_decide_rate=auto_decide_rate,
            recommend_adopt_rate=recommend_adopt_rate,
            top_correction_categories=top_correction_categories,
            peak_hours=peak_hours,
            top_projects=top_projects,
            brevity_level=brevity_level,
        )

        profile_payload: dict[str, Any] = {
            "avg_prompt_chars": avg_prompt_chars,
            "brevity_level": brevity_level,
            "code_switching_terms": code_switching_terms,
            "preferred_style": preferred_style,
            "anti_patterns": anti_patterns,
            "auto_decide_rate": auto_decide_rate,
            "recommend_adopt_rate": recommend_adopt_rate,
            "top_correction_categories": top_correction_categories,
        }
        activity_payload: dict[str, Any] = {
            "total_tasks": total_tasks,
            "autonomous_ratio": autonomous_ratio,
            "discuss_ratio": discuss_ratio,
            "attention_leverage": attention_leverage,
            "top_projects": top_projects,
            "peak_hours": peak_hours,
        }

        guide_md = self._render_communication_guide(
            profile=profile_payload,
            activity=activity_payload,
            recommendations=recommendations,
        )

        result: dict[str, Any] = {
            "generated_at": generated_at,
            "profile": profile_payload,
            "activity": activity_payload,
            "recommendations": recommendations,
            "communication_guide_markdown": guide_md,
            "report_path": str(self.report_path),
        }

        if persist:
            _atomic_write_private(
                self.profile_path,
                json.dumps(result, ensure_ascii=False, indent=2) + "\n",
                base_dir=self.state_dir,
            )
            full_report = self._render_full_report(
                generated_at=generated_at,
                profile=profile_payload,
                activity=activity_payload,
                recommendations=recommendations,
                guide_md=guide_md,
            )
            _atomic_write_private(self.report_path, full_report, base_dir=self.state_dir)

        return result
