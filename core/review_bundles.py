"""Batch Inline Review Bundle Service (`BatchReviewBundle v1`).

Implements Battlefront B §2 for AgentSec Desktop:
- Persistent Draft Box per target session at `<state_dir>/drafts/<safe_target>.json`
  (atomic 0600 write, directory 0700) with `get_draft`, `save_draft`, `clear_draft`.
- Three-layer compound anchor (`ReviewItem.anchor`) supporting `turn`, `report_file`,
  `git_diff`, and `tmux_capture_block` with quote `{exact, prefix, suffix}` and file sha256.
- Batch submission `submit_review(...)`:
  - Archives full JSON bundle to `<state_dir>/reviews-inline/<review_id>.json` (0600).
  - Formats high-signal structured Markdown review sheet (`#1..#N`, location, `>` quote,
    user comment, attached image/file absolute paths, summary note).
  - Automatic >32 KiB spill-to-disk degradation: saves full Markdown to
    `<state_dir>/reviews-inline/<review_id>.md` and sends a compact prompt with the first
    3 items summarized + full-file path pointer so terminal paste buffers never overflow.
  - Dual routing (`route_mode`):
    - `"direct"`: delivers directly to `target_session` via `deliver_fn` and clears draft.
    - `"via_secretary"`: routes to `"secretary"` with `origin_session` and deduplicated
      involved report/code files header for secretary coordination / spawning a new worker.

Pure Python standard library; zero third-party dependencies.
"""
from __future__ import annotations

import contextlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import threading
from typing import Any, Callable, Mapping, Optional, Sequence
import uuid


SCHEMA_VERSION = "v1"
DEFAULT_MAX_INLINE_BYTES = 32 * 1024  # 32 KiB
VALID_SOURCE_TYPES = frozenset({"turn", "report_file", "git_diff", "tmux_capture_block"})
VALID_ROUTE_MODES = frozenset({"direct", "via_secretary"})
_SAFE_TARGET_RE = re.compile(r"^[A-Za-z0-9._:@-]+$")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _ensure_private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(path, 0o700)
    return path


def _atomic_write_private(path: Path, text: str) -> None:
    """Atomically write UTF-8 `text` to `path` with strict 0600 permissions."""
    _ensure_private_dir(path.parent)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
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


def sanitize_target_name(target: str) -> str:
    """Validate & normalize a session target name into a safe filename stem."""
    s = str(target or "").strip()
    if (
        not s
        or s in (".", "..")
        or ".." in s
        or "/" in s
        or "\\" in s
        or "\x00" in s
        or s.startswith("-")
        or not _SAFE_TARGET_RE.fullmatch(s)
    ):
        raise ValueError(f"invalid target session name: {target!r}")
    return s


def _normalize_optional_int(val: Any, field_name: str, *, min_value: int = 0) -> Optional[int]:
    if val is None or val == "":
        return None
    if isinstance(val, bool) or not isinstance(val, int):
        raise ValueError(f"{field_name} must be an integer or None, got {val!r}")
    if val < min_value:
        raise ValueError(f"{field_name} must be >= {min_value}, got {val}")
    return val


