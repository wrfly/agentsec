import { t } from '../i18n';

export interface ParsedNaturalReminder {
  ok: true;
  /** Backend-compatible `when` value: +30m, +2h, YYYY-MM-DD HH:MM, etc. */
  when: string;
  /** Backend-compatible `every` value: 30m, 12h, 1d, 7d, or undefined for one-shot */
  every?: string;
  /** Target session name (defaults to 'secretary') */
  target: string;
  /** Cleaned reminder message text */
  text: string;
  /** Resolved concrete due Date */
  dueDate: Date;
  /** Human-readable time summary */
  timeDisplay: string;
  /** Human-readable recurrence summary */
  repeatDisplay: string;
  /** Full human-readable preview sentence */
  previewText: string;
}

export interface FailedNaturalReminder {
  ok: false;
  reason: string;
}

export type NaturalReminderParseResult =
  | ParsedNaturalReminder
  | FailedNaturalReminder;

export interface ParseNaturalReminderOptions {
  /** Current reference time (defaults to new Date()) */
  now?: Date;
  /** Known session/worker names to improve target detection */
  knownSessions?: string[];
  /** Fallback target session (defaults to 'secretary') */
  defaultTarget?: string;
}

const WEEKDAY_CHAR_TO_NUM: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
};

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const COMMON_NON_TARGET_WORDS = new Set([
  'check',
  'review',
  'run',
  'fix',
  'test',
  'build',
  'merge',
  'deploy',
  'open',
  'send',
  'read',
  'write',
  'update',
  'sync',
  'pull',
  'push',
  'call',
  'ping',
  'watch',
  'clean',
  'close',
  'start',
  'stop',
  'restart',
  'pr',
  'ci',
  'cd',
  'api',
  'ui',
  'git',
  'ssh',
  'tmux',
  'diff',
  'log',
  'logs',
  'bug',
  'doc',
  'docs',
]);

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function parseChineseOrArabicNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    return Number.isFinite(n) ? n : null;
  }
  if (s === '十') return 10;
  if (s.includes('十')) {
    const parts = s.split('十');
    if (parts.length !== 2) return null;
    const tens = parts[0] ? CN_DIGIT_MAP[parts[0]] : 1;
    const ones = parts[1] ? CN_DIGIT_MAP[parts[1]] : 0;
    if (tens === undefined || ones === undefined) return null;
    return tens * 10 + ones;
  }
  if (s.length === 1 && CN_DIGIT_MAP[s] !== undefined) {
    return CN_DIGIT_MAP[s];
  }
  return null;
}

function formatLocalDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function calendarDayDiff(target: Date, now: Date): number {
  const t0 = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const n0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((t0 - n0) / 86_400_000);
}

function getWeekdayName(day: number): string {
  return t(`nlReminder.weekday${day}`);
}

function getUnitLabel(unit: 's' | 'm' | 'h' | 'd'): string {
  if (unit === 's') return t('nlReminder.unitSeconds');
  if (unit === 'm') return t('nlReminder.unitMinutes');
  if (unit === 'h') return t('nlReminder.unitHours');
  return t('nlReminder.unitDays');
}

function formatAbsoluteTimeDisplay(due: Date, now: Date): string {
  const hhmm = `${pad2(due.getHours())}:${pad2(due.getMinutes())}`;
  const diff = calendarDayDiff(due, now);
  if (diff === 0) return t('nlReminder.today', { time: hhmm });
  if (diff === 1) return t('nlReminder.tomorrow', { time: hhmm });
  if (diff === 2) return t('nlReminder.dayAfterTomorrow', { time: hhmm });
  if (diff === 3) return t('nlReminder.in3Days', { time: hhmm });
  const mmdd = `${pad2(due.getMonth() + 1)}-${pad2(due.getDate())}`;
  if (due.getFullYear() !== now.getFullYear()) {
    return `${due.getFullYear()}-${mmdd} ${hhmm}`;
  }
  return `${mmdd} (${getWeekdayName(due.getDay())}) ${hhmm}`;
}

function formatEveryDisplay(every?: string, weekdayHint?: number): string {
  if (!every) return t('nlReminder.once');
  const m = /^(\d+)([mhd])$/.exec(every);
  if (!m) return t('nlReminder.everyGeneric', { every });
  const n = Number.parseInt(m[1], 10);
  const unit = m[2];
  if (unit === 'd') {
    if (n === 1) return t('nlReminder.daily');
    if (n === 7) {
      return weekdayHint !== undefined
        ? t('nlReminder.weeklyOnDay', { weekday: getWeekdayName(weekdayHint) })
        : t('nlReminder.weekly');
    }
    return t('nlReminder.everyDays', { n });
  }
  if (unit === 'h') {
    return n === 1 ? t('nlReminder.hourly') : t('nlReminder.everyHours', { n });
  }
  return n === 1 ? t('nlReminder.minutely') : t('nlReminder.everyMinutes', { n });
}

function stripLeadingSeparators(s: string): string {
  return s.replace(/^[\s,，、:：;；\-—]+/, '').trim();
}

