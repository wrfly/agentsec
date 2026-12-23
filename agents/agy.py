# Antigravity CLI (`agy`) workers and shared helpers: protobuf usage parsing from per-conversation
# SQLite DBs, named-group ~/.gemini/config/hooks.json installation, and cached weekly quota lookup.
# Loaded into bin/agentsec (see agents/README.md).

AGY_UP = re.compile(r"\? for shortcuts|(?:ctrl\+c|esc) to (?:interrupt|cancel)", re.I)
AGY_TRUST = re.compile(
    r"Do you trust|Trust this (?:folder|workspace|directory|project)"
    r"|Yes,\s*I\s+trust\s+this\s+(?:folder|workspace|directory|project)",
    re.I,
)
AGY_TRUST_HEADER = re.compile(
    r"^\s*Accessing workspace:(?:\s+\S.*)?$"
    r"|Do you trust(?:\s+the\s+contents\s+of\s+this\s+(?:project|folder|workspace|directory)"
    r"|\s+this\s+(?:folder|workspace|directory|project)"
    r"|\s+the\s+files\s+in\s+this\s+(?:folder|workspace|directory|project))"
    r"|Trust this (?:folder|workspace|directory|project)",
    re.I,
)
AGY_TRUST_OPT_YES = re.compile(
    r"^\s*(?:[>❯›]\s*)?(?:1\.\s*)?Yes(?:,\s*(?:I\s+)?trust\b.*|\s*$)",
    re.I,
)
AGY_TRUST_OPT_NO = re.compile(
    r"^\s*(?:[>❯›]\s*)?(?:2\.\s*)?No(?:,\s*(?:exit|quit)\b.*|\s*$)",
    re.I,
)
AGY_TRUST_OPT_SELECTED = re.compile(
    r"^\s*[>❯›]\s*(?:[1-3]\.\s*)?(?:Yes(?:,\s*(?:I\s+)?trust\b.*|\s*$)|No(?:,\s*(?:exit|quit)\b.*|\s*$))",
    re.I,
)
AGY_TRUST_NO_SELECTED = re.compile(r"^\s*[>❯›]\s*(?:[1-3]\.\s*)?No\b", re.I | re.M)
AGY_TRUST_NAV_FOOTER = re.compile(
    r"Enter to (?:confirm|select)"
    r"|Press enter to continue"
    r"|(?:Use\s+)?(?:↑/↓|↑|↓|arrows?)\s*(?:to\s+)?navigate"
    r"|\bNavigate\b.*\b(?:Confirm|Select)\b"
    r"|\b(?:Confirm|Select)\b.*\bNavigate\b",
    re.I,
)
AGY_TRUST_FOOTER_LINE = re.compile(
    r"Enter to (?:confirm|select)"
    r"|Press enter to continue"
    r"|Esc to (?:cancel|exit)"
    r"|(?:Use\s+)?(?:↑/↓|↑|↓|arrows?)\s*(?:to\s+)?navigate"
    r"|\bNavigate\b"
    r"|\bConfirm\b",
    re.I,
)
_AGY_LIVE_TUI_CHROME = re.compile(
    r"\? for shortcuts|shift\+tab to cycle|│\s*ctx\s+\d+%|\bauto\s*·\s*\S|[57][hd]\s+[▰▱]+",
    re.I,
)
_AGY_NON_TRUST_CHROME = re.compile(r"\? for shortcuts|shift\+tab to cycle", re.I)
_AGY_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_AGY_STATUSLINE_SEG2_RE = (
    r"(?:(?:5h|7d|(?:gemini|3p)-[a-z0-9_.-]+)\s+(?:[▰▱]+\s+)?\d+(?:\.\d+)?%(?:\s+⟳\d+[dhm](?:\d+[hm])*)?"
    r"|↑\d+(?:\.\d+)?[kM]?\s+↓\d+(?:\.\d+)?[kM]?\s+⛁\d+(?:\.\d+)?[kM]?"
    r"|\$\d+\.\d{2})"
)
_AGY_STATUSLINE_LINE2_RE = re.compile(
    rf"^\s*{_AGY_STATUSLINE_SEG2_RE}(?:\s*│\s*{_AGY_STATUSLINE_SEG2_RE})*\s*$",
    re.I,
)
_AGY_STATUSLINE_METRIC1_RE = re.compile(
    r"^(?:ctx\s+\d+(?:\.\d+)?%|⛁\s+\d+(?:\.\d+)?%|⚠\d+(?:\.\d+)?[kM]?\s+/compact(?:·--new)?)$",
    re.I,
)
_AGY_STATUSLINE_HEAD_RE = re.compile(
    r"^(?:"
    r"(?:(?:auto|plan|normal|ask|edit|yolo)\s*·\s*)?"
    r"(?:(?:Gemini|Claude|Orchestrator|GPT|Gemma)\b[^│\n]{0,60}"
    r"|(?:gemini|claude|gpt|gemma|orchestrator)-[a-z0-9._-]+)"
    r"(?:\s*·\s*\d+\s+(?:sub|tasks?))*"
    r"|(?:auto|plan|normal|ask|edit|yolo)(?:\s*·\s*[^│\n]{1,60})+"
    r")$",
    re.I,
)
_CURSOR_STATUSLINE_RE = re.compile(r"·\s*(?:MAX|\d+(?:\.\d+)?%)\s*$", re.I)
_AGY_QUOTED_LINE_PREFIX = re.compile(r"^\s*[●⏺⎿└├•]")
_CODEX_LIVE_FOOTER = re.compile(r"^\s+\S.* · [~/]\S*\s*$")


def _clean_agy_line(line):
    return _AGY_ANSI_ESCAPE_RE.sub("", line or "").rstrip()


def _is_agy_statusline_line2(line):
    s = _clean_agy_line(line).strip()
    return bool(s and _AGY_STATUSLINE_LINE2_RE.match(s))


def _is_agy_statusline_line1(line, *, has_line2=False, prev_line=""):
    raw = _clean_agy_line(line)
    s = raw.strip()
    if not s or len(s) > 120:
        return False
    if (
        s.startswith((">", "❯", "›", "→"))
        or _AGY_NON_TRUST_CHROME.search(s)
        or _CODEX_LIVE_FOOTER.match(raw)
        or _CURSOR_STATUSLINE_RE.search(s)
        or PROMPT_BUSY_FOOTER.search(s)
        or PROMPT_SPINNER.match(raw)
        or PROMPT_RULE.match(raw)
        or _AGY_QUOTED_LINE_PREFIX.match(raw)
        or AGY_TRUST_HEADER.search(raw)
        or AGY_TRUST_OPT_YES.match(raw)
        or AGY_TRUST_OPT_NO.match(raw)
        or AGY_TRUST_FOOTER_LINE.search(raw)
        or s.endswith("?")
    ):
        return False
    parts = [p.strip() for p in s.split("│")]
    if any(not p for p in parts):
        return False
    if len(parts) > 1:
        if all(_AGY_STATUSLINE_METRIC1_RE.match(p) for p in parts):
            return True
        return len(parts[0]) <= 80 and all(_AGY_STATUSLINE_METRIC1_RE.match(p) for p in parts[1:])
    if _AGY_STATUSLINE_METRIC1_RE.match(s) or _AGY_STATUSLINE_HEAD_RE.match(s):
        return True
    if has_line2 and prev_line and len(s) <= 80 and not s.endswith("."):
        prev = _clean_agy_line(prev_line)
        if (
            AGY_TRUST_FOOTER_LINE.search(prev)
            or AGY_TRUST_OPT_YES.match(prev)
            or AGY_TRUST_OPT_NO.match(prev)
            or PROMPT_RULE.match(prev)
        ):
            return True
    return False


