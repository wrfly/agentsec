"""Pure-Python standard-library 5-field cron expression parser and next-trigger calculator.

Supports standard 5-field cron expressions:
    minute hour day_of_month month day_of_week

Features:
- Wildcards `*`, steps `*/n`, ranges `a-b`, stepped ranges `a-b/n`, start-steps `a/n`, lists `a,b,c`
- Month names (JAN-DEC, case-insensitive) and weekday names (SUN-SAT, case-insensitive)
- Day-of-week `0` and `7` both mean Sunday (Monday=1 .. Saturday=6, Sunday=0/7)
- Month-end `L` token in day_of_month (e.g., `0 9 L * *` = last day of every month at 09:00,
  correctly handling 28/29/30/31-day months and leap years)
- Standard Vixie cron DOM/DOW matching semantics: if both DOM and DOW are restricted,
  matches if EITHER DOM or DOW matches; otherwise matches the restricted field(s).
- Rejects impossible calendar dates (e.g., `0 9 31 2 *`, `0 9 31 4 *`) up front to prevent
  infinite loops.
"""

from __future__ import annotations

import calendar
import datetime as dt
from dataclasses import dataclass
from typing import FrozenSet, Mapping, Optional, Tuple

_MONTH_NAMES: Mapping[str, int] = {
    "jan": 1,
    "feb": 2,
    "mar": 3,
    "apr": 4,
    "may": 5,
    "jun": 6,
    "jul": 7,
    "aug": 8,
    "sep": 9,
    "oct": 10,
    "nov": 11,
    "dec": 12,
}

_DOW_NAMES: Mapping[str, int] = {
    "sun": 0,
    "mon": 1,
    "tue": 2,
    "wed": 3,
    "thu": 4,
    "fri": 5,
    "sat": 6,
}

_MAX_SEARCH_YEARS = 8  # Covers two leap-year cycles (handles 2100 non-leap century boundary too)


@dataclass(frozen=True)
class CronSpec:
    """Validated, normalized 5-field cron schedule."""

    expr: str
    minutes: FrozenSet[int]
    hours: FrozenSet[int]
    doms: FrozenSet[int]
    dom_last: bool
    dom_wildcard: bool
    months: FrozenSet[int]
    dows: FrozenSet[int]  # 0=Sun, 1=Mon, ..., 6=Sat
    dow_wildcard: bool

    def matches_day(self, year: int, month: int, day: int) -> bool:
        """Return True if the calendar date (year, month, day) matches DOM/DOW rules."""
        last_day = calendar.monthrange(year, month)[1]
        dom_match = (day in self.doms) or (self.dom_last and day == last_day)
        # Python weekday(): Mon=0..Sun=6 -> cron dow: Sun=0, Mon=1..Sat=6
        cron_dow = (dt.date(year, month, day).weekday() + 1) % 7
        dow_match = cron_dow in self.dows

        if self.dom_wildcard and self.dow_wildcard:
            return True
        if self.dom_wildcard:
            return dow_match
        if self.dow_wildcard:
            return dom_match
        # Standard Vixie cron: both DOM and DOW restricted -> union (OR)
        return dom_match or dow_match


def _parse_atom(
    token: str,
    lo: int,
    hi: int,
    names: Optional[Mapping[str, int]],
    *,
    is_dow: bool = False,
) -> int:
    s = token.strip().lower()
    if not s:
        raise ValueError("empty cron value")
    if names and s in names:
        return names[s]
    if not (s.isascii() and s.isdigit()):
        raise ValueError(f"invalid cron token {token!r}")
    val = int(s)
    max_val = 7 if is_dow else hi
    if val < lo or val > max_val:
        raise ValueError(f"cron value {val} out of range [{lo}, {max_val}]")
    return val


