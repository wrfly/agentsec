"""SQLite WAL Unified Messaging Bus (UMB) persistent store (Phase 1).

Implements design.md §1.2:
- SQLite WAL storage (`<home>/umb.db`) for durable, concurrent event persistence
- Full backward compatibility with existing `events/NNNNNN.json` file queues
- Large payload offload (>32 KiB -> `blobs/`) via `core.umb.offload_large_payload`
- Hub-and-Spoke ACL enforcement via `core.umb.check_acl`
- 0ms in-process pub-sub callbacks for Daemon WebSocket & Path B Direct Secretary
"""
from __future__ import annotations

import contextlib
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import threading
import time
from typing import Any, Callable, Mapping, Optional, Sequence, Union

from core.umb import (
    BLOB_OFFLOAD_BYTES,
    ENVELOPE_VERSION,
    PRIORITIES,
    WAKE_POLICIES,
    check_acl,
    offload_large_payload,
    ring_doorbell,
)

EventCallback = Callable[[dict[str, Any]], None]

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'system',
    kind TEXT NOT NULL DEFAULT 'report',
    subtype TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'normal',
    wake_policy TEXT NOT NULL DEFAULT 'coalesce',
    fp TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',
    summary TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    payload_ref TEXT,
    conv_id TEXT NOT NULL DEFAULT '',
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    acked_at TEXT,
    legacy_file_id INTEGER,
    meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_target_status ON events(target, status, id);
CREATE INDEX IF NOT EXISTS idx_events_target_fp ON events(target, fp);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_target_legacy ON events(target, legacy_file_id)
    WHERE legacy_file_id IS NOT NULL;