def _strip_agy_statusline(lines):
    """Return `lines` without at most 2 trailing `agentsec-agy-statusline` lines.
    `agy` renders a configured `statusLine` even while its pre-session workspace-trust modal
    is open; peeling those 1-2 lines lets dialog matchers inspect the actual bottom dialog."""
    out = list(lines)
    if not out:
        return out
    has_line2 = False
    if _is_agy_statusline_line2(out[-1]):
        out.pop()
        has_line2 = True
    if out:
        prev = out[-2] if len(out) >= 2 else ""
        if _is_agy_statusline_line1(out[-1], has_line2=has_line2, prev_line=prev):
            out.pop()
    return out


def _agy_trust_no_selected(screen):
    lines = [l.rstrip() for l in (screen or "").splitlines() if l.strip()]
    dialog_lines = _strip_agy_statusline(lines) or lines
    return bool(AGY_TRUST_NO_SELECTED.search("\n".join(dialog_lines[-12:])))


def _agy_has_trust_structure(cand):
    """True when `cand` (bottom dialog lines) ends with a real agy workspace-trust structure:
    a trust header (`Accessing workspace:` or `Do you trust ...`) followed closely by interactive
    option rows (`> Yes, I trust ...` / `No, exit` or `1. Yes` + explicit nav/confirm footer),
    with only optional dialog footer lines trailing after the options."""
    if not cand:
        return False
    # Reject active conversation/tool output anywhere in the dialog candidate.
    if any(_AGY_QUOTED_LINE_PREFIX.match(l) for l in cand):
        return False
    h_idx = None
    for i, l in enumerate(cand):
        if AGY_TRUST_OPT_YES.match(l) or AGY_TRUST_OPT_NO.match(l):
            continue
        if AGY_TRUST_HEADER.search(l):
            h_idx = i
    if h_idx is None:
        return False
    # Reject active spinners inside or below the trust dialog (a startup `Signing in...`
    # spinner above `Accessing workspace:` is allowed).
    if any(PROMPT_SPINNER.match(l) for l in cand[h_idx:]):
        return False
    after = cand[h_idx + 1:]
    if not after or len(after) > 12:
        return False
    yes_idxs = [i for i, l in enumerate(after) if AGY_TRUST_OPT_YES.match(l)]
    no_idxs = [i for i, l in enumerate(after) if AGY_TRUST_OPT_NO.match(l)]
    opt_idxs = sorted(set(yes_idxs + no_idxs))
    if not opt_idxs or opt_idxs[0] > 6:
        return False
    trailing = after[opt_idxs[-1] + 1:]
    if len(trailing) > 3:
        return False
    if any(not AGY_TRUST_FOOTER_LINE.search(l) for l in trailing):
        return False
    has_nav_footer = any(AGY_TRUST_NAV_FOOTER.search(l) for l in trailing)
    has_selected = any(AGY_TRUST_OPT_SELECTED.match(after[i]) for i in opt_idxs)
    has_pair = bool(yes_idxs and no_idxs)
    return (has_pair and has_selected) or (bool(opt_idxs) and has_nav_footer)


def agy_trust_dialog(screen):
    """True when the bottom of `screen` shows agy's workspace-trust modal dialog (never scrollback,
    streaming/busy output quoting trust text, user drafts inside the `>` input box, or another
    engine's live terminal). Handles the 1-2 line `agentsec-agy-statusline` rendered beneath
    the pre-session trust modal when `--settings` enables `statusLine`."""
    if not screen or not screen.strip():
        return False
    lines = [c for c in (_clean_agy_line(l) for l in screen.splitlines()) if c.strip()]
    if not lines:
        return False
    tail4 = lines[-4:]
    # Reject chrome that never appears on agy's trust modal, or another CLI's live footer.
    if any(_AGY_NON_TRUST_CHROME.search(l) for l in tail4):
        return False
    if _CODEX_LIVE_FOOTER.match(lines[-1]):
        return False

    box = _prompt_box(lines)
    if box is not None:
        top_i, box_lines, footer = box
        if _busy_above(lines, top_i):
            return False
        footer_lines = [l for l in footer.splitlines() if l.strip()]
        first = box_lines[0].lstrip()
        if first.startswith((">", "❯")):
            if any(_AGY_LIVE_TUI_CHROME.search(l) for l in footer_lines):
                return False
            if PROMPT_BUSY_FOOTER.search(footer) and not AGY_TRUST_NAV_FOOTER.search(footer):
                return False
            if any(PROMPT_SPINNER.match(l) for l in footer_lines):
                return False
            # Multi-line or non-empty `>` / `❯` box is a user input draft, never a trust dialog.
            if len(box_lines) != 1 or first[1:].strip() != "":
                return False
            # Legacy framed empty-`>` trust prompt: requires explicit confirm/select footer and
            # a clean trust header immediately above the box (not tool/conversation scrollback).
            if not AGY_TRUST_NAV_FOOTER.search(footer):
                return False
            above = lines[max(0, top_i - 6):top_i]
            if not above or any(_AGY_QUOTED_LINE_PREFIX.match(l) for l in above):
                return False
            return any(AGY_TRUST_HEADER.search(l) for l in above)
        # Rule-framed modal dialog box: header + interactive options inside the box (+ optional
        # nav footer and/or trailing 1-2 line statusLine).
        clean_footer_lines = _strip_agy_statusline(box_lines + footer_lines)[len(box_lines):]
        if any(_AGY_LIVE_TUI_CHROME.search(l) for l in clean_footer_lines):
            return False
        if any(PROMPT_BUSY_FOOTER.search(l) and not AGY_TRUST_NAV_FOOTER.search(l) for l in clean_footer_lines):
            return False
        if any(PROMPT_SPINNER.match(l) for l in clean_footer_lines):
            return False
        if clean_footer_lines and any(not AGY_TRUST_FOOTER_LINE.search(l) for l in clean_footer_lines):
            return False
        above = lines[max(0, top_i - 6):top_i]
        if any(_AGY_QUOTED_LINE_PREFIX.match(l) for l in above):
            return False
        return _agy_has_trust_structure(box_lines + clean_footer_lines)

    dialog_lines = _strip_agy_statusline(lines)
    if not dialog_lines:
        return False
    # A lone bottom horizontal rule above statusLine means a multi-line `>` input box whose top
    # rule scrolled off-screen — never a trust modal.
    if PROMPT_RULE.match(dialog_lines[-1]):
        return False
    dialog_tail4 = dialog_lines[-4:]
    if any(_AGY_LIVE_TUI_CHROME.search(l) for l in dialog_tail4):
        return False
    if _CODEX_LIVE_FOOTER.match(dialog_lines[-1]):
        return False
    if any(PROMPT_SPINNER.match(l) for l in dialog_tail4):
        return False
    if _busy_above(dialog_lines, len(dialog_lines)):
        return False
    if any(PROMPT_BUSY_FOOTER.search(l) and not AGY_TRUST_NAV_FOOTER.search(l) for l in dialog_tail4):
        return False
    if dialog_lines[-1].lstrip().startswith((">", "❯", "›")) and not AGY_TRUST_OPT_SELECTED.match(dialog_lines[-1]):
        return False
    if dialog_lines[-1].startswith(">") and _agy_interrupted_above(dialog_lines[:-1]):
        return False
    cand = [l for l in dialog_lines[-14:] if not PROMPT_RULE.match(l)]
    return _agy_has_trust_structure(cand)


