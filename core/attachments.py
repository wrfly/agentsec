"""Clipboard Paste & Drag-Drop Attachment Service with Remote SSH Sync.

Implements Battlefront B §3 for AgentSec Desktop:
- Aligns with `POST /api/attachments`:
  - Sanitizes filenames (strips directory traversal, control chars, shell metacharacters).
  - Validates MIME type, extension allowlist, magic-byte sniffing / executable rejection,
    and size limit (default 25 MiB).
  - Persists files atomically to `<state_dir>/attachments/YYYY-MM/<att_id>-<clean_name>`
    with directory permissions `0700` and file permissions `0600`.
  - Maintains a private `0600` index at `<state_dir>/attachments/index.json` for fast lookup.
- On-demand remote node sync (`sync_to_remote`):
  - Synchronizes a local attachment to a remote `--host` node via `ssh` stdin streaming
    into a private remote temp file (`chmod 600` + `mv -f`), expanding `~` on the remote
    host so remote CLI image/file tools receive a guaranteed readable absolute path
    without any `scp` remote-shell double-parsing surface.

Pure Python standard library; zero third-party dependencies.
"""
from __future__ import annotations

import base64
import binascii
import contextlib
from datetime import datetime, timezone
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import threading
from typing import Any, Callable, Mapping, Optional
import uuid


DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024  # 25 MiB
MAX_CLEAN_FILENAME_LEN = 80

# Allowed MIME types -> canonical file extensions
ALLOWED_MIME_TO_EXTS: dict[str, tuple[str, ...]] = {
    "image/png": (".png",),
    "image/jpeg": (".jpg", ".jpeg"),
    "image/webp": (".webp",),
    "image/gif": (".gif",),
    "image/bmp": (".bmp",),
    "application/pdf": (".pdf",),
    "text/plain": (".txt", ".log", ".diff", ".patch"),
    "text/markdown": (".md", ".markdown"),
    "application/json": (".json", ".jsonl"),
    "text/csv": (".csv",),
    "text/yaml": (".yaml", ".yml"),
    "application/x-yaml": (".yaml", ".yml"),
    "application/xml": (".xml",),
    "text/xml": (".xml",),
}

ALLOWED_EXT_TO_MIME: dict[str, str] = {}
for _mime, _exts in ALLOWED_MIME_TO_EXTS.items():
    for _ext in _exts:
        ALLOWED_EXT_TO_MIME.setdefault(_ext, _mime)

# Executable / dangerous magic headers that are unconditionally rejected
_EXECUTABLE_MAGICS = (
    b"\x7fELF",      # Linux ELF
    b"MZ",           # Windows PE / DOS
    b"\xfe\xed\xfa\xce",  # Mach-O 32
    b"\xfe\xed\xfa\xcf",  # Mach-O 64
    b"\xcf\xfa\xed\xfe",  # Mach-O 64 LE
    b"\xce\xfa\xed\xfe",  # Mach-O 32 LE
    b"\xca\xfe\xba\xbe",  # Mach-O fat / Java class
)

_SAFE_ATT_ID_RE = re.compile(r"^att-[0-9]{8}-[a-f0-9]{12}$")
_SAFE_SSH_USER_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_SAFE_SSH_HOSTNAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_SAFE_REMOTE_PATH_CHARS_RE = re.compile(r"^[A-Za-z0-9._/@+-]+$")
_SAFE_REMOTE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_SAFE_FILENAME_CHAR_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _utc_now_iso() -> str:
    return _utc_now().isoformat(timespec="seconds").replace("+00:00", "Z")


def _ensure_private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(path, 0o700)
    return path


def _atomic_write_bytes_private(path: Path, data: bytes) -> None:
    _ensure_private_dir(path.parent)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(str(tmp), str(path))
        with contextlib.suppress(OSError):
            os.chmod(path, 0o600)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


def _sniff_magic_mime(data: bytes) -> Optional[str]:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    if data.startswith(b"%PDF-"):
        return "application/pdf"
    return None