def normalize_anchor(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Validate and normalize the three-layer compound anchor structure."""
    if not isinstance(raw, Mapping):
        raise ValueError("anchor must be a mapping")
    source_type = str(raw.get("source_type") or "").strip()
    if source_type not in VALID_SOURCE_TYPES:
        raise ValueError(f"invalid anchor.source_type: {source_type!r} (expected one of {sorted(VALID_SOURCE_TYPES)})")

    source_id = str(raw.get("source_id") or "").strip()
    turn_id = str(raw["turn_id"]).strip() if raw.get("turn_id") not in (None, "") else None
    block_index = _normalize_optional_int(raw.get("block_index"), "anchor.block_index", min_value=0)
    section_heading = str(raw["section_heading"]).strip() if raw.get("section_heading") not in (None, "") else None
    file_path = str(raw["file_path"]).strip() if raw.get("file_path") not in (None, "") else None
    file_sha256 = str(raw["file_sha256"]).strip() if raw.get("file_sha256") not in (None, "") else None
    line_start = _normalize_optional_int(raw.get("line_start"), "anchor.line_start", min_value=1)
    line_end = _normalize_optional_int(raw.get("line_end"), "anchor.line_end", min_value=1)
    if line_start is not None and line_end is not None and line_end < line_start:
        raise ValueError(f"anchor.line_end ({line_end}) must be >= anchor.line_start ({line_start})")

    raw_quote = raw.get("quote")
    if raw_quote is None:
        raw_quote = {}
    if not isinstance(raw_quote, Mapping):
        raise ValueError("anchor.quote must be a mapping")
    quote = {
        "exact": str(raw_quote.get("exact") or ""),
        "prefix": str(raw_quote.get("prefix") or ""),
        "suffix": str(raw_quote.get("suffix") or ""),
    }

    return {
        "source_type": source_type,
        "source_id": source_id,
        "turn_id": turn_id,
        "block_index": block_index,
        "section_heading": section_heading,
        "file_path": file_path,
        "file_sha256": file_sha256,
        "line_start": line_start,
        "line_end": line_end,
        "quote": quote,
    }


def normalize_review_item(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Validate and normalize one `ReviewItem`."""
    if not isinstance(raw, Mapping):
        raise ValueError("review item must be a mapping")
    item_id = str(raw.get("id") or f"ri-{uuid.uuid4().hex[:12]}").strip()
    created_at = str(raw.get("created_at") or _utc_now_iso()).strip()
    comment = str(raw.get("comment") or "").strip()

    raw_atts = raw.get("attachment_ids")
    if raw_atts is None:
        attachment_ids: list[str] = []
    elif isinstance(raw_atts, (list, tuple)):
        attachment_ids = [str(a).strip() for a in raw_atts if str(a).strip()]
    else:
        raise ValueError("attachment_ids must be a list of strings")

    anchor = normalize_anchor(raw.get("anchor") or {})
    return {
        "id": item_id,
        "created_at": created_at,
        "comment": comment,
        "attachment_ids": attachment_ids,
        "anchor": anchor,
    }


def _resolve_attachment_path(att_id: str, attachments_map: Optional[Mapping[str, Any]]) -> str:
    """Resolve an attachment ID to its absolute path (preferring `remote_path` when present)."""
    if not attachments_map or att_id not in attachments_map:
        return att_id
    entry = attachments_map[att_id]
    if isinstance(entry, (str, Path)):
        return str(entry)
    if isinstance(entry, Mapping):
        for key in ("remote_path", "path", "local_path"):
            val = entry.get(key)
            if val:
                return str(val)
    return att_id


def _format_anchor_location(anchor: Mapping[str, Any]) -> str:
    stype = anchor["source_type"]
    parts: list[str] = [f"`{stype}`"]

    if anchor.get("file_path"):
        loc = f"`{anchor['file_path']}`"
        if anchor.get("line_start") is not None:
            if anchor.get("line_end") is not None and anchor["line_end"] != anchor["line_start"]:
                loc += f" L{anchor['line_start']}-L{anchor['line_end']}"
            else:
                loc += f" L{anchor['line_start']}"
        parts.append(loc)
    elif anchor.get("turn_id"):
        loc = f"turn `{anchor['turn_id']}`"
        if anchor.get("block_index") is not None:
            loc += f" block #{anchor['block_index']}"
        parts.append(loc)
    elif anchor.get("source_id"):
        parts.append(f"`{anchor['source_id']}`")

    if anchor.get("section_heading"):
        parts.append(f"节「{anchor['section_heading']}」")
    if anchor.get("file_sha256"):
        parts.append(f"sha256:{str(anchor['file_sha256'])[:12]}")

    return " · ".join(parts)


def _format_blockquote(text: str) -> str:
    if not text:
        return ""
    return "\n".join(f"> {line}" if line else ">" for line in text.splitlines())


def _collect_involved_files(items: Sequence[Mapping[str, Any]]) -> list[str]:
    seen: set[str] = set()
    files: list[str] = []
    for item in items:
        fp = (item.get("anchor") or {}).get("file_path")
        if fp and fp not in seen:
            seen.add(fp)
            files.append(fp)
    return files


def _build_route_header(
    *,
    review_id: str,
    route_mode: str,
    target_session: str,
    origin_session: Optional[str],
    item_count: int,
    involved_files: Sequence[str],
) -> list[str]:
    lines: list[str] = []
    if route_mode == "via_secretary":
        src_session = origin_session or target_session
        lines.append(f"[BatchReview {review_id}] 用户批注转交秘书统筹（共 {item_count} 条）")
        lines.append(f"- 原会话：`{src_session}`")
        if involved_files:
            lines.append("- 涉及文件：")
            for fp in involved_files:
                lines.append(f"  - `{fp}`")
        else:
            lines.append("- 涉及文件：（仅会话输出，无独立文件路径）")
        lines.append("- 处理要求：请根据下方批注统筹处理，可直接回复、转交原会话或派新 Worker 落地。")
    else:
        lines.append(f"[BatchReview {review_id}] 划词批注反馈（目标：`{target_session}`，共 {item_count} 条）")
    return lines


def format_review_markdown(
    *,
    review_id: str,
    route_mode: str,
    target_session: str,
    items: Sequence[Mapping[str, Any]],
    summary_note: str = "",
    origin_session: Optional[str] = None,
    attachments_map: Optional[Mapping[str, Any]] = None,
) -> str:
    """Assemble the full high-signal structured Markdown review sheet."""
    involved_files = _collect_involved_files(items)
    lines = _build_route_header(
        review_id=review_id,
        route_mode=route_mode,
        target_session=target_session,
        origin_session=origin_session,
        item_count=len(items),
        involved_files=involved_files,
    )

    for idx, item in enumerate(items, start=1):
        anchor = item["anchor"]
        quote = anchor.get("quote") or {}
        exact = str(quote.get("exact") or "").strip()
        comment = str(item.get("comment") or "").strip()
        att_ids = item.get("attachment_ids") or []

        lines.append("")
        lines.append(f"### #{idx} {_format_anchor_location(anchor)}")
        if exact:
            lines.append(_format_blockquote(exact))
            if comment or att_ids:
                lines.append("")
        if comment:
            lines.append(f"**批注/指令**：{comment}")
        if att_ids:
            if comment:
                lines.append("")
            resolved = [_resolve_attachment_path(aid, attachments_map) for aid in att_ids]
            lines.append("**附图/附件**：")
            for rp in resolved:
                lines.append(f"- `{rp}`")

    clean_summary = str(summary_note or "").strip()
    if clean_summary:
        lines.append("")
        lines.append("### 总体补充")
        lines.append(clean_summary)

    return "\n".join(lines).rstrip() + "\n"


def _truncate_str(text: str, max_chars: int) -> str:
    s = " ".join(str(text or "").split())
    if len(s) <= max_chars:
        return s
    return s[:max_chars].rstrip() + "…"


def format_compact_pointer_prompt(
    *,
    review_id: str,
    route_mode: str,
    target_session: str,
    items: Sequence[Mapping[str, Any]],
    markdown_path: Path,
    json_path: Path,
    full_bytes: int,
    summary_note: str = "",
    origin_session: Optional[str] = None,
    attachments_map: Optional[Mapping[str, Any]] = None,
    preview_count: int = 3,
) -> str:
    """Build a compact pointer prompt when full review Markdown exceeds 32 KiB."""
    involved_files = _collect_involved_files(items)
    lines = _build_route_header(
        review_id=review_id,
        route_mode=route_mode,
        target_session=target_session,
        origin_session=origin_session,
        item_count=len(items),
        involved_files=involved_files,
    )
    lines.append("")
    lines.append(
        f"> 完整批注单共 {full_bytes} bytes（超过终端内联上限），已落盘至：`{markdown_path}`"
    )
    lines.append(f"> 请务必先完整读取上述文件再逐条处理（原始 JSON：`{json_path}`）。")
    lines.append("")
    lines.append(f"#### 前 {min(preview_count, len(items))} 条摘要（共 {len(items)} 条）")

    for idx, item in enumerate(items[:preview_count], start=1):
        anchor = item["anchor"]
        loc = _format_anchor_location(anchor)
        exact_short = _truncate_str((anchor.get("quote") or {}).get("exact") or "", 120)
        comment_short = _truncate_str(item.get("comment") or "", 200)
        att_ids = item.get("attachment_ids") or []
        summary_parts = [f"#{idx} {loc}"]
        if exact_short:
            summary_parts.append(f'引用: "{exact_short}"')
        if comment_short:
            summary_parts.append(f"指令: {comment_short}")
        if att_ids:
            resolved = [_resolve_attachment_path(aid, attachments_map) for aid in att_ids]
            summary_parts.append("附件: " + ", ".join(f"`{r}`" for r in resolved[:3]))
        lines.append("- " + " | ".join(summary_parts))

    remaining = len(items) - min(preview_count, len(items))
    if remaining > 0:
        lines.append(f"- … 以及其余 {remaining} 条批注，详见 `{markdown_path}`")

    clean_summary = str(summary_note or "").strip()
    if clean_summary:
        lines.append("")
        lines.append(f"**总体补充**：{_truncate_str(clean_summary, 400)}")

    return "\n".join(lines).rstrip() + "\n"


# ---------- ReviewBundleService ----------


class ReviewBundleService:
    """Draft box persistence & batch inline review submission service (`BatchReviewBundle v1`)."""

    def __init__(
        self,
        state_dir: str | Path,
        *,
        max_inline_bytes: int = DEFAULT_MAX_INLINE_BYTES,
    ):
        self.state_dir = Path(state_dir)
        self.drafts_dir = self.state_dir / "drafts"
        self.reviews_dir = self.state_dir / "reviews-inline"
        self.max_inline_bytes = max(512, int(max_inline_bytes))
        self._lock = threading.RLock()

    def _draft_path(self, target: str) -> Path:
        safe = sanitize_target_name(target)
        return self.drafts_dir / f"{safe}.json"

    # ----- Draft Box CRUD -----

    def get_draft(self, target: str) -> dict[str, Any]:
        """Load the persisted draft for `target`, or an empty v1 draft if none exists."""
        safe = sanitize_target_name(target)
        path = self._draft_path(safe)
        with self._lock:
            if not path.is_file():
                return {
                    "schema_version": SCHEMA_VERSION,
                    "target": safe,
                    "summary_note": "",
                    "items": [],
                    "updated_at": None,
                }
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return {
                    "schema_version": SCHEMA_VERSION,
                    "target": safe,
                    "summary_note": "",
                    "items": [],
                    "updated_at": None,
                }
            if not isinstance(data, dict):
                return {
                    "schema_version": SCHEMA_VERSION,
                    "target": safe,
                    "summary_note": "",
                    "items": [],
                    "updated_at": None,
                }
            return {
                "schema_version": str(data.get("schema_version") or SCHEMA_VERSION),
                "target": safe,
                "summary_note": str(data.get("summary_note") or ""),
                "items": list(data.get("items") or []),
                "updated_at": data.get("updated_at"),
            }

    def save_draft(
        self,
        target: str,
        summary_note: str = "",
        items: Optional[Sequence[Mapping[str, Any]]] = None,
    ) -> dict[str, Any]:
        """Atomically persist `summary_note` and `items` to `<state_dir>/drafts/<safe_target>.json` (0600)."""
        safe = sanitize_target_name(target)
        normalized_items = [normalize_review_item(it) for it in (items or [])]
        payload = {
            "schema_version": SCHEMA_VERSION,
            "target": safe,
            "summary_note": str(summary_note or ""),
            "items": normalized_items,
            "updated_at": _utc_now_iso(),
        }
        path = self._draft_path(safe)
        with self._lock:
            _atomic_write_private(path, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
        return payload

    def clear_draft(self, target: str) -> bool:
        """Delete the persisted draft for `target`. Returns True if a draft file existed."""
        safe = sanitize_target_name(target)
        path = self._draft_path(safe)
        with self._lock:
            if path.is_file():
                path.unlink()
                return True
            return False

    def list_drafts(self) -> list[dict[str, Any]]:
        """List all non-empty persisted drafts across targets."""
        with self._lock:
            if not self.drafts_dir.is_dir():
                return []
            out: list[dict[str, Any]] = []
            for p in sorted(self.drafts_dir.glob("*.json")):
                with contextlib.suppress(OSError, ValueError):
                    data = json.loads(p.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        out.append(data)
            return out

    # ----- Batch Submission -----

    def submit_review(
        self,
        target_session: str,
        route_mode: str,
        items: Sequence[Mapping[str, Any]],
        summary_note: str = "",
        origin_session: Optional[str] = None,
        attachments_map: Optional[Mapping[str, Any]] = None,
        deliver_fn: Optional[Callable[[str, str], Any]] = None,
    ) -> dict[str, Any]:
        """Archive, format, spill-protect (>32 KiB), and deliver a `BatchReviewBundle v1`."""
        safe_target = sanitize_target_name(target_session)
        mode = str(route_mode or "").strip().lower()
        if mode not in VALID_ROUTE_MODES:
            raise ValueError(f"invalid route_mode: {route_mode!r} (expected 'direct' or 'via_secretary')")

        if not items:
            raise ValueError("review bundle must contain at least one item")
        normalized_items = [normalize_review_item(it) for it in items]

        clean_origin: Optional[str] = None
        if origin_session is not None and str(origin_session).strip():
            clean_origin = sanitize_target_name(origin_session)
        elif mode == "via_secretary":
            clean_origin = safe_target

        effective_target = "secretary" if mode == "via_secretary" else safe_target
        created_at = _utc_now_iso()
        ts_slug = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        review_id = f"rev-{ts_slug}-{uuid.uuid4().hex[:8]}"

        involved_files = _collect_involved_files(normalized_items)
        resolved_attachments: dict[str, str] = {}
        for item in normalized_items:
            for aid in item["attachment_ids"]:
                resolved_attachments[aid] = _resolve_attachment_path(aid, attachments_map)

        full_markdown = format_review_markdown(
            review_id=review_id,
            route_mode=mode,
            target_session=safe_target,
            items=normalized_items,
            summary_note=summary_note,
            origin_session=clean_origin,
            attachments_map=attachments_map,
        )
        full_bytes = len(full_markdown.encode("utf-8"))

        json_path = self.reviews_dir / f"{review_id}.json"
        md_path: Optional[Path] = None
        spilled = False

        if full_bytes > self.max_inline_bytes:
            spilled = True
            md_path = self.reviews_dir / f"{review_id}.md"
            delivered_text = format_compact_pointer_prompt(
                review_id=review_id,
                route_mode=mode,
                target_session=safe_target,
                items=normalized_items,
                markdown_path=md_path,
                json_path=json_path,
                full_bytes=full_bytes,
                summary_note=summary_note,
                origin_session=clean_origin,
                attachments_map=attachments_map,
            )
        else:
            delivered_text = full_markdown

        delivered_bytes = len(delivered_text.encode("utf-8"))

        archive_record = {
            "schema_version": SCHEMA_VERSION,
            "review_id": review_id,
            "created_at": created_at,
            "route_mode": mode,
            "target_session": safe_target,
            "effective_target": effective_target,
            "origin_session": clean_origin,
            "summary_note": str(summary_note or ""),
            "items": normalized_items,
            "involved_files": involved_files,
            "resolved_attachments": resolved_attachments,
            "spilled": spilled,
            "markdown_path": str(md_path) if md_path else None,
            "full_bytes": full_bytes,
            "delivered_bytes": delivered_bytes,
        }

        with self._lock:
            _ensure_private_dir(self.reviews_dir)
            if md_path is not None:
                _atomic_write_private(md_path, full_markdown)
            _atomic_write_private(json_path, json.dumps(archive_record, indent=2, ensure_ascii=False) + "\n")

        delivered = False
        deliver_result: Any = None
        if deliver_fn is not None:
            deliver_result = deliver_fn(effective_target, delivered_text)
            delivered = True

        # Clear draft only after delivery succeeds (or when no deliver_fn is supplied)
        draft_cleared = self.clear_draft(safe_target)
        if not draft_cleared and clean_origin and clean_origin != safe_target:
            draft_cleared = self.clear_draft(clean_origin)

        return {
            "review_id": review_id,
            "schema_version": SCHEMA_VERSION,
            "route_mode": mode,
            "target_session": safe_target,
            "effective_target": effective_target,
            "origin_session": clean_origin,
            "item_count": len(normalized_items),
            "involved_files": involved_files,
            "archive_json_path": str(json_path),
            "markdown_path": str(md_path) if md_path else None,
            "spilled": spilled,
            "full_bytes": full_bytes,
            "delivered_bytes": delivered_bytes,
            "formatted_text": delivered_text,
            "full_markdown": full_markdown,
            "delivered": delivered,
            "deliver_result": deliver_result,
            "draft_cleared": draft_cleared,
        }
