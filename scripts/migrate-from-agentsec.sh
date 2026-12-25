#!/usr/bin/env bash
# Idempotent migration script: agentsec -> curia (Linux & macOS, local & --remote).
#
# Migrates state directories, JSON/text configs, plugins, hooks, desktop entries, and
# ~/.local/bin symlinks from legacy `agentsec` naming to `curia` without needing a
# runtime compatibility layer in code.
set -euo pipefail

DRY_RUN=0
STOP_ACTIVE=0
NO_SYMLINK=0
REMOTE_TARGET=""
REMOTE_MODE=0
REPO_DIR=""
BACKUP_DIR=""

usage() {
  cat <<'EOF'
Usage: migrate-from-agentsec.sh [OPTIONS]

Idempotently migrate a local or remote host from `agentsec` to `curia`.

Options:
  --dry-run, -n         Preview every planned action without modifying anything
  --stop                Gracefully stop active legacy `agentsec` tmux sessions and
                        background daemons (e.g. `lifecycle reminders`, `daemon`, `watch`)
                        before migrating
  --no-symlink          Skip creating compatibility symlinks (~/.agentsec -> ~/.curia,
                        ~/.agentsec-remote -> ~/.curia-remote, agentsec -> curia,
                        agentsec-desktop -> curia-desktop)
  --repo <dir>          Path to the curia repository checkout (default: auto-detect)
  --backup-dir <dir>    Directory for pre-migration backup (default: ~/.curia-migration-backup-<ts>)
  --remote <ssh-target> Run remote migration over SSH (e.g. --remote user@host)
  --remote-mode         Run directly in remote-host mode (used internally by --remote)
  -h, --help            Show this help message

Examples:
  ./scripts/migrate-from-agentsec.sh --dry-run
  ./scripts/migrate-from-agentsec.sh --stop
  ./scripts/migrate-from-agentsec.sh --remote user@host --dry-run
  ./scripts/migrate-from-agentsec.sh --remote user@host --stop
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run|-n)
      DRY_RUN=1
      shift
      ;;
    --stop)
      STOP_ACTIVE=1
      shift
      ;;
    --no-symlink)
      NO_SYMLINK=1
      shift
      ;;
    --remote)
      [ "$#" -ge 2 ] || { echo "[ERROR] --remote requires an argument" >&2; exit 2; }
      REMOTE_TARGET="$2"
      shift 2
      ;;
    --remote=*)
      REMOTE_TARGET="${1#*=}"
      shift
      ;;
    --remote-mode)
      REMOTE_MODE=1
      shift
      ;;
    --repo)
      [ "$#" -ge 2 ] || { echo "[ERROR] --repo requires an argument" >&2; exit 2; }
      REPO_DIR="$2"
      shift 2
      ;;
    --repo=*)
      REPO_DIR="${1#*=}"
      shift
      ;;
    --backup-dir)
      [ "$#" -ge 2 ] || { echo "[ERROR] --backup-dir requires an argument" >&2; exit 2; }
      BACKUP_DIR="$2"
      shift 2
      ;;
    --backup-dir=*)
      BACKUP_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[ERROR] Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Remote dispatch: stream this script over SSH so the remote host does not need
# the updated checkout present beforehand.
if [ -n "$REMOTE_TARGET" ]; then
  if [ ! -f "$0" ]; then
    echo "[ERROR] Cannot stream script over SSH: script path '$0' is not a regular file" >&2
    exit 1
  fi
  SSH_BIN="${CURIA_MIGRATE_SSH:-ssh}"
  remote_args=("--remote-mode")
  [ "$DRY_RUN" -eq 1 ] && remote_args+=("--dry-run")
  [ "$STOP_ACTIVE" -eq 1 ] && remote_args+=("--stop")
  [ "$NO_SYMLINK" -eq 1 ] && remote_args+=("--no-symlink")
  if [ -n "$REPO_DIR" ]; then
    remote_args+=("--repo" "$REPO_DIR")
  fi
  if [ -n "$BACKUP_DIR" ]; then
    remote_args+=("--backup-dir" "$BACKUP_DIR")
  fi
  # Shell-quote forwarded arguments safely for the remote `bash -s -- ...` invocation.
  quoted_args=""
  for arg in "${remote_args[@]}"; do
    q=$(printf "'%s'" "$(printf '%s' "$arg" | sed "s/'/'\\\\''/g")")
    quoted_args="$quoted_args $q"
  done
  echo "[INFO] Running remote migration on $REMOTE_TARGET ..."
  exec "$SSH_BIN" -- "$REMOTE_TARGET" "bash -s --$quoted_args" < "$0"
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "[ERROR] python3 is required to run this migration script." >&2
  exit 1
fi

# Auto-detect local repo directory when invoked as a file (not via stdin in --remote-mode).
if [ -z "$REPO_DIR" ] && [ "$REMOTE_MODE" -eq 0 ] && [ -f "$0" ]; then
  script_dir=$(cd "$(dirname "$0")" && pwd)
  candidate=$(cd "$script_dir/.." && pwd)
  if [ -f "$candidate/bin/curia" ]; then
    REPO_DIR="$candidate"
  fi
fi

export CURIA_MIGRATE_DRY_RUN="$DRY_RUN"
export CURIA_MIGRATE_STOP="$STOP_ACTIVE"
export CURIA_MIGRATE_NO_SYMLINK="$NO_SYMLINK"
export CURIA_MIGRATE_REMOTE_MODE="$REMOTE_MODE"
export CURIA_MIGRATE_REPO_DIR="$REPO_DIR"
export CURIA_MIGRATE_BACKUP_DIR="$BACKUP_DIR"
export CURIA_MIGRATE_PARENT_PID="$$"

python3 - <<'PY'
import datetime as dt
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

DRY_RUN = os.environ.get("CURIA_MIGRATE_DRY_RUN") == "1"
STOP_ACTIVE = os.environ.get("CURIA_MIGRATE_STOP") == "1"
NO_SYMLINK = os.environ.get("CURIA_MIGRATE_NO_SYMLINK") == "1"
REMOTE_MODE = os.environ.get("CURIA_MIGRATE_REMOTE_MODE") == "1"
REPO_ARG = os.environ.get("CURIA_MIGRATE_REPO_DIR") or ""
BACKUP_ARG = os.environ.get("CURIA_MIGRATE_BACKUP_DIR") or ""
PARENT_PID = int(os.environ.get("CURIA_MIGRATE_PARENT_PID") or 0)

HOME = Path.home()
OLD_HOME = HOME / ".agentsec"
NEW_HOME = HOME / ".curia"
LEGACY_CLAUDESEC_HOME = HOME / ".claudesec"
OLD_REMOTE = HOME / ".agentsec-remote"
NEW_REMOTE = HOME / ".curia-remote"
LEGACY_CLAUDESEC_REMOTE = HOME / ".claudesec-remote"
BIN_DIR = HOME / ".local" / "bin"

SENSITIVE_FILES = {
    "telegram.json",
    "calendar.json",
    "daemon.token",
    "desktop-voice.json",
    "config.json",
    "registry.json",
    "secretary.session",
    "settings.json",
    "hooks.json",
    "servers.json",
}