def _is_executable_payload(data: bytes) -> bool:
    for sig in _EXECUTABLE_MAGICS:
        if data.startswith(sig):
            return True
    return False


def sanitize_filename(filename: str, fallback_ext: str = ".png") -> str:
    """Clean an untrusted upload filename into a safe basename with allowed extension."""
    raw = str(filename or "").replace("\x00", "").strip()
    # Strip any Unix or Windows directory components
    base = re.split(r"[/\\]", raw)[-1].strip()
    # Strip leading dots to avoid hidden files or ".."
    base = base.lstrip(".")
    if not base:
        return f"attachment{fallback_ext}"

    stem, ext = os.path.splitext(base)
    clean_stem = _SAFE_FILENAME_CHAR_RE.sub("_", stem).strip("._-")
    clean_stem = re.sub(r"_+", "_", clean_stem)
    if not clean_stem:
        clean_stem = "attachment"

    clean_ext = ext.lower()
    if not re.fullmatch(r"\.[a-z0-9]{1,10}", clean_ext):
        clean_ext = fallback_ext

    max_stem_len = max(8, MAX_CLEAN_FILENAME_LEN - len(clean_ext))
    clean_stem = clean_stem[:max_stem_len].rstrip("._-") or "attachment"
    return f"{clean_stem}{clean_ext}"


def validate_ssh_host(ssh_host: str) -> str:
    """Validate an SSH host specification against CLI flag injection and shell injection.

    Accepts `host`, `user@host`, `[ipv6]`, or `user@[ipv6]`.
    Rejects leading `-` on either user or hostname, non-IPv6 `:` (such as `box:evil`),
    control/whitespace characters, and shell metacharacters.
    """
    raw = str(ssh_host or "")
    if not raw or any(ord(ch) < 32 or ch in (" ", "\t", "\x7f") for ch in raw):
        raise ValueError(f"invalid ssh_host: {ssh_host!r}")
    if raw.startswith("-"):
        raise ValueError(f"invalid ssh_host: {ssh_host!r}")

    if "@" in raw:
        if raw.count("@") != 1:
            raise ValueError(f"invalid ssh_host: {ssh_host!r}")
        user, host_part = raw.split("@", 1)
        if not user or user.startswith("-") or not _SAFE_SSH_USER_RE.fullmatch(user):
            raise ValueError(f"invalid ssh_host: {ssh_host!r}")
    else:
        host_part = raw

    if not host_part or host_part.startswith("-") or host_part in (".", ".."):
        raise ValueError(f"invalid ssh_host: {ssh_host!r}")

    if host_part.startswith("[") or host_part.endswith("]"):
        if not (host_part.startswith("[") and host_part.endswith("]")):
            raise ValueError(f"invalid ssh_host: {ssh_host!r}")
        inner = host_part[1:-1]
        if not inner or "[" in inner or "]" in inner:
            raise ValueError(f"invalid ssh_host: {ssh_host!r}")
        try:
            ipaddress.IPv6Address(inner)
        except ValueError as exc:
            raise ValueError(f"invalid ssh_host: {ssh_host!r}") from exc
    else:
        if ":" in host_part or not _SAFE_SSH_HOSTNAME_RE.fullmatch(host_part):
            raise ValueError(f"invalid ssh_host: {ssh_host!r}")

    return raw