def _parse_field(
    field: str,
    lo: int,
    hi: int,
    *,
    names: Optional[Mapping[str, int]] = None,
    allow_last: bool = False,
    is_dow: bool = False,
) -> Tuple[FrozenSet[int], bool, bool]:
    """Parse one cron field into (values, has_last, is_wildcard)."""
    raw = field.strip()
    if not raw:
        raise ValueError("empty cron field")

    is_wildcard = raw == "*"
    values: set[int] = set()
    has_last = False

    parts = raw.split(",")
    for part in parts:
        part = part.strip()
        if not part:
            raise ValueError(f"empty list item in cron field {field!r}")

        if allow_last and part.upper() == "L":
            has_last = True
            continue

        step = 1
        if "/" in part:
            sub = part.split("/")
            if len(sub) != 2 or not sub[0] or not sub[1]:
                raise ValueError(f"invalid step syntax {part!r} in cron field {field!r}")
            base_part, step_part = sub[0].strip(), sub[1].strip()
            if not (step_part.isascii() and step_part.isdigit()):
                raise ValueError(f"invalid step value {step_part!r} in cron field {field!r}")
            step = int(step_part)
            if step <= 0:
                raise ValueError(f"cron step must be >= 1 in {field!r}")
        else:
            base_part = part

        if allow_last and "L" in base_part.upper():
            raise ValueError(f"unsupported 'L' expression {part!r} in cron field {field!r}")

        if base_part == "*":
            start, end = lo, hi
        elif "-" in base_part:
            bounds = base_part.split("-")
            if len(bounds) != 2 or not bounds[0] or not bounds[1]:
                raise ValueError(f"invalid range {base_part!r} in cron field {field!r}")
            start = _parse_atom(bounds[0], lo, hi, names, is_dow=is_dow)
            end = _parse_atom(bounds[1], lo, hi, names, is_dow=is_dow)
            # In DOW, allow ranges ending on Sunday like FRI-SUN (5-0 -> 5-7) or SAT-SUN (6-0 -> 6-7)
            if is_dow and end == 0 and start > 0:
                end = 7
            if start > end:
                raise ValueError(f"reversed range {base_part!r} in cron field {field!r}")
        else:
            start = _parse_atom(base_part, lo, hi, names, is_dow=is_dow)
            if "/" in part:
                # Standard cron extension: e.g. `5/15` means 5..hi step 15
                end = 7 if (is_dow and start == 7) else hi
            else:
                end = start

        for v in range(start, end + 1, step):
            values.add(0 if (is_dow and v == 7) else v)

    if not values and not has_last:
        raise ValueError(f"cron field {field!r} matched no values")
    return frozenset(values), has_last, is_wildcard


def _has_any_valid_calendar_date(spec: CronSpec) -> bool:
    """Verify at least one calendar date exists across a leap year (2024) + non-leap year (2025)."""
    for year in (2024, 2025):
        for month in sorted(spec.months):
            last_day = calendar.monthrange(year, month)[1]
            for day in range(1, last_day + 1):
                if spec.matches_day(year, month, day):
                    return True
    return False


def parse_cron(expr: str) -> CronSpec:
    """Parse and strictly validate a 5-field cron expression."""
    if not isinstance(expr, str):
        raise ValueError("cron expression must be a string")
    if any(c in expr for c in ("\n", "\r", "\x00")):
        raise ValueError("cron expression must not contain control characters")
    cleaned = " ".join(expr.strip().split())
    if not cleaned:
        raise ValueError("cron expression cannot be empty")
    if cleaned.startswith("-"):
        raise ValueError("cron expression must not start with '-'")
    fields = cleaned.split(" ")
    if len(fields) != 5:
        raise ValueError(
            f"invalid cron expression {expr!r}: expected 5 fields (min hour dom month dow)"
        )

    minutes, _, _ = _parse_field(fields[0], 0, 59)
    hours, _, _ = _parse_field(fields[1], 0, 23)
    doms, dom_last, dom_wildcard = _parse_field(fields[2], 1, 31, allow_last=True)
    months, _, _ = _parse_field(fields[3], 1, 12, names=_MONTH_NAMES)
    dows, _, dow_wildcard = _parse_field(fields[4], 0, 6, names=_DOW_NAMES, is_dow=True)

    spec = CronSpec(
        expr=cleaned,
        minutes=minutes,
        hours=hours,
        doms=doms,
        dom_last=dom_last,
        dom_wildcard=dom_wildcard,
        months=months,
        dows=dows,
        dow_wildcard=dow_wildcard,
    )
    if not _has_any_valid_calendar_date(spec):
        raise ValueError(f"cron expression {expr!r} never matches any valid calendar date")
    return spec