def agy_screen_up(screen):
    """True once agy's TUI is drawn on `screen` (idle or already running a turn), and not on a
    modal/trust dialog. Recognizes both agy's default footer (`AGY_UP`) and the bottom
    rule-framed `>` input box shown when a custom statusLine (`stack_with_default: false`)
    replaces the default footer."""
    if not screen or not screen.strip():
        return False
    if agy_trust_dialog(screen) or screen_dialog(screen, agent="agy"):
        return False
    if AGY_UP.search(screen.rstrip()):
        return True
    lines = [line.rstrip() for line in screen.splitlines() if line.strip()]
    box = _prompt_box(lines)
    return bool(box and box[1][0].startswith(">"))
AGY_AT_WORK = {"STARTING", "PROGRESS"}
AGY_QUOTA_FILE = "agy-quota.json"
AGY_QUOTA_TTL = 120
# agy truncates each rendered SYSTEM_MESSAGE step at 48 KiB (49,152 UTF-8 bytes), including its
# ~245-byte wrapper (`<SYSTEM_MESSAGE>...injected by a SessionStart hook:...`). Keep every injected
# step safely below that cap and split oversized payloads across multiple `injectSteps` entries.
AGY_SYSTEM_MESSAGE_MAX_BYTES = 40_000
_agy_quota_refreshing = threading.Lock()


def _split_agy_text(text, max_bytes=AGY_SYSTEM_MESSAGE_MAX_BYTES):
    """Split text into UTF-8 chunks each <= max_bytes, preferring markdown headings / paragraphs / lines."""
    if not text:
        return []
    max_bytes = max(1, int(max_bytes))
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return [text]
    chunks = []
    pos, n = 0, len(raw)
    while pos < n:
        if n - pos <= max_bytes:
            chunk = raw[pos:].decode("utf-8")
            if chunk:
                chunks.append(chunk)
            break
        end = pos + max_bytes
        while end > pos and (raw[end] & 0xC0) == 0x80:
            end -= 1
        if end == pos:
            end = pos + 1
            while end < n and (raw[end] & 0xC0) == 0x80:
                end += 1
        cut = -1
        for marker, min_frac, drop in (
            (b"\n## ", 0.4, 1),
            (b"\n# ", 0.4, 1),
            (b"\n\n", 0.25, 2),
            (b"\n", 0.1, 1),
        ):
            idx = raw.rfind(marker, pos + int(max_bytes * min_frac), end)
            if idx != -1:
                chunk = raw[pos:idx].decode("utf-8")
                if chunk:
                    chunks.append(chunk)
                pos = idx + drop
                cut = idx
                break
        if cut == -1:
            chunks.append(raw[pos:end].decode("utf-8"))
            pos = end
    return chunks


def agy_inject_steps(*parts, sep="\n\n", max_bytes=AGY_SYSTEM_MESSAGE_MAX_BYTES):
    """Build an agy hook reply `{"injectSteps": [...]}` where every systemMessage step stays
    within `max_bytes` UTF-8 bytes. Adjacent small parts are packed with `sep`; oversized parts
    are split cleanly across consecutive steps. Returns {} when all parts are empty."""
    sep_bytes = len(sep.encode("utf-8"))
    chunks = []
    for part in parts:
        if not part:
            continue
        for piece in _split_agy_text(part, max_bytes=max_bytes):
            piece_bytes = len(piece.encode("utf-8"))
            if chunks and len(chunks[-1].encode("utf-8")) + sep_bytes + piece_bytes <= max_bytes:
                chunks[-1] = chunks[-1] + sep + piece
            else:
                chunks.append(piece)
    if not chunks:
        return {}
    return {"injectSteps": [{"systemMessage": {"systemMessage": c}} for c in chunks]}


def agy_is_subagent(data):
    """True when an agy hook payload comes from a spawned subagent rather than the root session."""
    if not isinstance(data, dict):
        return False
    cid = str(data.get("conversationId") or "")
    root = str(data.get("rootConversationId") or "")
    return bool(cid and root and cid != root)


def agy_dir():
    return Path(os.environ.get("AGY_DATA_DIR") or Path.home() / ".gemini" / "antigravity-cli")


def agy_config_dir():
    return Path(os.environ.get("AGY_CONFIG_DIR") or Path.home() / ".gemini" / "config")


def agy_hooks_file():
    agent = AGENTS.get("agy")
    return agent.hooks_file() if agent else agy_config_dir() / "hooks.json"


def install_agy_hook_group(group_name, group_spec):
    """Write one named hook group into agy's ~/.gemini/config/hooks.json without touching other
    groups (user hooks, or the other agentsec group). Backs up before changing."""
    path = agy_hooks_file()
    if not path:
        return
    old = path.read_text() if path.exists() else ""
    conf = json.loads(old) if old.strip() else {}
    if not isinstance(conf, dict):
        conf = {}
    conf[group_name] = group_spec
    new = json.dumps(conf, indent=2, ensure_ascii=False) + "\n"
    if new == old:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    if old:
        (path.parent / f"{path.name}.bak-agentsec-{int(time.time())}").write_text(old)
    tmp = path.with_suffix(".agentsec-tmp")
    tmp.write_text(new)
    tmp.replace(path)


def agy_busy(but=None):
    alive = alive_windows()
    return sorted(n for n, w in read_registry()[1].items()
                  if w.get("agent") == "agy" and n != but and w["status"] in AGY_AT_WORK and w.get("window") in alive)


def agy_limit():
    value = config().get("agy_max_running")
    if value is None or str(value).lower() == "auto":
        return 4
    return int(value)


def agy_conversation_db(sid):
    if not sid:
        return None
    p = agy_dir() / "conversations" / f"{sid}.db"
    return p if p.is_file() else None


def agy_transcript(sid):
    if not sid:
        return None
    p = agy_dir() / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
    return p if p.is_file() else None


_AGY_USER_REQUEST_RE = re.compile(r"<USER_REQUEST>(.*?)</USER_REQUEST>", re.S)


