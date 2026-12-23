import { describe, expect, it } from 'vitest';
import {
  parseChineseOrArabicNumber,
  parseNaturalReminder,
} from '../src/utils/naturalReminder';

// Fixed anchor: Wednesday 2026-12-23 14:10 local time
const NOW = new Date(2026, 11, 23, 14, 10, 0, 0);

describe('parseNaturalReminder', () => {
  it('parses Chinese and Arabic numerals accurately', () => {
    expect(parseChineseOrArabicNumber('30')).toBe(30);
    expect(parseChineseOrArabicNumber('两')).toBe(2);
    expect(parseChineseOrArabicNumber('十')).toBe(10);
    expect(parseChineseOrArabicNumber('十五')).toBe(15);
    expect(parseChineseOrArabicNumber('二十五')).toBe(25);
    expect(parseChineseOrArabicNumber('abc')).toBeNull();
  });

  it('parses relative Chinese durations (minutes, half hour, hours, days)', () => {
    const r1 = parseNaturalReminder('30分钟后提醒我喝水', { now: NOW });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.when).toBe('+30m');
      expect(r1.every).toBeUndefined();
      expect(r1.target).toBe('secretary');
      expect(r1.text).toBe('喝水');
      expect(r1.repeatDisplay).toBe('仅一次');
      expect(r1.previewText).toContain('30分钟后 (14:40)');
      expect(r1.previewText).toContain('提醒 secretary：喝水');
    }

    const r2 = parseNaturalReminder('半小时后检查构建', { now: NOW });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.when).toBe('+30m');
      expect(r2.text).toBe('检查构建');
    }

    const r3 = parseNaturalReminder('两小时后提醒我站起来活动', { now: NOW });
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.when).toBe('+2h');
      expect(r3.text).toBe('站起来活动');
    }

    const r4 = parseNaturalReminder('1个半小时后开会', { now: NOW });
    expect(r4.ok).toBe(true);
    if (r4.ok) {
      expect(r4.when).toBe('+90m');
      expect(r4.text).toBe('开会');
    }

    const r5 = parseNaturalReminder('3天后上午10点提交周报', { now: NOW });
    expect(r5.ok).toBe(true);
    if (r5.ok) {
      expect(r5.when).toBe('2026-12-26 10:00');
      expect(r5.text).toBe('提交周报');
    }
  });

  it('parses tomorrow/tonight/day-after-tomorrow with periods and Chinese clocks', () => {
    const r1 = parseNaturalReminder('明早9点半提醒我给支付宝打电话', { now: NOW });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.when).toBe('2026-12-24 09:30');
      expect(r1.every).toBeUndefined();
      expect(r1.target).toBe('secretary');
      expect(r1.text).toBe('给支付宝打电话');
      expect(r1.previewText).toBe(
        '解析结果：明天 09:30 · 仅一次 · 提醒 secretary：给支付宝打电话',
      );
    }

    const r2 = parseNaturalReminder('今晚8点半检查发布', { now: NOW });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.when).toBe('2026-12-23 20:30');
      expect(r2.text).toBe('检查发布');
      expect(r2.timeDisplay).toBe('今天 20:30');
    }

    const r3 = parseNaturalReminder('后天下午3点一刻复盘', { now: NOW });
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.when).toBe('2026-12-25 15:15');
      expect(r3.text).toBe('复盘');
      expect(r3.timeDisplay).toBe('后天 15:15');
    }

    const r4 = parseNaturalReminder('大后天14:45发版', { now: NOW });
    expect(r4.ok).toBe(true);
    if (r4.ok) {
      expect(r4.when).toBe('2026-12-26 14:45');
      expect(r4.text).toBe('发版');
      expect(r4.timeDisplay).toBe('大后天 14:45');
    }
  });

  it('parses weekday expressions, explicit dates, and worker target directives', () => {
    // NOW is Wed 2026-12-23 -> 下周一 is Mon 2026-12-28
    const r1 = parseNaturalReminder('下周一10点叫 auth 跑回归', { now: NOW });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.when).toBe('2026-12-28 10:00');
      expect(r1.target).toBe('auth');
      expect(r1.text).toBe('跑回归');
      expect(r1.previewText).toContain('提醒 auth：跑回归');
    }

    const r2 = parseNaturalReminder('12月25日上午9点通知 as-tmux-core 合并分支', {
      now: NOW,
      knownSessions: ['secretary', 'as-tmux-core'],
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.when).toBe('2026-12-25 09:00');
      expect(r2.target).toBe('as-tmux-core');
      expect(r2.text).toBe('合并分支');
    }

    // Should NOT misclassify English action verb "check" after "提醒我" as a worker target
    const r3 = parseNaturalReminder('30分钟后提醒我 check PR status', { now: NOW });
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.target).toBe('secretary');
      expect(r3.text).toBe('check PR status');
    }
  });

  it('parses recurring schedules (每天/每日/每周X/每N小时/每N天)', () => {
    const r1 = parseNaturalReminder('每天下午5点提醒我看报表', { now: NOW });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.when).toBe('2026-12-23 17:00');
      expect(r1.every).toBe('1d');
      expect(r1.repeatDisplay).toBe('每天');
      expect(r1.text).toBe('看报表');
    }

    // 每日早8点 already passed at 14:10 -> rolls to tomorrow 08:00
    const r2 = parseNaturalReminder('每日早上8点写日报', { now: NOW });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.when).toBe('2026-12-24 08:00');
      expect(r2.every).toBe('1d');
      expect(r2.text).toBe('写日报');
    }

    const r3 = parseNaturalReminder('每周一上午10点同步周报', { now: NOW });
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.when).toBe('2026-12-28 10:00');
      expect(r3.every).toBe('7d');
      expect(r3.repeatDisplay).toBe('每周一');
      expect(r3.text).toBe('同步周报');
    }

    const r4 = parseNaturalReminder('每2小时提醒我站起来活动', { now: NOW });
    expect(r4.ok).toBe(true);
    if (r4.ok) {
      expect(r4.when).toBe('+2h');
      expect(r4.every).toBe('2h');
      expect(r4.repeatDisplay).toBe('每 2 小时');
      expect(r4.text).toBe('站起来活动');
    }

    const r5 = parseNaturalReminder('每3天清理临时目录', { now: NOW });
    expect(r5.ok).toBe(true);
    if (r5.ok) {
      expect(r5.when).toBe('+3d');
      expect(r5.every).toBe('3d');
      expect(r5.repeatDisplay).toBe('每 3 天');
      expect(r5.text).toBe('清理临时目录');
    }
  });

  it('remains compatible with +30m and HH:MM shorthand syntax', () => {
    const r1 = parseNaturalReminder('+30m every 12h as-tmux-core 核对回归测试日志', {
      now: NOW,
      knownSessions: ['secretary', 'as-tmux-core'],
    });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.when).toBe('+30m');
      expect(r1.every).toBe('12h');
      expect(r1.target).toBe('as-tmux-core');
      expect(r1.text).toBe('核对回归测试日志');
    }

    const r2 = parseNaturalReminder('17:00 看报表', { now: NOW });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.when).toBe('2026-12-23 17:00');
      expect(r2.target).toBe('secretary');
      expect(r2.text).toBe('看报表');
    }
  });

  it('returns clear errors without fabricating reminders on unparseable or invalid input', () => {
    expect(parseNaturalReminder('', { now: NOW }).ok).toBe(false);
    expect(parseNaturalReminder('买牛奶', { now: NOW }).ok).toBe(false);
    expect(parseNaturalReminder('明天早上9点', { now: NOW }).ok).toBe(false);
    expect(parseNaturalReminder('今天25点开会', { now: NOW }).ok).toBe(false);
    expect(parseNaturalReminder('明天9点70分开会', { now: NOW }).ok).toBe(false);
    expect(parseNaturalReminder('2026-02-30 10:00 开会', { now: NOW }).ok).toBe(false);
  });
});