def _validate_remote_state_dir(remote_state_dir: str) -> str:
    """Strictly allowlist `remote_state_dir` as `/...`, `~`, or `~/...` with `[A-Za-z0-9._/@+-]`."""
    raw = str(remote_state_dir or "")
    if not raw:
        raise ValueError(f"invalid remote_state_dir: {remote_state_dir!r}")

    if raw == "~":
        return "~"
    if raw.startswith("~/"):
        rest = raw[2:]
        if rest:
            if not _SAFE_REMOTE_PATH_CHARS_RE.fullmatch(rest):
                raise ValueError(f"invalid remote_state_dir: {remote_state_dir!r}")
            rest_norm = rest.rstrip("/")
            if not rest_norm:
                return "~"
            if any(seg == ".." for seg in rest_norm.split("/")):
                raise ValueError(f"remote_state_dir must not contain '..': {remote_state_dir!r}")
            return f"~/{rest_norm}"
        return "~"
    if raw.startswith("/"):
        if not _SAFE_REMOTE_PATH_CHARS_RE.fullmatch(raw):
            raise ValueError(f"invalid remote_state_dir: {remote_state_dir!r}")
        norm = raw.rstrip("/") or "/"
        if any(seg == ".." for seg in norm.split("/")):
            raise ValueError(f"remote_state_dir must not contain '..': {remote_state_dir!r}")
        return norm

    raise ValueError(f"remote_state_dir must be absolute ('/') or home-relative ('~/...'): {remote_state_dir!r}")


def _decode_process_stream(val: Any) -> str:
    if isinstance(val, (bytes, bytearray)):
        return bytes(val).decode("utf-8", errors="replace")
    return str(val or "")


def _shell_expr_for_remote_dir(remote_state_dir: str) -> str:
    """Build a POSIX shell expression expanding leading `~` safely while quoting the rest."""
    if remote_state_dir == "~":
        return '"$HOME"'
    if remote_state_dir.startswith("~/"):
        rest = remote_state_dir[2:]
        return '"$HOME"/' + shlex.quote(rest)
    return shlex.quote(remote_state_dir)


# ---------- AttachmentService ----------