def agy_user_text(content):
    """The user's own words in a USER_INPUT step's content: the <USER_REQUEST> block, without the
    <ADDITIONAL_METADATA> (local time, workspaces) agy wraps around every message."""
    m = _AGY_USER_REQUEST_RE.search(str(content or ""))
    return (m[1] if m else str(content or "")).strip()


def agy_newest_user_input(sid, size=1 << 18):
    """(step index, words) of the newest USER_INPUT step in an agy conversation's transcript, or
    (None, ""): the last thing the user actually sent. A turn something else started — a background
    command of an earlier turn finishing, which is how `agentsec watch` hands over a report, an
    alert or an idle nudge; agentsec typing a rescue line; a timer firing — writes no USER_INPUT
    step of its own, so the newest one stays the user's older message."""
    path = agy_transcript(sid)
    if path is None:
        return None, ""
    try:
        with open(path, "rb") as f:
            end = f.seek(0, os.SEEK_END)
            # Only the tail: these grow by megabytes and the newest step is what matters. A cut-off
            # first line simply fails to parse; a small file is read whole, where it is a real one.
            f.seek(max(0, end - size))
            lines = f.read().splitlines()
    except OSError:
        return None, ""
    best, words = None, ""
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict) or entry.get("type") != "USER_INPUT":
            continue
        idx = entry.get("step_index")
        if isinstance(idx, int) and (best is None or idx > best):
            best, words = idx, agy_user_text(entry.get("content"))
    return best, words


_AGY_CHECKPOINT_CACHE = {}


def agy_latest_checkpoint(sid, size=1 << 18):
    """Step index of the newest CHECKPOINT step in an agy conversation's transcript (or None).
    Uses a backward chunked scan with boundary-line reassembly (so a CHECKPOINT line straddling
    any chunk boundary is never missed, and large transcripts without checkpoints aren't loaded
    whole into memory) plus an `(ino, mtime_ns, size)` cache for O(1) repeat checks. When
    transcript.jsonl is absent, checks SQLite `steps` only if `step_type` stores text 'CHECKPOINT'."""
    path = agy_transcript(sid)
    if path is not None:
        sig = _agy_stat_sig(path)
        key = str(path)
        if sig is not None:
            cached = _AGY_CHECKPOINT_CACHE.get(key)
            if cached and cached[0] == sig:
                return cached[1]
        chunk_size = max(1, int(size or (1 << 18)))
        found = None
        try:
            with open(path, "rb") as f:
                end = f.seek(0, os.SEEK_END)
                carry = b""
                pos = end
                while pos > 0:
                    read_start = max(0, pos - chunk_size)
                    f.seek(read_start)
                    block = f.read(pos - read_start) + carry
                    pos = read_start
                    if pos > 0:
                        nl = block.find(b"\n")
                        if nl == -1:
                            # Single line longer than chunk_size: keep accumulating backward.
                            carry = block
                            continue
                        carry = block[:nl]
                        complete = block[nl + 1:]
                    else:
                        carry = b""
                        complete = block
                    if b'"CHECKPOINT"' not in complete:
                        continue
                    best = None
                    for line in complete.splitlines():
                        if b'"CHECKPOINT"' not in line:
                            continue
                        try:
                            entry = json.loads(line)
                        except ValueError:
                            continue
                        if isinstance(entry, dict) and entry.get("type") == "CHECKPOINT":
                            idx = entry.get("step_index")
                            if isinstance(idx, int) and (best is None or idx > best):
                                best = idx
                    if best is not None:
                        found = best
                        break
        except OSError:
            return None
        if sig is not None:
            if len(_AGY_CHECKPOINT_CACHE) > 64:
                _AGY_CHECKPOINT_CACHE.clear()
            _AGY_CHECKPOINT_CACHE[key] = (sig, found)
        return found

    db = agy_conversation_db(sid)
    if db is not None:
        conn = None
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=0.5)
            row = conn.execute(
                "SELECT MAX(idx) FROM steps WHERE typeof(step_type) = 'text' AND UPPER(step_type) = 'CHECKPOINT'"
            ).fetchone()
            if row and isinstance(row[0], int):
                return row[0]
        except sqlite3.Error:
            pass
        finally:
            if conn is not None:
                with contextlib.suppress(Exception):
                    conn.close()
    return None


def agy_latest_context_tokens(sid, size=1 << 18):
    """Latest prompt context size (input_tokens + cache_read_tokens) of an agy conversation, or 0.
    Reads the tail of transcript.jsonl first (<1ms); falls back to the latest usage step in SQLite."""
    path = agy_transcript(sid)
    if path is not None:
        try:
            with open(path, "rb") as f:
                end = f.seek(0, os.SEEK_END)
                f.seek(max(0, end - size))
                lines = f.read().splitlines()
        except OSError:
            lines = []
        for line in reversed(lines):
            if b'"PLANNER_RESPONSE"' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict) or entry.get("type") != "PLANNER_RESPONSE":
                continue
            inp = int(entry.get("input_tokens") or 0)
            cr = int(entry.get("cache_read_tokens") or 0)
            if inp or cr:
                return inp + cr

    db = agy_conversation_db(sid)
    if db is not None:
        conn = None
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=0.5)
            for (meta,) in conn.execute("SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx DESC LIMIT 32"):
                mfs = _agy_pb_decode(meta)
                if not mfs:
                    continue
                usage_blob = next((val for fn, wt, val in mfs if fn == 9 and wt == 2), None)
                if not usage_blob:
                    continue
                ufs = _agy_pb_decode(usage_blob) or []
                inp = cr = 0
                for fn, wt, val in ufs:
                    if wt == 0:
                        if fn == 2:
                            inp = val
                        elif fn == 5:
                            cr = val
                if inp or cr:
                    return inp + cr
        except sqlite3.Error:
            pass
        finally:
            if conn is not None:
                with contextlib.suppress(Exception):
                    conn.close()
    return 0


_AGY_WATCH_CMD_RE = re.compile(r"(?:^|[/\s'\"])agentsec['\"]?\s+watch(?:\s|$)")
_AGY_BG_START_RE = re.compile(r"\btask\s+id:\s*(\S+)", re.I)
_AGY_BG_DESC_RE = re.compile(r"^Task Description:\s*(.+)$", re.M)
_AGY_BG_DONE_RE = re.compile(
    r'Task id\s+"([^"]+)"\s+(?:(?:was|has\s+been)\s+)?(?:finished|completed|failed|exited|cancell?ed|killed)',
    re.I,
)
_AGY_BG_STILL_RUNNING_RE = re.compile(r"\bstill\s+running\b", re.I)
_AGY_BG_ALL_STOPPED_RE = re.compile(r"background tasks have been stopped", re.I)
_AGY_MSG_HEADER_RE = re.compile(r"\bsender=(\S+)[^\n]*?\bcontent=([^\n]*)")
_AGY_BG_STATUS_DONE_RE = re.compile(
    r"^Task:\s*(\S+)\s*\nStatus:\s*(?:DONE|COMPLETED|FAILED|KILLED|CANCELL?ED|STOPPED)\b", re.M | re.I
)