changes: list[str] = []
warnings: list[str] = []


def log(level: str, msg: str) -> None:
    prefix = f"[DRY-RUN] [{level}]" if (DRY_RUN and level not in ("ERROR", "WARN")) else f"[{level}]"
    stream = sys.stderr if level in ("ERROR", "WARN") else sys.stdout
    print(f"{prefix} {msg}", file=stream)


def record_change(desc: str) -> None:
    changes.append(desc)
    log("CHANGE", desc)


def record_warn(msg: str) -> None:
    warnings.append(msg)
    log("WARN", msg)


# ---------- Active session & process checks ----------

def ancestor_pids() -> set[int]:
    """Return PIDs of this python process and all its ancestors so we never flag/kill ourselves."""
    ancestors = {os.getpid()}
    if PARENT_PID > 0:
        ancestors.add(PARENT_PID)
    ppid_map: dict[int, int] = {}
    try:
        out = subprocess.check_output(["ps", "-eo", "pid=,ppid="], text=True, stderr=subprocess.DEVNULL)
        for line in out.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                ppid_map[int(parts[0])] = int(parts[1])
    except (OSError, subprocess.SubprocessError):
        return ancestors
    cur = os.getpid()
    for _ in range(32):
        nxt = ppid_map.get(cur)
        if not nxt or nxt <= 1 or nxt in ancestors:
            break
        ancestors.add(nxt)
        cur = nxt
    return ancestors


PYTHON_EXE_RE = re.compile(r"^python(?:\d+(?:\.\d+)*)?$")
ENV_VALUE_FLAGS = frozenset({"-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-P"})
LEGACY_SUBCMDS = (
    ("lifecycle", "reminders"),
    ("daemon",),
    ("watch",),
    ("run",),
    ("dashboard",),
    ("sidebar",),
    ("remote-bridge",),
    ("remote-view",),
    ("wait",),
)


def is_legacy_agentsec_proc(args: str) -> bool:
    """Strictly match actual legacy `agentsec` long-running processes and `agentsec-desktop`
    Electron instances by parsed argv.

    Never matches shell wrappers (`bash -c "... agentsec hook ..."`), editors,
    grep, tmux commands, or AI agent prompts that merely mention `agentsec`.
    """
    try:
        tokens = shlex.split(args)
    except ValueError:
        tokens = args.split()
    if not tokens:
        return False

    idx = 0
    if os.path.basename(tokens[idx]) == "env":
        idx += 1
        while idx < len(tokens):
            tok = tokens[idx]
            if tok == "--":
                idx += 1
                break
            if tok in ENV_VALUE_FLAGS:
                idx += 2
                continue
            if tok.startswith("-") or "=" in tok:
                idx += 1
                continue
            break
        if idx >= len(tokens):
            return False

    raw_exe = tokens[idx]
    exe = os.path.basename(raw_exe)
    exe_low = exe.lower()

    # Packaged Electron desktop app (Linux agentsec-desktop / AppImage, macOS AgentSec.app)
    if (
        exe_low == "agentsec-desktop"
        or (exe_low.endswith(".appimage") and "agentsec" in exe_low)
        or "/agentsec.app/contents/macos/" in raw_exe.lower()
    ):
        return True
    # Dev Electron launched directly against an agentsec-desktop profile/directory
    if exe_low == "electron":
        if any("agentsec-desktop" in tok.lower() for tok in tokens[idx + 1:]):
            return True
        return False

    if PYTHON_EXE_RE.match(exe):
        idx += 1
        while idx < len(tokens) and tokens[idx].startswith("-"):
            flag = tokens[idx]
            if flag in ("-c", "-m") or flag.startswith("-c") or flag.startswith("-m"):
                return False
            idx += 1
            if flag in ("-W", "-X") and idx < len(tokens):
                idx += 1
        if idx >= len(tokens):
            return False
        exe = os.path.basename(tokens[idx])

    if exe != "agentsec":
        return False

    sub = tokens[idx + 1:]
    if not sub:
        return False
    for pat in LEGACY_SUBCMDS:
        if len(sub) >= len(pat) and tuple(sub[:len(pat)]) == pat:
            return True
    return False


def send_signal_to_pid(pid: int, sig_name: str) -> str:
    """Send TERM or KILL to a PID via `kill` on PATH (fallback to os.kill).

    Returns one of: 'ok', 'gone', 'perm', 'error'.
    """
    if shutil.which("kill"):
        try:
            proc = subprocess.run(
                ["kill", f"-{sig_name}", str(pid)],
                capture_output=True,
                text=True,
                check=False,
            )
        except OSError:
            return "error"
        if proc.returncode == 0:
            return "ok"
        err = (proc.stderr or "").lower()
        if "no such process" in err or "esrch" in err or "doesn't exist" in err:
            return "gone"
        if "operation not permitted" in err or "permission denied" in err or "eperm" in err:
            return "perm"
        return "error"
    sig = getattr(signal, f"SIG{sig_name}")
    try:
        os.kill(pid, sig)
        return "ok"
    except ProcessLookupError:
        return "gone"
    except PermissionError:
        return "perm"