function extractTargetAndText(
  remainder: string,
  knownSessions: Set<string>,
  defaultTarget: string,
): { target: string; text: string } {
  const cleaned = stripLeadingSeparators(remainder);
  if (!cleaned) {
    return { target: defaultTarget, text: '' };
  }

  // Case 1: Explicit self-reminder verbs: 提醒我 / 提醒一下我 / 通知我 / 叫我 / 记得
  const selfVerbMatch = /^(?:请)?(?:提醒(?:一下)?我|通知(?:一下)?我|叫(?:一下)?我|告诉我)(.*)$/.exec(
    cleaned,
  );
  if (selfVerbMatch) {
    return {
      target: defaultTarget,
      text: stripLeadingSeparators(selfVerbMatch[1]),
    };
  }

  // Case 2: Explicit directive to a specific worker/session: 叫 auth 跑回归 / 提醒 as-tmux-core 检查日志 / 通知 @worker ...
  const targetVerbMatch =
    /^(?:请)?(提醒|叫|通知|让|告诉|发给)\s*@?([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?:\s+|[：:]\s*)(.+)$/.exec(
      cleaned,
    );
  if (targetVerbMatch) {
    const [, verb, candidate, rest] = targetVerbMatch;
    const restText = stripLeadingSeparators(rest);
    const hasAtPrefix = cleaned.includes(`@${candidate}`);
    const isKnown = knownSessions.has(candidate);
    const isLikelyWorkerName =
      hasAtPrefix ||
      isKnown ||
      candidate === 'secretary' ||
      candidate.includes('-') ||
      candidate.includes('_') ||
      ((verb === '叫' || verb === '通知' || verb === '让' || verb === '发给') &&
        /^[a-zA-Z][a-zA-Z0-9._-]{1,40}$/.test(candidate) &&
        !COMMON_NON_TARGET_WORDS.has(candidate.toLowerCase()));

    if (isLikelyWorkerName && restText) {
      return {
        target: candidate,
        text: restText,
      };
    }
  }

  // Case 3: Generic verb without explicit target: 提醒看报表 / 提醒：开会 / 记得喝水
  const bareVerbMatch = /^(?:请)?(?:提醒(?:一下)?|通知(?:一下)?|记得)(.+)$/.exec(cleaned);
  if (bareVerbMatch) {
    return {
      target: defaultTarget,
      text: stripLeadingSeparators(bareVerbMatch[1]),
    };
  }

  // Case 4: Leading @target or known session name followed by space + text (e.g. "+30m as-tmux-core 核对日志")
  const leadingTargetMatch = /^(@?)([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\s+(.+)$/.exec(
    cleaned,
  );
  if (leadingTargetMatch) {
    const [, atMark, candidate, rest] = leadingTargetMatch;
    if (atMark === '@' || knownSessions.has(candidate) || candidate === 'secretary') {
      return {
        target: candidate,
        text: stripLeadingSeparators(rest),
      };
    }
  }

  return { target: defaultTarget, text: cleaned };
}

type DayPeriod = 'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening';

function applyPeriodToHour(hour: number, period?: DayPeriod): { hour: number; nextDay: boolean } {
  if (!period) return { hour, nextDay: false };
  if (period === 'afternoon' || period === 'evening') {
    if (hour >= 1 && hour <= 11) {
      return { hour: hour + 12, nextDay: false };
    }
    if (period === 'evening' && hour === 12) {
      return { hour: 0, nextDay: true };
    }
    return { hour, nextDay: false };
  }
  if (period === 'noon') {
    if (hour >= 1 && hour <= 5) {
      return { hour: hour + 12, nextDay: false };
    }
    return { hour, nextDay: false };
  }
  if (period === 'dawn') {
    if (hour === 12) return { hour: 0, nextDay: false };
    return { hour, nextDay: false };
  }
  return { hour, nextDay: false };
}

function defaultTimeForPeriod(period?: DayPeriod): { hour: number; minute: number } {
  switch (period) {
    case 'dawn':
      return { hour: 6, minute: 0 };
    case 'morning':
      return { hour: 9, minute: 0 };
    case 'noon':
      return { hour: 12, minute: 0 };
    case 'afternoon':
      return { hour: 14, minute: 0 };
    case 'evening':
      return { hour: 20, minute: 0 };
    default:
      return { hour: 9, minute: 0 };
  }
}

function detectDayPeriod(s: string): { period?: DayPeriod; rest: string } {
  const m =
    /^(凌晨|清晨|早晨|早上|上午|中午|下午|傍晚|晚上|夜间|晚间|半夜|午夜|早|晚)\s*/.exec(
      s,
    );
  if (!m) return { rest: s };
  const token = m[1];
  const rest = s.slice(m[0].length);
  if (token === '凌晨' || token === '半夜' || token === '午夜') {
    return { period: 'dawn', rest };
  }
  if (
    token === '清晨' ||
    token === '早晨' ||
    token === '早上' ||
    token === '上午' ||
    token === '早'
  ) {
    return { period: 'morning', rest };
  }
  if (token === '中午') {
    return { period: 'noon', rest };
  }
  if (token === '下午' || token === '傍晚') {
    return { period: 'afternoon', rest };
  }
  return { period: 'evening', rest };
}

interface ParsedClockTime {
  hour: number;
  minute: number;
  explicit24h: boolean;
  rest: string;
}

function parseClockTime(s: string): { result?: ParsedClockTime; error?: string } {
  const trimmed = s.trimStart();

  // HH:MM or HH：MM
  const colonMatch = /^(\d{1,2})[:：](\d{2})(?!\d)\s*/.exec(trimmed);
  if (colonMatch) {
    const hour = Number.parseInt(colonMatch[1], 10);
    const minute = Number.parseInt(colonMatch[2], 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return {
        error: t('nlReminder.errInvalidClockRange', {
          raw: `${colonMatch[1]}:${colonMatch[2]}`,
        }),
      };
    }
    return {
      result: {
        hour,
        minute,
        explicit24h: hour >= 13 || hour === 0,
        rest: trimmed.slice(colonMatch[0].length),
      },
    };
  }

  // Chinese clock expression: X点半 / X点一刻 / X点三刻 / X点Y分 / X点整 / X点
  const cnClockMatch =
    /^(\d{1,2}|[零〇一二两兩三四五六七八九十]{1,3})\s*[点點时時](?:(半)|(一|三)刻|(?:零|0)?(\d{1,2}|[零〇一二两兩三四五六七八九十]{1,3})\s*分?|整)?\s*/.exec(
      trimmed,
    );
  if (cnClockMatch) {
    const hour = parseChineseOrArabicNumber(cnClockMatch[1]);
    if (hour === null || hour < 0 || hour > 24) {
      return { error: t('nlReminder.errInvalidHour', { raw: cnClockMatch[1] }) };
    }
    let minute = 0;
    if (cnClockMatch[2] === '半') {
      minute = 30;
    } else if (cnClockMatch[3] === '一') {
      minute = 15;
    } else if (cnClockMatch[3] === '三') {
      minute = 45;
    } else if (cnClockMatch[4]) {
      const parsedMin = parseChineseOrArabicNumber(cnClockMatch[4]);
      if (parsedMin === null || parsedMin < 0 || parsedMin > 59) {
        return { error: t('nlReminder.errInvalidMinute', { raw: cnClockMatch[4] }) };
      }
      minute = parsedMin;
    }
    if (hour === 24 && minute > 0) {
      return { error: t('nlReminder.errClockOutOfRange') };
    }
    return {
      result: {
        hour: hour === 24 ? 0 : hour,
        minute,
        explicit24h: hour >= 13 || hour === 0 || hour === 24,
        rest: trimmed.slice(cnClockMatch[0].length),
      },
    };
  }

  return {};
}

function buildSuccess(params: {
  when: string;
  every?: string;
  target: string;
  text: string;
  dueDate: Date;
  timeDisplay: string;
  weekdayHint?: number;
}): ParsedNaturalReminder {
  const repeatDisplay = formatEveryDisplay(params.every, params.weekdayHint);
  const previewText = t('inspector.reminderPreview', {
    time: params.timeDisplay,
    repeat: repeatDisplay,
    target: params.target,
    text: params.text,
  });
  return {
    ok: true,
    when: params.when,
    ...(params.every ? { every: params.every } : {}),
    target: params.target,
    text: params.text,
    dueDate: params.dueDate,
    timeDisplay: params.timeDisplay,
    repeatDisplay,
    previewText,
  };
}

function resolveWeekdayOffset(
  now: Date,
  targetWeekday: number,
  prefix?: string,
): number {
  const nowMon = (now.getDay() + 6) % 7; // Mon=0..Sun=6
  const targetMon = (targetWeekday + 6) % 7;

  if (prefix === '下') {
    return 7 - nowMon + targetMon;
  }
  if (prefix === '下下') {
    return 14 - nowMon + targetMon;
  }
  if (prefix === '这' || prefix === '本') {
    const diff = targetMon - nowMon;
    return diff >= 0 ? diff : diff + 7;
  }
  return (targetMon - nowMon + 7) % 7;
}

/**
 * Parse a Chinese or shorthand natural-language reminder sentence into structured
 * daemon reminder parameters (`when`, `every`, `target`, `text`) plus a live preview.
 */
export function parseNaturalReminder(
  rawInput: string,
  options?: ParseNaturalReminderOptions,
): NaturalReminderParseResult {
  const input = (rawInput || '').trim();
  if (!input) {
    return {
      ok: false,
      reason: t('nlReminder.errEmpty'),
    };
  }

  const now = options?.now ? new Date(options.now.getTime()) : new Date();
  const knownSessions = new Set(options?.knownSessions ?? []);
  const defaultTarget = (options?.defaultTarget || 'secretary').trim() || 'secretary';

  let cursor = input;
  let every: string | undefined;
  let everyDisplayHintWeekday: number | undefined;
  let recurrenceWeekdayTarget: number | undefined;

  // Step 1: Extract optional leading recurrence expressions
  // e.g. 每天 / 每日 / 每周一 / 每隔2小时 / 每3天 / 每30分钟 / 每12h / every 1d
  const extractRecurrence = (text: string): { matched: boolean; rest: string } => {
    const s = text.trimStart();

    // every 1d / every 12h / every 30m
    let m = /^(?:every|每隔|每)\s*(\d+)\s*([mhd])\b\s*/i.exec(s);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      const u = m[2].toLowerCase();
      if (n > 0) {
        every = `${n}${u}`;
        return { matched: true, rest: s.slice(m[0].length) };
      }
    }

    // 每天 / 每日
    m = /^(?:每天|每日)\s*/.exec(s);
    if (m) {
      every = '1d';
      return { matched: true, rest: s.slice(m[0].length) };
    }

    // 每周一 / 每星期三 / 每礼拜五 (skip multi-weekday / range expressions like 每周一三五, 每周一、三、五, 每周一到周五 -> let Tier 2 cron parser handle)
    m = /^每(?:周|星期|礼拜)([一二三四五六日天])(?![一二三四五六日天]|[、,，/和及与跟到至\-~]\s*(?:周|星期|礼拜)?[一二三四五六日天])\s*/.exec(s);
    if (m) {
      const wd = WEEKDAY_CHAR_TO_NUM[m[1]];
      if (wd !== undefined) {
        every = '7d';
        everyDisplayHintWeekday = wd;
        recurrenceWeekdayTarget = wd;
        return { matched: true, rest: s.slice(m[0].length) };
      }
    }

    // 每周 / 每隔N周 (do not swallow 每周末 or multi-weekday prefixes like 每周一三五)
    m = /^每(?:隔)?(\d+|[一二两兩三四五六七八九十]+)?\s*(?:个)?(?:周|星期)(?![一二三四五六日天末])\s*/.exec(s);
    if (m) {
      const n = m[1] ? parseChineseOrArabicNumber(m[1]) : 1;
      if (n && n > 0) {
        every = `${n * 7}d`;
        return { matched: true, rest: s.slice(m[0].length) };
      }
    }

    // 每N天 / 每隔N天
    m = /^每(?:隔)?(\d+|[一二两兩三四五六七八九十]+)\s*天\s*/.exec(s);
    if (m) {
      const n = parseChineseOrArabicNumber(m[1]);
      if (n && n > 0) {
        every = `${n}d`;
        return { matched: true, rest: s.slice(m[0].length) };
      }
    }

    // 每小时 / 每N小时 / 每隔N小时
    m = /^每(?:隔)?(\d+|[一二两兩三四五六七八九十]+)?\s*(?:个)?小时\s*/.exec(s);
    if (m) {
      const n = m[1] ? parseChineseOrArabicNumber(m[1]) : 1;
      if (n && n > 0) {
        every = `${n}h`;
        return { matched: true, rest: s.slice(m[0].length) };
      }
    }

    // 每N分钟 / 每分钟
    m = /^每(?:隔)?(\d+|[一二两兩三四五六七八九十]+)?\s*(?:分钟|分)\s*/.exec(s);
    if (m) {
      const n = m[1] ? parseChineseOrArabicNumber(m[1]) : 1;
      if (n && n > 0) {
        every = `${n}m`;
        return { matched: true, rest: s.slice(m[0].length) };
      }
    }

    return { matched: false, rest: s };
  };

  const leadRec = extractRecurrence(cursor);
  if (leadRec.matched) {
    cursor = leadRec.rest;
  }

  // Step 2: Check CLI shorthand: +30m / +2h / +1d / +90s
  const shorthandRel = /^\+(\d+)([smhd])(?=\s|$)/i.exec(cursor);
  if (shorthandRel) {
    const amount = Number.parseInt(shorthandRel[1], 10);
    const unit = shorthandRel[2].toLowerCase() as 's' | 'm' | 'h' | 'd';
    if (amount <= 0) {
      return { ok: false, reason: t('nlReminder.errRelativePositive') };
    }
    let afterRel = cursor.slice(shorthandRel[0].length).trimStart();
    if (!every) {
      const midRec = extractRecurrence(afterRel);
      if (midRec.matched) afterRel = midRec.rest;
    }
    const { target, text } = extractTargetAndText(afterRel, knownSessions, defaultTarget);
    if (!text) {
      return { ok: false, reason: t('nlReminder.errMissingTextShorthand') };
    }
    if (text.startsWith('-')) {
      return { ok: false, reason: t('nlReminder.errLeadingDash') };
    }
    const mult = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
    const dueDate = new Date(now.getTime() + amount * mult);
    const hhmm = `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`;
    return buildSuccess({
      when: `+${amount}${unit}`,
      every,
      target,
      text,
      dueDate,
      timeDisplay: t('nlReminder.inRelative', {
        amount,
        unit: getUnitLabel(unit),
        time: hhmm,
      }),
      weekdayHint: everyDisplayHintWeekday,
    });
  }

  // Step 3: Check Chinese relative durations:
  // 半小时后 / 1个半小时后 / N小时M分钟后 / N小时后 / N分钟后 / N秒后 / N天后 / N周后
  const tryParseChineseRelative = (): NaturalReminderParseResult | null => {
    // 半小时后
    let m = /^半(?:个)?小时(?:之?后|以后)\s*/.exec(cursor);
    if (m) {
      let after = cursor.slice(m[0].length);
      if (!every) {
        const midRec = extractRecurrence(after);
        if (midRec.matched) after = midRec.rest;
      }
      const { target, text } = extractTargetAndText(after, knownSessions, defaultTarget);
      if (!text) return { ok: false, reason: t('nlReminder.errMissingTextHalfHour') };
      const dueDate = new Date(now.getTime() + 30 * 60_000);
      return buildSuccess({
        when: '+30m',
        every,
        target,
        text,
        dueDate,
        timeDisplay: t('nlReminder.inRelative', {
          amount: 30,
          unit: getUnitLabel('m'),
          time: `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`,
        }),
        weekdayHint: everyDisplayHintWeekday,
      });
    }

    // X个半小时后
    m = /^(\d+|[一二两兩三四五六七八九十]+)个半小时(?:之?后|以后)\s*/.exec(cursor);
    if (m) {
      const hours = parseChineseOrArabicNumber(m[1]);
      if (hours && hours > 0) {
        const mins = hours * 60 + 30;
        let after = cursor.slice(m[0].length);
        if (!every) {
          const midRec = extractRecurrence(after);
          if (midRec.matched) after = midRec.rest;
        }
        const { target, text } = extractTargetAndText(after, knownSessions, defaultTarget);
        if (!text) return { ok: false, reason: t('nlReminder.errMissingText') };
        const dueDate = new Date(now.getTime() + mins * 60_000);
        return buildSuccess({
          when: `+${mins}m`,
          every,
          target,
          text,
          dueDate,
          timeDisplay: t('nlReminder.inHoursMinutes', {
            hours,
            minutes: 30,
            time: `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`,
          }),
          weekdayHint: everyDisplayHintWeekday,
        });
      }
    }

    // N小时[M分钟]后
    m = /^(\d+|[一二两兩三四五六七八九十]+)\s*(?:个)?小时(?:零?(\d+|[一二两兩三四五六七八九十]+)\s*(?:分钟|分))?(?:之?后|以后)\s*/.exec(
      cursor,
    );
    if (m) {
      const hours = parseChineseOrArabicNumber(m[1]);
      const mins = m[2] ? parseChineseOrArabicNumber(m[2]) : 0;
      if (hours && hours > 0 && mins !== null && mins >= 0) {
        const totalMins = hours * 60 + mins;
        let after = cursor.slice(m[0].length);
        if (!every) {
          const midRec = extractRecurrence(after);
          if (midRec.matched) after = midRec.rest;
        }
        const { target, text } = extractTargetAndText(after, knownSessions, defaultTarget);
        if (!text) return { ok: false, reason: t('nlReminder.errMissingText') };
        const dueDate = new Date(now.getTime() + totalMins * 60_000);
        const when = mins === 0 ? `+${hours}h` : `+${totalMins}m`;
        const hhmm = `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`;
        return buildSuccess({
          when,
          every,
          target,
          text,
          dueDate,
          timeDisplay:
            mins === 0
              ? t('nlReminder.inRelative', {
                  amount: hours,
                  unit: getUnitLabel('h'),
                  time: hhmm,
                })
              : t('nlReminder.inHoursMinutes', {
                  hours,
                  minutes: mins,
                  time: hhmm,
                }),
          weekdayHint: everyDisplayHintWeekday,
        });
      }
    }

    // N分钟后
    m = /^(\d+|[一二两兩三四五六七八九十]+)\s*(?:分钟|分)(?:之?后|以后)\s*/.exec(cursor);
    if (m) {
      const mins = parseChineseOrArabicNumber(m[1]);
      if (mins && mins > 0) {
        let after = cursor.slice(m[0].length);
        if (!every) {
          const midRec = extractRecurrence(after);
          if (midRec.matched) after = midRec.rest;
        }
        const { target, text } = extractTargetAndText(after, knownSessions, defaultTarget);
        if (!text) return { ok: false, reason: t('nlReminder.errMissingTextMinutes') };
        const dueDate = new Date(now.getTime() + mins * 60_000);
        return buildSuccess({
          when: `+${mins}m`,
          every,
          target,
          text,
          dueDate,
          timeDisplay: t('nlReminder.inRelative', {
            amount: mins,
            unit: getUnitLabel('m'),
            time: `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`,
          }),
          weekdayHint: everyDisplayHintWeekday,
        });
      }
    }

    // N秒后
    m = /^(\d+|[一二两兩三四五六七八九十]+)\s*秒(?:钟)?(?:之?后|以后)\s*/.exec(cursor);
    if (m) {
      const secs = parseChineseOrArabicNumber(m[1]);
      if (secs && secs > 0) {
        let after = cursor.slice(m[0].length);
        if (!every) {
          const midRec = extractRecurrence(after);
          if (midRec.matched) after = midRec.rest;
        }
        const { target, text } = extractTargetAndText(after, knownSessions, defaultTarget);
        if (!text) return { ok: false, reason: t('nlReminder.errMissingText') };
        const dueDate = new Date(now.getTime() + secs * 1000);
        return buildSuccess({
          when: `+${secs}s`,
          every,
          target,
          text,
          dueDate,
          timeDisplay: t('nlReminder.inRelative', {
            amount: secs,
            unit: getUnitLabel('s'),
            time: `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`,
          }),
          weekdayHint: everyDisplayHintWeekday,
        });
      }
    }

    // N天后 / N周后 (optionally followed by a clock time!)
    m = /^(\d+|[一二两兩三四五六七八九十]+)\s*(天|(?:个)?(?:周|星期))(?:之?后|以后)\s*/.exec(
      cursor,
    );
    if (m) {
      const n = parseChineseOrArabicNumber(m[1]);
      const isWeek = m[2].includes('周') || m[2].includes('星期');
      if (n && n > 0) {
        const days = isWeek ? n * 7 : n;
        let after = cursor.slice(m[0].length);
        const { period, rest: afterPeriod } = detectDayPeriod(after);
        const clock = parseClockTime(afterPeriod);
        if (clock.error) return { ok: false, reason: clock.error };

        if (period || clock.result) {
          const base = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate() + days,
            0,
            0,
            0,
            0,
          );
          const { hour: rawH, minute } = clock.result
            ? { hour: clock.result.hour, minute: clock.result.minute }
            : defaultTimeForPeriod(period);
          const adj = clock.result?.explicit24h
            ? { hour: rawH, nextDay: false }
            : applyPeriodToHour(rawH, period);
          const dueDate = new Date(
            base.getFullYear(),
            base.getMonth(),
            base.getDate() + (adj.nextDay ? 1 : 0),
            adj.hour,
            minute,
            0,
            0,
          );
          let rem = clock.result ? clock.result.rest : afterPeriod;
          if (!every) {
            const midRec = extractRecurrence(rem);
            if (midRec.matched) rem = midRec.rest;
          }
          const { target, text } = extractTargetAndText(rem, knownSessions, defaultTarget);
          if (!text) return { ok: false, reason: t('nlReminder.errMissingText') };
          return buildSuccess({
            when: formatLocalDateTime(dueDate),
            every,
            target,
            text,
            dueDate,
            timeDisplay: formatAbsoluteTimeDisplay(dueDate, now),
            weekdayHint: everyDisplayHintWeekday,
          });
        }

        if (!every) {
          const midRec = extractRecurrence(after);
          if (midRec.matched) after = midRec.rest;
        }
        const { target, text } = extractTargetAndText(after, knownSessions, defaultTarget);
        if (!text) return { ok: false, reason: t('nlReminder.errMissingText') };
        const dueDate = new Date(now.getTime() + days * 86_400_000);
        return buildSuccess({
          when: `+${days}d`,
          every,
          target,
          text,
          dueDate,
          timeDisplay: t('nlReminder.inRelative', {
            amount: days,
            unit: getUnitLabel('d'),
            time: `${pad2(dueDate.getMonth() + 1)}-${pad2(dueDate.getDate())} ${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`,
          }),
          weekdayHint: everyDisplayHintWeekday,
        });
      }
    }

    return null;
  };

  const relResult = tryParseChineseRelative();
  if (relResult) return relResult;

  // Step 4: Parse absolute date anchor + optional period + optional clock time
  let hasExplicitDate = false;
  let targetYear = now.getFullYear();
  let targetMonth = now.getMonth();
  let targetDay = now.getDate();
  let autoAdvanceYearIfPast = false;
  let autoAdvanceWeekIfPast = false;
  let period: DayPeriod | undefined;

  // 4a. Compound day+period abbreviations: 今早 / 今晚 / 明早 / 明晚 / 后早 / 后晚 / 今下午 / 明下午 / 今中午 / 明中午
  const compoundMatch =
    /^(今|明|后|後)(早(?:上|晨)?|晚(?:上|间)?|夜(?:间|里)?|下午|上午|中午|凌晨)\s*/.exec(
      cursor,
    );
  if (compoundMatch) {
    const dayPrefix = compoundMatch[1];
    const periodToken = compoundMatch[2];
    const dayOffset = dayPrefix === '今' ? 0 : dayPrefix === '明' ? 1 : 2;
    const base = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + dayOffset,
    );
    targetYear = base.getFullYear();
    targetMonth = base.getMonth();
    targetDay = base.getDate();
    hasExplicitDate = true;
    const detected = detectDayPeriod(periodToken);
    period = detected.period;
    cursor = cursor.slice(compoundMatch[0].length);
  }

  // 4b. Full day words: 今天 / 今日 / 明天 / 明日 / 后天 / 大后天
  if (!hasExplicitDate) {
    const dayWordMatch = /^(今天|今日|明天|明日|后天|後天|大后天|大後天)\s*/.exec(cursor);
    if (dayWordMatch) {
      const w = dayWordMatch[1];
      const offset =
        w === '今天' || w === '今日'
          ? 0
          : w === '明天' || w === '明日'
            ? 1
            : w === '后天' || w === '後天'
              ? 2
              : 3;
      const base = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + offset,
      );
      targetYear = base.getFullYear();
      targetMonth = base.getMonth();
      targetDay = base.getDate();
      hasExplicitDate = true;
      cursor = cursor.slice(dayWordMatch[0].length);
    }
  }

  // 4c. Weekday expression: (这|本|下|下下)?(周|星期|礼拜)[一二三四五六日天]
  if (!hasExplicitDate) {
    const wdMatch = /^(下下|下|这|這|本)?(?:周|星期|礼拜)([一二三四五六日天])\s*/.exec(
      cursor,
    );
    if (wdMatch) {
      const prefix = wdMatch[1] === '這' ? '这' : wdMatch[1];
      const wd = WEEKDAY_CHAR_TO_NUM[wdMatch[2]];
      if (wd !== undefined) {
        const offset = resolveWeekdayOffset(now, wd, prefix);
        const base = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + offset,
        );
        targetYear = base.getFullYear();
        targetMonth = base.getMonth();
        targetDay = base.getDate();
        hasExplicitDate = true;
        if (!prefix || prefix === '这' || prefix === '本') {
          autoAdvanceWeekIfPast = true;
        }
        cursor = cursor.slice(wdMatch[0].length);
      }
    }
  }

  // 4d. Explicit calendar date: YYYY-MM-DD / YYYY年M月D日 / M月D日 / MM-DD
  if (!hasExplicitDate) {
    const ymdMatch = /^(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})[日号號]?(?:[ T]+|\s*)/.exec(
      cursor,
    );
    if (ymdMatch) {
      const y = Number.parseInt(ymdMatch[1], 10);
      const mo = Number.parseInt(ymdMatch[2], 10);
      const d = Number.parseInt(ymdMatch[3], 10);
      if (mo < 1 || mo > 12 || d < 1 || d > 31) {
        return { ok: false, reason: t('nlReminder.errInvalidDate', { raw: ymdMatch[0].trim() }) };
      }
      targetYear = y;
      targetMonth = mo - 1;
      targetDay = d;
      hasExplicitDate = true;
      cursor = cursor.slice(ymdMatch[0].length);
    } else {
      const mdCnMatch = /^(\d{1,2})月(\d{1,2})[日号號]?\s*/.exec(cursor);
      const mdDashMatch = !mdCnMatch
        ? /^(\d{1,2})-(\d{1,2})(?=[ T]+\d{1,2}[:：]|\s+)/.exec(cursor)
        : null;
      const mdMatch = mdCnMatch || mdDashMatch;
      if (mdMatch) {
        const mo = Number.parseInt(mdMatch[1], 10);
        const d = Number.parseInt(mdMatch[2], 10);
        if (mo < 1 || mo > 12 || d < 1 || d > 31) {
          return { ok: false, reason: t('nlReminder.errInvalidDate', { raw: mdMatch[0].trim() }) };
        }
        targetYear = now.getFullYear();
        targetMonth = mo - 1;
        targetDay = d;
        hasExplicitDate = true;
        autoAdvanceYearIfPast = true;
        cursor = cursor.slice(mdMatch[0].length).trimStart();
      }
    }
  }

  // 4e. If recurrence specified a weekday (e.g. "每周一 10点") and no other date was given
  if (!hasExplicitDate && recurrenceWeekdayTarget !== undefined) {
    const offset = resolveWeekdayOffset(now, recurrenceWeekdayTarget);
    const base = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + offset,
    );
    targetYear = base.getFullYear();
    targetMonth = base.getMonth();
    targetDay = base.getDate();
    hasExplicitDate = true;
    autoAdvanceWeekIfPast = true;
  }

  // Step 5: Optional day period + clock time
  if (!period) {
    const det = detectDayPeriod(cursor);
    if (det.period) {
      period = det.period;
      cursor = det.rest;
    }
  }

  const clock = parseClockTime(cursor);
  if (clock.error) {
    return { ok: false, reason: clock.error };
  }

  const hasClockTime = Boolean(clock.result);
  if (clock.result) {
    cursor = clock.result.rest;
  }

  // Also check if a recurrence appears right after time (e.g. "17:00 every 1d 看报表")
  if (!every) {
    const postRec = extractRecurrence(cursor);
    if (postRec.matched) {
      cursor = postRec.rest;
    }
  }

  // Case A: Recurrence-only period like "每2小时提醒我站起来活动" / "每30分钟检查构建"
  if (!hasExplicitDate && !period && !hasClockTime && every) {
    const em = /^(\d+)([mhd])$/.exec(every);
    if (em) {
      const amount = Number.parseInt(em[1], 10);
      const unit = em[2] as 'm' | 'h' | 'd';
      const { target, text } = extractTargetAndText(cursor, knownSessions, defaultTarget);
      if (!text) {
        return { ok: false, reason: t('nlReminder.errMissingTextDaily') };
      }
      if (text.startsWith('-')) {
        return { ok: false, reason: t('nlReminder.errLeadingDash') };
      }
      // For "每天" without clock time -> default next 09:00; for hourly/minutely -> +period from now
      if (unit === 'd' && amount === 1) {
        const dueDate = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
          9,
          0,
          0,
          0,
        );
        if (dueDate.getTime() <= now.getTime()) {
          dueDate.setDate(dueDate.getDate() + 1);
        }
        return buildSuccess({
          when: formatLocalDateTime(dueDate),
          every,
          target,
          text,
          dueDate,
          timeDisplay: formatAbsoluteTimeDisplay(dueDate, now),
          weekdayHint: everyDisplayHintWeekday,
        });
      }
      const mult = { m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
      const dueDate = new Date(now.getTime() + amount * mult);
      return buildSuccess({
        when: `+${amount}${unit}`,
        every,
        target,
        text,
        dueDate,
        timeDisplay: t('nlReminder.inRelative', {
          amount,
          unit: getUnitLabel(unit),
          time: `${pad2(dueDate.getHours())}:${pad2(dueDate.getMinutes())}`,
        }),
        weekdayHint: everyDisplayHintWeekday,
      });
    }
  }

  // Must have recognized at least a date, period, or clock time
  if (!hasExplicitDate && !period && !hasClockTime) {
    return {
      ok: false,
      reason: t('nlReminder.errUnrecognizedTime'),
    };
  }

  // Compute concrete Date
  const baseHM = clock.result
    ? { hour: clock.result.hour, minute: clock.result.minute }
    : defaultTimeForPeriod(period);
  const adjusted = clock.result?.explicit24h
    ? { hour: baseHM.hour, nextDay: false }
    : applyPeriodToHour(baseHM.hour, period);

  const dueDate = new Date(
    targetYear,
    targetMonth,
    targetDay + (adjusted.nextDay ? 1 : 0),
    adjusted.hour,
    baseHM.minute,
    0,
    0,
  );

  // Guard invalid calendar dates like Feb 30
  if (
    hasExplicitDate &&
    !adjusted.nextDay &&
    (dueDate.getMonth() !== targetMonth || dueDate.getDate() !== targetDay)
  ) {
    return { ok: false, reason: t('nlReminder.errDateNotExist') };
  }

  // Auto-roll forward if no explicit future date was pinned and time already passed today
  if (!hasExplicitDate && dueDate.getTime() <= now.getTime()) {
    dueDate.setDate(dueDate.getDate() + 1);
  } else if (autoAdvanceWeekIfPast && dueDate.getTime() <= now.getTime()) {
    dueDate.setDate(dueDate.getDate() + 7);
  } else if (autoAdvanceYearIfPast && dueDate.getTime() <= now.getTime()) {
    dueDate.setFullYear(dueDate.getFullYear() + 1);
  }

  const { target, text } = extractTargetAndText(cursor, knownSessions, defaultTarget);
  if (!text) {
    return {
      ok: false,
      reason: t('nlReminder.errMissingTextAbsolute'),
    };
  }
  if (text.startsWith('-')) {
    return { ok: false, reason: t('nlReminder.errLeadingDash') };
  }

  return buildSuccess({
    when: formatLocalDateTime(dueDate),
    every,
    target,
    text,
    dueDate,
    timeDisplay: formatAbsoluteTimeDisplay(dueDate, now),
    weekdayHint: everyDisplayHintWeekday,
  });
}