def agy_payload_background_tasks(data):
    """Extract active non-watch, non-daemon background tasks from an agy Stop hook payload, if any."""
    if not isinstance(data, dict):
        return []
    out = []
    for item in data.get("background_tasks") or []:
        if isinstance(item, str):
            desc = item.strip()
            if desc and not _AGY_WATCH_CMD_RE.search(desc):
                out.append(desc)
        elif isinstance(item, dict):
            st = str(item.get("status") or "running").lower()
            if st != "running":
                continue
            if item.get("is_daemon") or item.get("isDaemon"):
                continue
            desc = str(item.get("command") or item.get("description") or item.get("label") or item.get("id") or "").strip()
            if desc and _AGY_WATCH_CMD_RE.search(desc):
                continue
            out.append(desc or tr("后台任务", "bg task"))
    return out


def agy_background_tasks(sid, since_iso=None):
    """Active non-watch, non-daemon background tasks recorded in an agy conversation's transcript.jsonl.
    Excludes `agentsec watch` (which every agy worker keeps armed for messages), `IsDaemon` commands,
    and recurring `schedule` crons (`CronExpression`), and ignores tasks created before `since_iso`.
    One-shot timers (`schedule` with `DurationSeconds`) are cleared when their wakeup `SYSTEM_MESSAGE`
    arrives (even though timer messages carry the prompt text without a `finished` keyword) or when
    cancelled by `TimerCondition`; `still running` progress notifications never clear a running task."""
    path = agy_transcript(sid)
    if path is None:
        return []
    since_ts = None
    if since_iso:
        with contextlib.suppress(ValueError, TypeError):
            since_ts = dt.datetime.fromisoformat(str(since_iso).replace("Z", "+00:00")).timestamp() - 5.0
    try:
        text = path.read_text(errors="replace")
    except OSError:
        return []
    daemon_cmds = set()
    pending_calls = []
    running = {}  # task_id -> {"desc": str, "kind": "command"|"timer", "condition": str}
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict):
            continue
        etype = entry.get("type")
        if etype == "PLANNER_RESPONSE":
            pending_calls = []
            for tc in entry.get("tool_calls") or []:
                if not isinstance(tc, dict):
                    continue
                tname = str(tc.get("name") or "")
                targs = tc.get("args") or {}
                if not isinstance(targs, dict):
                    targs = {}
                call_meta = {"name": tname, "kind": "command", "desc": "", "condition": ""}
                if tname == "run_command":
                    cmd = str(_agy_unwrap_arg(targs.get("CommandLine")) or "").strip()
                    call_meta["desc"] = cmd
                    is_daemon = _agy_unwrap_arg(targs.get("IsDaemon"))
                    if is_daemon in (True, "true", "True", 1):
                        call_meta["kind"] = "daemon"
                        if cmd:
                            daemon_cmds.add(cmd)
                elif tname == "schedule":
                    cron = str(_agy_unwrap_arg(targs.get("CronExpression")) or "").strip()
                    is_daemon = _agy_unwrap_arg(targs.get("IsDaemon"))
                    prompt = str(_agy_unwrap_arg(targs.get("Prompt")) or "").strip()
                    cond = str(_agy_unwrap_arg(targs.get("TimerCondition")) or "").strip()
                    call_meta["desc"] = prompt.splitlines()[0][:120] if prompt else ""
                    if cron or is_daemon in (True, "true", "True", 1):
                        call_meta["kind"] = "cron"
                    else:
                        call_meta["kind"] = "timer"
                        call_meta["condition"] = "" if cond.lower() in ("", "never") else cond
                elif tname == "manage_task":
                    action = str(_agy_unwrap_arg(targs.get("Action")) or "").strip().lower()
                    tid = str(_agy_unwrap_arg(targs.get("TaskId")) or "").strip()
                    if action == "kill" and tid:
                        running.pop(tid, None)
                pending_calls.append(call_meta)
        elif etype == "GENERIC":
            call_meta = pending_calls.pop(0) if pending_calls else None
            content = str(entry.get("content") or "")
            st = str(entry.get("status") or "").upper()
            if st == "RUNNING":
                m = _AGY_BG_START_RE.search(content)
                if not m:
                    continue
                if since_ts is not None and entry.get("created_at"):
                    with contextlib.suppress(ValueError, TypeError):
                        cts = dt.datetime.fromisoformat(str(entry["created_at"]).replace("Z", "+00:00")).timestamp()
                        if cts < since_ts:
                            continue
                tid = m.group(1)
                dm = _AGY_BG_DESC_RE.search(content)
                desc = dm.group(1).strip() if dm else ((call_meta or {}).get("desc") or tid)
                kind = (call_meta or {}).get("kind", "command")
                if kind in ("daemon", "cron"):
                    continue
                if _AGY_WATCH_CMD_RE.search(desc) or desc in daemon_cmds:
                    continue
                running[tid] = {
                    "desc": desc,
                    "kind": kind,
                    "condition": (call_meta or {}).get("condition", ""),
                }
            else:
                sm = _AGY_BG_STATUS_DONE_RE.search(content)
                if sm:
                    running.pop(sm.group(1), None)
        elif etype == "SYSTEM_MESSAGE":
            content = str(entry.get("content") or "")
            matches = list(_AGY_MSG_HEADER_RE.finditer(content))
            if matches:
                for hm in matches:
                    sender = hm.group(1)
                    first_line = hm.group(2).strip()
                    if not first_line:
                        rest_lines = [l.strip() for l in content[hm.end():].splitlines() if l.strip()]
                        first_line = rest_lines[0] if rest_lines else ""
                    if sender == "system" and _AGY_BG_ALL_STOPPED_RE.search(first_line):
                        running.clear()
                        continue
                    is_still_running = bool(_AGY_BG_STILL_RUNNING_RE.search(first_line))
                    # Cancel any pending one-shot timer whose TimerCondition matched this arrival.
                    if not is_still_running:
                        for tid in list(running):
                            if tid != sender and running[tid]["kind"] == "timer":
                                cond = running[tid].get("condition") or ""
                                if cond and (cond.lower() == "any" or cond == sender):
                                    running.pop(tid, None)
                    if is_still_running:
                        # NotificationTimeoutSeconds heartbeat ("Task id ... is still running"):
                        # never clear the task, even if log output below contains "finished"/"failed".
                        continue
                    info = running.get(sender)
                    if info is not None:
                        if info["kind"] == "timer":
                            # One-shot timer wakeup delivers the prompt text with no "finished" keyword.
                            running.pop(sender, None)
                        elif _AGY_BG_DONE_RE.search(first_line):
                            running.pop(sender, None)
                        elif not first_line.lower().startswith("task id"):
                            # Fallback for a one-shot timer whose originating `schedule` call wasn't seen:
                            # command notifications start with `Task id "..."`, timer wakeups carry prompt text.
                            running.pop(sender, None)
                    for tid in _AGY_BG_DONE_RE.findall(first_line):
                        running.pop(tid, None)
            elif not _AGY_BG_STILL_RUNNING_RE.search(content.splitlines()[0] if content else ""):
                for tid in _AGY_BG_DONE_RE.findall(content):
                    running.pop(tid, None)
    return [info["desc"] for info in running.values()]