def detect_legacy_tmux_sessions() -> list[str]:
    if not shutil.which("tmux"):
        return []
    try:
        proc = subprocess.run(
            ["tmux", "list-sessions", "-F", "#{session_name}"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return []
    if proc.returncode != 0:
        return []
    names = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    targets = {"agentsec", "agentsec-remote"}
    # Also include configured tmux_session / remote_tmux_session if still referencing agentsec
    for cfg_path in (OLD_HOME / "config.json", NEW_HOME / "config.json"):
        if cfg_path.is_file():
            try:
                cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
                for key in ("tmux_session", "remote_tmux_session"):
                    ts = cfg.get(key)
                    if isinstance(ts, str) and "agentsec" in ts.lower():
                        targets.add(ts)
            except (OSError, ValueError):
                pass
    return [n for n in names if n in targets]


def detect_legacy_processes() -> list[tuple[int, str]]:
    if os.environ.get("CURIA_MIGRATE_SKIP_PROCS") == "1":
        return []
    skip = ancestor_pids()
    my_uid = os.getuid()
    found: list[tuple[int, str]] = []
    try:
        out = subprocess.check_output(
            ["ps", "-eo", "uid=,pid=,args="], text=True, stderr=subprocess.DEVNULL
        )
    except (OSError, subprocess.SubprocessError):
        return []
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split(None, 2)
        if len(parts) < 3 or not parts[0].isdigit() or not parts[1].isdigit():
            continue
        uid = int(parts[0])
        pid = int(parts[1])
        args = parts[2]
        if uid != my_uid or pid in skip:
            continue
        if is_legacy_agentsec_proc(args):
            found.append((pid, args))
    return found


def handle_active_runtime() -> None:
    sessions = detect_legacy_tmux_sessions()
    procs = detect_legacy_processes()
    if not sessions and not procs:
        log("INFO", "No active legacy agentsec tmux sessions or background processes detected.")
        return

    for s in sessions:
        log("WARN", f"Active legacy tmux session detected: {s}")
    for pid, cmd in procs:
        log("WARN", f"Active legacy process detected: pid={pid} cmd={cmd}")

    if not STOP_ACTIVE:
        if DRY_RUN:
            log("INFO", "Would refuse hot migration without --stop. Re-run with --stop to stop active sessions/daemons first.")
            return
        log("ERROR", "Refusing hot migration while legacy agentsec sessions/processes are running.")
        log("ERROR", "Stop them manually first, or re-run this script with --stop:")
        for s in sessions:
            log("ERROR", f"  tmux kill-session -t '={s}'")
        for pid, _ in procs:
            log("ERROR", f"  kill {pid}")
        sys.exit(1)

    if DRY_RUN:
        for s in sessions:
            record_change(f"stop legacy tmux session '{s}'")
        for pid, cmd in procs:
            record_change(f"stop legacy process pid={pid} ({cmd})")
        return

    for s in sessions:
        log("INFO", f"Stopping legacy tmux session '{s}' ...")
        subprocess.run(["tmux", "kill-session", "-t", f"={s}"], check=False, capture_output=True)
        record_change(f"stopped legacy tmux session '{s}'")

    # Re-scan processes after killing tmux sessions (some child watchers may have exited already)
    remaining = detect_legacy_processes()
    for pid, cmd in remaining:
        res = send_signal_to_pid(pid, "TERM")
        if res == "ok":
            record_change(f"sent SIGTERM to legacy process pid={pid} ({cmd})")
        elif res == "gone":
            pass
        elif res == "perm":
            log("ERROR", f"Failed to stop pid={pid}: permission denied")
            sys.exit(1)
        else:
            log("ERROR", f"Failed to send SIGTERM to pid={pid}")
            sys.exit(1)

    if remaining:
        try:
            stop_timeout = max(0.05, float(os.environ.get("CURIA_MIGRATE_STOP_TIMEOUT") or "5.0"))
        except ValueError:
            stop_timeout = 5.0
        deadline = time.monotonic() + stop_timeout
        while time.monotonic() < deadline:
            still = detect_legacy_processes()
            if not still:
                break
            time.sleep(min(0.2, stop_timeout / 4.0))
        still = detect_legacy_processes()
        for pid, cmd in still:
            res = send_signal_to_pid(pid, "KILL")
            if res == "ok":
                record_warn(f"sent SIGKILL to unresponsive legacy process pid={pid} ({cmd})")
            elif res == "perm":
                log("ERROR", f"Failed to SIGKILL pid={pid}: permission denied")
                sys.exit(1)
        if still:
            time.sleep(min(0.5, stop_timeout))

    # Final check
    left_sessions = detect_legacy_tmux_sessions()
    left_procs = detect_legacy_processes()
    if left_sessions or left_procs:
        log("ERROR", f"Failed to stop all legacy runtime processes: sessions={left_sessions}, procs={left_procs}")
        sys.exit(1)


# ---------- Backup manager (700 dir, 600 files) ----------

class BackupManager:
    def __init__(self, target_dir: Path) -> None:
        self.root = target_dir
        self.created = False
        self.backed_up: set[str] = set()

    def ensure_dir(self) -> None:
        if DRY_RUN or self.created:
            return
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.root, 0o700)
        self.created = True
        log("INFO", f"Created backup directory {self.root} (mode 700)")

    def _rel_key(self, path: Path) -> Path:
        try:
            return path.relative_to(HOME)
        except ValueError:
            return Path(str(path).lstrip("/"))

    def backup_file(self, path: Path) -> None:
        if not path.exists() or path.is_symlink() or not path.is_file():
            return
        rel = self._rel_key(path)
        key = str(rel)
        if key in self.backed_up:
            return
        self.backed_up.add(key)
        if DRY_RUN:
            log("INFO", f"Would back up {path} -> {self.root / rel} (mode 600)")
            return
        self.ensure_dir()
        dst = self.root / rel
        dst.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Ensure all created intermediate backup dirs are mode 700
        cur = dst.parent
        while cur != self.root and self.root in cur.parents:
            os.chmod(cur, 0o700)
            cur = cur.parent
        # Atomically create backup file with mode 600 (never world-readable even briefly)
        fd, tmp_name = tempfile.mkstemp(dir=str(dst.parent), prefix=f".{dst.name}.bak-", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as out_fh, open(path, "rb") as in_fh:
                shutil.copyfileobj(in_fh, out_fh)
            os.chmod(tmp_name, 0o600)
            os.replace(tmp_name, dst)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    def backup_tree_key_files(self, state_dir: Path) -> None:
        if not state_dir.is_dir() or state_dir.is_symlink():
            return
        key_names = [
            "config.json",
            "registry.json",
            "queue.md",
            "notices.md",
            "reminders.json",
            "lessons.md",
            "agy-secretary-settings.json",
            "secretary-settings.json",
            "GEMINI.md",
            "telegram.json",
            "calendar.json",
            "daemon.token",
            "desktop-voice.json",
            "secretary.session",
        ]
        for name in key_names:
            self.backup_file(state_dir / name)
        plugins_dir = state_dir / "plugins"
        if plugins_dir.is_dir() and not plugins_dir.is_symlink():
            for entry in sorted(plugins_dir.iterdir()):
                if entry.is_symlink():
                    continue
                if entry.is_file():
                    self.backup_file(entry)
                elif entry.is_dir():
                    for sub in sorted(entry.rglob("*")):
                        if sub.is_file() and not sub.is_symlink():
                            self.backup_file(sub)

    def backup_bin_manifest(self, bin_dir: Path) -> None:
        if not bin_dir.is_dir():
            return
        manifest = {}
        for entry in sorted(bin_dir.iterdir()):
            if entry.is_symlink():
                manifest[entry.name] = os.readlink(entry)
        if not manifest:
            return
        if DRY_RUN:
            log("INFO", f"Would snapshot {len(manifest)} symlinks in {bin_dir} -> {self.root / 'local-bin-symlinks.json'}")
            return
        self.ensure_dir()
        dst = self.root / "local-bin-symlinks.json"
        if not dst.exists():
            fd, tmp_name = tempfile.mkstemp(dir=str(self.root), prefix=".local-bin-symlinks.", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
                os.chmod(tmp_name, 0o600)
                os.replace(tmp_name, dst)
            except Exception:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                raise


ts = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
backup_path = Path(BACKUP_ARG).expanduser() if BACKUP_ARG else (HOME / f".curia-migration-backup-{ts}")
backup = BackupManager(backup_path)


# ---------- Helpers: atomic writes & path/text rewriters ----------

def atomic_write_text(path: Path, content: str, mode: int | None = None) -> None:
    if mode is None:
        try:
            mode = stat.S_IMODE(path.stat().st_mode)
        except OSError:
            mode = 0o600 if path.name in SENSITIVE_FILES else 0o644
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.migrate-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def rewrite_state_paths(text: str) -> str:
    """Rewrite ~/.agentsec[-remote] and /.agentsec[-remote] paths without touching git repo paths like /github/agentsec."""
    out = text
    out = re.sub(r"(^|(?<=[/~\s'\"=:,(\[]))\.agentsec-remote(?=$|[/\s'\"=:,)\]}])", ".curia-remote", out)
    out = re.sub(r"(^|(?<=[/~\s'\"=:,(\[]))\.agentsec(?=$|[/\s'\"=:,)\]}])", ".curia", out)
    return out


def rewrite_bin_and_env(text: str) -> str:
    """Rewrite CLI binary names, statusline binary names, and AGENTSEC_* env vars."""
    out = rewrite_state_paths(text)
    out = out.replace("agentsec-agy-statusline", "curia-agy-statusline")
    out = out.replace("agentsec-desktop", "curia-desktop")
    out = re.sub(r"bin/agentsec(?=$|[\s'\"=:;,)\]}])", "bin/curia", out)
    out = out.replace("AGENTSEC_", "CURIA_")
    out = re.sub(r"\bagentsec\s+hook\b", "curia hook", out)
    out = re.sub(r"\bagentsec\s+watch\b", "curia watch", out)
    out = re.sub(r"\bagentsec\s+report\b", "curia report", out)
    out = re.sub(r"\bagentsec\s+plugin\b", "curia plugin", out)
    out = re.sub(r"\bagentsec\s+daemon\b", "curia daemon", out)
    return out


def dedup_list(items: list) -> list:
    out = []
    seen_str = set()
    for item in items:
        if isinstance(item, str):
            if item in seen_str:
                continue
            seen_str.add(item)
        out.append(item)
    return out


def walk_json_strings(obj, fn, dedup_lists: bool = False):
    if isinstance(obj, str):
        return fn(obj)
    if isinstance(obj, list):
        mapped = [walk_json_strings(x, fn, dedup_lists=dedup_lists) for x in obj]
        return dedup_list(mapped) if dedup_lists else mapped
    if isinstance(obj, dict):
        return {k: walk_json_strings(v, fn, dedup_lists=dedup_lists) for k, v in obj.items()}
    return obj


def update_json_file(path: Path, transform_fn, label: str, strict: bool = True, enforce_600: bool = False) -> None:
    if not path.is_file() or path.is_symlink():
        return
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        record_warn(f"Cannot read {path}: {exc}")
        return
    if not raw.strip():
        return
    try:
        data = json.loads(raw)
    except ValueError as exc:
        msg = f"Invalid JSON in {path}: {exc}"
        if strict:
            log("ERROR", msg)
            sys.exit(1)
        record_warn(f"Skipping malformed JSON {path}: {exc}")
        return

    updated = transform_fn(data)
    if updated == data:
        return

    serialized = json.dumps(updated, indent=2, ensure_ascii=False) + "\n"
    # Verify serialized JSON round-trips cleanly before writing.
    json.loads(serialized)

    backup.backup_file(path)
    record_change(f"update {label} ({path})")
    if not DRY_RUN:
        mode = 0o600 if enforce_600 else stat.S_IMODE(path.stat().st_mode)
        atomic_write_text(path, serialized, mode=mode)


# ---------- Directory migration ----------

def _symlink_target_matches(link: Path, expected: Path) -> bool:
    try:
        raw = Path(os.readlink(link))
    except OSError:
        return False
    resolved = (link.parent / raw).resolve() if not raw.is_absolute() else raw.resolve()
    return resolved == expected.resolve()


def update_legacy_claudesec_symlink(legacy_link: Path, new_dir: Path, old_dir: Path) -> None:
    """If a legacy ~/.claudesec[-remote] symlink exists:
    - default mode: repoint it directly to ~/.curia[-remote]
    - --no-symlink mode: remove it if it would otherwise dangle pointing at moved old_dir
    """
    if not legacy_link.is_symlink():
        return
    raw_target = os.readlink(legacy_link)
    target_path = Path(raw_target)
    direct_path = (
        Path(os.path.normpath(str(legacy_link.parent / target_path)))
        if not target_path.is_absolute()
        else Path(os.path.normpath(str(target_path)))
    )
    points_to_old = (
        str(direct_path) == str(old_dir)
        or raw_target in (old_dir.name, f"./{old_dir.name}", str(old_dir))
    )
    if NO_SYMLINK:
        if points_to_old:
            record_change(f"remove dangling legacy symlink: {legacy_link} (-> {raw_target})")
            if not DRY_RUN:
                legacy_link.unlink()
        return
    if str(direct_path) == str(new_dir) or raw_target in (new_dir.name, f"./{new_dir.name}"):
        return
    # Only repoint symlinks that pointed directly to the old agentsec dir
    if points_to_old:
        record_change(f"repoint legacy symlink: {legacy_link} -> {new_dir} (was {raw_target})")
        if not DRY_RUN:
            legacy_link.unlink()
            os.symlink(str(new_dir), str(legacy_link))
    else:
        record_warn(f"Existing legacy symlink {legacy_link} points to {raw_target}; leaving untouched.")


def migrate_directory(old_dir: Path, new_dir: Path, label: str, legacy_claudesec_link: Path | None = None) -> bool:
    """Move old_dir -> new_dir, optionally create fallback symlink old_dir -> new_dir,
    and update (or clean up under --no-symlink) any legacy ~/.claudesec[-remote] symlink.
    Returns True if new_dir is available after migration (or would be in dry-run).
    """
    old_is_link = old_dir.is_symlink()
    old_is_real_dir = old_dir.is_dir() and not old_is_link
    new_is_link = new_dir.is_symlink()
    new_is_real_dir = new_dir.is_dir() and not new_is_link

    if old_is_real_dir and new_is_real_dir:
        log("ERROR", f"Conflict: both {old_dir} and {new_dir} exist as real directories.")
        log("ERROR", "Merge or move one aside manually before running this migration script.")
        sys.exit(1)

    if old_is_real_dir and new_is_link:
        log("ERROR", f"Conflict: destination {new_dir} is an existing symlink (-> {os.readlink(new_dir)}).")
        log("ERROR", "Remove or resolve the symlink at the destination before migrating.")
        sys.exit(1)

    if old_is_real_dir and not new_dir.exists() and not new_is_link:
        backup.backup_tree_key_files(old_dir)
        record_change(f"move {label}: {old_dir} -> {new_dir}")
        if not DRY_RUN:
            shutil.move(str(old_dir), str(new_dir))
        if not NO_SYMLINK:
            record_change(f"create compatibility symlink: {old_dir} -> {new_dir}")
            if not DRY_RUN:
                os.symlink(str(new_dir), str(old_dir))
        if legacy_claudesec_link is not None:
            update_legacy_claudesec_symlink(legacy_claudesec_link, new_dir, old_dir)
        return True

    if new_is_real_dir:
        if not NO_SYMLINK:
            if not old_dir.exists() and not old_is_link:
                record_change(f"create compatibility symlink: {old_dir} -> {new_dir}")
                if not DRY_RUN:
                    os.symlink(str(new_dir), str(old_dir))
            elif old_is_link:
                if not _symlink_target_matches(old_dir, new_dir):
                    target = os.readlink(old_dir)
                    record_warn(f"Existing symlink {old_dir} points to {target} (expected {new_dir}); leaving untouched.")
        if legacy_claudesec_link is not None:
            update_legacy_claudesec_symlink(legacy_claudesec_link, new_dir, old_dir)
        return True

    return False


# ---------- Specific file migrators ----------

def migrate_state_files(state_dir: Path) -> None:
    if not state_dir.is_dir():
        return

    # 1. registry.json (rewrite state paths + remote_agentsec_bin key/value)
    def transform_registry(data):
        out = walk_json_strings(data, rewrite_bin_and_env)
        if isinstance(out, dict):
            workers = out.get("workers")
            if isinstance(workers, dict):
                new_workers = {}
                for wname, meta in workers.items():
                    if isinstance(meta, dict) and "remote_agentsec_bin" in meta:
                        m2 = dict(meta)
                        val = m2.pop("remote_agentsec_bin")
                        m2.setdefault("remote_curia_bin", val)
                        new_workers[wname] = m2
                    else:
                        new_workers[wname] = meta
                out = dict(out)
                out["workers"] = new_workers
        return out

    update_json_file(
        state_dir / "registry.json",
        transform_registry,
        "registry.json",
        strict=True,
    )

    # 2. config.json
    def transform_config(cfg):
        if not isinstance(cfg, dict):
            return cfg
        out = walk_json_strings(cfg, rewrite_state_paths)
        if out.get("tmux_session") == "agentsec":
            out["tmux_session"] = "curia"
        if out.get("remote_tmux_session") == "agentsec-remote":
            out["remote_tmux_session"] = "curia-remote"
        elif out.get("remote_tmux_session") == "agentsec":
            out["remote_tmux_session"] = "curia"
        hosts = out.get("hosts")
        if isinstance(hosts, dict):
            for hcfg in hosts.values():
                if isinstance(hcfg, dict):
                    if hcfg.get("tmux_session") == "agentsec-remote":
                        hcfg["tmux_session"] = "curia-remote"
                    elif hcfg.get("tmux_session") == "agentsec":
                        hcfg["tmux_session"] = "curia"
        return out

    update_json_file(state_dir / "config.json", transform_config, "config.json", strict=True)

    # 3. agy-secretary-settings.json & secretary-settings.json
    for fname in ("agy-secretary-settings.json", "secretary-settings.json"):
        update_json_file(
            state_dir / fname,
            lambda data: walk_json_strings(data, rewrite_bin_and_env),
            fname,
            strict=True,
        )

    # Also update per-worker settings JSONs if present
    workers_dir = state_dir / "workers"
    if workers_dir.is_dir() and not workers_dir.is_symlink():
        for wdir in sorted(workers_dir.iterdir()):
            if not wdir.is_dir() or wdir.is_symlink():
                continue
            for fname in ("agy-settings.json", "settings.json"):
                update_json_file(
                    wdir / fname,
                    lambda data: walk_json_strings(data, rewrite_bin_and_env),
                    f"workers/{wdir.name}/{fname}",
                    strict=False,
                )

    # 4. telegram.json, calendar.json & desktop-voice.json (preserve/enforce 600)
    for fname in ("telegram.json", "calendar.json", "desktop-voice.json"):
        update_json_file(
            state_dir / fname,
            lambda data: walk_json_strings(data, rewrite_state_paths),
            fname,
            strict=True,
            enforce_600=True,
        )

    # 5. GEMINI.md static pointer (preserve git repo paths like ~/github/agentsec)
    gemini_md = state_dir / "GEMINI.md"
    if gemini_md.is_file() and not gemini_md.is_symlink():
        raw = gemini_md.read_text(encoding="utf-8")
        new = raw
        new = new.replace("AgentSec Desktop", "Curia Workbench")
        new = new.replace("AgentSec Workbench", "Curia Workbench")
        new = new.replace("AgentSec", "Curia")
        new = new.replace("Agentsec", "Curia")
        new = rewrite_bin_and_env(new)
        new = new.replace("[agentsec", "[curia")
        new = re.sub(
            r"(?<![/\\.\w-])agentsec(?=\s+(?:start|stop|run|status|daemon|watch|report|hook|plugin|spawn|wake|send|queue|notice|remind|budget|cost|dashboard|doctor|init|show|stale|leftovers|model|review|rename|shelve|close|discuss|lifecycle|watchdog|remote-bridge|remote-view|wait)\b)",
            "curia",
            new,
        )
        if new != raw:
            backup.backup_file(gemini_md)
            record_change(f"update GEMINI.md ({gemini_md})")
            if not DRY_RUN:
                atomic_write_text(gemini_md, new)

    # 6. plugins/* (symlinks + local custom plugin files such as agentlodge)
    plugins_dir = state_dir / "plugins"
    if plugins_dir.is_dir() and not plugins_dir.is_symlink():
        for entry in sorted(plugins_dir.iterdir()):
            if entry.is_symlink():
                raw_target = os.readlink(entry)
                new_target = rewrite_state_paths(raw_target)
                if new_target != raw_target:
                    record_change(f"relink plugin symlink {entry}: {raw_target} -> {new_target}")
                    if not DRY_RUN:
                        entry.unlink()
                        os.symlink(new_target, entry)
                continue

            # Regular file or local plugin directory (not a symlink to git repo)
            files_to_check = [entry] if entry.is_file() else [
                p for p in sorted(entry.rglob("*")) if p.is_file() and not p.is_symlink()
            ]
            # Also fix any symlinks nested inside local plugin directories
            if entry.is_dir():
                for sub in sorted(entry.rglob("*")):
                    if sub.is_symlink():
                        raw_t = os.readlink(sub)
                        new_t = rewrite_state_paths(raw_t)
                        if new_t != raw_t:
                            record_change(f"relink nested plugin symlink {sub}: {raw_t} -> {new_t}")
                            if not DRY_RUN:
                                sub.unlink()
                                os.symlink(new_t, sub)

            for fpath in files_to_check:
                if fpath.suffix in (".pyc", ".so", ".png", ".jpg", ".db", ".sqlite"):
                    continue
                try:
                    raw = fpath.read_text(encoding="utf-8")
                except (OSError, UnicodeDecodeError):
                    continue
                if "agentsec" not in raw.lower():
                    continue
                if fpath.suffix == ".json":
                    update_json_file(
                        fpath,
                        lambda data: walk_json_strings(data, rewrite_bin_and_env),
                        f"plugin file {fpath.relative_to(state_dir)}",
                        strict=False,
                    )
                    continue
                new = raw
                new = new.replace("AgentSec Desktop", "Curia Workbench")
                new = new.replace("AgentSec Workbench", "Curia Workbench")
                new = new.replace("AgentSec", "Curia")
                new = new.replace("Agentsec", "Curia")
                new = rewrite_bin_and_env(new)
                new = new.replace("agentsec.worker", "curia.worker")
                new = new.replace("[agentsec", "[curia")
                new = new.replace("agentsec_", "curia_")
                new = new.replace("@agentsec-", "@curia-")
                new = new.replace("agentsec-remote", "curia-remote")
                new = re.sub(
                    r"(?<![/\\.\w-])agentsec(?=\s+(?:start|stop|run|status|daemon|watch|report|hook|plugin|spawn|wake|send|queue|notice|remind|budget|cost|dashboard|doctor|init|show|stale|leftovers|model|review|rename|shelve|close|discuss|lifecycle|watchdog|remote-bridge|remote-view|wait)\b)",
                    "curia",
                    new,
                )
                if new == raw:
                    continue
                if fpath.suffix == ".py":
                    try:
                        compile(new, str(fpath), "exec")
                    except SyntaxError as exc:
                        record_warn(f"Skipping {fpath}: rewritten Python failed syntax check ({exc})")
                        continue
                backup.backup_file(fpath)
                record_change(f"update local plugin file ({fpath})")
                if not DRY_RUN:
                    atomic_write_text(fpath, new)


def migrate_remote_state_files(remote_dir: Path) -> None:
    if not remote_dir.is_dir():
        return
    # Rename & update remote shims in ~/.curia-remote/bin/
    rbin = remote_dir / "bin"
    if rbin.is_dir() and not rbin.is_symlink():
        for old_name, new_name in (("agentsec", "curia"), ("agentsec-agy-statusline", "curia-agy-statusline")):
            src = rbin / old_name
            dst = rbin / new_name
            if src.is_file() and not src.is_symlink() and not dst.exists():
                backup.backup_file(src)
                record_change(f"rename remote shim {src} -> {dst}")
                if not DRY_RUN:
                    shutil.move(str(src), str(dst))
                if not NO_SYMLINK:
                    record_change(f"create remote shim compatibility symlink: {src} -> {new_name}")
                    if not DRY_RUN:
                        os.symlink(new_name, str(src))
            elif dst.is_file() and not dst.is_symlink() and not NO_SYMLINK:
                if not src.exists() and not src.is_symlink():
                    record_change(f"create remote shim compatibility symlink: {src} -> {new_name}")
                    if not DRY_RUN:
                        os.symlink(new_name, str(src))
            target = dst if dst.is_file() else (src if (DRY_RUN and src.is_file()) else None)
            if target and not target.is_symlink():
                try:
                    raw = target.read_text(encoding="utf-8")
                except (OSError, UnicodeDecodeError):
                    continue
                new = rewrite_bin_and_env(raw).replace("agentsec-agy-sl-", "curia-agy-sl-")
                if new != raw:
                    first_line = raw.splitlines()[0] if raw.splitlines() else ""
                    if target.suffix == ".py" or "python" in first_line:
                        try:
                            compile(new, str(target), "exec")
                        except SyntaxError:
                            continue
                    backup.backup_file(target)
                    record_change(f"update remote shim content ({target})")
                    if not DRY_RUN:
                        atomic_write_text(target, new)
    # Update per-worker agy-settings.json inside ~/.curia-remote/<worker>/
    for entry in sorted(remote_dir.iterdir()):
        if not entry.is_dir() or entry.is_symlink() or entry.name in ("bin", "work"):
            continue
        update_json_file(
            entry / "agy-settings.json",
            lambda data: walk_json_strings(data, rewrite_bin_and_env),
            f"remote {entry.name}/agy-settings.json",
            strict=False,
        )


def migrate_external_agent_configs() -> None:
    # 1. ~/.gemini/antigravity-cli/settings.json
    def rewrite_agy_setting_str(s: str) -> str:
        out = rewrite_state_paths(s)
        out = re.sub(r"\bcommand\(agentsec(?=[)\s:])", "command(curia", out)
        out = out.replace("agentsec-agy-statusline", "curia-agy-statusline")
        out = re.sub(r"bin/agentsec(?=$|[\s'\"=:;,)\]}])", "bin/curia", out)
        return out

    agy_settings = HOME / ".gemini" / "antigravity-cli" / "settings.json"
    update_json_file(
        agy_settings,
        lambda data: walk_json_strings(data, rewrite_agy_setting_str, dedup_lists=True),
        "~/.gemini/antigravity-cli/settings.json",
        strict=True,
    )

    # 2. ~/.gemini/config/hooks.json
    def transform_agy_hooks(data):
        if not isinstance(data, dict):
            return data
        out = {}
        for k, v in data.items():
            if k in ("agentsec-secretary", "agentsec-worker"):
                new_k = "curia-secretary" if k == "agentsec-secretary" else "curia-worker"
                if new_k in data:
                    # Already has the new hook group; drop the legacy duplicate group.
                    continue
                out[new_k] = walk_json_strings(v, rewrite_bin_and_env)
            else:
                out[k] = walk_json_strings(v, rewrite_bin_and_env) if k.startswith("curia-") else v
        return out

    agy_hooks = HOME / ".gemini" / "config" / "hooks.json"
    update_json_file(agy_hooks, transform_agy_hooks, "~/.gemini/config/hooks.json", strict=True)

    # 3. ~/.claude/settings.json
    def rewrite_claude_setting_str(s: str) -> str:
        out = rewrite_state_paths(s)
        out = re.sub(r"\bBash\(agentsec(?=[)\s:])", "Bash(curia", out)
        out = re.sub(r"bin/agentsec(?=$|[\s'\"=:;,)\]}])", "bin/curia", out)
        return out

    claude_settings = HOME / ".claude" / "settings.json"
    update_json_file(
        claude_settings,
        lambda data: walk_json_strings(data, rewrite_claude_setting_str, dedup_lists=True),
        "~/.claude/settings.json",
        strict=True,
    )

    # 4. ~/.cursor/hooks.json and ~/.codex/hooks.json
    for label, hpath in (
        ("~/.cursor/hooks.json", HOME / ".cursor" / "hooks.json"),
        ("~/.codex/hooks.json", HOME / ".codex" / "hooks.json"),
    ):
        update_json_file(
            hpath,
            lambda data: walk_json_strings(data, rewrite_bin_and_env),
            label,
            strict=False,
        )


def rewrite_desktop_entry_text(text: str) -> str:
    """Rewrite desktop entry / launcher script references without corrupting git repo paths
    such as `~/github/agentsec/...`."""
    out = text
    out = out.replace("dev.agentsec.desktop", "work.curia.desktop")
    out = out.replace("AgentSec Desktop", "Curia Workbench")
    out = out.replace("AgentSec Workbench", "Curia Workbench")
    out = out.replace("AgentSec", "Curia")
    out = out.replace("Agentsec", "Curia")
    out = rewrite_bin_and_env(out)
    # Bare command / desktop key values (never touch path segments like /github/agentsec/...)
    out = re.sub(r"^((?:Exec|TryExec)\s*=\s*['\"]?)agentsec(?=$|[\s'\"])", r"\1curia", out, flags=re.M)
    out = re.sub(r"^((?:Icon|StartupWMClass)\s*=\s*)agentsec(?=$|\s)", r"\1curia", out, flags=re.M)
    out = re.sub(
        r"(?<![/\\.\w-])agentsec(?=\s+(?:start|stop|run|status|daemon|watch|report|hook|plugin|spawn|wake|send|queue|notice|remind|budget|cost|dashboard|doctor|init|desktop)\b)",
        "curia",
        out,
    )
    return out


def _patch_server_profile_list(items: list) -> list:
    patched = []
    for item in items:
        if isinstance(item, dict) and isinstance(item.get("ssh"), dict):
            item2 = dict(item)
            ssh2 = dict(item["ssh"])
            if "remoteAgentSecHome" in ssh2:
                val = ssh2.pop("remoteAgentSecHome")
                ssh2.setdefault("remoteCuriaHome", val)
            item2["ssh"] = ssh2
            patched.append(item2)
        else:
            patched.append(item)
    return patched


def migrate_desktop_entries_and_config() -> None:
    """Update Linux .desktop entries (applications / autostart) and Electron desktop userData."""
    for app_dir in (
        HOME / ".local" / "share" / "applications",
        HOME / ".config" / "autostart",
    ):
        if not app_dir.is_dir() or app_dir.is_symlink():
            continue
        for entry in sorted(app_dir.glob("*.desktop")):
            if entry.is_symlink() or not entry.is_file():
                continue
            try:
                raw = entry.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            name_has_old = "agentsec" in entry.name.lower()
            body_has_old = "agentsec" in raw.lower()
            if not name_has_old and not body_has_old:
                continue

            new_body = rewrite_desktop_entry_text(raw)
            new_name = entry.name
            if name_has_old:
                new_name = re.sub(r"dev\.agentsec\.desktop", "work.curia.desktop", new_name, flags=re.I)
                new_name = re.sub(r"agentsec", "curia", new_name, flags=re.I)
            dst = app_dir / new_name

            if dst != entry:
                backup.backup_file(entry)
                if dst.exists():
                    record_change(f"remove duplicate legacy desktop entry {entry} (superseded by {dst})")
                    if not DRY_RUN:
                        entry.unlink()
                else:
                    record_change(f"migrate desktop entry {entry} -> {dst}")
                    if not DRY_RUN:
                        atomic_write_text(dst, new_body, mode=stat.S_IMODE(entry.stat().st_mode))
                        entry.unlink()
            elif new_body != raw:
                backup.backup_file(entry)
                record_change(f"update desktop entry ({entry})")
                if not DRY_RUN:
                    atomic_write_text(entry, new_body)

    # Electron userData directories:
    # - Packaged app uses productName (`AgentSec` -> `Curia Workbench`)
    # - Dev mode uses package.json name (`agentsec-desktop` -> `curia-desktop`)
    for old_ud, new_ud in (
        (HOME / ".config" / "AgentSec", HOME / ".config" / "Curia Workbench"),
        (HOME / ".config" / "agentsec-desktop", HOME / ".config" / "curia-desktop"),
        (
            HOME / "Library" / "Application Support" / "AgentSec",
            HOME / "Library" / "Application Support" / "Curia Workbench",
        ),
        (
            HOME / "Library" / "Application Support" / "agentsec-desktop",
            HOME / "Library" / "Application Support" / "curia-desktop",
        ),
    ):
        old_real = old_ud.is_dir() and not old_ud.is_symlink()
        new_is_link = new_ud.is_symlink()
        new_real = new_ud.is_dir() and not new_is_link
        if old_real and new_real:
            record_warn(
                f"Both desktop config directories exist ({old_ud} and {new_ud}); leaving {old_ud} untouched (merge manually if needed)."
            )
        elif old_real and new_is_link:
            record_warn(
                f"Destination desktop config path {new_ud} is an existing symlink; leaving {old_ud} untouched."
            )
        elif old_real and not new_ud.exists() and not new_is_link:
            for fname in ("servers.json", "active-server.json"):
                backup.backup_file(old_ud / fname)
            record_change(f"move desktop config dir: {old_ud} -> {new_ud}")
            if not DRY_RUN:
                new_ud.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(old_ud), str(new_ud))
        effective_ud = new_ud if new_real else (old_ud if (DRY_RUN and old_real) else None)
        if not DRY_RUN and new_ud.is_dir() and not new_ud.is_symlink():
            effective_ud = new_ud
        if effective_ud:
            def transform_servers(data):
                out = walk_json_strings(data, rewrite_state_paths)
                if isinstance(out, list):
                    return _patch_server_profile_list(out)
                if isinstance(out, dict) and isinstance(out.get("profiles"), list):
                    patched = dict(out)
                    patched["profiles"] = _patch_server_profile_list(out["profiles"])
                    return patched
                return out

            update_json_file(
                effective_ud / "servers.json",
                transform_servers,
                f"desktop servers.json ({effective_ud / 'servers.json'})",
                strict=False,
                enforce_600=True,
            )


def detect_repo_dir() -> Path | None:
    if REPO_ARG:
        p = Path(REPO_ARG).expanduser()
        return p if (p / "bin" / "curia").is_file() else p
    # Check existing ~/.local/bin/curia or ~/.local/bin/agentsec symlink target
    for name in ("curia", "agentsec"):
        link = BIN_DIR / name
        if link.is_symlink():
            raw = Path(os.readlink(link))
            resolved = (link.parent / raw).resolve() if not raw.is_absolute() else raw
            cand = resolved.parent.parent
            if (cand / "bin" / "curia").is_file():
                return cand
    # Fallback common checkout paths
    for cand in (HOME / "github" / "curia", HOME / "github" / "agentsec", HOME / "github" / "claudesec"):
        if (cand / "bin" / "curia").is_file():
            return cand
    return None


def _ensure_compat_bin_symlink(
    old_link: Path,
    target_name: str,
    ensure_backup_fn,
    *,
    planned_unlink: bool = False,
) -> None:
    """Create/update compatibility symlink `old_link -> target_name` (relative in ~/.local/bin),
    or remove legacy old_link if NO_SYMLINK is enabled.
    """
    if NO_SYMLINK:
        if old_link.is_symlink():
            raw_t = os.readlink(old_link)
            if (
                raw_t == target_name
                or raw_t.endswith(f"/bin/{old_link.name}")
                or raw_t == f"bin/{old_link.name}"
                or not old_link.exists()
            ):
                ensure_backup_fn()
                record_change(f"remove legacy symlink {old_link} (-> {raw_t})")
                if not DRY_RUN:
                    old_link.unlink()
        return

    if old_link.is_symlink():
        cur = os.readlink(old_link)
        if cur == target_name:
            return
        ensure_backup_fn()
        record_change(f"update compatibility symlink {old_link}: {cur} -> {target_name}")
        if not DRY_RUN:
            old_link.unlink()
            os.symlink(target_name, str(old_link))
    elif not old_link.exists() or (DRY_RUN and planned_unlink):
        ensure_backup_fn()
        record_change(f"create compatibility symlink {old_link} -> {target_name}")
        if not DRY_RUN:
            BIN_DIR.mkdir(parents=True, exist_ok=True)
            os.symlink(target_name, str(old_link))
    else:
        record_warn(f"{old_link} is a regular file (not a symlink); leaving it untouched.")


def migrate_local_bin() -> None:
    bin_backed_up = False

    def ensure_bin_backup() -> None:
        nonlocal bin_backed_up
        if not bin_backed_up:
            backup.backup_bin_manifest(BIN_DIR)
            bin_backed_up = True

    repo = detect_repo_dir()
    curia_src = (repo / "bin" / "curia") if repo else None
    curia_link = BIN_DIR / "curia"

    if curia_src and curia_src.is_file():
        need_link = True
        if curia_link.is_symlink() and _symlink_target_matches(curia_link, curia_src):
            need_link = False
        if need_link:
            ensure_bin_backup()
            record_change(f"link {curia_link} -> {curia_src}")
            if not DRY_RUN:
                BIN_DIR.mkdir(parents=True, exist_ok=True)
                os.chmod(curia_src, stat.S_IMODE(curia_src.stat().st_mode) | 0o111)
                sl_src = repo / "bin" / "curia-agy-statusline"
                if sl_src.is_file():
                    os.chmod(sl_src, stat.S_IMODE(sl_src.stat().st_mode) | 0o111)
                if curia_link.is_symlink() or curia_link.exists():
                    curia_link.unlink()
                os.symlink(str(curia_src), str(curia_link))

        # Statusline binary if present in repo or previously linked in ~/.local/bin
        sl_src = repo / "bin" / "curia-agy-statusline"
        old_sl = BIN_DIR / "agentsec-agy-statusline"
        new_sl = BIN_DIR / "curia-agy-statusline"
        if sl_src.is_file() and (old_sl.is_symlink() or old_sl.exists() or new_sl.is_symlink()):
            if not (new_sl.is_symlink() and _symlink_target_matches(new_sl, sl_src)):
                ensure_bin_backup()
                record_change(f"link {new_sl} -> {sl_src}")
                if not DRY_RUN:
                    BIN_DIR.mkdir(parents=True, exist_ok=True)
                    if new_sl.is_symlink() or new_sl.exists():
                        new_sl.unlink()
                    os.symlink(str(sl_src), str(new_sl))
            _ensure_compat_bin_symlink(old_sl, "curia-agy-statusline", ensure_bin_backup)
    elif not curia_link.exists():
        record_warn("Could not find bin/curia in repository; pass --repo <dir> to link ~/.local/bin/curia.")

    # Compatibility symlink: ~/.local/bin/agentsec -> curia (unless --no-symlink)
    curia_ready = bool((curia_src and curia_src.is_file()) or curia_link.exists())
    if curia_ready:
        _ensure_compat_bin_symlink(BIN_DIR / "agentsec", "curia", ensure_bin_backup)

    # Desktop CLI launcher: ~/.local/bin/agentsec-desktop -> ~/.local/bin/curia-desktop (+ compat symlink)
    old_desk = BIN_DIR / "agentsec-desktop"
    new_desk = BIN_DIR / "curia-desktop"
    desk_migrated = False
    if old_desk.is_symlink() and not new_desk.exists() and not new_desk.is_symlink():
        raw_t = os.readlink(old_desk)
        if raw_t != "curia-desktop":
            rewritten_t = rewrite_bin_and_env(raw_t)
            chosen_t = rewritten_t if (rewritten_t != raw_t and Path(rewritten_t).exists()) else raw_t
            ensure_bin_backup()
            record_change(f"link {new_desk} -> {chosen_t}")
            if not DRY_RUN:
                BIN_DIR.mkdir(parents=True, exist_ok=True)
                os.symlink(chosen_t, str(new_desk))
            desk_migrated = True
    elif old_desk.is_file() and not old_desk.is_symlink() and not new_desk.exists() and not new_desk.is_symlink():
        ensure_bin_backup()
        backup.backup_file(old_desk)
        try:
            raw_script = old_desk.read_text(encoding="utf-8")
            new_script = rewrite_desktop_entry_text(raw_script)
            record_change(f"migrate desktop launcher script {old_desk} -> {new_desk}")
            if not DRY_RUN:
                atomic_write_text(new_desk, new_script, mode=stat.S_IMODE(old_desk.stat().st_mode))
                old_desk.unlink()
            desk_migrated = True
        except UnicodeDecodeError:
            record_change(f"move desktop binary {old_desk} -> {new_desk}")
            if not DRY_RUN:
                shutil.move(str(old_desk), str(new_desk))
            desk_migrated = True

    if desk_migrated or new_desk.exists() or new_desk.is_symlink():
        _ensure_compat_bin_symlink(
            old_desk,
            "curia-desktop",
            ensure_bin_backup,
            planned_unlink=desk_migrated,
        )

    # Update any other symlinks under ~/.local/bin/ pointing into ~/.agentsec/ or ~/.agentsec-remote/
    if BIN_DIR.is_dir():
        skip_names = {
            "agentsec",
            "curia",
            "agentsec-agy-statusline",
            "curia-agy-statusline",
            "agentsec-desktop",
            "curia-desktop",
        }
        for entry in sorted(BIN_DIR.iterdir()):
            if not entry.is_symlink() or entry.name in skip_names:
                continue
            raw_target = os.readlink(entry)
            new_target = rewrite_state_paths(raw_target)
            if new_target != raw_target:
                ensure_bin_backup()
                record_change(f"relink {entry}: {raw_target} -> {new_target}")
                if not DRY_RUN:
                    entry.unlink()
                    os.symlink(new_target, entry)


# ---------- Main execution ----------

def main() -> None:
    mode_desc = "remote" if REMOTE_MODE else "local"
    log("INFO", f"Starting agentsec -> curia migration (mode={mode_desc}, dry_run={DRY_RUN}, no_symlink={NO_SYMLINK})")

    # Step 1: Detect (and optionally stop) active legacy sessions & daemons
    handle_active_runtime()

    # Step 2: Directory migrations (in dry-run, inspect old dir if move hasn't happened yet)
    has_state = migrate_directory(OLD_HOME, NEW_HOME, "state directory", LEGACY_CLAUDESEC_HOME)
    has_remote = migrate_directory(OLD_REMOTE, NEW_REMOTE, "remote state directory", LEGACY_CLAUDESEC_REMOTE)

    # Step 3: Safe JSON & text updates inside state directories
    effective_state = NEW_HOME if NEW_HOME.is_dir() else (OLD_HOME if (DRY_RUN and OLD_HOME.is_dir()) else None)
    if has_state and effective_state:
        migrate_state_files(effective_state)

    effective_remote = NEW_REMOTE if NEW_REMOTE.is_dir() else (OLD_REMOTE if (DRY_RUN and OLD_REMOTE.is_dir()) else None)
    if has_remote and effective_remote:
        migrate_remote_state_files(effective_remote)

    # Step 4: External agent configs (~/.gemini, ~/.claude, ~/.cursor, ~/.codex)
    migrate_external_agent_configs()

    # Step 5: Linux .desktop files & desktop Electron userData config
    migrate_desktop_entries_and_config()

    # Step 6: ~/.local/bin symlinks (curia, curia-desktop, and compat symlinks)
    migrate_local_bin()

    # Summary
    if DRY_RUN:
        log("OK", f"Dry-run complete: {len(changes)} change(s) planned, {len(warnings)} warning(s).")
    elif changes:
        binfo = f" Backup saved to {backup.root}" if backup.created else ""
        log("OK", f"Migration complete: {len(changes)} change(s) applied, {len(warnings)} warning(s).{binfo}")
    else:
        log("OK", f"Already migrated: 0 changes needed, {len(warnings)} warning(s).")


if __name__ == "__main__":
    main()
PY