"""


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _fingerprint(text: str) -> str:
    return hashlib.sha256(str(text).encode("utf-8")).hexdigest()[:24]


class UmbSqliteStore:
    """Thread-safe SQLite WAL event store with legacy `events/*.json` compatibility."""

    def __init__(
        self,
        home: Path,
        *,
        db_path: Optional[Path] = None,
        blob_limit_bytes: int = BLOB_OFFLOAD_BYTES,
    ):
        self.home = Path(home)
        self.db_path = Path(db_path) if db_path else (self.home / "umb.db")
        self.blob_limit_bytes = int(blob_limit_bytes)
        self._lock = threading.RLock()
        self._subscribers: list[tuple[Optional[str], EventCallback]] = []
        self._legacy_sync_state: dict[tuple[str, str], dict[str, Any]] = {}
        self._init_db()

    def reset_legacy_sync_cache(self) -> None:
        """Clear incremental legacy-events sync cursors (forces a full rescan on next sync)."""
        with self._lock:
            self._legacy_sync_state.clear()

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=5.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    def _init_db(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.executescript(_SCHEMA_SQL)
                conn.commit()
            finally:
                conn.close()

    def journal_mode(self) -> str:
        """Return active SQLite journal mode (expected: 'wal')."""
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("PRAGMA journal_mode").fetchone()
                return str(row[0]).lower() if row else ""
            finally:
                conn.close()

    # ---------- Pub/Sub (0ms in-process wakeup) ----------

    def subscribe(self, callback: EventCallback, *, target: Optional[str] = None) -> Callable[[], None]:
        """Register an in-process listener invoked immediately on new events.

        If `target` is given (e.g. 'secretary'), only events for that target are delivered.
        Returns an unsubscribe callable.
        """
        entry = (target, callback)
        with self._lock:
            self._subscribers.append(entry)

        def _unsubscribe() -> None:
            with self._lock:
                with contextlib.suppress(ValueError):
                    self._subscribers.remove(entry)

        return _unsubscribe

    def _notify_subscribers(self, event: dict[str, Any]) -> None:
        with self._lock:
            subs = list(self._subscribers)
        ev_target = event.get("to")
        for sub_target, cb in subs:
            if sub_target is not None and sub_target != ev_target:
                continue
            with contextlib.suppress(Exception):
                cb(dict(event))

    # ---------- Event Write & Dedup ----------

    @staticmethod
    def _row_to_envelope(row: sqlite3.Row) -> dict[str, Any]:
        meta: dict[str, Any] = {}
        with contextlib.suppress(ValueError, TypeError):
            parsed = json.loads(row["meta_json"] or "{}")
            if isinstance(parsed, dict):
                meta = parsed
        return {
            "id": int(row["id"]),
            "at": row["created_at"],
            "created_at": row["created_at"],
            "kind": row["kind"],
            "status": row["status"],
            "fp": row["fp"],
            "text": row["text"],
            "envelope_version": ENVELOPE_VERSION,
            "from": row["source"],
            "to": row["target"],
            "subtype": row["subtype"],
            "priority": row["priority"],
            "wake_policy": row["wake_policy"],
            "summary": row["summary"],
            "payload_ref": row["payload_ref"],
            "conv_id": row["conv_id"],
            "retry_count": int(row["retry_count"]),
            "delivered_at": row["delivered_at"],
            "acked_at": row["acked_at"],
            "legacy_file_id": row["legacy_file_id"],
            "meta": meta,
        }

    def publish(
        self,
        text: str,
        *,
        source: str = "system",
        target: str = "secretary",
        kind: str = "report",
        subtype: str = "",
        priority: str = "normal",
        wake_policy: Optional[str] = None,
        key: Optional[str] = None,
        conv_id: str = "",
        meta: Optional[Mapping[str, Any]] = None,
        enforce_acl: bool = True,
        delegator_of_sender: Optional[str] = None,
        delegator_of_target: Optional[str] = None,
        allow_peer: bool = False,
        ring: bool = True,
        legacy_file_id: Optional[int] = None,
    ) -> dict[str, Any]:
        """Persist one event in SQLite WAL, deduplicate, ring doorbell, and notify subscribers."""
        if enforce_acl:
            ok, why = check_acl(
                source,
                target,
                delegator_of_sender=delegator_of_sender,
                delegator_of_target=delegator_of_target,
                allow_peer=allow_peer,
            )
            if not ok:
                raise PermissionError(why)

        if priority not in PRIORITIES:
            priority = "normal"
        if wake_policy not in WAKE_POLICIES:
            wake_policy = "immediate" if (kind == "error" or priority == "urgent") else "coalesce"

        fp = key or _fingerprint(text)
        created_at = _utc_now_iso()
        meta_json = json.dumps(dict(meta or {}), ensure_ascii=False)

        event: dict[str, Any]
        inserted = False
        with self._lock:
            conn = self._connect()
            try:
                # Atomic dedup with legacy `events/NNNNNN.json` when linked by legacy_file_id
                if legacy_file_id is not None:
                    by_legacy = conn.execute(
                        "SELECT * FROM events WHERE target = ? AND legacy_file_id = ? LIMIT 1",
                        (target, int(legacy_file_id)),
                    ).fetchone()
                    if by_legacy is not None:
                        return self._row_to_envelope(by_legacy)

                # Dedup matching existing record_event semantics:
                # - keyed events never re-fire once recorded (even if acked)
                # - unkeyed events dedup while status in ('new', 'delivered')
                if key:
                    dup = conn.execute(
                        "SELECT * FROM events WHERE target = ? AND fp = ? ORDER BY id DESC LIMIT 1",
                        (target, fp),
                    ).fetchone()
                else:
                    dup = conn.execute(
                        "SELECT * FROM events WHERE target = ? AND fp = ? AND status IN ('new', 'delivered') "
                        "ORDER BY id DESC LIMIT 1",
                        (target, fp),
                    ).fetchone()
                if dup is not None:
                    if legacy_file_id is not None and dup["legacy_file_id"] is None:
                        try:
                            conn.execute(
                                "UPDATE events SET legacy_file_id = ? WHERE id = ?",
                                (int(legacy_file_id), int(dup["id"])),
                            )
                            conn.commit()
                        except sqlite3.IntegrityError:
                            conn.rollback()
                            by_legacy = conn.execute(
                                "SELECT * FROM events WHERE target = ? AND legacy_file_id = ? LIMIT 1",
                                (target, int(legacy_file_id)),
                            ).fetchone()
                            if by_legacy is not None:
                                return self._row_to_envelope(by_legacy)
                        dup = conn.execute("SELECT * FROM events WHERE id = ?", (int(dup["id"]),)).fetchone()
                    return self._row_to_envelope(dup)

                try:
                    cur = conn.execute(
                        """
                        INSERT INTO events (
                            target, source, kind, subtype, priority, wake_policy, fp,
                            status, summary, text, payload_ref, conv_id, retry_count,
                            created_at, legacy_file_id, meta_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'new', '', ?, NULL, ?, 0, ?, ?, ?)
                        """,
                        (
                            target,
                            source,
                            kind,
                            subtype,
                            priority,
                            wake_policy,
                            fp,
                            str(text),
                            conv_id,
                            created_at,
                            int(legacy_file_id) if legacy_file_id is not None else None,
                            meta_json,
                        ),
                    )
                except sqlite3.IntegrityError:
                    conn.rollback()
                    if legacy_file_id is not None:
                        by_legacy = conn.execute(
                            "SELECT * FROM events WHERE target = ? AND legacy_file_id = ? LIMIT 1",
                            (target, int(legacy_file_id)),
                        ).fetchone()
                        if by_legacy is not None:
                            return self._row_to_envelope(by_legacy)
                    raise
                ev_id = int(cur.lastrowid)
                inline_text, payload_ref, summary = offload_large_payload(
                    str(text),
                    self.home,
                    ev_id,
                    limit_bytes=self.blob_limit_bytes,
                )
                conn.execute(
                    "UPDATE events SET text = ?, payload_ref = ?, summary = ? WHERE id = ?",
                    (inline_text, payload_ref, summary, ev_id),
                )
                conn.commit()
                row = conn.execute("SELECT * FROM events WHERE id = ?", (ev_id,)).fetchone()
                event = self._row_to_envelope(row)
                inserted = True
            finally:
                conn.close()

        if inserted:
            if ring:
                with contextlib.suppress(Exception):
                    event_dir = self.home if target == "secretary" else (self.home / "workers" / target.split(":", 1)[-1])
                    ring_doorbell(event_dir)
            self._notify_subscribers(event)
        return event

    # ---------- Query & State Transitions ----------

    def get_event(self, event_id: int) -> Optional[dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("SELECT * FROM events WHERE id = ?", (int(event_id),)).fetchone()
                return self._row_to_envelope(row) if row is not None else None
            finally:
                conn.close()

    def list_events(
        self,
        *,
        target: Optional[str] = None,
        status: Optional[Union[str, Sequence[str]]] = None,
        since_id: int = 0,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        clauses = ["id > ?"]
        params: list[Any] = [int(since_id)]
        if target is not None:
            clauses.append("target = ?")
            params.append(target)
        if status is not None:
            if isinstance(status, str):
                clauses.append("status = ?")
                params.append(status)
            else:
                st_list = [str(s) for s in status]
                if st_list:
                    placeholders = ",".join("?" for _ in st_list)
                    clauses.append(f"status IN ({placeholders})")
                    params.extend(st_list)
        sql = f"SELECT * FROM events WHERE {' AND '.join(clauses)} ORDER BY id ASC LIMIT ?"
        params.append(max(1, int(limit)))
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute(sql, params).fetchall()
                return [self._row_to_envelope(r) for r in rows]
            finally:
                conn.close()

    def list_recent_events(
        self,
        *,
        target: Optional[str] = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        """Return the most recent `limit` events ordered chronologically (`id ASC`)."""
        clauses: list[str] = []
        params: list[Any] = []
        if target is not None:
            clauses.append("target = ?")
            params.append(target)
        where = f"WHERE {' AND '.join(clauses)} " if clauses else ""
        sql = f"SELECT * FROM events {where}ORDER BY id DESC LIMIT ?"
        params.append(max(1, int(limit)))
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute(sql, params).fetchall()
                rows.reverse()
                return [self._row_to_envelope(r) for r in rows]
            finally:
                conn.close()

    def mark_delivered(self, event_ids: Sequence[int], *, conv_id: str = "") -> int:
        ids = [int(i) for i in event_ids]
        if not ids:
            return 0
        ts = _utc_now_iso()
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    f"UPDATE events SET status = 'delivered', delivered_at = ?, conv_id = COALESCE(NULLIF(?, ''), conv_id) "
                    f"WHERE id IN ({placeholders}) AND status = 'new'",
                    [ts, conv_id, *ids],
                )
                conn.commit()
                return cur.rowcount
            finally:
                conn.close()

    def mark_acked(self, event_ids: Sequence[int]) -> int:
        ids = [int(i) for i in event_ids]
        if not ids:
            return 0
        ts = _utc_now_iso()
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    f"UPDATE events SET status = 'acked', acked_at = ? "
                    f"WHERE id IN ({placeholders}) AND status IN ('new', 'delivered')",
                    [ts, *ids],
                )
                conn.commit()
                return cur.rowcount
            finally:
                conn.close()

    def requeue(self, event_ids: Sequence[int]) -> int:
        """Roll delivered events back to 'new' and increment retry_count (e.g. after turn error)."""
        ids = [int(i) for i in event_ids]
        if not ids:
            return 0
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    f"UPDATE events SET status = 'new', delivered_at = NULL, retry_count = retry_count + 1 "
                    f"WHERE id IN ({placeholders}) AND status = 'delivered'",
                    ids,
                )
                conn.commit()
                return cur.rowcount
            finally:
                conn.close()

    # ---------- Compatibility with legacy `events/NNNNNN.json` ----------

    @staticmethod
    def _sync_one_legacy_file(
        conn: sqlite3.Connection,
        path: Path,
        legacy_id: int,
        target: str,
        existing_cache: Optional[dict[tuple[str, int], sqlite3.Row]] = None,
    ) -> tuple[bool, bool, Optional[str]]:
        """Sync one `events/NNNNNN.json` file into SQLite.

        Returns `(imported, updated, synced_status)`.
        """
        try:
            rec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False, False, None
        if not isinstance(rec, dict):
            return False, False, None
        ev_target = str(rec.get("to") or target)
        rec_status = str(rec.get("status") or "new")
        rec_delivered_at = rec.get("delivered_at")
        rec_acked_at = rec.get("acked_at")
        rec_conv = str(rec.get("conv") or rec.get("conv_id") or "")
        rec_retry = int(rec.get("retry_count") or 0)
        if existing_cache is not None:
            exists = existing_cache.get((ev_target, legacy_id))
        else:
            exists = conn.execute(
                "SELECT id, status, delivered_at, acked_at, conv_id, retry_count "
                "FROM events WHERE target = ? AND legacy_file_id = ?",
                (ev_target, legacy_id),
            ).fetchone()
        if exists is not None:
            eff_conv = rec_conv or str(exists["conv_id"] or "")
            if (
                exists["status"] != rec_status
                or exists["delivered_at"] != rec_delivered_at
                or exists["acked_at"] != rec_acked_at
                or exists["conv_id"] != eff_conv
                or int(exists["retry_count"] or 0) != rec_retry
            ):
                conn.execute(
                    "UPDATE events SET status = ?, delivered_at = ?, acked_at = ?, "
                    "conv_id = ?, retry_count = ? WHERE id = ?",
                    (
                        rec_status,
                        rec_delivered_at,
                        rec_acked_at,
                        eff_conv,
                        rec_retry,
                        int(exists["id"]),
                    ),
                )
                return False, True, rec_status
            return False, False, rec_status
        text = str(rec.get("text") or "")
        first_line = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO events (
                target, source, kind, subtype, priority, wake_policy, fp,
                status, summary, text, payload_ref, conv_id, retry_count,
                created_at, delivered_at, acked_at, legacy_file_id, meta_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
            """,
            (
                ev_target,
                str(rec.get("from") or "system"),
                str(rec.get("kind") or "report"),
                str(rec.get("subtype") or ""),
                str(rec.get("priority") or "normal"),
                str(rec.get("wake_policy") or "coalesce"),
                str(rec.get("fp") or _fingerprint(text)),
                rec_status,
                str(rec.get("summary") or first_line[:200]),
                text,
                rec.get("payload_ref"),
                rec_conv,
                rec_retry,
                str(rec.get("at") or _utc_now_iso()),
                rec_delivered_at,
                rec_acked_at,
                legacy_id,
            ),
        )
        return (cur.rowcount > 0), False, rec_status

    def sync_from_legacy_events(self, event_home: Optional[Path] = None, *, target: str = "secretary") -> int:
        """Incrementally import any legacy `events/NNNNNN.json` files not yet present or updated in SQLite WAL.

        Uses `<home>/events/` directory `mtime_ns` + per-file cursor tracking so steady-state calls
        with an unchanged directory return in O(1) without scanning historical files or opening SQLite.
        Safe to call repeatedly (idempotent via `(target, legacy_file_id)` unique index).
        """
        root = Path(event_home) if event_home else self.home
        ev_dir = root / "events"
        try:
            dir_st = os.stat(ev_dir)
            if not stat.S_ISDIR(dir_st.st_mode):
                return 0
        except OSError:
            return 0

        dir_sig = (dir_st.st_dev, dir_st.st_ino, dir_st.st_mtime_ns, dir_st.st_ctime_ns, dir_st.st_size)
        try:
            real_ev_dir = os.path.realpath(str(ev_dir))
        except OSError:
            real_ev_dir = str(ev_dir)
        dir_key = (real_ev_dir, target)
        # Racy-timestamp guard (50ms) so rapid back-to-back writes within a coarse filesystem mtime tick
        # are never missed AND never poison the cached dir/file signatures after the 50ms window settles.
        racy_ns = 50_000_000
        is_racy = abs(time.time_ns() - dir_st.st_mtime_ns) < racy_ns

        imported = 0
        updated = 0
        with self._lock:
            state = self._legacy_sync_state.get(dir_key)

            # Fast O(1) path: directory signature settled & unchanged, and outside coarse-mtime race window.
            # Only stat tracked non-acked / unsettled files (usually 0-5) to detect in-place status transitions.
            if state is not None and state["dir_sig"] is not None and state["dir_sig"] == dir_sig and not is_racy:
                pending_files: dict[int, tuple[Path, Optional[tuple[int, int, int, int]]]] = state["pending_files"]
                if not pending_files:
                    return 0
                dirty_pending: list[tuple[int, Path, tuple[int, int, int, int], int]] = []
                gone_ids: list[int] = []
                now_ns = time.time_ns()
                for lid, (fpath, prev_fsig) in pending_files.items():
                    try:
                        fst = fpath.stat()
                        fsig = (fst.st_dev, fst.st_ino, fst.st_mtime_ns, fst.st_size)
                    except OSError:
                        gone_ids.append(lid)
                        continue
                    file_racy = abs(now_ns - fst.st_mtime_ns) < racy_ns
                    if prev_fsig is None or fsig != prev_fsig or file_racy:
                        dirty_pending.append((lid, fpath, fsig, fst.st_mtime_ns))
                for lid in gone_ids:
                    pending_files.pop(lid, None)
                if not dirty_pending:
                    return 0
                conn = self._connect()
                try:
                    for lid, fpath, fsig, fmtime_ns in sorted(dirty_pending, key=lambda x: x[0]):
                        imp, upd, synced_st = self._sync_one_legacy_file(conn, fpath, lid, target)
                        if imp:
                            imported += 1
                        if upd:
                            updated += 1
                        settled_fsig = None if abs(time.time_ns() - fmtime_ns) < racy_ns else fsig
                        if synced_st == "acked" and settled_fsig is not None:
                            pending_files.pop(lid, None)
                            state["acked_sigs"][lid] = settled_fsig
                        else:
                            state["acked_sigs"].pop(lid, None)
                            pending_files[lid] = (fpath, settled_fsig)
                    if imported or updated:
                        conn.commit()
                finally:
                    conn.close()
                return imported

            # Incremental directory scan (cold start, dir_sig changed/unsettled, or within 50ms racy window)
            scanned: list[tuple[int, Path, tuple[int, int, int, int], int]] = []
            with contextlib.suppress(OSError):
                with os.scandir(ev_dir) as it:
                    for entry in it:
                        name = entry.name
                        if not name.endswith(".json"):
                            continue
                        stem = name[:-5]
                        if not stem.isdigit():
                            continue
                        try:
                            fst = entry.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        if not stat.S_ISREG(fst.st_mode):
                            continue
                        scanned.append(
                            (int(stem), Path(entry.path), (fst.st_dev, fst.st_ino, fst.st_mtime_ns, fst.st_size), fst.st_mtime_ns)
                        )

            settled_dir_sig = None if abs(time.time_ns() - dir_st.st_mtime_ns) < racy_ns else dir_sig

            if not scanned:
                self._legacy_sync_state[dir_key] = {
                    "dir_sig": settled_dir_sig,
                    "max_seen_id": 0,
                    "acked_sigs": {},
                    "pending_files": {},
                }
                return 0

            scanned.sort(key=lambda x: x[0])
            max_disk_id = scanned[-1][0]

            if state is not None:
                acked_sigs: dict[int, tuple[int, int, int, int]] = state["acked_sigs"]
                pending_files = state["pending_files"]
                max_seen_id = int(state["max_seen_id"])
                to_process: list[tuple[int, Path, tuple[int, int, int, int], int]] = []
                present_ids: set[int] = set()
                now_ns = time.time_ns()
                for lid, fpath, fsig, fmtime_ns in scanned:
                    present_ids.add(lid)
                    file_racy = abs(now_ns - fmtime_ns) < racy_ns
                    if lid <= max_seen_id and not file_racy:
                        if acked_sigs.get(lid) == fsig:
                            continue
                        prev_pend = pending_files.get(lid)
                        if prev_pend is not None and prev_pend[1] is not None and prev_pend[1] == fsig:
                            continue
                    to_process.append((lid, fpath, fsig, fmtime_ns))
                for old_lid in [k for k in pending_files if k not in present_ids]:
                    pending_files.pop(old_lid, None)
                if not to_process:
                    state["dir_sig"] = settled_dir_sig
                    state["max_seen_id"] = max(max_seen_id, max_disk_id)
                    return 0
                conn = self._connect()
                try:
                    for lid, fpath, fsig, fmtime_ns in to_process:
                        imp, upd, synced_st = self._sync_one_legacy_file(conn, fpath, lid, target)
                        if imp:
                            imported += 1
                        if upd:
                            updated += 1
                        settled_fsig = None if abs(time.time_ns() - fmtime_ns) < racy_ns else fsig
                        if synced_st == "acked" and settled_fsig is not None:
                            pending_files.pop(lid, None)
                            acked_sigs[lid] = settled_fsig
                        else:
                            acked_sigs.pop(lid, None)
                            pending_files[lid] = (fpath, settled_fsig)
                    if imported or updated:
                        conn.commit()
                finally:
                    conn.close()
                state["dir_sig"] = None if abs(time.time_ns() - dir_st.st_mtime_ns) < racy_ns else dir_sig
                state["max_seen_id"] = max(max_seen_id, max_disk_id)
                return imported

            # Cold start for this directory: batch-load existing legacy rows in 1 SQLite query
            acked_sigs = {}
            pending_files = {}
            conn = self._connect()
            try:
                rows = conn.execute(
                    "SELECT id, target, status, delivered_at, acked_at, conv_id, retry_count, legacy_file_id "
                    "FROM events WHERE legacy_file_id IS NOT NULL"
                ).fetchall()
                existing_by_key: dict[tuple[str, int], sqlite3.Row] = {}
                existing_by_lid: dict[int, list[sqlite3.Row]] = {}
                for r in rows:
                    rlid = int(r["legacy_file_id"])
                    existing_by_key[(str(r["target"]), rlid)] = r
                    existing_by_lid.setdefault(rlid, []).append(r)

                for lid, fpath, fsig, fmtime_ns in scanned:
                    target_row = existing_by_key.get((target, lid))
                    lid_rows = existing_by_lid.get(lid)
                    settled_fsig = None if abs(time.time_ns() - fmtime_ns) < racy_ns else fsig
                    if (
                        target_row is not None
                        and lid_rows
                        and all(r["status"] == "acked" for r in lid_rows)
                        and settled_fsig is not None
                    ):
                        acked_sigs[lid] = settled_fsig
                        continue
                    imp, upd, synced_st = self._sync_one_legacy_file(
                        conn, fpath, lid, target, existing_cache=existing_by_key
                    )
                    if imp:
                        imported += 1
                    if upd:
                        updated += 1
                    settled_fsig = None if abs(time.time_ns() - fmtime_ns) < racy_ns else fsig
                    if synced_st == "acked" and settled_fsig is not None:
                        acked_sigs[lid] = settled_fsig
                    else:
                        pending_files[lid] = (fpath, settled_fsig)
                if imported or updated:
                    conn.commit()
            finally:
                conn.close()

            self._legacy_sync_state[dir_key] = {
                "dir_sig": None if abs(time.time_ns() - dir_st.st_mtime_ns) < racy_ns else dir_sig,
                "max_seen_id": max_disk_id,
                "acked_sigs": acked_sigs,
                "pending_files": pending_files,
            }
        return imported