def _agy_unwrap_arg(val):
    if isinstance(val, str):
        s = val.strip()
        if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] in "[{" and s[-1] in "]}")):
            with contextlib.suppress(ValueError):
                return json.loads(s)
        return val
    return val


def _agy_tool_detail(name, args):
    if not isinstance(args, dict):
        return ""
    unwrapped = {k: _agy_unwrap_arg(v) for k, v in args.items()}
    if name in ("read_file", "edit_file", "write_file"):
        p = unwrapped.get("Path") or unwrapped.get("path") or ""
        return Path(str(p)).name if p else ""
    if name == "run_command":
        s = unwrapped.get("toolSummary") or unwrapped.get("CommandLine") or ""
        return " ".join(str(s).split())[:48]
    if name == "invoke_subagent":
        return str(unwrapped.get("Role") or unwrapped.get("TypeName") or "")[:40]
    if name == "search_web":
        return str(unwrapped.get("query") or "")[:44]
    if name in ("manage_task", "manage_subagents", "swarm"):
        return str(unwrapped.get("Action") or unwrapped.get("action") or "")[:32]
    for v in unwrapped.values():
        if isinstance(v, str) and v.strip():
            return " ".join(v.split())[:40]
    return ""


_AGY_PLAN_CACHE = {}


def _agy_stat_sig(path, with_wal=False):
    try:
        st = path.stat()
    except OSError:
        return None
    if not with_wal:
        return (st.st_ino, st.st_mtime_ns, st.st_size)
    wal = path.with_name(path.name + "-wal")
    try:
        wst = wal.stat()
        wsig = (wst.st_ino, wst.st_mtime_ns, wst.st_size)
    except OSError:
        wsig = (0, 0, 0)
    return (st.st_ino, st.st_mtime_ns, st.st_size, wsig)


def agy_live_plan(sid):
    """Extract live steps (update_steps), latest thinking, and recent tool actions from an agy
    conversation's transcript.jsonl (with lightweight SQLite fallback, stat-cached)."""
    result = {"steps": [], "source": "", "thinking": "", "actions": [], "model": "", "step_count": 0}
    path = agy_transcript(sid)
    if path is not None:
        sig = _agy_stat_sig(path)
        if sig is not None:
            cached = _AGY_PLAN_CACHE.get(str(path))
            if cached and cached[0] == sig:
                r = cached[1]
                return {**r, "steps": list(r["steps"]), "actions": list(r["actions"])}
        try:
            text = path.read_text(errors="replace")
        except OSError:
            text = ""
        actions = []
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict):
                continue
            result["step_count"] += 1
            etype = entry.get("type")
            if etype == "PLANNER_RESPONSE":
                if entry.get("model"):
                    result["model"] = str(entry["model"])
                th = " ".join(str(entry.get("thinking") or "").split())
                if th:
                    result["thinking"] = th[:180]
                for tc in entry.get("tool_calls") or []:
                    if not isinstance(tc, dict):
                        continue
                    tname = str(tc.get("name") or "")
                    targs = tc.get("args") or {}
                    if tname == "update_steps":
                        raw = _agy_unwrap_arg(targs.get("steps") if isinstance(targs, dict) else None)
                        if isinstance(raw, list):
                            parsed = []
                            for item in raw:
                                if isinstance(item, dict) and item.get("title"):
                                    parsed.append({
                                        "status": str(item.get("status") or "pending").lower(),
                                        "title": str(item["title"]).strip(),
                                    })
                            if parsed:
                                result["steps"] = parsed
                                result["source"] = "update_steps"
                    elif tname:
                        actions.append({
                            "tool": tname,
                            "detail": _agy_tool_detail(tname, targs),
                            "status": str(entry.get("status") or "DONE"),
                        })
            elif etype == "GENERIC" and entry.get("status") == "RUNNING" and actions:
                actions[-1]["status"] = "RUNNING"
        result["actions"] = actions[-6:]
        if sig is not None:
            if len(_AGY_PLAN_CACHE) > 64:
                _AGY_PLAN_CACHE.clear()
            _AGY_PLAN_CACHE[str(path)] = (sig, result)
        return {**result, "steps": list(result["steps"]), "actions": list(result["actions"])}

    db = agy_conversation_db(sid)
    if db is not None:
        sig = _agy_stat_sig(db, with_wal=True)
        if sig is not None:
            cached = _AGY_PLAN_CACHE.get(str(db))
            if cached and cached[0] == sig:
                r = cached[1]
                return {**r, "steps": list(r["steps"]), "actions": list(r["actions"])}
        conn = None
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=0.5)
            row = conn.execute("SELECT COUNT(*) FROM steps").fetchone()
            if row:
                result["step_count"] = int(row[0] or 0)
        except sqlite3.Error:
            pass
        finally:
            if conn is not None:
                with contextlib.suppress(Exception):
                    conn.close()
        if sig is not None:
            if len(_AGY_PLAN_CACHE) > 64:
                _AGY_PLAN_CACHE.clear()
            _AGY_PLAN_CACHE[str(db)] = (sig, result)
    return {**result, "steps": list(result["steps"]), "actions": list(result["actions"])}


def agy_conversation_exists(sid):
    return agy_conversation_db(sid) is not None


def _agy_pb_decode(buf):
    """Minimal protobuf wire decoder returning [(field_number, wire_type, value)] or None on malformed data."""
    if not buf:
        return []
    i, n, out = 0, len(buf), []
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
        if fn <= 0:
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
            out.append((fn, 1, int.from_bytes(buf[i:i + 8], "little")))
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
            out.append((fn, 2, buf[i:i + ln]))
            i += ln
        elif wt == 5:
            if i + 4 > n:
                return None
            out.append((fn, 5, int.from_bytes(buf[i:i + 4], "little")))
            i += 4
        else:
            return None
    return out


def _agy_pb_str(b):
    if not isinstance(b, (bytes, bytearray)) or not b:
        return ""
    try:
        s = b.decode("utf-8")
    except UnicodeDecodeError:
        return ""
    return s if all(32 <= ord(ch) < 127 for ch in s) else ""


def _agy_model_map(conn):
    """Map numeric model enum (gen_metadata f1.f4.f1) -> model slug (f3.f28, fallback f1.f19)."""
    models = {}
    with contextlib.suppress(sqlite3.Error):
        for (blob,) in conn.execute("SELECT data FROM gen_metadata WHERE data IS NOT NULL"):
            top = _agy_pb_decode(blob)
            if not top:
                continue
            by_fn = {}
            for fn, wt, val in top:
                if wt == 2 and fn in (1, 3):
                    by_fn[fn] = val
            enum_id, slug = None, ""
            if 1 in by_fn:
                f1 = _agy_pb_decode(by_fn[1]) or []
                for fn, wt, val in f1:
                    if fn == 4 and wt == 2:
                        for ufn, uwt, uval in (_agy_pb_decode(val) or []):
                            if ufn == 1 and uwt == 0:
                                enum_id = uval
                    elif fn == 19 and wt == 2 and not slug:
                        slug = _agy_pb_str(val)
            if 3 in by_fn:
                for fn, wt, val in (_agy_pb_decode(by_fn[3]) or []):
                    if fn == 28 and wt == 2:
                        s = _agy_pb_str(val)
                        if s:
                            slug = s
            if enum_id is not None and slug:
                models[enum_id] = slug
    return models