// ---------- Cron validation, human-readable display & manual time helpers ----------

const CRON_MONTH_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const CRON_DOW_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function parseCronAtomClient(
  raw: string,
  lo: number,
  hi: number,
  names?: Record<string, number>,
  isDow = false,
): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (names && names[s] !== undefined) return names[s];
  if (!/^\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  const maxVal = isDow ? 7 : hi;
  if (n < lo || n > maxVal) return null;
  return n;
}

function validateCronFieldClient(
  field: string,
  lo: number,
  hi: number,
  opts?: { names?: Record<string, number>; allowLast?: boolean; isDow?: boolean },
): boolean {
  const raw = field.trim();
  if (!raw) return false;
  const parts = raw.split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return false;
    if (opts?.allowLast && part.toUpperCase() === 'L') continue;
    let base = part;
    if (part.includes('/')) {
      const sub = part.split('/');
      if (sub.length !== 2 || !sub[0] || !/^[1-9]\d*$/.test(sub[1].trim())) return false;
      base = sub[0].trim();
    }
    if (opts?.allowLast && base.toUpperCase().includes('L')) return false;
    if (base === '*') continue;
    if (base.includes('-')) {
      const bounds = base.split('-');
      if (bounds.length !== 2) return false;
      const a = parseCronAtomClient(bounds[0], lo, hi, opts?.names, opts?.isDow);
      let b = parseCronAtomClient(bounds[1], lo, hi, opts?.names, opts?.isDow);
      if (a === null || b === null) return false;
      if (opts?.isDow && b === 0 && a > 0) b = 7;
      if (a > b) return false;
      continue;
    }
    if (parseCronAtomClient(base, lo, hi, opts?.names, opts?.isDow) === null) return false;
  }
  return true;
}

