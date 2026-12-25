"""Pure, side-effect-free terminal screen state projector for Curia TUI agents.

Extracts structured live UI state (`tui_state`) and denoised body blocks from
`tmux capture-pane -p -e -J` snapshots across all supported agent CLIs:
- Claude Code (`claude`)
- Antigravity CLI (`agy`)
- OpenAI Codex CLI (`codex`)
- Cursor Agent CLI (`cursor`)

Distilled and upgraded from the proven screen-parsing primitives in `bin/curia`
(`dim_runs`, `_prompt_box`, `_box_has_user_draft`, `extract_pane_tokens`,
`_detect_screen_tool`, `analyze_stall_screen`, `screen_dialog`, `agy_trust_dialog`).
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
from typing import Any, Mapping, Optional, Sequence


# ---------- ANSI SGR / Escape Parsing ----------

SGR_RE = re.compile(r"\x1b\[([0-9;:]*)m")
OTHER_ESCAPE_RE = re.compile(
    r"\x1b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[=>78])"
)


def dim_runs(line: str) -> list[tuple[str, bool]]:
    """Split a captured line with SGR escapes into `(text, is_dim)` runs; drops other escapes."""
    runs: list[tuple[str, bool]] = []
    dim = False
    pos = 0
    for m in SGR_RE.finditer(line):
        runs.append((line[pos:m.start()], dim))
        params = (m.group(1) or "0").split(";")
        i = 0
        while i < len(params):
            p = params[i]
            if p in ("38", "48", "58"):
                # Extended color: 5;n or 2;r;g;b — its arguments are not SGR attributes.
                i += 2 if params[i + 1:i + 2] == ["5"] else 4 if params[i + 1:i + 2] == ["2"] else 0
            elif p in ("", "0", "22"):
                dim = False
            elif p == "2":
                dim = True
            i += 1
        pos = m.end()
    runs.append((line[pos:], dim))
    cleaned = [(OTHER_ESCAPE_RE.sub("", t), d) for t, d in runs]
    return [(t, d) for t, d in cleaned if t]


def _is_gray_rgb(r: int, g: int, b: int) -> bool:
    """True when `(r, g, b)` is a muted/neutral mid-dark placeholder gray (not white, black, or vivid color)."""
    if not (0 <= r <= 255 and 0 <= g <= 255 and 0 <= b <= 255):
        return False
    if max(r, g, b) - min(r, g, b) > 24:
        return False
    lum = (r + g + b) / 3.0
    return 45.0 <= lum <= 185.0


def _is_gray_256(idx: int) -> bool:
    """True when an xterm-256 foreground color index represents a muted gray placeholder."""
    if idx == 8:
        return True
    if idx < 16 or idx > 255:
        return False
    if idx >= 232:
        v = 8 + (idx - 232) * 10
        return _is_gray_rgb(v, v, v)
    # 6x6x6 color cube (16..231)
    c = idx - 16
    levels = (0, 95, 135, 175, 215, 255)
    r, g, b = levels[c // 36], levels[(c // 6) % 6], levels[c % 6]
    return _is_gray_rgb(r, g, b)


def _eval_colon_fg_gray(token: str) -> Optional[bool]:
    """Evaluate ITU T.416 colon-separated `38:...` extended foreground color -> is_gray or None."""
    parts = token.split(":")
    if len(parts) < 3 or parts[0] != "38":
        return None
    mode = parts[1]
    if mode == "5":
        try:
            return _is_gray_256(int(parts[2]))
        except ValueError:
            return False
    if mode == "2":
        # Supports both `38:2:r:g:b` (len 5) and `38:2:colorspace:r:g:b` (len >= 6)
        rgb_parts = parts[3:6] if len(parts) >= 6 else parts[2:5]
        if len(rgb_parts) == 3:
            try:
                return _is_gray_rgb(int(rgb_parts[0]), int(rgb_parts[1]), int(rgb_parts[2]))
            except ValueError:
                return False
    return False


def _prompt_ghost_runs(line: str) -> list[tuple[str, bool]]:
    """Like `dim_runs`, also treating muted gray foregrounds (`90`, `38;5;n`, `38;2;r;g;b`,
    and colon `38:...`) as ghost/placeholder styling in input boxes, while clearing `gray`
    whenever a bright/white/colored extended foreground is set."""
    runs: list[tuple[str, bool]] = []
    dim = False
    gray = False
    pos = 0
    for m in SGR_RE.finditer(line):
        runs.append((line[pos:m.start()], dim or gray))
        params = (m.group(1) or "0").split(";")
        i = 0
        while i < len(params):
            p = params[i]
            if p == "38":
                nxt = params[i + 1:i + 2]
                if nxt == ["5"] and i + 2 < len(params):
                    try:
                        gray = _is_gray_256(int(params[i + 2]))
                    except ValueError:
                        gray = False
                    i += 2
                elif nxt == ["2"] and i + 4 < len(params):
                    try:
                        gray = _is_gray_rgb(int(params[i + 2]), int(params[i + 3]), int(params[i + 4]))
                    except ValueError:
                        gray = False
                    i += 4
                else:
                    gray = False
            elif p.startswith("38:"):
                res = _eval_colon_fg_gray(p)
                if res is not None:
                    gray = res
            elif p in ("48", "58"):
                i += 2 if params[i + 1:i + 2] == ["5"] else 4 if params[i + 1:i + 2] == ["2"] else 0
            elif p.startswith(("48:", "58:")):
                pass
            elif p in ("", "0"):
                dim = False
                gray = False
            elif p == "22":
                dim = False
            elif p == "2":
                dim = True
            elif p == "90":
                gray = True
            elif p == "39" or (p.isdigit() and ((30 <= int(p) <= 37) or (91 <= int(p) <= 97))):
                gray = False
            i += 1
        pos = m.end()
    runs.append((line[pos:], dim or gray))
    cleaned = [(OTHER_ESCAPE_RE.sub("", t), g) for t, g in runs]
    return [(t, g) for t, g in cleaned if t]


def strip_ansi(text: str) -> str:
    """Strip all SGR and terminal control escape sequences from text."""
    return OTHER_ESCAPE_RE.sub("", SGR_RE.sub("", text or ""))


# ---------- Screen Classification & Denoising Regexes ----------

PEEK_NOISE_RE = re.compile(r"^(?:[─━═┄┈╌╍⎯\-_=·•\s]{4,}|[▀▄█▌▐░▒▓\s]+)$")
PROMPT_RULE_RE = re.compile(r"^\s*─{4,}\s*$")
PROMPT_BUSY_FOOTER_RE = re.compile(r"(?:ctrl\+c|esc)\s+to\s+(?:interrupt|cancel|stop)", re.I)
PROMPT_SPINNER_RE = re.compile(r"^\s*[⠁-⣿]+\s+\S")
PROMPT_SPINNER_SUB_RE = re.compile(r"^\s*[└├⎿]\s+")
PROMPT_SPINNER_CHECKLIST_RE = re.compile(r"^\s{2,}[✓✔●○◐◯✗✘⊘×▸▹•]\s+")
PROMPT_BG_TASK_RE = re.compile(r"^\s*[●⏺]\s+\[\d{2}:\d{2}:\d{2}\]\s+")
PROMPT_BANNER_LINE_RE = re.compile(r"^\s*┃")

AGY_PLACEHOLDER_RE = re.compile(
    r"^[A-Za-z][A-Za-z -]* mode:\s+.+\(shift\+tab to cycle\)\s*$", re.I
)
CODEX_PLACEHOLDER_RE = re.compile(r"^(?:Ask Codex(?:\s+to\s+do\s+anything)?|Send a message)\s*$", re.I)
CURSOR_PLACEHOLDER_RE = re.compile(
    r"^(?:Add a follow-up|Plan,\s*search,\s*build(?:\s+anything)?|Ask anything)\s*$", re.I
)
CURSOR_INLINE_HINT_RE = re.compile(r"\s{2,}(?:ctrl\+c|esc)\s+to\s+(?:stop|cancel|interrupt)\s*$", re.I)

INTERRUPTED_RE = re.compile(
    r"Interrupted\s*·\s*What should (?:Antigravity CLI|Claude|Codex|Cursor|Agent) do instead\?"
    r"|^\s*[⎿└├]\s*Interrupted\b",
    re.I,
)

DIALOG_FOOTER_RE = re.compile(
    r"Enter to confirm|Enter to select|Esc to cancel|Esc to exit"
    r"|trust this (?:folder|workspace|directory|project)|Do you trust|Do you want to"
    r"|Press enter to continue|Press enter to confirm|Tab to amend"
    r"|(?:Use\s+)?(?:↑/↓|↑|↓|arrows?)\s*(?:to\s+)?navigate"
    r"|\bNavigate\b.*\b(?:Confirm|Select|Submit(?:\s+All)?|Write-in|Toggle|Skip)\b"
    r"|\b(?:Confirm|Select|Submit(?:\s+All)?|Write-in)\b.*\bNavigate\b"
    r"|\benter\s+Submit(?:\s+All)?\s*·\s*esc\s+Back\b"
    r"|\bspace\s+(?:to\s+)?Toggle\b",
    re.I,
)
DIALOG_STRONG_FOOTER_RE = re.compile(
    r"Enter to confirm|Enter to select|Esc to exit"
    r"|trust this (?:folder|workspace|directory|project)|Do you trust|Do you want to"
    r"|Press enter to continue|Press enter to confirm|Tab to amend"
    r"|\bNavigate\b.*\b(?:Confirm|Select|Submit(?:\s+All)?|Write-in|Toggle|Skip)\b"
    r"|\b(?:Confirm|Select|Submit(?:\s+All)?|Write-in)\b.*\bNavigate\b"
    r"|\benter\s+Submit(?:\s+All)?\s*·\s*esc\s+Back\b"
    r"|\bspace\s+(?:to\s+)?Toggle\b",
    re.I,
)
_ASK_QUESTION_FOOTER_RE = re.compile(
    r"(?:(?:↑/↓|↑|↓)\s*Navigate\b.*(?:\benter\s+(?:Select|Submit(?:\s+All)?|Write-in)\b|\bspace\s+Toggle\b|\besc\s+Skip\b)"
    r"|\benter\s+Submit(?:\s+All)?\s*·\s*esc\s+Back\b"
    r"|\bEnter to select\b.*\b(?:navigate|Esc to cancel)\b"
    r"|\bSpace to toggle\b.*\bEnter\b)",
    re.I,
)
_ASK_QUESTION_HEADER_RE = re.compile(r"^\s*Question\s+(\d+)\s*/\s*(\d+)\s*:\s*(.+?)\s*$")
_ASK_QUESTION_SECTION_RE = re.compile(r"^\s*Question\s*$")
_ASK_QUESTION_WRITE_IN_PROMPT_RE = re.compile(r"^\s*Your answer:\s*(.*)$", re.I)
_ASK_QUESTION_WRITE_IN_OPT_RE = re.compile(
    r"^(?:Write-in(?:\.\.\.|…)?|Type something\.?|Other(?:\.\.\.|…)?)\s*$",
    re.I,
)
_ASK_QUESTION_CHECKBOX_RE = re.compile(r"^\[([ xX✓✔])\]\s+(.*)$")
_ASK_QUESTION_SINGLE_CHECK_RE = re.compile(r"^[✓✔]\s+(.*)$")
_ASK_QUESTION_RECOMMENDED_RE = re.compile(r"(?:\(\s*Recommended\s*\)|（\s*推荐\s*）|\(\s*推荐\s*\))", re.I)
_CJK_CHAR_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]")
TRUST_DIALOG_RE = re.compile(
    r"^\s*Accessing workspace:(?:\s+\S.*)?$"
    r"|Do you trust|Trust this (?:folder|workspace|directory|project)|Hooks need review",
    re.I,
)
_HOOKS_REVIEW_RE = re.compile(r"Hooks\s+need\s+review", re.I)
_WORKSPACE_TRUST_RE = re.compile(
    r"^\s*Accessing workspace:(?:\s+\S.*)?$"
    r"|Trust\s+this\s+(?:folder|workspace|directory|project)"
    r"|Do\s+you\s+trust\s+(?:the\s+(?:contents|files)\s+(?:of|in)\s+this\s+(?:project|folder|workspace|directory)|this\s+(?:folder|workspace|directory|project))"
    r"|Is\s+this\s+a\s+project\s+you\s+(?:created\s+or\s+one\s+you\s+)?trust",
    re.I,
)
_WORKSPACE_TRUST_OPT_RE = re.compile(
    r"Yes,\s*I\s+trust\s+this\s+(?:folder|workspace|directory|project)"
    r"|Trust\s+this\s+(?:folder|workspace|directory|project)"
    r"|Yes,\s*proceed",
    re.I,
)
_ACCESSING_WORKSPACE_LINE_RE = re.compile(r"^\s*Accessing\s+workspace:\s*(.*)$", re.I)
_INLINE_TRUST_PATH_RE = re.compile(
    r"\bTrust\s+(?:this\s+)?(?:folder|workspace|directory|project)[:\s]+((?:~/|/|~(?=$|\s)|[A-Za-z]:\\)[^\n\"']+)",
    re.I,
)
_SHELL_META_RE = re.compile(r"(?:&&|\|\||[;|`$<>])")
_USER_HOME_PREFIX_RE = re.compile(r"^(?:/home/[^/]+|/Users/[^/]+|/root)(?=/|$)")
_CURIA_WORK_DIR_RE = re.compile(
    r"^(?:~|/home/[^/]+|/Users/[^/]+|/root)/\.(?:curia|agentsec|claudesec)/work/([^/]+)(?:/(.*))?$"
)
_WIN_PATH_RE = re.compile(r"^[A-Za-z]:\\")
PERMISSION_DIALOG_RE = re.compile(
    r"Do you want to|Overwrite file|Allow\s+(?:once|all|this)|Always allow|"
    r"Would you like to run|Run (?:shell )?command\?|Execute command|Approve|"
    r"allow all edits|don't ask again|Bash command|tool call",
    re.I,
)

_TOKEN_EXPLICIT_RE = re.compile(r"(?<![\w.])([↑↓])?\s*(\d[\d,]*(?:\.\d+)?)\s*([kKmMbB])?\s*tokens\b")
_TOKEN_COMPACT_RE = re.compile(r"([↑↓⛁])\s*(\d[\d,]*(?:\.\d+)?)\s*([kKmMbB])(?=\s|$|[│·\),])")
_TOKEN_STATUSBAR_RE = re.compile(r"([↑↓⛁])\s*(\d[\d,]*(?:\.\d+)?)\s*([kKmMbB])?(?=\s|$|[│·\),])")

_RETRY_ACTIVE_RE = re.compile(
    r"\bretrying(?:\s*…|\s*\.\.\.|\s+in\s+\d+|\s*\(|\s*·|\s+attempt\b|\s+request\b)"
    r"|[·•|:/\-]\s*retrying\b"
    r"|\bretrying\s*$"
    r"|\breconnecting(?:\s*…|\s*\.\.\.|\s*\()[^\n]*?(?:\d+/\d+|\battempt\s+\d+|\bin\s+\d+)",
    re.I,
)
_RETRY_CTX_RE = re.compile(
    r"\b(?:429|500|502|503|504|524|529)\b|api\s+error|rate[_\s-]*limit|too\s+many\s+requests|"
    r"overloaded|resource[_\s-]*exhausted|connection\s+(?:error|stalled|reset|timed\s*out)|"
    r"request\s+timed\s*out|server\s+error|service\s+unavailable|\battempt\s+\d+(?:/\d+)?|"
    r"\bin\s+\d+\s*(?:s|sec|seconds?|m|min)\b|\(\d+/\d+\)|\breconnecting\b",
    re.I,
)
_RETRY_LEAD_RE = re.compile(
    r"^\s*(?:[⠀-⣿·✢✳✶✻✽∗✦✧✺✹✸✷*⬢⬡◐◑◒◓⎿└├⚠✖✗●•⏺]+\s*)?"
    r"(?:retrying|reconnecting|api\s+error|error\b|429\b|50[0234]\b|52[49]\b|rate[_\s-]*limit|connection\s+stalled)",
    re.I,
)
_API_ERROR_TRANSIENT_RE = re.compile(
    r"^\s*(?:[⠀-⣿·✢✳✶✻✽∗✦✧✺✹✸✷*⬢⬡◐◑◒◓⎿└├⚠✖✗●•⏺]+\s*)?"
    r"(?:api\s+error\b|(?:429|500|502|503|504|524|529)\b[^\n]*(?:rate[_\s-]*limit|too\s+many\s+requests|"
    r"overloaded|resource[_\s-]*exhausted|server\s+error|bad\s+gateway|service\s+unavailable|timeout|retrying)|"
    r"rate[_\s-]*limit(?:ed|\s+exceeded|\s+reached)\b|reconnecting(?:\s*…|\s*\.\.\.)|retrying\s+in\s+\d+)",
    re.I,
)

_BRAILLE_SPINNER_RE = re.compile(r"^\s*[⠀-⣿]+\s+\S")
_CLAUDE_SPINNER_RE = re.compile(
    r"^\s*[·✢✳✶✻✽∗✦✧✺✹✸✷*⬢⬡◐◑◒◓]\s+\S.*"
    r"(?:…|\.\.\.|\(\s*\d+\s*[dhms]\b|\btokens\b|"
    r"\b(?:Thinking|Waiting|Generating|Working|Reasoning|Planning|Connecting|Running|Executing)\b)",
    re.I,
)
_CODEX_SPINNER_RE = re.compile(
    r"^\s*[•●]\s+(?:Working|Thinking|Reasoning|Planning|Running|Executing|Reconnecting)\b"
    r".*(?:\(\s*\d+\s*[dhms]\b|esc\s+to\s+interrupt|…|\.\.\.)",
    re.I,
)
_SPINNER_TIP_RE = re.compile(r"^\s*[└├⎿]\s*Tip:", re.I)
_CTRL_B_BG_RE = re.compile(r"^\s*\(?ctrl\+b\s+to\s+(?:run\s+in\s+)?background\)?\s*$", re.I)
_CHROME_LINE_RE = re.compile(
    r"^\s*(?:→\s*(?:Add a follow-up|Plan,\s*search,\s*build)|›\s*(?:Ask Codex|$)|"
    r"\?\s*for shortcuts|(?:ctrl\+c|esc)\s+to\s+(?:interrupt|cancel|stop)|"
    r"⏵⏵\s*(?:bypass permissions|auto mode|accept edits|plan mode)|"
    r"5h\s+[▰▱]+.*7d\s+[▰▱]+|.*·\s*(?:MAX|\d+(?:\.\d+)?%)\s*$|\S.* · [~/]\S*\s*$|"
    r"(?:auto|plan|normal)\s*·\s*.+│\s*ctx\s+\d+%)",
    re.I,
)

_TOOL_SUB_RUNNING_RE = re.compile(
    r"^\s*[⎿└├]\s*(?:\()?\s*Running(?:\s*…|\s*\.\.\.|\s+for\s+\d|\s+in\s+the\s+background|\s*\)|\s*$)",
    re.I,
)
_TOOL_SPINNER_RUNNING_RE = re.compile(
    r"^\s*(?:"
    r"[⠀-⣿·✢✳✶✻✽∗✦✧✺✹✸✷*⬢⬡◐◑◒◓•●⏺]+\s+(?:"
    r"Running(?:\s*…|\s*\.\.\.|\s*\(\s*\d|\s+(?:command|bash|shell|tool|hook|local\s+agent|"
    r"\d+\s+(?:bash|local\s+agent|background|command)|`|"
    r"\S+.*(?:\(\s*\d+\s*[dhms]\b|esc\s+to\s+interrupt|…|\.\.\.)))"
    r"|Executing\s+(?:command|bash|shell|tool|\S+.*(?:\(\s*\d+\s*[dhms]\b|…|\.\.\.)))"
    r"|(?:Running\s+(?:shell\s+command|command|bash|\d+\s+(?:bash|local\s+agent|background))|"
    r"Waiting\s+for\s+(?:background\s+terminal|shell)|Background\s+terminal\s+running)\b"
    r")",
    re.I,
)
_FOOTER_BG_TOOL_RE = re.compile(
    r"\b(?:\d+\s+bash\s+command(?:s)?\s+running|"
    r"running\s+\d+\s+(?:bash|local\s+agent|background\s+task)|"
    r"\d+\s+background\s+task(?:s)?|\d+\s+local\s+agent(?:s)?)\b",
    re.I,
)
_AGY_BG_STRIP_RE = re.compile(r"^\s*[●⏺]\s+\[\d{2}:\d{2}:\d{2}\]\s+(.+?)\s+running\s*$", re.I)
_WATCH_CMD_RE = re.compile(r"(?:^|[/\s'\"])curia['\"]?\s+watch(?:\s|$)")

_TOOL_HEADER_RE = re.compile(
    r"^\s*[●⏺•]\s+("
    r"[A-Za-z][A-Za-z0-9_.:-]*\([^)]*\)(?:\s*\(ctrl\+o to expand\))?"
    r"|Explored\s+\d+\s+files?"
    r"|(?:Ran|Running|Executing)\s+(?:shell\s+command|command|bash|\S+.*)"
    r")\s*$"
)
_CURSOR_TOOL_RE = re.compile(
    r"^\s{1,4}(?:Read|Edit|Write|Search|Grep|Glob|Bash|Shell|List|Delete|Run)\s+\S+"
)

_DURATION_PAREN_RE = re.compile(r"\(\s*(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+\s*s\s*\)")
_DURATION_PAIR_RE = re.compile(r"\b(?:\d+h\s*\d+m(?:\s*\d+s)?|\d+m\s*\d+s)\b")
_THOUGHT_FOR_RE = re.compile(r"\bthought\s+for\s+(?:\d+[hms]\s*)+", re.I)
_QUOTA_COUNTDOWN_RE = re.compile(r"⟳\s*\d+[dhms](?:\d+[dhms])*")
_CLOCK_BRACKET_RE = re.compile(r"\[\d{2}:\d{2}:\d{2}\]")
_LEAD_SPINNER_RE = re.compile(r"^(\s*)[⠀-⣿·✢✳✶✻✽∗✦✧✺✹✸✷⬢⬡◐◑◒◓]+\s+")

_NUMBERED_OPT_RE = re.compile(r"^\s*([❯›>▸*])?\s*(\d+)\.\s+(.+?)\s*$")
_ARROW_OPT_RE = re.compile(r"^\s*([❯›>▸])\s+(.+?)\s*$")
_BOX_BORDER_RE = re.compile(r"^\s*[╭╮╰╯┌┐└┘├┤┬┴┼│─━═]+\s*$")
_BOX_FRAMED_BANNER_RE = re.compile(r"^\s*[╭╰│].*[╮╯│]\s*$")
_TOP_BANNER_RE = re.compile(
    r"^\s*(?:Claude Code v\d|OpenAI Codex \(v|Antigravity CLI\b|Cursor Agent\b|"
    r"Welcome to (?:Claude|Antigravity|Codex|Cursor))",
    re.I,
)


# ---------- Core Pure Helpers ----------

def _parse_token_count(num_str: str, unit: str) -> Optional[int]:
    try:
        val = float(num_str.replace(",", ""))
    except ValueError:
        return None
    mult = {"k": 1_000, "m": 1_000_000, "b": 1_000_000_000}.get((unit or "").lower(), 1)
    return int(round(val * mult))


def extract_pane_tokens(
    active_lines: Sequence[str],
    footer_lines: Sequence[str] = (),
) -> tuple[list[int], str]:
    """Extract live token counts from status/spinner/footer lines -> `(counts, display_label)`."""
    counts: list[int] = []
    explicit_labels: list[str] = []
    compact_labels: list[str] = []
    for line in (*active_lines, *footer_lines):
        explicit_hit = False
        for m in _TOKEN_EXPLICIT_RE.finditer(line):
            arrow, num, unit = m.group(1) or "", m.group(2), m.group(3) or ""
            n = _parse_token_count(num, unit)
            if n is not None:
                explicit_hit = True
                counts.append(n)
                prefix = f"{arrow} " if arrow else ""
                explicit_labels.append(f"{prefix}{num}{unit} tokens")
        if not explicit_hit and (_TOKEN_COMPACT_RE.search(line) or ("⛁" in line and "│" in line)):
            parts: list[str] = []
            for m in _TOKEN_STATUSBAR_RE.finditer(line):
                arrow, num, unit = m.group(1), m.group(2), m.group(3) or ""
                n = _parse_token_count(num, unit)
                if n is not None:
                    counts.append(n)
                    parts.append(f"{arrow}{num}{unit}")
            if parts:
                compact_labels.append(" ".join(parts))
    label = (
        ", ".join(dict.fromkeys(explicit_labels))
        if explicit_labels
        else (compact_labels[-1] if compact_labels else "")
    )
    return counts, label


def extract_stream_tokens_compact(
    active_lines: Sequence[str],
    footer_lines: Sequence[str] = (),
) -> str:
    """Return compact stream token string such as `'18.4k'` or `''`."""
    explicit_down: list[str] = []
    explicit_any: list[str] = []
    compact_down: list[str] = []
    compact_any: list[str] = []

    for line in (*active_lines, *footer_lines):
        for m in _TOKEN_EXPLICIT_RE.finditer(line):
            arrow, num, unit = m.group(1) or "", m.group(2), m.group(3) or ""
            tok = f"{num}{unit}"
            explicit_any.append(tok)
            if arrow == "↓":
                explicit_down.append(tok)
        if _TOKEN_COMPACT_RE.search(line) or ("⛁" in line and "│" in line):
            for m in _TOKEN_STATUSBAR_RE.finditer(line):
                arrow, num, unit = m.group(1), m.group(2), m.group(3) or ""
                tok = f"{num}{unit}"
                compact_any.append(tok)
                if arrow == "↓":
                    compact_down.append(tok)

    if explicit_down:
        return explicit_down[-1]
    if explicit_any:
        return explicit_any[-1]
    if compact_down:
        return compact_down[-1]
    if compact_any:
        return compact_any[-1]
    return ""


def _is_retry_line(line: str, prev_line: str = "") -> bool:
    if not _RETRY_ACTIVE_RE.search(line):
        return False
    return bool(
        _RETRY_CTX_RE.search(line)
        or (prev_line and _RETRY_CTX_RE.search(prev_line))
        or _RETRY_LEAD_RE.match(line)
    )


def _is_spinner_line(line: str) -> bool:
    return bool(
        _BRAILLE_SPINNER_RE.match(line)
        or _CLAUDE_SPINNER_RE.match(line)
        or _CODEX_SPINNER_RE.match(line)
    )


def _normalize_substantive_line(line: str) -> str:
    s = _LEAD_SPINNER_RE.sub(r"\1", line)
    s = _QUOTA_COUNTDOWN_RE.sub("⟳<T>", s)
    s = _CLOCK_BRACKET_RE.sub("[<T>]", s)
    s = _THOUGHT_FOR_RE.sub("thought for <T>", s)
    s = _DURATION_PAREN_RE.sub("(<T>)", s)
    s = _DURATION_PAIR_RE.sub("<T>", s)
    return s.rstrip()


def _prompt_box(lines: Sequence[str]) -> Optional[tuple[int, list[str], str]]:
    """Locate the bottom horizontal-rule-framed input box (Claude Code `❯` or agy `>`)."""
    rule_idxs = [i for i, line in enumerate(lines) if PROMPT_RULE_RE.match(line)]
    if len(rule_idxs) < 2 or len(lines) - 1 - rule_idxs[-1] > 3:
        return None
    footer = "\n".join(lines[rule_idxs[-1] + 1:])
    top_i, bot_i = rule_idxs[-2], rule_idxs[-1]
    box_lines = list(lines[top_i + 1:bot_i])
    # agy 1.5.x renders a background-task strip in its own rule-framed row below the input box.
    if box_lines and all(PROMPT_BG_TASK_RE.match(l) for l in box_lines):
        if len(rule_idxs) >= 3:
            top_i, bot_i = rule_idxs[-3], rule_idxs[-2]
            box_lines = list(lines[top_i + 1:bot_i])
        else:
            return None
    if not box_lines:
        return None
    return top_i, box_lines, footer


def _spinner_above(lines: Sequence[str], top_i: int) -> bool:
    k = top_i - 1
    skipped = 0
    while k >= 0 and skipped < 20 and (
        PROMPT_SPINNER_SUB_RE.match(lines[k])
        or PROMPT_SPINNER_CHECKLIST_RE.match(lines[k])
        or _CTRL_B_BG_RE.match(lines[k])
    ):
        k -= 1
        skipped += 1
    return k >= 0 and bool(PROMPT_SPINNER_RE.match(lines[k]))


def _busy_above(lines: Sequence[str], top_i: int) -> bool:
    if _spinner_above(lines, top_i):
        return True
    k = top_i - 1
    skipped = 0
    while k >= 0 and skipped < 4 and (
        PEEK_NOISE_RE.match(lines[k].strip())
        or _SPINNER_TIP_RE.match(lines[k])
        or _CHROME_LINE_RE.match(lines[k])
        or PROMPT_BANNER_LINE_RE.match(lines[k])
    ):
        k -= 1
        skipped += 1
    if k < 0:
        return False
    line = lines[k]
    prev = lines[k - 1] if k > 0 else ""
    return bool(
        _is_spinner_line(line)
        or _is_retry_line(line, prev)
        or _CTRL_B_BG_RE.match(line)
        or _TOOL_SUB_RUNNING_RE.match(line)
        or _TOOL_SPINNER_RUNNING_RE.match(line)
    )


def _interrupted_above(above_lines: Sequence[str]) -> bool:
    k = len(above_lines) - 1
    while k >= 0 and (
        PEEK_NOISE_RE.match(above_lines[k].strip())
        or _SPINNER_TIP_RE.match(above_lines[k])
        or _CHROME_LINE_RE.match(above_lines[k])
        or PROMPT_BANNER_LINE_RE.match(above_lines[k])
    ):
        k -= 1
    return k >= 0 and bool(INTERRUPTED_RE.search(above_lines[k]))


def _detect_screen_tool(
    above: Sequence[str],
    status_tail: Sequence[str],
    footer_lines: Sequence[str],
    has_llm_spinner: bool,
) -> str:
    """Return a short match string when the pane explicitly shows an active tool / command running."""
    for line in footer_lines:
        m = _AGY_BG_STRIP_RE.match(line)
        if m:
            cmd = m.group(1).strip()
            if cmd and not _WATCH_CMD_RE.search(cmd):
                return cmd[:80]
            continue
        m = _FOOTER_BG_TOOL_RE.search(line)
        if m:
            return m.group(0)

    def _enrich_with_header(matched_line: str, region: Sequence[str], idx: int) -> str:
        # When the matched line is a generic sub-line (`⎿ Running…`, `ctrl+b to background`,
        # `⡿ Running command...`), prefer the immediate tool header (`● Bash(...)`) directly above it.
        if (
            _TOOL_SUB_RUNNING_RE.match(matched_line)
            or _CTRL_B_BG_RE.match(matched_line)
            or re.match(r"^\s*[⠀-⣿·✢✳✶✻✽∗✦✧✺✹✸✷*⬢⬡◐◑◒◓•●⏺]+\s+Running\s+command", matched_line, re.I)
        ):
            for back in range(idx - 1, max(-1, idx - 4), -1):
                hm = _TOOL_HEADER_RE.match(region[back])
                if hm:
                    return hm.group(1).strip()[:80]
                if re.match(r"^\s*[●⏺•]\s+(?:Bash|Read|Write|Edit|Grep|Glob|WebFetch|Shell)\(", region[back]):
                    # Strip leading bullet and trailing `(ctrl+o to expand)` hints
                    cleaned = re.sub(r"^\s*[●⏺•]\s+", "", region[back])
                    cleaned = re.sub(r"\s*\(ctrl\+o to expand\)\s*$", "", cleaned, flags=re.I)
                    return cleaned.strip()[:80]
        return matched_line.strip()[:80]

    for i, line in enumerate(status_tail):
        if _SPINNER_TIP_RE.match(line):
            continue
        if _CTRL_B_BG_RE.match(line) or _TOOL_SUB_RUNNING_RE.match(line) or _TOOL_SPINNER_RUNNING_RE.match(line):
            # Look across `above` to enrich with the preceding tool header if present.
            base_offset = len(above) - len(status_tail)
            return _enrich_with_header(line, above, base_offset + i)

    if has_llm_spinner:
        return ""

    start = max(0, len(above) - 6)
    for i in range(start, len(above)):
        line = above[i]
        if _SPINNER_TIP_RE.match(line):
            continue
        if _CTRL_B_BG_RE.match(line) or _TOOL_SUB_RUNNING_RE.match(line) or _TOOL_SPINNER_RUNNING_RE.match(line):
            return _enrich_with_header(line, above, i)
    return ""


def _strip_prompt_ghost_from_ansi_line(ansi_line: str, glyph: str) -> str:
    """Extract only non-dim / non-gray user-typed text after `glyph` on a single ANSI line."""
    runs = _prompt_ghost_runs(ansi_line)
    plain = "".join(t for t, _ in runs)
    pos = plain.find(glyph)
    if pos < 0:
        return "".join(t for t, g in runs if not g)
    skip = pos + len(glyph)
    out: list[str] = []
    consumed = 0
    for text, is_ghost in runs:
        if consumed + len(text) <= skip:
            consumed += len(text)
            continue
        if consumed < skip:
            text = text[skip - consumed:]
            consumed = skip
        else:
            consumed += len(text)
        if not is_ghost:
            out.append(text)
    return "".join(out)


def _extract_user_draft(
    raw_ansi_lines: Sequence[str],
    plain_lines: Sequence[str],
    engine: str,
    box: Optional[tuple[int, list[str], str]],
) -> tuple[bool, str]:
    """Accurately detect unsent user draft text in the bottom input box across all 4 engines.

    Dimmed / gray suggestion placeholders are stripped via ANSI SGR attributes so
    they are never misclassified as user drafts.
    """
    eng = (engine or "claude").lower()

    if box is not None:
        top_i, box_lines, _ = box
        # Map plain box lines back to corresponding ANSI lines.
        ansi_box = raw_ansi_lines[top_i + 1:top_i + 1 + len(box_lines)]
        first_plain = box_lines[0]
        if first_plain.startswith("❯"):
            first_typed = _strip_prompt_ghost_from_ansi_line(ansi_box[0], "❯").strip()
            rest_typed = [
                "".join(t for t, g in _prompt_ghost_runs(l) if not g).strip()
                for l in ansi_box[1:]
            ]
            parts = [p for p in (first_typed, *rest_typed) if p]
            draft = "\n".join(parts).strip()
            return bool(draft), draft
        if first_plain.startswith(">"):
            first_typed = _strip_prompt_ghost_from_ansi_line(ansi_box[0], ">").strip()
            rest_typed = [
                "".join(t for t, g in _prompt_ghost_runs(l) if not g).strip()
                for l in ansi_box[1:]
            ]
            parts = [p for p in (first_typed, *rest_typed) if p]
            joined = " ".join(parts).strip()
            if not joined or AGY_PLACEHOLDER_RE.match(joined):
                return False, ""
            draft = "\n".join(parts).strip()
            return True, draft
        return False, ""

    if not plain_lines:
        return False, ""

    # Unboxed prompt lines (Codex `›`, Cursor `→`, or unframed Claude `❯` / agy `>`).
    tail_start = max(0, len(plain_lines) - 4)
    for idx in range(len(plain_lines) - 1, tail_start - 1, -1):
        pl = plain_lines[idx]
        al = raw_ansi_lines[idx]
        stripped = pl.lstrip()

        if stripped.startswith("›") and eng in ("codex", "claude", "agy", "cursor"):
            typed = _strip_prompt_ghost_from_ansi_line(al, "›").strip()
            if not typed or CODEX_PLACEHOLDER_RE.match(typed):
                return False, ""
            return True, typed

        if stripped.startswith("→"):
            typed = _strip_prompt_ghost_from_ansi_line(al, "→")
            typed = CURSOR_INLINE_HINT_RE.sub("", typed).strip()
            if not typed or CURSOR_PLACEHOLDER_RE.match(typed):
                return False, ""
            return True, typed

        if idx == len(plain_lines) - 1 and stripped.startswith("❯"):
            typed = _strip_prompt_ghost_from_ansi_line(al, "❯").strip()
            return bool(typed), typed

        if idx == len(plain_lines) - 1 and stripped.startswith(">") and _interrupted_above(plain_lines[:-1]):
            typed = _strip_prompt_ghost_from_ansi_line(al, ">").strip()
            if not typed or AGY_PLACEHOLDER_RE.match(typed):
                return False, ""
            return True, typed

    return False, ""


_AGY_DIALOG_STATUSLINE_SEG2_RE = (
    r"(?:(?:5h|7d|(?:gemini|3p)-[a-z0-9_.-]+)\s+(?:[▰▱]+\s+)?\d+(?:\.\d+)?%(?:\s+⟳\d+[dhm](?:\d+[hm])*)?"
    r"|↑\d+(?:\.\d+)?[kM]?\s+↓\d+(?:\.\d+)?[kM]?\s+⛁\d+(?:\.\d+)?[kM]?"
    r"|\$\d+\.\d{2})"
)
_AGY_DIALOG_STATUSLINE_LINE2_RE = re.compile(
    rf"^\s*{_AGY_DIALOG_STATUSLINE_SEG2_RE}(?:\s*│\s*{_AGY_DIALOG_STATUSLINE_SEG2_RE})*\s*$",
    re.I,
)
_AGY_DIALOG_STATUSLINE_METRIC1_RE = re.compile(
    r"^(?:ctx\s+\d+(?:\.\d+)?%|⛁\s+\d+(?:\.\d+)?%|⚠\d+(?:\.\d+)?[kM]?\s+/compact(?:·--new)?)$",
    re.I,
)
_AGY_DIALOG_STATUSLINE_HEAD_RE = re.compile(
    r"^(?:"
    r"(?:(?:auto|plan|normal|ask|edit|yolo)\s*·\s*)?"
    r"(?:(?:Gemini|Claude|Orchestrator|GPT|Gemma)\b[^│\n]{0,60}"
    r"|(?:gemini|claude|gpt|gemma|orchestrator)-[a-z0-9._-]+)"
    r"(?:\s*·\s*\d+\s+(?:sub|tasks?))*"
    r"|(?:auto|plan|normal|ask|edit|yolo)(?:\s*·\s*[^│\n]{1,60})+"
    r")$",
    re.I,
)
_CURSOR_DIALOG_STATUSLINE_RE = re.compile(r"·\s*(?:MAX|\d+(?:\.\d+)?%)\s*$", re.I)


def _is_dialog_statusline_line1(line: str, *, has_line2: bool = False, prev_line: str = "") -> bool:
    s = line.strip()
    if not s or len(s) > 120:
        return False
    if (
        s.startswith((">", "❯", "›", "→"))
        or re.search(r"\? for shortcuts|shift\+tab to cycle", s, re.I)
        or re.match(r"^\s+\S.* · [~/]\S*\s*$", line)
        or _CURSOR_DIALOG_STATUSLINE_RE.search(s)
        or PROMPT_BUSY_FOOTER_RE.search(s)
        or _is_spinner_line(line)
        or PROMPT_RULE_RE.match(line)
        or _NUMBERED_OPT_RE.match(line)
        or _ARROW_OPT_RE.match(line)
        or DIALOG_FOOTER_RE.search(line)
        or TRUST_DIALOG_RE.search(line)
        or s.endswith("?")
    ):
        return False
    parts = [p.strip() for p in s.split("│")]
    if any(not p for p in parts):
        return False
    if len(parts) > 1:
        if all(_AGY_DIALOG_STATUSLINE_METRIC1_RE.match(p) for p in parts):
            return True
        return len(parts[0]) <= 80 and all(_AGY_DIALOG_STATUSLINE_METRIC1_RE.match(p) for p in parts[1:])
    if _AGY_DIALOG_STATUSLINE_METRIC1_RE.match(s) or _AGY_DIALOG_STATUSLINE_HEAD_RE.match(s):
        return True
    if has_line2 and prev_line and len(s) <= 80 and not s.endswith("."):
        if (
            DIALOG_FOOTER_RE.search(prev_line)
            or _NUMBERED_OPT_RE.match(prev_line)
            or _ARROW_OPT_RE.match(prev_line)
            or prev_line.startswith("  ")
            or PROMPT_RULE_RE.match(prev_line)
        ):
            return True
    return False


def _bg_task_strip_len(lines: Sequence[str]) -> int:
    """Return the trailing line count (rule + 1..6 bg-task lines + rule) when `lines` ends
    with an agy rule-framed background-task strip, else 0."""
    if len(lines) < 3 or not PROMPT_RULE_RE.match(lines[-1]):
        return 0
    k = len(lines) - 2
    bg_count = 0
    while k >= 0 and bg_count < 6 and PROMPT_BG_TASK_RE.match(lines[k]):
        bg_count += 1
        k -= 1
    if bg_count > 0 and k >= 0 and PROMPT_RULE_RE.match(lines[k]):
        return len(lines) - k
    return 0


def _strip_dialog_statusline(lines: Sequence[str]) -> list[str]:
    """Peel trailing `curia-agy-statusline`, agy turn-in-progress footer (`esc to cancel ...`),
    and optional rule-framed background task strip sitting below a modal dialog."""
    out = list(lines)
    if not out:
        return out
    has_line2 = False
    if _AGY_DIALOG_STATUSLINE_LINE2_RE.match(out[-1].strip()):
        out.pop()
        has_line2 = True
    if out:
        prev = out[-2] if len(out) >= 2 else ""
        if _is_dialog_statusline_line1(out[-1], has_line2=has_line2, prev_line=prev):
            out.pop()
    # agy 1.6.x renders `esc to cancel   Gemini Neon · high · ⚑ 1 needs you · alt+[ agents`
    # directly beneath modal dialogs (including `ask_question`) while the tool call is blocked.
    # Peel it ONLY when a strong dialog footer sits immediately above it (optionally separated
    # by a rule-framed background-task strip) so normal thinking screens are never misclassified.
    if (
        len(out) >= 2
        and PROMPT_BUSY_FOOTER_RE.search(out[-1])
        and not DIALOG_STRONG_FOOTER_RE.search(out[-1])
    ):
        above_busy = out[:-1]
        bg_len = _bg_task_strip_len(above_busy)
        anchor_region = above_busy[:-bg_len] if bg_len else above_busy
        if any(
            DIALOG_STRONG_FOOTER_RE.search(l) or _ASK_QUESTION_FOOTER_RE.search(l)
            for l in anchor_region[-2:]
        ):
            out.pop()
    # agy 1.5.x can also render a rule-framed background-task strip (`● [HH:MM:SS] ... running`)
    # beneath a dialog box; peel it only when a strong dialog footer sits directly above.
    bg_len = _bg_task_strip_len(out)
    if bg_len and len(out) > bg_len:
        anchor_region = out[:-bg_len]
        if any(
            DIALOG_STRONG_FOOTER_RE.search(l) or _ASK_QUESTION_FOOTER_RE.search(l)
            for l in anchor_region[-2:]
        ):
            out = out[:-bg_len]
    return out


def _join_wrapped_lines(parts: Sequence[str]) -> str:
    """Join terminal-wrapped text segments cleanly for CJK, English, and mixed strings."""
    out = ""
    for raw in parts:
        seg = raw.strip()
        if not seg:
            continue
        if not out:
            out = seg
            continue
        if _CJK_CHAR_RE.match(out[-1]) and _CJK_CHAR_RE.match(seg[0]):
            out += seg
        else:
            out += " " + seg
    return out


def _cursor_relative_keys(target_idx: int, selected_idx: int) -> str:
    """Compute tmux key sequence using cursor-relative `Up`/`Down` + `Enter`."""
    delta = target_idx - selected_idx
    if delta == 0:
        return "Enter"
    if delta < 0:
        return " ".join(["Up"] * (-delta) + ["Enter"])
    return " ".join(["Down"] * delta + ["Enter"])


def _parse_ask_question_dialog(work_lines: Sequence[str]) -> Optional[dict[str, Any]]:
    """Parse an active `agy` `ask_question` or Claude Code `AskUserQuestion` selection dialog.

    Supports:
    - `Question` section header + rule + `Question X/Y: <question>` (including wrapped titles)
    - Multi-line wrapped numbered options (e.g. `> 1. (Recommended) ...\ncontinuation...`)
    - Single-select (`> 1. ...`, `✓` prior choice) & multi-select checkboxes (`[ ]` / `[x]`)
    - `Write-in...` / `Type something.` custom input option and active `Your answer:` input mode
    - Cursor-relative `Up`/`Down` + `Enter` key sequences
    """
    if not work_lines:
        return None

    tail2 = work_lines[-2:]
    footer_idx_in_work: Optional[int] = None
    for off in range(len(tail2) - 1, -1, -1):
        cand_idx = len(work_lines) - len(tail2) + off
        if _ASK_QUESTION_FOOTER_RE.search(work_lines[cand_idx]):
            footer_idx_in_work = cand_idx
            break
    if footer_idx_in_work is None:
        return None

    # Gather up to 40 lines ending at the dialog footer so long multi-line wrapped options fit.
    start_bound = max(0, footer_idx_in_work - 39)
    region = list(work_lines[start_bound:footer_idx_in_work])
    footer_text = work_lines[footer_idx_in_work].strip()

    # Check for active Write-in input prompt (`Your answer: ...`) between options and footer.
    write_in_active = False
    write_in_draft = ""
    body_end = len(region)
    for idx in range(len(region) - 1, max(-1, len(region) - 6), -1):
        wm = _ASK_QUESTION_WRITE_IN_PROMPT_RE.match(region[idx])
        if wm:
            write_in_active = True
            draft_parts = [wm.group(1).strip()]
            for cont in region[idx + 1:]:
                cs = cont.strip()
                if cs and not PEEK_NOISE_RE.match(cs) and not _BOX_BORDER_RE.match(cs):
                    draft_parts.append(cs)
            write_in_draft = _join_wrapped_lines(draft_parts)
            body_end = idx
            break
    body = region[:body_end]
    while body and PEEK_NOISE_RE.match(body[-1].strip()):
        body.pop()

    # Locate the active `Question X/Y: ...` header (preferred anchor for agy `ask_question`).
    q_header_idx: Optional[int] = None
    q_num: Optional[int] = None
    q_total: Optional[int] = None
    q_first_line = ""
    for idx in range(len(body) - 1, -1, -1):
        qm = _ASK_QUESTION_HEADER_RE.match(body[idx])
        if qm:
            q_header_idx = idx
            q_num = int(qm.group(1))
            q_total = int(qm.group(2))
            q_first_line = qm.group(3).strip()
            break

    # Slice the active question block starting from `Question X/Y:` (or from the last rule/header).
    if q_header_idx is not None:
        block = body[q_header_idx:]
    else:
        # Claude Code `AskUserQuestion` fallback: anchor after the most recent rule/blank separator
        # within the last ~20 lines.
        cut = max(0, len(body) - 20)
        for idx in range(len(body) - 1, cut - 1, -1):
            if PROMPT_RULE_RE.match(body[idx]) or _BOX_BORDER_RE.match(body[idx]):
                cut = idx + 1
                break
        block = body[cut:]

    # Parse numbered options and attach any wrapped continuation lines to the preceding option.
    raw_opts: list[dict[str, Any]] = []
    first_opt_idx: Optional[int] = None
    for idx, line in enumerate(block):
        if q_header_idx is not None and idx == 0:
            continue
        m = _NUMBERED_OPT_RE.match(line)
        if m:
            if first_opt_idx is None:
                first_opt_idx = idx
            raw_opts.append({
                "selected": bool(m.group(1)),
                "num": int(m.group(2)),
                "lines": [m.group(3).strip()],
                "indented_lines": [],
            })
        elif first_opt_idx is not None and raw_opts:
            stripped = line.strip()
            if (
                not stripped
                or PEEK_NOISE_RE.match(stripped)
                or _BOX_BORDER_RE.match(stripped)
                or _ASK_QUESTION_SECTION_RE.match(line)
            ):
                continue
            # Claude Code option descriptions are deeply indented under the option; agy wrapped
            # continuations start flush-left or lightly indented.
            leading_spaces = len(line) - len(line.lstrip(" "))
            if q_header_idx is None and leading_spaces >= 4:
                raw_opts[-1]["indented_lines"].append(stripped)
            else:
                raw_opts[-1]["lines"].append(stripped)

    if not raw_opts:
        return None

    # Require strong ask_question evidence when `Question X/Y:` was absent (e.g. Claude AskUserQuestion)
    # so generic numbered lists never misclassify.
    has_write_in_opt = any(
        _ASK_QUESTION_WRITE_IN_OPT_RE.match(_join_wrapped_lines(o["lines"]))
        for o in raw_opts
    )
    has_checkbox_opt = any(
        _ASK_QUESTION_CHECKBOX_RE.match(_join_wrapped_lines(o["lines"]))
        for o in raw_opts
    )
    # Never hijack explicit trust / permission prompts on generic Claude menus (where `Question X/Y:`
    # is absent), while allowing `agy` `Question X/Y:` / checkbox / Write-in dialogs whose question
    # text happens to contain phrases like "Do you want to..." or "Approve".
    if q_header_idx is None and not write_in_active and not has_checkbox_opt and not has_write_in_opt:
        joined_block = "\n".join(block[-16:])
        if TRUST_DIALOG_RE.search(joined_block) or PERMISSION_DIALOG_RE.search(joined_block):
            return None
    if q_header_idx is None and not (
        has_write_in_opt
        or has_checkbox_opt
        or write_in_active
        or re.search(r"\bspace\s+(?:to\s+)?Toggle\b|\besc\s+Skip\b|\bEnter to select\b", footer_text, re.I)
    ):
        return None

    # Build question title (including any wrapped lines between `Question X/Y:` and option 1).
    if q_header_idx is not None:
        title_parts = [q_first_line]
        for line in block[1:first_opt_idx]:
            s = line.strip()
            if s and not PEEK_NOISE_RE.match(s) and not _BOX_BORDER_RE.match(s):
                title_parts.append(s)
        title = _join_wrapped_lines(title_parts)
    else:
        hdr_lines = [
            l.strip() for l in block[:first_opt_idx]
            if l.strip()
            and not PEEK_NOISE_RE.match(l.strip())
            and not _BOX_BORDER_RE.match(l)
            and not _ASK_QUESTION_SECTION_RE.match(l)
        ]
        # Drop leading `? ` echo if present and pick question lines
        q_lines = [l for l in hdr_lines if not l.startswith("? ")] or hdr_lines
        title = _join_wrapped_lines(q_lines[-3:]) if q_lines else "Question"

    # Determine active cursor index (default 0 if terminal omitted cursor glyph).
    selected_index = next((i for i, o in enumerate(raw_opts) if o["selected"]), 0)
    is_multi_select = has_checkbox_opt or bool(re.search(r"\bspace\s+(?:to\s+)?Toggle\b", footer_text, re.I))

    options: list[dict[str, Any]] = []
    write_in_index: Optional[int] = None
    for idx, o in enumerate(raw_opts):
        label = _join_wrapped_lines(o["lines"])
        description = _join_wrapped_lines(o["indented_lines"]) if o["indented_lines"] else ""
        checked = False
        cb_m = _ASK_QUESTION_CHECKBOX_RE.match(label)
        if cb_m:
            is_multi_select = True
            checked = cb_m.group(1).strip() != ""
            label = cb_m.group(2).strip()
        else:
            sc_m = _ASK_QUESTION_SINGLE_CHECK_RE.match(label)
            if sc_m:
                checked = True
                label = sc_m.group(1).strip()

        is_write_in = bool(_ASK_QUESTION_WRITE_IN_OPT_RE.match(label))
        if is_write_in and write_in_index is None:
            write_in_index = idx
        recommended = (not is_write_in) and bool(_ASK_QUESTION_RECOMMENDED_RE.search(label))
        opt_entry: dict[str, Any] = {
            "label": label,
            "keys": _cursor_relative_keys(idx, selected_index),
            "index": idx,
            "selected": idx == selected_index,
            "checked": checked,
            "recommended": recommended,
            "is_write_in": is_write_in,
        }
        if description:
            opt_entry["description"] = description
        options.append(opt_entry)

    can_skip = bool(re.search(r"\besc\s+(?:Skip|Cancel)\b", footer_text, re.I)) or write_in_active
    can_back = bool(re.search(r"←\s*Back|\besc\s+Back\b", footer_text, re.I))
    can_next = bool(re.search(r"→\s*Next\b", footer_text, re.I))
    can_review = bool(re.search(r"\bctrl\+r\s+Review\b", footer_text, re.I))

    result: dict[str, Any] = {
        "kind": "question",
        "title": title,
        "command_or_detail": "",
        "options": options,
        "selected_index": selected_index,
        "is_multi_select": is_multi_select,
        "has_write_in": write_in_index is not None or write_in_active,
        "write_in_index": write_in_index,
        "write_in_active": write_in_active,
        "write_in_draft": write_in_draft,
        "can_skip": can_skip,
        "can_back": can_back,
        "can_next": can_next,
        "can_review": can_review,
    }
    if q_num is not None:
        result["question_index"] = q_num
    if q_total is not None:
        result["question_total"] = q_total
    return result


def _detect_prompt_dialog(
    plain_lines: Sequence[str],
    box: Optional[tuple[int, list[str], str]],
) -> Optional[dict[str, Any]]:
    """Detect and parse a bottom modal permission / trust / choice / ask_question dialog, or return None."""
    if not plain_lines:
        return None

    work_lines = list(plain_lines)
    if box is None:
        stripped = _strip_dialog_statusline(work_lines)
        if not stripped:
            return None
        # A lone bottom horizontal rule above statusLine means a multi-line `>` draft whose top
        # rule scrolled off-screen — never a modal dialog.
        if PROMPT_RULE_RE.match(stripped[-1]):
            return None
        work_lines = stripped

    tail4 = work_lines[-4:]
    tail12 = work_lines[-12:]
    has_footer = any(DIALOG_FOOTER_RE.search(l) for l in tail4)
    has_trust = any(TRUST_DIALOG_RE.search(l) for l in tail12)

    if not has_footer and not has_trust:
        return None

    # Anti-false-positive guards matching bin/curia `screen_dialog` & `agy_trust_dialog`:
    # quoted dialog text in scrollback above an idle or busy prompt box must NOT trigger.
    if box is not None:
        top_i, box_lines, footer = box
        is_input_box = bool(
            box_lines
            and box_lines[0].lstrip().startswith((">", "❯"))
            and not _NUMBERED_OPT_RE.match(box_lines[0])
        )
        if is_input_box:
            if not DIALOG_FOOTER_RE.search(footer):
                return None
            if (
                not DIALOG_STRONG_FOOTER_RE.search(footer)
                and box_lines[0].startswith(">")
                and _busy_above(plain_lines, top_i)
            ):
                return None
        else:
            footer_non_empty = [l for l in footer.splitlines() if l.strip()]
            clean_box_tail = _strip_dialog_statusline(list(box_lines) + footer_non_empty)[len(box_lines):]
            candidate_lines = _strip_dialog_statusline(list(box_lines) + clean_box_tail)
            has_ask_q = bool(candidate_lines and _ASK_QUESTION_FOOTER_RE.search(candidate_lines[-1]))
            if not has_ask_q and _busy_above(plain_lines, top_i):
                return None
            if clean_box_tail and not any(DIALOG_FOOTER_RE.search(l) for l in clean_box_tail):
                return None
            if not any(DIALOG_FOOTER_RE.search(l) or TRUST_DIALOG_RE.search(l) for l in (*box_lines, *clean_box_tail)):
                return None
            work_lines = candidate_lines
    elif work_lines[-1].startswith(">") and _interrupted_above(work_lines[:-1]):
        return None
    elif (
        (_busy_above(work_lines, len(work_lines)) or any(_is_spinner_line(l) for l in tail4))
        and not any(DIALOG_STRONG_FOOTER_RE.search(l) and not PROMPT_BUSY_FOOTER_RE.search(l) for l in work_lines[-2:])
    ):
        return None
    elif any(PROMPT_BUSY_FOOTER_RE.search(l) and not DIALOG_STRONG_FOOTER_RE.search(l) for l in work_lines[-2:]):
        return None
    elif has_trust and not has_footer:
        # Trust text without a dialog footer: reject if sitting above a Codex/Cursor idle prompt
        if any(l.lstrip().startswith(("›", "→")) for l in tail4):
            return None

    # Dedicated high-fidelity parser for `agy` `ask_question` & Claude `AskUserQuestion` dialogs.
    ask_dialog = _parse_ask_question_dialog(work_lines)
    if ask_dialog is not None:
        return ask_dialog

    # Isolate dialog block lines (walk upward from bottom over up to 16 lines until a rule/blank gap).
    window = list(work_lines[-16:])
    # Trim trailing footer line(s) for option/title extraction while keeping full window for kind detection.
    footer_lines: list[str] = []
    body = list(window)
    while body and (
        DIALOG_FOOTER_RE.search(body[-1])
        and not _NUMBERED_OPT_RE.match(body[-1])
        and not _ARROW_OPT_RE.match(body[-1])
        and not body[-1].strip().endswith("?")
        and not TRUST_DIALOG_RE.search(body[-1])
    ):
        footer_lines.insert(0, body.pop())
    while body and PEEK_NOISE_RE.match(body[-1].strip()):
        body.pop()

    # Extract options: numbered options take precedence, else arrow-cursor choice list.
    options: list[dict[str, str]] = []
    option_indices: list[int] = []

    numbered: list[tuple[int, bool, str, str]] = []
    for idx, line in enumerate(body):
        m = _NUMBERED_OPT_RE.match(line)
        if m:
            numbered.append((idx, bool(m.group(1)), m.group(2), m.group(3).strip()))

    if numbered:
        for idx, _selected, num_str, label in numbered:
            option_indices.append(idx)
            options.append({"label": label, "keys": num_str})
    else:
        # Check for arrow-selected choice options (e.g. Claude Code usage-credits dialog).
        arrow_idxs = [i for i, l in enumerate(body) if _ARROW_OPT_RE.match(l)]
        if arrow_idxs:
            selected_idx = arrow_idxs[-1]
            # Collect contiguous sibling option lines directly above/below selected_idx with similar indent.
            sel_line = body[selected_idx]
            sel_m = _ARROW_OPT_RE.match(sel_line)
            assert sel_m is not None
            block_idxs = [selected_idx]
            # Look directly above for unselected sibling options (indented, non-question, short).
            k = selected_idx - 1
            while k >= 0 and body[k].startswith("  ") and not body[k].strip().endswith("?") and not PEEK_NOISE_RE.match(body[k].strip()):
                if len(body[k].strip()) <= 80 and not body[k].strip().endswith("."):
                    block_idxs.insert(0, k)
                    k -= 1
                else:
                    break
            k = selected_idx + 1
            while k < len(body) and body[k].startswith("  ") and not PEEK_NOISE_RE.match(body[k].strip()):
                if len(body[k].strip()) <= 80 and not body[k].strip().endswith("."):
                    block_idxs.append(k)
                    k += 1
                else:
                    break
            sel_pos = block_idxs.index(selected_idx)
            for pos, bi in enumerate(block_idxs):
                option_indices.append(bi)
                am = _ARROW_OPT_RE.match(body[bi])
                label = am.group(2).strip() if am else body[bi].strip()
                delta = pos - sel_pos
                if delta == 0:
                    keys = "Enter"
                elif delta < 0:
                    keys = " ".join(["Up"] * (-delta) + ["Enter"])
                else:
                    keys = " ".join(["Down"] * delta + ["Enter"])
                options.append({"label": label, "keys": keys})

    joined_window = "\n".join(window)
    if PERMISSION_DIALOG_RE.search(joined_window) and not _HOOKS_REVIEW_RE.search(joined_window):
        kind = "permission"
    elif TRUST_DIALOG_RE.search(joined_window):
        kind = "trust"
    else:
        kind = "choice"

    if not options:
        if any(re.search(r"Esc to (?:cancel|exit|go back)", fl, re.I) for fl in (*footer_lines, *tail4)):
            options = [
                {"label": "Confirm (Enter)", "keys": "Enter"},
                {"label": "Cancel (Esc)", "keys": "Escape"},
            ]
        else:
            options = [{"label": "Confirm (Enter)", "keys": "Enter"}]

    # Separate header/detail lines above the options.
    first_opt_idx = min(option_indices) if option_indices else len(body)
    header_lines = [
        l.strip() for l in body[:first_opt_idx]
        if l.strip() and not PEEK_NOISE_RE.match(l.strip()) and not _BOX_BORDER_RE.match(l)
    ]

    # Choose the question or clearest title line, and put tool/command context in command_or_detail.
    title = ""
    detail_lines: list[str] = []
    q_idx = next(
        (i for i in range(len(header_lines) - 1, -1, -1)
         if header_lines[i].endswith("?") or TRUST_DIALOG_RE.search(header_lines[i])
         or PERMISSION_DIALOG_RE.search(header_lines[i])),
        None,
    )
    if q_idx is not None:
        title = header_lines[q_idx]
        detail_lines = [l for i, l in enumerate(header_lines) if i != q_idx]
    elif header_lines:
        title = header_lines[0]
        detail_lines = header_lines[1:]
    else:
        title = footer_lines[0].strip() if footer_lines else kind

    command_or_detail = "\n".join(detail_lines[-6:]).strip()
    dlg: dict[str, Any] = {
        "kind": kind,
        "title": title,
        "command_or_detail": command_or_detail,
        "options": options,
    }
    if kind == "trust" and is_workspace_trust_dialog(dlg):
        dlg["workspace_trust"] = True
        trust_path = extract_workspace_trust_path(header_lines)
        if trust_path:
            dlg["trust_path"] = trust_path
    return dlg


def _strip_box_side_borders(line: str) -> str:
    s = line.strip()
    while s and s[0] in "│┃|":
        s = s[1:].strip()
    while s and s[-1] in "│┃|":
        s = s[:-1].strip()
    return s


def _clean_candidate_path(raw: str) -> str:
    cand = _strip_box_side_borders(raw).strip().strip("\"'`")
    if not cand:
        return ""
    # Trim trailing sentence punctuation (but preserve ellipsis `...` / `…`)
    if not cand.endswith(("...", "…")):
        cand = cand.rstrip("?,")
    if not (cand == "~" or cand.startswith(("~/", "/")) or _WIN_PATH_RE.match(cand)):
        return ""
    if _SHELL_META_RE.search(cand):
        return ""
    # Reject prose sentences that happen to start with a path-like prefix
    if not cand.endswith(("...", "…")) and re.search(r"\s+[A-Za-z]+\.$", cand):
        return ""
    return cand


def extract_workspace_trust_path(lines: Sequence[str] | str) -> str:
    """Extract the target workspace path from a workspace-trust modal dialog, or return ''."""
    raw_lines = lines.splitlines() if isinstance(lines, str) else list(lines)
    cleaned = [_strip_box_side_borders(str(l)) for l in raw_lines]
    non_empty = [l for l in cleaned if l]
    if not non_empty:
        return ""

    # 1. Explicit `Accessing workspace:` line (same line or immediately following non-empty line)
    for idx, line in enumerate(non_empty):
        m = _ACCESSING_WORKSPACE_LINE_RE.match(line)
        if not m:
            continue
        same_line = _clean_candidate_path(m.group(1))
        if same_line:
            return same_line
        if idx + 1 < len(non_empty):
            next_line = _clean_candidate_path(non_empty[idx + 1])
            if next_line:
                return next_line

    # 2. Inline `Trust this folder: /path` or `Trust workspace /path`
    for line in non_empty:
        m = _INLINE_TRUST_PATH_RE.search(line)
        if m:
            cand = _clean_candidate_path(m.group(1))
            if cand:
                return cand

    # 3. Standalone filesystem path line inside a trust dialog
    for line in non_empty:
        if _ACCESSING_WORKSPACE_LINE_RE.match(line):
            continue
        cand = _clean_candidate_path(line)
        if cand:
            return cand

    return ""


def is_workspace_trust_dialog(dialog: Optional[Mapping[str, Any]]) -> bool:
    """True when `dialog` is a workspace/folder trust prompt (excluding `Hooks need review`,
    permission approvals, and `question` dialogs)."""
    if not isinstance(dialog, Mapping):
        return False
    kind = str(dialog.get("kind") or "").strip().lower()
    if kind not in ("trust", ""):
        return False
    title = str(dialog.get("title") or "")
    detail = str(dialog.get("command_or_detail") or "")
    opt_labels = " ".join(
        str(o.get("label") or "")
        for o in (dialog.get("options") or [])
        if isinstance(o, Mapping)
    )
    combined = f"{title}\n{detail}"
    if _HOOKS_REVIEW_RE.search(combined) or _HOOKS_REVIEW_RE.search(opt_labels):
        return False
    if PERMISSION_DIALOG_RE.search(combined) or PERMISSION_DIALOG_RE.search(opt_labels):
        return False
    if bool(dialog.get("workspace_trust")):
        return True
    if _WORKSPACE_TRUST_RE.search(combined):
        return True
    if kind == "trust" and re.search(r"Do\s+you\s+trust", combined, re.I):
        if _WORKSPACE_TRUST_OPT_RE.search(opt_labels):
            return True
    return False


def _has_parent_traversal(path_str: str) -> bool:
    return ".." in re.split(r"[/\\]", path_str)


def _canonical_local_path(path_str: str) -> str:
    expanded = os.path.expanduser(path_str.strip())
    try:
        return os.path.normpath(os.path.realpath(expanded))
    except OSError:
        return os.path.normpath(expanded)


def _is_bare_root_or_home(path_str: str) -> bool:
    norm = os.path.normpath(path_str).rstrip("/") or "/"
    if norm in ("/", "~", "/root"):
        return True
    if re.fullmatch(r"/(?:home|Users)/[^/]+", norm):
        return True
    try:
        home_norm = os.path.normpath(str(Path.home())).rstrip("/") or "/"
        home_real = os.path.realpath(home_norm).rstrip("/") or "/"
        if norm in (home_norm, home_real):
            return True
    except Exception:
        pass
    return False


def _home_relative_suffix(path_str: str) -> Optional[str]:
    """Return the home-relative suffix after resolving local symlinks so symlink escapes
    inside `~` or `/home/<user>` can never masquerade as in-workspace paths."""
    s = path_str.strip()
    if not s or _has_parent_traversal(s):
        return None
    if s == "~" or s.startswith("~/"):
        real_home = _canonical_local_path("~").rstrip("/")
        real_path = _canonical_local_path(s)
        if real_path == real_home:
            return ""
        if real_path.startswith(real_home + "/"):
            return real_path[len(real_home) + 1:].strip("/")
        return None
    norm = os.path.normpath(s)
    m = _USER_HOME_PREFIX_RE.match(norm)
    if m:
        real_prefix = _canonical_local_path(m.group(0)).rstrip("/")
        real_path = _canonical_local_path(norm)
        if real_path == real_prefix:
            return ""
        if real_path.startswith(real_prefix + "/"):
            return real_path[len(real_prefix) + 1:].strip("/")
        return None
    try:
        real_home = _canonical_local_path(str(Path.home())).rstrip("/")
        real_path = _canonical_local_path(norm)
        if real_path == real_home:
            return ""
        if real_path.startswith(real_home + "/"):
            return real_path[len(real_home) + 1:].strip("/")
    except Exception:
        pass
    return None


def _truncated_matches_target(
    trunc_prefix: str,
    target_clean: str,
    *,
    allow_subdir: bool,
) -> bool:
    if not trunc_prefix or not target_clean:
        return False
    if allow_subdir and not _is_bare_root_or_home(target_clean):
        prefix_with_slash = target_clean.rstrip("/") + "/"
        if trunc_prefix.startswith(prefix_with_slash):
            return True
    if len(target_clean) <= len(trunc_prefix) or not target_clean.startswith(trunc_prefix):
        return False
    parent = os.path.dirname(target_clean)
    if not parent or parent == "/":
        return False
    parent_prefix = parent.rstrip("/") + "/"
    if not trunc_prefix.startswith(parent_prefix):
        return False
    matched_base = trunc_prefix[len(parent_prefix):]
    return len(matched_base) >= 4


def _path_matches_target_dir(
    cand_path: str,
    target_dir: str,
    *,
    allow_subdir: bool,
) -> bool:
    raw_cand = cand_path.strip()
    raw_target = target_dir.strip()
    if not raw_cand or not raw_target:
        return False
    if _has_parent_traversal(raw_cand) or _has_parent_traversal(raw_target):
        return False

    is_truncated = raw_cand.endswith(("...", "…"))
    trunc_prefix = (
        raw_cand[:-3] if raw_cand.endswith("...")
        else (raw_cand[:-1] if raw_cand.endswith("…") else "")
    )

    real_target = _canonical_local_path(raw_target).rstrip("/") or "/"

    if is_truncated:
        if not trunc_prefix or _has_parent_traversal(trunc_prefix):
            return False
        had_trailing_slash = trunc_prefix.endswith("/")
        real_trunc = _canonical_local_path(trunc_prefix)
        if had_trailing_slash and not real_trunc.endswith("/"):
            real_trunc += "/"
        if _truncated_matches_target(real_trunc, real_target, allow_subdir=allow_subdir):
            return True
        if raw_cand.startswith("~/") or raw_target.startswith("~/"):
            cand_rel = _home_relative_suffix(trunc_prefix)
            tgt_rel = _home_relative_suffix(raw_target)
            if cand_rel is not None and tgt_rel:
                cand_rel_check = cand_rel + ("/" if had_trailing_slash and not cand_rel.endswith("/") else "")
                if _truncated_matches_target(
                    f"/~/{cand_rel_check}",
                    f"/~/{tgt_rel}",
                    allow_subdir=allow_subdir,
                ):
                    return True
        return False

    real_cand = _canonical_local_path(raw_cand).rstrip("/") or "/"
    if real_cand == real_target:
        return True

    if allow_subdir and not _is_bare_root_or_home(real_target):
        if real_cand.startswith(real_target + "/"):
            return True

    # Cross-user `~` comparison only when at least one side explicitly used `~`
    if raw_cand == "~" or raw_cand.startswith("~/") or raw_target == "~" or raw_target.startswith("~/"):
        c_rel = _home_relative_suffix(raw_cand)
        t_rel = _home_relative_suffix(raw_target)
        if c_rel is not None and t_rel is not None:
            if c_rel == t_rel:
                return True
            if allow_subdir and t_rel and c_rel.startswith(t_rel + "/"):
                return True

    return False


def is_own_workspace_path(
    trust_path: str,
    *,
    session_name: str = "",
    registered_dir: str = "",
    state_home: Optional[str | Path] = None,
    is_secretary: bool = False,
) -> bool:
    """Return True iff `trust_path` belongs to the session's own registered or standard work dir.

    Never matches unexpected directories (e.g. `/etc`, other workers' work dirs, parent dirs,
    sibling prefix collisions, symlink escapes, or `..` path traversals).
    """
    raw = _clean_candidate_path(trust_path)
    if not raw or _has_parent_traversal(raw):
        return False

    sname = str(session_name or "").strip()
    sec = bool(is_secretary or sname == "secretary")
    reg_dir = str(registered_dir or "").strip()

    if sec:
        if reg_dir and _path_matches_target_dir(
            raw, reg_dir, allow_subdir=not _is_bare_root_or_home(reg_dir)
        ):
            return True
        if state_home:
            st_str = str(state_home)
            if _path_matches_target_dir(raw, st_str, allow_subdir=not _is_bare_root_or_home(st_str)):
                return True
        # Secretary auto-accepts its own bare home dir (`~`, current user's home, or parent of
        # `~/.curia` / `~/.agentsec` / `~/.claudesec`) — never `/root` or another user's home.
        if not raw.endswith(("...", "…")):
            real_raw = _canonical_local_path(raw).rstrip("/") or "/"
            allowed_homes = {_canonical_local_path("~").rstrip("/") or "/"}
            if state_home:
                real_st = _canonical_local_path(str(state_home)).rstrip("/") or "/"
                if os.path.basename(real_st) in (".curia", ".agentsec", ".claudesec"):
                    st_parent = os.path.dirname(real_st).rstrip("/") or "/"
                    if st_parent != "/":
                        allowed_homes.add(st_parent)
            if real_raw != "/" and real_raw in allowed_homes:
                return True
        return False

    # 1. Worker's registered working directory (`--dir`)
    if reg_dir and _path_matches_target_dir(
        raw, reg_dir, allow_subdir=not _is_bare_root_or_home(reg_dir)
    ):
        return True

    if not sname:
        return False

    # 2. Standard worker work directories: `<state_home>/work/<name>`, `~/.curia/work/<name>`, `~/.agentsec/work/<name>`, `~/.claudesec/work/<name>`
    candidate_work_dirs: list[str] = [
        f"~/.curia/work/{sname}",
        f"~/.agentsec/work/{sname}",
        f"~/.claudesec/work/{sname}",
    ]
    if state_home:
        candidate_work_dirs.insert(0, str(Path(state_home) / "work" / sname))
    for wdir in candidate_work_dirs:
        if _path_matches_target_dir(raw, wdir, allow_subdir=True):
            return True

    # 3. Remote / other-user home paths like `/home/mr/.curia/work/<name>` (incl. ellipsis truncation)
    is_truncated = raw.endswith(("...", "…"))
    if is_truncated:
        trunc_prefix = raw[:-3] if raw.endswith("...") else raw[:-1]
        if not _has_parent_traversal(trunc_prefix):
            had_trailing_slash = trunc_prefix.endswith("/")
            m = _CURIA_WORK_DIR_RE.match(trunc_prefix)
            if m:
                wpart = m.group(1)
                subpart = m.group(2)
                work_base = trunc_prefix[: m.start(1)] + sname
                real_work_base = _canonical_local_path(work_base).rstrip("/") or "/"
                real_trunc = _canonical_local_path(trunc_prefix)
                if had_trailing_slash and not real_trunc.endswith("/"):
                    real_trunc += "/"
                if subpart is not None:
                    # Must be a strict subdirectory of the exact worker name, verified via realpath
                    if wpart == sname and real_trunc.startswith(real_work_base + "/"):
                        return True
                else:
                    # Truncated worker name itself: strictly shorter than sname (so `foo...` never
                    # matches `foo`) and at least 4 characters of sname.
                    if (
                        len(sname) > len(wpart) >= 4
                        and sname.startswith(wpart)
                        and real_work_base.startswith(real_trunc)
                    ):
                        return True
    else:
        norm_raw = os.path.normpath(raw)
        m = _CURIA_WORK_DIR_RE.match(norm_raw)
        if m and m.group(1) == sname:
            work_base = norm_raw[: m.start(1)] + sname
            real_work_base = _canonical_local_path(work_base).rstrip("/") or "/"
            real_raw = _canonical_local_path(norm_raw).rstrip("/") or "/"
            if real_raw == real_work_base or real_raw.startswith(real_work_base + "/"):
                return True

    return False


def classify_workspace_trust_dialog(
    dialog: Mapping[str, Any],
    *,
    session_name: str = "",
    registered_dir: str = "",
    state_home: Optional[str | Path] = None,
    raw_status: str = "",
    is_secretary: bool = False,
    simulated_trust_scenario: bool = False,
) -> dict[str, Any]:
    """Enrich a projected prompt dialog with `workspace_trust`, `trust_path`, and `auto_handled`.

    Marks `auto_handled=True` ONLY when the dialog is a workspace folder trust prompt for the
    session's own workspace directory (or a pathless workspace trust prompt during `STARTING`),
    and never for unexpected directories, `Hooks need review`, permission prompts, `ask_question`,
    or explicit `agy_trust_dialog` simulation exercises.
    """
    out = dict(dialog)
    if not is_workspace_trust_dialog(out):
        return out

    out["workspace_trust"] = True
    trust_path = str(out.get("trust_path") or "").strip()
    if not trust_path:
        trust_path = extract_workspace_trust_path(
            f"{out.get('command_or_detail') or ''}\n{out.get('title') or ''}"
        )
        if trust_path:
            out["trust_path"] = trust_path

    if simulated_trust_scenario:
        return out

    if trust_path:
        if is_own_workspace_path(
            trust_path,
            session_name=session_name,
            registered_dir=registered_dir,
            state_home=state_home,
            is_secretary=is_secretary,
        ):
            out["auto_handled"] = True
    elif str(raw_status or "").strip().lower() == "starting":
        out["auto_handled"] = True

    return out


def _box_has_user_draft(box_lines: Sequence[str]) -> bool:
    """Plain-text compatibility helper mirroring `bin/curia._box_has_user_draft`."""
    if not box_lines:
        return False
    first = box_lines[0]
    if first.startswith("❯"):
        return len(box_lines) > 1 or bool(first[1:].strip())
    if first.startswith(">"):
        if len(box_lines) == 1 and not first[1:].strip():
            return False
        joined = " ".join([first[1:].strip(), *(l.strip() for l in box_lines[1:])]).strip()
        return not bool(AGY_PLACEHOLDER_RE.match(joined))
    return False


def analyze_stall_screen(screen: str) -> dict[str, Any]:
    """Pure stall-detection screen analyzer (compatible with `bin/curia.analyze_stall_screen`)."""
    raw_lines = [strip_ansi(l).rstrip() for l in (screen or "").splitlines()]
    raw_lines = [l for l in raw_lines if l.strip()]
    if not raw_lines:
        return {
            "body_hash": "",
            "pane_tokens": [],
            "pane_tokens_label": "",
            "retry_line": "",
            "screen_tool": "",
            "llm_spinner": False,
            "peek_tail": "",
            "has_user_draft": False,
        }

    box = _prompt_box(raw_lines)
    if box is not None:
        top_i, box_lines, _ = box
        above = raw_lines[:top_i]
        footer_lines = [l for l in raw_lines[top_i:] if not PEEK_NOISE_RE.match(l.strip())]
        has_user_draft = _box_has_user_draft(box_lines)
    else:
        above = list(raw_lines)
        footer_lines = []
        has_user_draft = False
        while above and (PEEK_NOISE_RE.match(above[-1].strip()) or _CHROME_LINE_RE.match(above[-1])):
            footer_lines.insert(0, above.pop())

    tail_start = len(above)
    while tail_start > 0:
        idx = tail_start - 1
        line = above[idx]
        prev = above[idx - 1] if idx > 0 else ""
        if (
            PEEK_NOISE_RE.match(line.strip())
            or _SPINNER_TIP_RE.match(line)
            or _CTRL_B_BG_RE.match(line)
            or _CHROME_LINE_RE.match(line)
            or _is_spinner_line(line)
            or _is_retry_line(line, prev)
        ):
            tail_start = idx
        else:
            break
    body_lines = above[:tail_start]
    status_tail = above[tail_start:]

    retry_line = ""
    retry_window = above[-6:]
    for i in range(len(retry_window) - 1, -1, -1):
        prev = retry_window[i - 1] if i > 0 else ""
        if _is_retry_line(retry_window[i], prev):
            retry_line = retry_window[i].strip()[:200]
            break

    llm_spinner = any(
        _is_spinner_line(l) and not _TOOL_SPINNER_RUNNING_RE.match(l) and not _is_retry_line(l)
        for l in status_tail
    )
    screen_tool = _detect_screen_tool(above, status_tail, footer_lines, llm_spinner)
    pane_tokens, pane_tokens_label = extract_pane_tokens(status_tail or above[-4:], footer_lines)

    substantive: list[str] = []
    for i, line in enumerate(body_lines):
        if PEEK_NOISE_RE.match(line.strip()) or _CHROME_LINE_RE.match(line) or _SPINNER_TIP_RE.match(line):
            continue
        prev = body_lines[i - 1] if i > 0 else ""
        if _is_retry_line(line, prev) or _API_ERROR_TRANSIENT_RE.match(line):
            continue
        substantive.append(_normalize_substantive_line(line))
    body_hash = hashlib.md5("\n".join(substantive).encode("utf-8", errors="replace")).hexdigest()

    peek_candidates = [
        l.strip() for l in above
        if not PEEK_NOISE_RE.match(l.strip())
        and not _SPINNER_TIP_RE.match(l)
        and not _CHROME_LINE_RE.match(l)
    ]
    peek_tail = "\n".join(peek_candidates[-5:])
    return {
        "body_hash": body_hash,
        "pane_tokens": pane_tokens,
        "pane_tokens_label": pane_tokens_label,
        "retry_line": retry_line,
        "screen_tool": screen_tool,
        "llm_spinner": llm_spinner,
        "peek_tail": peek_tail,
        "has_user_draft": has_user_draft,
    }


def extract_clean_body_blocks(ansi_joined_text: str, engine: str = "claude") -> list[dict[str, Any]]:
    """Extract denoised conversation/tool body blocks from a `capture-pane -p -e -J` snapshot.

    Strips top welcome banners & box borders, bottom prompt box, status/quota footers,
    and active spinner/tip lines. Designed as a reliable fallback transcript extractor
    for CLIs without open JSONL logs (such as Cursor `agent`).
    """
    if not ansi_joined_text:
        return []

    raw_plain_lines = [strip_ansi(l).rstrip() for l in ansi_joined_text.splitlines()]
    non_empty_indices = [i for i, l in enumerate(raw_plain_lines) if l.strip()]
    if not non_empty_indices:
        return []

    # Locate bottom prompt box on non-empty lines so we slice off everything from top_i downward.
    compact_lines = [raw_plain_lines[i] for i in non_empty_indices]
    box = _prompt_box(compact_lines)
    if box is not None:
        cut_compact_idx = box[0]
        cut_raw_idx = non_empty_indices[cut_compact_idx]
        region = raw_plain_lines[:cut_raw_idx]
    else:
        region = list(raw_plain_lines)
        while region and (
            not region[-1].strip()
            or PEEK_NOISE_RE.match(region[-1].strip())
            or _CHROME_LINE_RE.match(region[-1])
            or region[-1].lstrip().startswith(("→", "›"))
        ):
            region.pop()

    # Peel off active spinner / tip / ctrl+b / retry status tail at the bottom.
    while region:
        last = region[-1]
        if not last.strip():
            region.pop()
            continue
        prev = region[-2] if len(region) >= 2 else ""
        if (
            PEEK_NOISE_RE.match(last.strip())
            or _SPINNER_TIP_RE.match(last)
            or _CTRL_B_BG_RE.match(last)
            or _CHROME_LINE_RE.match(last)
            or _is_spinner_line(last)
            or _is_retry_line(last, prev)
        ):
            region.pop()
        else:
            break

    # Strip leading welcome banner / box-drawing frames.
    start = 0
    while start < len(region):
        s = region[start].strip()
        if (
            not s
            or PEEK_NOISE_RE.match(s)
            or _BOX_BORDER_RE.match(s)
            or _BOX_FRAMED_BANNER_RE.match(region[start])
            or PROMPT_BANNER_LINE_RE.match(region[start])
            or _TOP_BANNER_RE.match(region[start])
        ):
            start += 1
        else:
            break
    region = region[start:]

    eng = (engine or "claude").lower()
    blocks: list[dict[str, Any]] = []
    cur_role: Optional[str] = None
    cur_tool: Optional[str] = None
    cur_lines: list[str] = []
    in_code_fence = False

    def _flush() -> None:
        nonlocal cur_role, cur_tool, cur_lines
        if not cur_role or not cur_lines:
            cur_role, cur_tool, cur_lines = None, None, []
            return
        text = "\n".join(cur_lines).strip()
        if text:
            blk: dict[str, Any] = {"role": cur_role, "text": text}
            if cur_role == "tool" and cur_tool:
                blk["tool"] = cur_tool
            blocks.append(blk)
        cur_role, cur_tool, cur_lines = None, None, []

    for line in region:
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code_fence = not in_code_fence
            if cur_role is None:
                cur_role = "assistant"
            cur_lines.append(line.rstrip())
            continue

        if in_code_fence:
            cur_lines.append(line.rstrip())
            continue

        if not stripped:
            if cur_role == "assistant" and cur_lines:
                _flush()
            continue

        if (
            PEEK_NOISE_RE.match(stripped)
            or _BOX_BORDER_RE.match(stripped)
            or _SPINNER_TIP_RE.match(line)
            or _CHROME_LINE_RE.match(line)
            or PROMPT_BANNER_LINE_RE.match(line)
            or _is_spinner_line(line)
        ):
            continue

        # User turn marker in scrollback
        user_m = re.match(r"^\s*(?:❯|›|→|>)\s+(.+)$", line)
        if user_m and not (stripped.startswith(">") and cur_role == "assistant"):
            _flush()
            cur_role = "user"
            cur_lines = [user_m.group(1).strip()]
            _flush()
            continue

        # Tool invocation header (Claude/agy `● Bash(...)`, Codex `• Explored 3 files`, Cursor `  Read src/...`)
        tool_hm = _TOOL_HEADER_RE.match(line)
        cursor_tm = _CURSOR_TOOL_RE.match(line) if eng == "cursor" else None
        if tool_hm or cursor_tm:
            _flush()
            cur_role = "tool"
            if tool_hm:
                hdr = tool_hm.group(1).strip()
                cur_tool = hdr.split("(", 1)[0].split(" ", 1)[0]
                cur_lines = [hdr]
            else:
                assert cursor_tm is not None
                cur_tool = stripped.split(" ", 1)[0]
                cur_lines = [stripped]
            continue

        # Tool output sub-lines (`  ⎿ ...`, `  └ ...`, `  ├ ...`)
        if cur_role == "tool" and (PROMPT_SPINNER_SUB_RE.match(line) or line.startswith("    ")):
            sub = re.sub(r"^\s*[⎿└├]\s*", "", line).rstrip()
            if sub:
                cur_lines.append(sub)
            continue

        # Assistant response bullet (`● ...` / `• ...` / plain prose)
        asst_m = re.match(r"^\s*[●⏺•]\s+(.+)$", line)
        if asst_m:
            if cur_role != "assistant":
                _flush()
                cur_role = "assistant"
            cur_lines.append(asst_m.group(1).rstrip())
            continue

        if cur_role != "assistant":
            _flush()
            cur_role = "assistant"
        cur_lines.append(stripped)

    _flush()
    return blocks


class TuiStateProjector:
    """Stateless projector mapping `capture-pane -p -e -J` output into `tui_state`."""

    VALID_ENGINES: tuple[str, ...] = ("claude", "agy", "codex", "cursor")

    def project(self, ansi_joined_text: str, engine: str = "claude") -> dict[str, Any]:
        """Project a `capture-pane -p -e -J` snapshot into the unified `tui_state` dict."""
        eng = (engine or "claude").lower()
        raw_lines_all = (ansi_joined_text or "").splitlines()

        # Keep parallel non-empty ANSI & plain lines so ANSI dim attributes align 1-to-1.
        ansi_lines: list[str] = []
        plain_lines: list[str] = []
        for raw in raw_lines_all:
            plain = strip_ansi(raw).rstrip()
            if plain.strip():
                ansi_lines.append(raw.rstrip())
                plain_lines.append(plain)

        if not plain_lines:
            return {
                "status": "idle",
                "spinner_text": "",
                "active_tool": "",
                "stream_tokens": "",
                "has_user_draft": False,
                "user_draft_text": "",
                "prompt_dialog": None,
            }

        box = _prompt_box(plain_lines)
        if box is not None:
            top_i, _box_lines, footer_str = box
            above = plain_lines[:top_i]
            footer_lines = [l for l in plain_lines[top_i:] if not PEEK_NOISE_RE.match(l.strip())]
        else:
            above = list(plain_lines)
            footer_lines = []
            while above and (PEEK_NOISE_RE.match(above[-1].strip()) or _CHROME_LINE_RE.match(above[-1])):
                footer_lines.insert(0, above.pop())
            footer_str = "\n".join(footer_lines)

        # Peel active status tail above the prompt box.
        tail_start = len(above)
        while tail_start > 0:
            idx = tail_start - 1
            line = above[idx]
            prev = above[idx - 1] if idx > 0 else ""
            if (
                PEEK_NOISE_RE.match(line.strip())
                or _SPINNER_TIP_RE.match(line)
                or _CTRL_B_BG_RE.match(line)
                or _CHROME_LINE_RE.match(line)
                or _is_spinner_line(line)
                or _is_retry_line(line, prev)
            ):
                tail_start = idx
            else:
                break
        status_tail = above[tail_start:]

        # 1. Modal dialog detection
        prompt_dialog = _detect_prompt_dialog(plain_lines, box)

        # 2. Retry detection
        retry_line = ""
        retry_window = above[-6:]
        for i in range(len(retry_window) - 1, -1, -1):
            prev = retry_window[i - 1] if i > 0 else ""
            if _is_retry_line(retry_window[i], prev):
                retry_line = retry_window[i].strip()[:200]
                break

        # 3. Spinner & tool detection
        spinner_candidates = [
            l.strip() for l in status_tail
            if _is_spinner_line(l) and not _is_retry_line(l)
        ]
        llm_spinner = any(
            _is_spinner_line(l) and not _TOOL_SPINNER_RUNNING_RE.match(l) and not _is_retry_line(l)
            for l in status_tail
        )
        active_tool = _detect_screen_tool(above, status_tail, footer_lines, llm_spinner)

        # 4. Stream tokens
        stream_tokens = extract_stream_tokens_compact(status_tail or above[-4:], footer_lines)

        # 5. User draft detection (suppressed when a modal dialog owns the focus)
        if prompt_dialog is not None:
            has_user_draft, user_draft_text = False, ""
        else:
            has_user_draft, user_draft_text = _extract_user_draft(ansi_lines, plain_lines, eng, box)

        # 6. Unified status classification
        busy_footer = bool(PROMPT_BUSY_FOOTER_RE.search(footer_str))
        if prompt_dialog is not None:
            status = "waiting_permission"
            spinner_text = ""
        elif retry_line:
            status = "api_retry"
            spinner_text = retry_line
        elif active_tool:
            status = "tool_running"
            spinner_text = spinner_candidates[-1] if spinner_candidates else active_tool
        elif llm_spinner or busy_footer or (box is not None and _busy_above(plain_lines, box[0])):
            status = "thinking"
            spinner_text = spinner_candidates[-1] if spinner_candidates else ""
        elif _interrupted_above(above):
            status = "interrupted"
            spinner_text = ""
        else:
            status = "idle"
            spinner_text = ""

        return {
            "status": status,
            "spinner_text": spinner_text,
            "active_tool": active_tool,
            "stream_tokens": stream_tokens,
            "has_user_draft": has_user_draft,
            "user_draft_text": user_draft_text,
            "prompt_dialog": prompt_dialog,
        }

    def analyze_stall(self, screen: str) -> dict[str, Any]:
        """Expose stall-analysis signal extraction (`body_hash`, `pane_tokens`, etc.)."""
        return analyze_stall_screen(screen)

    def extract_clean_body_blocks(self, ansi_joined_text: str, engine: str = "claude") -> list[dict[str, Any]]:
        """Extract denoised body blocks for CLIs without open JSONL transcripts."""
        return extract_clean_body_blocks(ansi_joined_text, engine=engine)