def agy_db_buckets(path, cached=None):
    """Read per-hour/model token buckets from an agy conversation SQLite DB, cached by mtime+size.
    Matches file_usage()'s bucket shape: {hour|model|standard: [input, 0, 0, cache_read, output]}."""
    st = path.stat()
    wal = path.with_name(path.name + "-wal")
    wal_sig = (wal.stat().st_mtime_ns, wal.stat().st_size) if wal.exists() else (0, 0)
    sig = [st.st_mtime_ns, st.st_size, wal_sig[0], wal_sig[1]]
    if cached and cached.get("sig") == sig:
        return cached
    buckets = {}
    seen_resp = set()
    conn = None
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=1.0)
        models = _agy_model_map(conn)
        for (meta,) in conn.execute("SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx"):
            mfs = _agy_pb_decode(meta)
            if not mfs:
                continue
            ts_sec, usage_blob = None, None
            for fn, wt, val in mfs:
                if fn == 1 and wt == 2 and ts_sec is None:
                    for tfn, twt, tval in (_agy_pb_decode(val) or []):
                        if tfn == 1 and twt == 0:
                            ts_sec = tval
                            break
                elif fn == 9 and wt == 2:
                    usage_blob = val
            if not usage_blob:
                continue
            ufs = _agy_pb_decode(usage_blob)
            if not ufs:
                continue
            enum_id, inp, out, cache_read, resp_id = None, 0, 0, 0, None
            for fn, wt, val in ufs:
                if wt == 0:
                    if fn == 1:
                        enum_id = val
                    elif fn == 2:
                        inp = val
                    elif fn == 3:
                        out = val
                    elif fn == 5:
                        cache_read = val
                elif wt == 2 and fn == 7:
                    resp_id = val
            if resp_id:
                if resp_id in seen_resp:
                    continue
                seen_resp.add(resp_id)
            if not (inp or out or cache_read):
                continue
            model = models.get(enum_id) or (f"agy-model-{enum_id}" if enum_id is not None else "agy")
            hour = (dt.datetime.fromtimestamp(ts_sec, tz=dt.timezone.utc).astimezone().strftime("%Y-%m-%dT%H")
                    if ts_sec else "unknown")
            key = f"{hour}|{model}|standard"
            prev = buckets.get(key, [0] * USAGE_PARTS)
            buckets[key] = [prev[0] + inp, prev[1], prev[2], prev[3] + cache_read, prev[4] + out]
    except sqlite3.Error:
        return cached or {"sig": sig, "buckets": {}}
    finally:
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()
    return {"sig": sig, "buckets": buckets}


def parse_agy_usage_json(raw):
    """Parse `agy usage --json` stdout into a compact list of quota buckets."""
    data = json.loads(raw)
    groups = (((data.get("command") or {}).get("data") or {}).get("groups") or [])
    out = []
    for g in groups:
        gname = g.get("name") or ""
        for b in g.get("buckets") or []:
            frac = b.get("remaining_fraction")
            if frac is None:
                continue
            out.append({
                "group": gname,
                "id": b.get("id") or "",
                "window": b.get("window") or "",
                "remaining": float(frac),
                "reset_time": b.get("reset_time") or "",
            })
    return out