/**
 * Lightweight client-side syntax validation for 5-field cron expressions
 * (matching `core/cron_expr.py` rules, including month-end `L` and weekday names).
 */
export function isValidCronExpression(raw: string): boolean {
  const cleaned = (raw || '').trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.startsWith('-') || /[\r\n\0]/.test(cleaned)) return false;
  const fields = cleaned.split(' ');
  if (fields.length !== 5) return false;
  return (
    validateCronFieldClient(fields[0], 0, 59) &&
    validateCronFieldClient(fields[1], 0, 23) &&
    validateCronFieldClient(fields[2], 1, 31, { allowLast: true }) &&
    validateCronFieldClient(fields[3], 1, 12, { names: CRON_MONTH_NAMES }) &&
    validateCronFieldClient(fields[4], 0, 6, { names: CRON_DOW_NAMES, isDow: true })
  );
}

function expandSimpleDowList(dowField: string): number[] | null {
  const parts = dowField.trim().split(',');
  const out: number[] = [];
  for (const rawPart of parts) {
    const p = rawPart.trim();
    if (!p || p.includes('/')) return null;
    if (p.includes('-')) {
      const [aRaw, bRaw] = p.split('-');
      const a = parseCronAtomClient(aRaw, 0, 6, CRON_DOW_NAMES, true);
      let b = parseCronAtomClient(bRaw, 0, 6, CRON_DOW_NAMES, true);
      if (a === null || b === null) return null;
      if (b === 0 && a > 0) b = 7;
      if (a > b) return null;
      for (let d = a; d <= b; d++) {
        const norm = d === 7 ? 0 : d;
        if (!out.includes(norm)) out.push(norm);
      }
    } else {
      const v = parseCronAtomClient(p, 0, 6, CRON_DOW_NAMES, true);
      if (v === null) return null;
      const norm = v === 7 ? 0 : v;
      if (!out.includes(norm)) out.push(norm);
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * Format a 5-field cron expression into a concise localized human-readable summary
 * (e.g. "每个工作日 09:00", "每周一、三、五 15:00", "每月底 09:00"), falling back
 * to "Cron: <expr>" for complex schedules.
 */
export function formatCronDisplay(rawCron?: string): string {
  const cron = (rawCron || '').trim().replace(/\s+/g, ' ');
  if (!cron) return '';
  const fields = cron.split(' ');
  if (fields.length !== 5) return t('nlReminder.cronGeneric', { cron });
  const [minF, hourF, domF, monF, dowF] = fields;

  if (/^\d{1,2}$/.test(minF) && /^\d{1,2}$/.test(hourF) && monF === '*') {
    const minute = Number.parseInt(minF, 10);
    const hour = Number.parseInt(hourF, 10);
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const hhmm = `${pad2(hour)}:${pad2(minute)}`;

      // Last day of month: `M H L * *`
      if (domF.toUpperCase() === 'L' && dowF === '*') {
        return t('nlReminder.cronMonthEnd', { time: hhmm });
      }
      // Fixed day of month: `M H D * *`
      if (/^\d{1,2}$/.test(domF) && dowF === '*') {
        const dayNum = Number.parseInt(domF, 10);
        if (dayNum >= 1 && dayNum <= 31) {
          return t('nlReminder.cronMonthlyDay', { day: String(dayNum), time: hhmm });
        }
      }
      // Daily: `M H * * *`
      if (domF === '*' && dowF === '*') {
        return t('nlReminder.cronDailyAt', { time: hhmm });
      }
      // Weekday patterns: `M H * * <dow>`
      if (domF === '*' && dowF !== '*') {
        const days = expandSimpleDowList(dowF);
        if (days) {
          const sortedKey = [...days].sort((a, b) => a - b).join(',');
          if (sortedKey === '1,2,3,4,5') {
            return t('nlReminder.cronWeekdays', { time: hhmm });
          }
          if (sortedKey === '0,6') {
            return t('nlReminder.cronWeekends', { time: hhmm });
          }
          if (days.length === 1) {
            return `${t('nlReminder.weeklyOnDay', { weekday: getWeekdayName(days[0]) })} ${hhmm}`;
          }
          const sep = t('nlReminder.weekdaySep');
          const dayLabels = days.map((d) => getWeekdayName(d)).join(sep);
          return t('nlReminder.cronWeekdaysList', { days: dayLabels, time: hhmm });
        }
      }
    }
  }

  return t('nlReminder.cronGeneric', { cron });
}

/**
 * Format a concrete backend `when` string (`YYYY-MM-DD HH:MM`, `+30m`, `HH:MM`, or ISO)
 * into a localized preview time string.
 */
export function formatWhenDisplay(rawWhen: string, now = new Date()): string {
  const s = (rawWhen || '').trim();
  if (!s) return '';
  const rel = /^\+(\d+)([smhd])$/i.exec(s);
  if (rel) {
    const amount = Number.parseInt(rel[1], 10);
    const unit = rel[2].toLowerCase() as 's' | 'm' | 'h' | 'd';
    const mult = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
    const due = new Date(now.getTime() + amount * mult);
    return t('nlReminder.inRelative', {
      amount,
      unit: getUnitLabel(unit),
      time: `${pad2(due.getHours())}:${pad2(due.getMinutes())}`,
    });
  }
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (ymd) {
    const due = new Date(
      Number(ymd[1]),
      Number(ymd[2]) - 1,
      Number(ymd[3]),
      Number(ymd[4]),
      Number(ymd[5]),
      0,
      0,
    );
    if (!Number.isNaN(due.getTime())) {
      return formatAbsoluteTimeDisplay(due, now);
    }
  }
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) {
    const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(hm[1]), Number(hm[2]), 0, 0);
    if (due.getTime() <= now.getTime()) due.setDate(due.getDate() + 1);
    return formatAbsoluteTimeDisplay(due, now);
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return formatAbsoluteTimeDisplay(parsed, now);
  }
  return s;
}

/** Validate manual `when` override syntax compatible with `bin/agentsec parse_when()`. */
export function isValidManualWhen(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s || s.startsWith('-') || /[\r\n\0]/.test(s)) return false;
  if (/^\+[1-9]\d*[smhd]$/i.test(s)) return true;
  const hm = /^(\d{1,2}):(\d{2})[Zz]?$/.exec(s);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    return h >= 0 && h <= 23 && m >= 0 && m <= 59;
  }
  const ymd = /^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?[Zz]?$/.exec(s);
  if (ymd) {
    const year = ymd[1] ? Number(ymd[1]) : new Date().getFullYear();
    const mon = Number(ymd[2]);
    const day = Number(ymd[3]);
    const h = Number(ymd[4]);
    const m = Number(ymd[5]);
    if (mon < 1 || mon > 12 || day < 1 || day > 31 || h < 0 || h > 23 || m < 0 || m > 59) {
      return false;
    }
    const d = new Date(year, mon - 1, day, h, m, 0, 0);
    return d.getFullYear() === year && d.getMonth() === mon - 1 && d.getDate() === day;
  }
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !Number.isNaN(Date.parse(s));
}