class AttachmentService:
    """Local attachment storage (`0700`/`0600`) and on-demand SSH/SCP remote node sync."""

    def __init__(
        self,
        state_dir: str | Path,
        *,
        max_bytes: int = DEFAULT_MAX_ATTACHMENT_BYTES,
    ):
        self.state_dir = Path(state_dir)
        self.attachments_dir = self.state_dir / "attachments"
        self.index_path = self.attachments_dir / "index.json"
        self.max_bytes = max(1, int(max_bytes))
        self._lock = threading.RLock()

    def _load_index(self) -> dict[str, dict[str, Any]]:
        if not self.index_path.is_file():
            return {}
        try:
            data = json.loads(self.index_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save_index(self, index: Mapping[str, Any]) -> None:
        raw = (json.dumps(index, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        _atomic_write_bytes_private(self.index_path, raw)

    def _resolve_mime_and_filename(
        self,
        data: bytes,
        filename: str,
        content_type: Optional[str],
    ) -> tuple[str, str]:
        if _is_executable_payload(data):
            raise ValueError("executable binary payloads are not allowed")

        sniffed = _sniff_magic_mime(data)
        declared_mime = (content_type or "").split(";", 1)[0].strip().lower()
        if declared_mime == "application/octet-stream":
            declared_mime = ""

        # Extract raw extension from untrusted filename (if any)
        raw_base = re.split(r"[/\\]", str(filename or "").replace("\x00", ""))[-1].strip()
        raw_ext = os.path.splitext(raw_base)[1].lower() if raw_base else ""

        if declared_mime:
            if declared_mime not in ALLOWED_MIME_TO_EXTS:
                raise ValueError(f"unsupported attachment MIME type: {declared_mime!r}")
            # Reject mismatched binary magic for declared image/pdf types
            if sniffed and sniffed != declared_mime:
                raise ValueError(f"payload signature ({sniffed}) does not match content_type ({declared_mime})")
            resolved_mime = declared_mime
            default_ext = ALLOWED_MIME_TO_EXTS[resolved_mime][0]
            if raw_ext and raw_ext not in ALLOWED_MIME_TO_EXTS[resolved_mime]:
                if raw_ext not in ALLOWED_EXT_TO_MIME:
                    raise ValueError(f"disallowed file extension {raw_ext!r} for {resolved_mime}")
                # Browsers often send text/plain for .md, .json, .yaml, .csv, etc.
                ext_mime = ALLOWED_EXT_TO_MIME[raw_ext]
                if declared_mime == "text/plain" and (
                    ext_mime.startswith("text/") or ext_mime in ("application/json", "application/x-yaml", "application/xml")
                ):
                    resolved_mime = ext_mime
                    default_ext = raw_ext
                else:
                    raise ValueError(f"extension {raw_ext!r} does not match content_type {declared_mime!r}")
        else:
            if raw_ext:
                if raw_ext not in ALLOWED_EXT_TO_MIME:
                    raise ValueError(f"unsupported attachment file extension: {raw_ext!r}")
                ext_mime = ALLOWED_EXT_TO_MIME[raw_ext]
                if sniffed and sniffed != ext_mime:
                    raise ValueError(f"payload signature ({sniffed}) does not match extension ({raw_ext})")
                resolved_mime = ext_mime
                default_ext = raw_ext
            elif sniffed and sniffed in ALLOWED_MIME_TO_EXTS:
                resolved_mime = sniffed
                default_ext = ALLOWED_MIME_TO_EXTS[sniffed][0]
            else:
                raise ValueError("unable to determine allowed MIME type or extension for attachment")

        clean_name = sanitize_filename(filename or f"paste{default_ext}", fallback_ext=default_ext)
        # Ensure final extension is valid for resolved_mime
        final_ext = os.path.splitext(clean_name)[1].lower()
        if final_ext not in ALLOWED_MIME_TO_EXTS[resolved_mime]:
            stem = os.path.splitext(clean_name)[0] or "attachment"
            clean_name = f"{stem}{default_ext}"

        return resolved_mime, clean_name

    # ----- Public Upload / Lookup API -----

    def save_attachment(
        self,
        data: bytes,
        filename: str = "paste.png",
        content_type: Optional[str] = None,
        *,
        max_bytes: Optional[int] = None,
    ) -> dict[str, Any]:
        """Validate and persist an uploaded or clipboard-pasted attachment.

        Writes to `<state_dir>/attachments/YYYY-MM/<att_id>-<clean_name>` with
        directory mode `0700` and file mode `0600`.
        """
        if not isinstance(data, (bytes, bytearray)):
            raise TypeError("attachment data must be bytes")
        payload = bytes(data)
        if not payload:
            raise ValueError("attachment payload is empty")

        limit = self.max_bytes if max_bytes is None else max(1, int(max_bytes))
        if len(payload) > limit:
            raise ValueError(f"attachment exceeds size limit ({len(payload)} > {limit} bytes)")

        resolved_mime, clean_name = self._resolve_mime_and_filename(payload, filename, content_type)
        now = _utc_now()
        ym = now.strftime("%Y-%m")
        date_slug = now.strftime("%Y%m%d")
        att_id = f"att-{date_slug}-{uuid.uuid4().hex[:12]}"
        digest = hashlib.sha256(payload).hexdigest()

        with self._lock:
            _ensure_private_dir(self.attachments_dir)
            month_dir = _ensure_private_dir(self.attachments_dir / ym)
            dest = month_dir / f"{att_id}-{clean_name}"
            _atomic_write_bytes_private(dest, payload)

            record: dict[str, Any] = {
                "id": att_id,
                "filename": clean_name,
                "original_filename": str(filename or ""),
                "content_type": resolved_mime,
                "size": len(payload),
                "sha256": digest,
                "path": str(dest.resolve()),
                "relative_path": f"attachments/{ym}/{att_id}-{clean_name}",
                "created_at": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
                "remote_paths": {},
            }
            index = self._load_index()
            index[att_id] = record
            self._save_index(index)

        return dict(record)

    def save_from_base64(
        self,
        b64_data: str,
        filename: str = "paste.png",
        content_type: Optional[str] = None,
        *,
        max_bytes: Optional[int] = None,
    ) -> dict[str, Any]:
        """Decode a base64 string (optionally a `data:<mime>;base64,...` URI) and persist."""
        raw_str = str(b64_data or "").strip()
        inferred_mime = content_type
        if raw_str.startswith("data:") and "," in raw_str:
            header, raw_str = raw_str.split(",", 1)
            m = re.match(r"^data:([^;,]+)", header, re.I)
            if m and not inferred_mime:
                inferred_mime = m.group(1).strip()
        try:
            decoded = base64.b64decode(raw_str, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError(f"invalid base64 attachment payload: {exc}") from exc
        return self.save_attachment(decoded, filename=filename, content_type=inferred_mime, max_bytes=max_bytes)

    def get_attachment(self, attachment_id: str) -> Optional[dict[str, Any]]:
        """Look up attachment metadata by `attachment_id` (index-backed with glob fallback)."""
        att_id = str(attachment_id or "").strip()
        if not _SAFE_ATT_ID_RE.fullmatch(att_id):
            return None
        with self._lock:
            index = self._load_index()
            rec = index.get(att_id)
            if isinstance(rec, dict):
                p = Path(str(rec.get("path") or ""))
                if p.is_file():
                    return dict(rec)
            # Fallback scan inside attachments_dir
            if self.attachments_dir.is_dir():
                matches = sorted(self.attachments_dir.glob(f"*/{att_id}-*"))
                if matches and matches[0].is_file():
                    p = matches[0].resolve()
                    ym = p.parent.name
                    clean_name = p.name[len(att_id) + 1:]
                    ext = os.path.splitext(clean_name)[1].lower()
                    return {
                        "id": att_id,
                        "filename": clean_name,
                        "original_filename": clean_name,
                        "content_type": ALLOWED_EXT_TO_MIME.get(ext, "application/octet-stream"),
                        "size": p.stat().st_size,
                        "sha256": hashlib.sha256(p.read_bytes()).hexdigest(),
                        "path": str(p),
                        "relative_path": f"attachments/{ym}/{p.name}",
                        "created_at": "",
                        "remote_paths": {},
                    }
        return None

    def build_attachments_map(
        self,
        attachment_ids: list[str] | tuple[str, ...],
        *,
        ssh_host: Optional[str] = None,
    ) -> dict[str, dict[str, Any]]:
        """Build an `attachments_map` suitable for `ReviewBundleService.submit_review`."""
        out: dict[str, dict[str, Any]] = {}
        for aid in attachment_ids:
            rec = self.get_attachment(aid)
            if rec is None:
                continue
            entry: dict[str, Any] = {"path": rec["path"], "local_path": rec["path"]}
            if ssh_host:
                rpath = (rec.get("remote_paths") or {}).get(ssh_host)
                if rpath:
                    entry["remote_path"] = rpath
            out[aid] = entry
        return out

    # ----- Remote Node Sync -----

    def sync_to_remote(
        self,
        attachment_id: str,
        ssh_host: str,
        remote_state_dir: str = "~/.agentsec",
        runner: Optional[Callable[..., Any]] = None,
        *,
        timeout: float = 30.0,
    ) -> dict[str, Any]:
        """Synchronize local attachment to a remote `--host` node via `ssh` stdin streaming.

        Creates `<remote_state_dir>/attachments/YYYY-MM` (`0700`) on the remote host,
        streams the file payload over SSH stdin into a private temp file (`umask 077`,
        `chmod 600`), atomically moves it into place (`mv -f`), resolves the canonical
        absolute path (`pwd -P`), and returns the remote readable absolute path.
        """
        att_id = str(attachment_id or "").strip()
        if not _SAFE_ATT_ID_RE.fullmatch(att_id):
            raise ValueError(f"invalid attachment_id: {attachment_id!r}")
        host = validate_ssh_host(ssh_host)
        r_state = _validate_remote_state_dir(remote_state_dir)

        record = self.get_attachment(att_id)
        if record is None:
            raise FileNotFoundError(f"attachment not found: {att_id}")

        local_path = Path(os.path.realpath(record["path"]))
        att_root = Path(os.path.realpath(self.attachments_dir))
        try:
            rel = local_path.relative_to(att_root)
        except ValueError as exc:
            raise PermissionError(f"attachment path escapes attachments root: {local_path}") from exc
        if not local_path.is_file():
            raise FileNotFoundError(f"local attachment file missing: {local_path}")

        rel_subdir = rel.parent.as_posix()  # e.g. "2026-12"
        filename = local_path.name          # e.g. "att-20261222-abcdef123456-shot.png"
        if (
            not rel_subdir
            or rel_subdir in (".", "..")
            or rel_subdir.startswith("-")
            or "/" in rel_subdir
            or not _SAFE_REMOTE_SEGMENT_RE.fullmatch(rel_subdir)
        ):
            raise ValueError(f"invalid attachment relative subdir: {rel_subdir!r}")
        if (
            not filename
            or filename in (".", "..")
            or filename.startswith("-")
            or not _SAFE_REMOTE_SEGMENT_RE.fullmatch(filename)
        ):
            raise ValueError(f"invalid attachment filename: {filename!r}")

        payload = local_path.read_bytes()
        run = runner or subprocess.run

        # Single-step SSH stdin stream: mkdir (0700) -> temp file (umask 077 + chmod 600) -> mv -f -> pwd -P
        base_expr = _shell_expr_for_remote_dir(r_state)
        att_quoted = shlex.quote("attachments")
        sub_quoted = shlex.quote(f"attachments/{rel_subdir}")
        file_quoted = shlex.quote(filename)
        tmp_name = f".{filename}.{uuid.uuid4().hex[:8]}.tmp"
        tmp_quoted = shlex.quote(tmp_name)
        remote_sync_cmd = (
            f"set -e; "
            f"base={base_expr}; "
            f"mkdir -p -- \"$base\"/{att_quoted} \"$base\"/{sub_quoted}; "
            f"chmod 700 -- \"$base\"/{att_quoted} \"$base\"/{sub_quoted}; "
            f"cd -- \"$base\"/{sub_quoted}; "
            f"tmp={tmp_quoted}; "
            f"umask 077; "
            f"if cat > \"$tmp\" && chmod 600 -- \"$tmp\" && mv -f -- \"$tmp\" {file_quoted}; then "
            f"pwd -P; "
            f"else "
            f"rm -f -- \"$tmp\"; exit 1; "
            f"fi"
        )
        ssh_argv = ["ssh", "-o", "BatchMode=yes", "--", host, remote_sync_cmd]
        ssh_res = run(ssh_argv, input=payload, capture_output=True, timeout=timeout, check=False)
        if getattr(ssh_res, "returncode", 1) != 0:
            err = (_decode_process_stream(getattr(ssh_res, "stderr", "")) or _decode_process_stream(getattr(ssh_res, "stdout", ""))).strip()
            raise RuntimeError(f"remote attachment sync failed on {host}: {err or 'ssh exited non-zero'}")

        stdout_text = _decode_process_stream(getattr(ssh_res, "stdout", ""))
        stdout_lines = [ln.strip() for ln in stdout_text.splitlines() if ln.strip()]
        if not stdout_lines or not stdout_lines[-1].startswith("/") or "\x00" in stdout_lines[-1]:
            raise RuntimeError(f"failed to resolve remote absolute path on {host}: {stdout_lines!r}")
        remote_dir_abs = stdout_lines[-1].rstrip("/")
        remote_file_abs = f"{remote_dir_abs}/{filename}" if remote_dir_abs else f"/{filename}"

        # Persist remote_paths cache in index.json
        with self._lock:
            index = self._load_index()
            if att_id in index and isinstance(index[att_id], dict):
                rpaths = dict(index[att_id].get("remote_paths") or {})
                rpaths[host] = remote_file_abs
                index[att_id]["remote_paths"] = rpaths
                self._save_index(index)

        return {
            "attachment_id": att_id,
            "ssh_host": host,
            "local_path": str(local_path),
            "remote_path": remote_file_abs,
            "synced": True,
        }