def refresh_agy_quota():
    """Run `agy usage --json` and write HOME/agy-quota.json. Returns the parsed record or None."""
    if not shutil.which("agy"):
        return None
    try:
        r = subprocess.run(["agy", "usage", "--json"], stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=15)
        if r.returncode != 0 or not r.stdout.strip():
            return None
        buckets = parse_agy_usage_json(r.stdout)
        rec = {"fetched_at": time.time(), "buckets": buckets}
        path = HOME / AGY_QUOTA_FILE
        tmp = path.with_name(f".{AGY_QUOTA_FILE}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(rec, ensure_ascii=False))
        os.replace(tmp, path)
        return rec
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def agy_quota(max_age=AGY_QUOTA_TTL, blocking=False):
    """Cached `agy usage --json` buckets. Non-blocking mode returns stale cache immediately and
    refreshes in a background thread so dashboard redraws never stall."""
    path = HOME / AGY_QUOTA_FILE
    rec = None
    with contextlib.suppress(OSError, ValueError):
        rec = json.loads(path.read_text())
    fresh = bool(rec and time.time() - float(rec.get("fetched_at") or 0) < max_age)
    if fresh:
        return rec
    if blocking:
        return refresh_agy_quota() or rec
    if shutil.which("agy") and _agy_quota_refreshing.acquire(blocking=False):
        def _run():
            try:
                refresh_agy_quota()
            finally:
                _agy_quota_refreshing.release()
        threading.Thread(target=_run, daemon=True).start()
    return rec


def format_reset_left(reset_iso, now_dt=None):
    if not reset_iso:
        return ""
    try:
        target = dt.datetime.fromisoformat(reset_iso.replace("Z", "+00:00"))
        if target.year < 2000:  # epoch 0 sentinel: window has not started yet
            return ""
        now_dt = now_dt or dt.datetime.now(dt.timezone.utc)
        secs = int((target - now_dt).total_seconds())
    except ValueError:
        return ""
    if secs <= 0:
        return tr("即将重置", "resetting")
    days, rem = divmod(secs, 86400)
    hours, rem = divmod(rem, 3600)
    mins = rem // 60
    if days:
        return f"{days}d{hours}h"
    if hours:
        return f"{hours}h{mins}m"
    return f"{mins}m"


def _agy_short_window(window):
    w = str(window or "").lower()
    return "7d" if w == "weekly" else w


def agy_quota_summary(quota=None, now_dt=None):
    """Compact summary string like '71% (6d22h)' or '5h 98% (4h45m) / 7d 99% (6d23h)', or ''."""
    rec = quota if quota is not None else agy_quota(blocking=False)
    buckets = (rec or {}).get("buckets") or []
    if not buckets:
        return ""
    groups = {}
    for b in buckets:
        groups.setdefault(b.get("group") or "", []).append(b)
    # Prefer groups with active usage (or reset timer started); fall back to the first group.
    active = {g: bs for g, bs in groups.items()
              if any(float(b.get("remaining", 1)) < 0.999 or format_reset_left(b.get("reset_time", ""), now_dt=now_dt)
                     for b in bs)}
    chosen = active or {next(iter(groups)): next(iter(groups.values()))}
    out = []
    multi_group = len(chosen) > 1
    for gname, bs in chosen.items():
        # Order shorter window (5h) before weekly (7d)
        ordered = sorted(bs, key=lambda b: (1 if str(b.get("window", "")).lower() == "weekly" else 0, b.get("id", "")))
        win_parts = []
        for b in ordered:
            pct = max(0, min(100, round(float(b.get("remaining", 0)) * 100)))
            left = format_reset_left(b.get("reset_time", ""), now_dt=now_dt)
            wlabel = _agy_short_window(b.get("window", "")) if len(ordered) > 1 else ""
            prefix = f"{wlabel} " if wlabel else ""
            win_parts.append(f"{prefix}{pct}%" + (f" ({left})" if left else ""))
        joined = " / ".join(win_parts)
        if multi_group and gname:
            short_g = gname.split()[0]
            out.append(f"{short_g}: {joined}")
        else:
            out.append(joined)
    return " · ".join(out)


@register_agent
class Agy(Agent):
    name, label, describe = "agy", "Antigravity", "Antigravity CLI（agy）"
    commands = ("agy",)
    model_key = "agy_worker_model"
    resume_cmd = "agy --resume"
    interrupt_key = "C-c"
    send_busy = "queued until its turn ends"
    protocol = "agy"
    hook_events = {"SessionStart": "start", "PreInvocation": "prompt", "Stop": "stop"}
    has_usage = True
    nags = 1
    up = AGY_UP
    up_after = 2

    def lacking(self):
        d = agy_dir()
        if (d / "antigravity-oauth-token").exists() or (d / "settings.json").exists() \
                or (d / "conversation_summaries.db").exists() or os.environ.get("GEMINI_API_KEY"):
            return ""
        return tr(f"agy 未登录（没有 {d}/antigravity-oauth-token）",
                  f"agy isn't logged in (no {d}/antigravity-oauth-token)")

    def room(self, what, but=None, prefix=""):
        limit = agy_limit()
        busy = agy_busy(but)
        if limit and len(busy) >= limit:
            sys.exit(f"{prefix}{what}: {len(busy)} Antigravity workers are already at work ({', '.join(busy)}), "
                     f"the limit (agy_max_running in config.json) is {limit}. Wait for one to finish.")

    def status_note(self):
        note = (tr(f" · 在跑 {len(agy_busy())}/{agy_limit()}", f" · at work {len(agy_busy())}/{agy_limit()}")
                if agy_limit() else "")
        q = agy_quota_summary(agy_quota(blocking=False))
        if q:
            note += tr(f" · 额度 {q}", f" · quota {q}")
        return note

    def short_status(self):
        return f"{self.name}({len(agy_busy())}/{agy_limit()})" if agy_limit() else self.name

    def env(self, name):
        prefix = super().env(name)
        opt = agy_mac_option_env_value()
        if opt is not None:
            prefix += f"{AGY_MAC_OPTION_ENV}={shlex.quote(opt)} "
        return prefix

    def command(self, name, model, d, cfg, resume=None, prompt=True, remote=None):
        args = ["agy"]
        if model not in (None, "default"):
            args += ["--model", model]
        raw_args = cfg.get("agy_args")
        agy_args = (["--mode", "auto"] if raw_args is None
                    else (shlex.split(raw_args) if isinstance(raw_args, str) else [str(a) for a in raw_args]))
        args += agy_args
        if not _has_cli_flag(agy_args, "--settings"):
            settings_path = remote.get("agy_settings") if remote else agy_secretary_settings_file(cfg)
            if settings_path:
                args += ["--settings", str(settings_path)]
        if resume:
            args += ["--resume", resume]
        if prompt:
            initial_path = remote["initial_md"] if (remote and remote.get("initial_md")) else (d / "initial.md")
            args += ["-i", pointer_message(initial_path)]
        if remote:
            env_parts = [f"AGENTSEC_WORKER={shlex.quote(name)}"]
            if remote.get("bridge_sock"):
                env_parts.append(f"AGENTSEC_BRIDGE_SOCK={shlex.quote(str(remote['bridge_sock']))}")
            env_prefix = " ".join(env_parts) + " "
        else:
            env_prefix = self.env(name)
        return env_prefix + " ".join(shlex.quote(a) for a in args)

    def spawn_command(self, name, model, d, cfg, remote=None):
        if remote:
            shim = shlex.quote(str(remote["agentsec_bin"]))
            env_parts = [
                f"AGENTSEC_WORKER={shlex.quote(name)}",
                "AGENTSEC_RC=$?",
            ]
            if remote.get("bridge_sock"):
                env_parts.append(f"AGENTSEC_BRIDGE_SOCK={shlex.quote(str(remote['bridge_sock']))}")
            return (
                self.command(name, model, d, cfg, remote=remote)
                + f"; {' '.join(env_parts)} {shim} hook agent-exit {shlex.quote(name)}"
            )
        return super().spawn_command(name, model, d, cfg)

    def answer_dialog(self, name, target, screen, host=None, timeout=None):
        if agy_trust_dialog(screen) and not _agy_trust_no_selected(screen):
            try:
                _call_with_timeout((host or session_host()).send_key, target, "Enter", timeout=timeout)
            except (subprocess.SubprocessError, OSError):
                return False
            time.sleep(1)
            return True
        return False

    def screen_up(self, screen):
        return agy_screen_up(screen)

    def interrupt(self, name, w):
        (worker_dir(name) / "interrupted").write_text(now())
        return super().interrupt(name, w)

    def conversation_exists(self, sid):
        return agy_conversation_exists(sid)

    def hooks_file(self):
        return agy_config_dir() / "hooks.json"

    def install(self):
        """Manage the named 'agentsec-worker' group inside ~/.gemini/config/hooks.json."""
        spec = {}
        for event, kind in self.hook_events.items():
            cmd = (f'[ -z "${{AGENTSEC_WORKER:-}}" ] || '
                   f'{shlex.quote(str(SELF))} hook agent-{kind} {self.protocol}')
            spec[event] = [{"type": "command", "command": cmd}]
        install_agy_hook_group("agentsec-worker", spec)

    def session_id(self, data):
        return data.get("conversationId") or data.get("session_id")

    def start_reply(self, rules):
        return agy_inject_steps(rules)

    def stop_event(self, data):
        reason = str(data.get("terminationReason") or "")
        status = "error" if reason == "ERROR" else "aborted" if reason == "USER_CANCELED" else "completed"
        exec_num = int(data.get("executionNum") or 0)
        return status, max(exec_num, 1 if data.get("continuationActive") else 0)

    def stop_reply(self, reminder=None):
        return {"decision": "continue", "reason": reminder} if reminder else {}

    def stall_token_signal(self, w):
        sid = w.get("session")
        if not sid or w.get("host"):
            return None, ""
        with contextlib.suppress(OSError, ValueError, sqlite3.Error):
            u = session_usage({sid}).get(sid)
            if u is not None and any(u):
                return list(u), usage_word(u)
            ctx = agy_latest_context_tokens(sid)
            if ctx:
                return [ctx], short_count(ctx)
        return None, ""

    def stall_active_tool(self, name, w, screen_info):
        sid = w.get("session")
        if not sid or w.get("host") or screen_info.get("retry_line"):
            return ""
        with contextlib.suppress(OSError, ValueError):
            bgs = agy_background_tasks(sid, since_iso=w.get("started_at"))
            if bgs:
                return ", ".join(bgs[:3])
        return ""