def normalize_cron(expr: str) -> str:
    """Validate and return the normalized 5-field cron expression string."""
    return parse_cron(expr).expr


def _make_aware_local(year: int, month: int, day: int, hour: int, minute: int, tz: dt.tzinfo) -> dt.datetime:
    """Build an aware datetime in `tz` cleanly, handling both fixed offsets and IANA ZoneInfo."""
    return dt.datetime(year, month, day, hour, minute, 0, tzinfo=tz)


def next_cron_time(expr: str, after: Optional[dt.datetime] = None) -> dt.datetime:
    """Compute the next trigger datetime strictly after `after` in `after`'s timezone.

    If `after` is None, uses the current local aware datetime.
    If `after` is naive, attaches the system local timezone.
    Raises ValueError if `expr` is invalid or has no upcoming match within 8 years.
    """
    spec = parse_cron(expr)
    if after is None:
        base = dt.datetime.now().astimezone()
    elif after.tzinfo is None:
        base = after.astimezone()
    else:
        base = after

    tz = base.tzinfo
    assert tz is not None

    sorted_months = sorted(spec.months)
    sorted_hours = sorted(spec.hours)
    sorted_minutes = sorted(spec.minutes)

    # Start from the next whole minute strictly after `base` (in UTC first to handle DST safely)
    start = (
        base.astimezone(dt.timezone.utc).replace(second=0, microsecond=0)
        + dt.timedelta(minutes=1)
    ).astimezone(tz)

    year, month, day, hour, minute = start.year, start.month, start.day, start.hour, start.minute
    max_year = base.year + _MAX_SEARCH_YEARS

    # Hard iteration safety guard in addition to max_year
    for _ in range(50_000):
        if year > max_year:
            break

        # 1. Advance month if needed
        if month not in spec.months:
            next_m = next((m for m in sorted_months if m > month), None)
            if next_m is None:
                year += 1
                month = sorted_months[0]
            else:
                month = next_m
            day, hour, minute = 1, sorted_hours[0], sorted_minutes[0]
            continue

        # 2. Check day against month length & DOM/DOW rule
        last_day = calendar.monthrange(year, month)[1]
        if day > last_day or not spec.matches_day(year, month, day):
            day += 1
            if day > last_day:
                month += 1
                if month > 12:
                    year += 1
                    month = 1
                day = 1
            hour, minute = sorted_hours[0], sorted_minutes[0]
            continue

        # 3. Advance hour if needed
        if hour not in spec.hours:
            next_h = next((h for h in sorted_hours if h > hour), None)
            if next_h is None:
                day += 1
                hour, minute = sorted_hours[0], sorted_minutes[0]
            else:
                hour = next_h
                minute = sorted_minutes[0]
            continue

        # 4. Advance minute if needed
        if minute not in spec.minutes:
            next_min = next((mn for mn in sorted_minutes if mn > minute), None)
            if next_min is None:
                hour += 1
                if hour > 23:
                    day += 1
                    hour = sorted_hours[0]
                minute = sorted_minutes[0]
            else:
                minute = next_min
            continue

        candidate = _make_aware_local(year, month, day, hour, minute, tz)
        # Verify wall-clock existence (skip non-existent DST spring-forward gap times)
        roundtrip = candidate.astimezone(dt.timezone.utc).astimezone(tz)
        if (
            roundtrip.year != year
            or roundtrip.month != month
            or roundtrip.day != day
            or roundtrip.hour != hour
            or roundtrip.minute != minute
        ):
            # Advance 1 minute past DST gap
            minute += 1
            if minute > 59:
                minute = 0
                hour += 1
                if hour > 23:
                    hour = 0
                    day += 1
            continue

        if candidate > base:
            return candidate

        # If fold/DST made candidate <= base, advance 1 minute
        minute += 1
        if minute > 59:
            minute = 0
            hour += 1
            if hour > 23:
                hour = 0
                day += 1

    raise ValueError(f"cron expression {expr!r} has no upcoming trigger within {_MAX_SEARCH_YEARS} years")
