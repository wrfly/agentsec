import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '../src/api/client';
import {
  BUILTIN_LOCALES,
  BUILTIN_MESSAGES,
  CUSTOM_LOCALES_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
  MAX_LOCALE_JSON_BYTES,
  buildLocaleExportDocument,
  interpolate,
  isValidLocaleId,
  parseLocaleImportJson,
  resolveTranslation,
  t,
  useI18nStore,
  type BuiltinLocaleId,
  type CustomLocalePack,
} from '../src/i18n';

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return Array.from(new Set(matches)).sort();
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('i18n built-in 4-language packs integrity', () => {
  const localeIds: BuiltinLocaleId[] = ['zh-CN', 'en', 'fr', 'ru'];
  const baseKeys = Object.keys(BUILTIN_MESSAGES['zh-CN']).sort();

  it('registers all 4 required built-in locales with non-empty catalogs', () => {
    expect(BUILTIN_LOCALES.map((l) => l.id)).toEqual(['zh-CN', 'en', 'fr', 'ru']);
    expect(baseKeys.length).toBeGreaterThan(250);
  });

  it('aligns 100% of keys across zh-CN, en, fr, and ru with zero missing, extra, or blank values', () => {
    for (const id of localeIds) {
      const catalog = BUILTIN_MESSAGES[id];
      const keys = Object.keys(catalog).sort();
      const missing = baseKeys.filter((k) => !(k in catalog));
      const extra = keys.filter((k) => !(k in BUILTIN_MESSAGES['zh-CN']));
      const empty = keys.filter(
        (k) => typeof catalog[k] !== 'string' || catalog[k].trim().length === 0,
      );

      expect(missing, `${id} missing keys`).toEqual([]);
      expect(extra, `${id} extra keys`).toEqual([]);
      expect(empty, `${id} empty keys`).toEqual([]);
    }
  });

  it('keeps identical interpolation placeholders for every key across all 4 languages', () => {
    for (const key of baseKeys) {
      const expected = extractPlaceholders(BUILTIN_MESSAGES['zh-CN'][key]);
      for (const id of ['en', 'fr', 'ru'] as const) {
        const actual = extractPlaceholders(BUILTIN_MESSAGES[id][key]);
        expect(actual, `placeholder mismatch on ${id}:${key}`).toEqual(expected);
      }
    }
  });

  it('ensures every static t("...") key referenced in desktop/src exists in zh-CN.json', () => {
    const srcRoot = path.resolve(__dirname, '../src');
    const files = walkTsFiles(srcRoot);
    const keyCallRe = /\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
    const missingRefs: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = keyCallRe.exec(content)) !== null) {
        const key = m[1];
        if (!(key in BUILTIN_MESSAGES['zh-CN'])) {
          missingRefs.push(`${path.relative(srcRoot, file)} -> ${key}`);
        }
      }
    }

    expect(missingRefs).toEqual([]);
  });

  it('keeps composer placeholder keys concise and single-line across all 4 built-in locales', () => {
    const placeholderKeys = [
      'composer.placeholder',
      'composer.placeholderEnter',
      'composer.placeholderModEnter',
    ];
    for (const id of localeIds) {
      for (const key of placeholderKeys) {
        const val = BUILTIN_MESSAGES[id][key];
        expect(val, `${id}:${key}`).toContain('{session}');
        expect(val.length, `${id}:${key} should stay concise`).toBeLessThanOrEqual(24);
        expect(val, `${id}:${key} should not include parenthetical shortcut hints`).not.toMatch(
          /[()（）·]/,
        );
      }
    }
  });
});

describe('i18n interpolation, fallback chain, and import/export helpers', () => {
  it('interpolates placeholders cleanly without double-interpolating values', () => {
    expect(interpolate('Hello {name}, {count} items', { name: 'Ada', count: 3 })).toBe(
      'Hello Ada, 3 items',
    );
    expect(interpolate('{a} and {b}', { a: '{b}', b: 'second' })).toBe('{b} and second');
    expect(interpolate('Keep {missing} intact', {})).toBe('Keep {missing} intact');
  });

  it('resolves fallback chain: custom -> baseLocale -> en -> zh-CN -> literal key', () => {
    const customPacks: Record<string, CustomLocalePack> = {
      ja: {
        id: 'ja',
        name: '日本語',
        baseLocale: 'fr',
        messages: {
          'common.save': '保存する',
          'common.cancel': '   ', // blank must fall back, never render blank
        },
        updatedAt: '2026-12-23T00:00:00Z',
      },
      en: {
        id: 'en',
        name: 'English (Custom)',
        baseLocale: 'en',
        messages: {
          'topbar.tabStream': 'Conversation',
        },
        updatedAt: '2026-12-23T00:00:00Z',
      },
    };

    // Custom key hit
    expect(resolveTranslation('common.save', 'ja', customPacks)).toBe('保存する');
    // Blank custom value falls back to baseLocale ('fr')
    expect(resolveTranslation('common.cancel', 'ja', customPacks)).toBe(
      BUILTIN_MESSAGES.fr['common.cancel'],
    );
    // Missing key in custom falls back to baseLocale ('fr')
    expect(resolveTranslation('composer.send', 'ja', customPacks)).toBe(
      BUILTIN_MESSAGES.fr['composer.send'],
    );
    // Built-in partial override applies to overridden key while preserving others
    expect(resolveTranslation('topbar.tabStream', 'en', customPacks)).toBe('Conversation');
    expect(resolveTranslation('topbar.tabReport', 'en', customPacks)).toBe(
      BUILTIN_MESSAGES.en['topbar.tabReport'],
    );
    // Unknown key never crashes or returns blank -> falls back to literal key
    expect(resolveTranslation('non.existent.key', 'ja', customPacks)).toBe(
      'non.existent.key',
    );
  });

  it('validates locale IDs and rejects path traversal or illegal characters', () => {
    expect(isValidLocaleId('zh-CN')).toBe(true);
    expect(isValidLocaleId('ja_JP-custom')).toBe(true);
    expect(isValidLocaleId('../secret')).toBe(false);
    expect(isValidLocaleId('a/b')).toBe(false);
    expect(isValidLocaleId('a\\b')).toBe(false);
    expect(isValidLocaleId('.hidden')).toBe(false);
    expect(isValidLocaleId('-leading')).toBe(false);
    expect(isValidLocaleId('has space')).toBe(false);
    expect(isValidLocaleId('')).toBe(false);
    expect(isValidLocaleId('__proto__')).toBe(false);
    expect(isValidLocaleId('constructor')).toBe(false);
    expect(isValidLocaleId('prototype')).toBe(false);
  });

  it('blocks prototype pollution keys (__proto__, constructor, prototype) and prototype lookups', () => {
    const payloads = [
      '{"__proto__": {"polluted": "yes"}}',
      '{"constructor": {"prototype": {"polluted": "yes"}}}',
      '{"prototype": {"polluted": "yes"}}',
      '{"messages": {"__proto__": "evil"}}',
      '{"messages": {"constructor": "evil"}}',
      '{"messages": {"prototype": "evil"}}',
      '{"messages": {"a.__proto__.b": "evil"}}',
      '{"messages": {"a.constructor.b": "evil"}}',
    ];
    for (const raw of payloads) {
      const res = parseLocaleImportJson(raw, { localeIdOverride: 'ja' });
      expect(res.ok, `should reject ${raw}`).toBe(false);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Prototype properties on Object.prototype must never leak into translation resolution
    expect(resolveTranslation('toString', 'en')).toBe('toString');
    expect(resolveTranslation('constructor', 'en')).toBe('constructor');
    expect(resolveTranslation('common.save', 'constructor')).toBe(
      BUILTIN_MESSAGES.en['common.save'],
    );
  });

  it('parses envelope, flat, and nested JSON packs and rejects invalid or oversized payloads', () => {
    const flatRes = parseLocaleImportJson(
      JSON.stringify({ 'topbar.tabStream': 'Live Chat', 'composer.send': 'Go' }),
      { localeIdOverride: 'en-ops', displayNameOverride: 'Ops English', baseLocaleOverride: 'en' },
    );
    expect(flatRes.ok).toBe(true);
    if (flatRes.ok) {
      expect(flatRes.id).toBe('en-ops');
      expect(flatRes.name).toBe('Ops English');
      expect(flatRes.baseLocale).toBe('en');
      expect(flatRes.messages['topbar.tabStream']).toBe('Live Chat');
    }

    const nestedRes = parseLocaleImportJson(
      JSON.stringify({
        _meta: { id: 'de', name: 'Deutsch', baseLocale: 'en' },
        common: { save: 'Speichern' },
      }),
    );
    expect(nestedRes.ok).toBe(true);
    if (nestedRes.ok) {
      expect(nestedRes.id).toBe('de');
      expect(nestedRes.name).toBe('Deutsch');
      expect(nestedRes.messages['common.save']).toBe('Speichern');
    }

    // Exported template is immediately re-importable
    const exported = buildLocaleExportDocument('fr');
    const reimported = parseLocaleImportJson(JSON.stringify(exported), {
      localeIdOverride: 'fr-copy',
    });
    expect(reimported.ok).toBe(true);
    if (reimported.ok) {
      expect(Object.keys(reimported.messages).length).toBe(
        Object.keys(BUILTIN_MESSAGES.fr).length,
      );
    }

    // Reject invalid JSON, non-object, non-string value, invalid id, oversized
    expect(parseLocaleImportJson('{broken').ok).toBe(false);
    expect(parseLocaleImportJson('[1, 2, 3]', { localeIdOverride: 'x' }).ok).toBe(false);
    expect(
      parseLocaleImportJson(JSON.stringify({ 'common.save': 123 }), {
        localeIdOverride: 'x',
      }).ok,
    ).toBe(false);
    expect(
      parseLocaleImportJson(JSON.stringify({ 'common.save': 'OK' }), {
        localeIdOverride: '../evil',
      }).ok,
    ).toBe(false);

    const huge = JSON.stringify({ 'common.save': 'x'.repeat(MAX_LOCALE_JSON_BYTES + 100) });
    const hugeRes = parseLocaleImportJson(huge, { localeIdOverride: 'huge' });
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) {
      expect(hugeRes.errorKey).toBe('language.errTooLarge');
    }
  });
});

describe('useI18nStore persistence, daemon sync, and offline fallback', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
  });

  it('persists locale selection and custom packs in localStorage and syncs with daemon when available', async () => {
    const saveLocale = vi.fn().mockResolvedValue({
      ok: true,
      locale: {
        id: 'ja',
        name: '日本語',
        baseLocale: 'en',
        keyCount: 1,
        updatedAt: '2026-12-23T12:00:00Z',
        messages: { 'composer.send': '送信' },
      },
    });
    const deleteLocale = vi.fn().mockResolvedValue({ ok: true, id: 'ja' });
    const listLocales = vi.fn().mockResolvedValue({
      ok: true,
      locales_dir: '/home/dev/.agentsec/locales',
      locales: [
        {
          id: 'es',
          name: 'Español',
          baseLocale: 'en',
          keyCount: 1,
          updatedAt: '2026-12-23T12:05:00Z',
          messages: { 'composer.send': 'Enviar' },
        },
      ],
    });
    const fakeClient = {
      saveLocale,
      deleteLocale,
      listLocales,
    } as unknown as DaemonClient;

    const res = await useI18nStore.getState().saveCustomPack(
      {
        id: 'ja',
        name: '日本語',
        baseLocale: 'en',
        messages: { 'composer.send': '送信' },
      },
      { client: fakeClient, activate: true },
    );

    expect(res.syncedToDaemon).toBe(true);
    expect(saveLocale).toHaveBeenCalledTimes(1);
    expect(useI18nStore.getState().locale).toBe('ja');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('ja');
    expect(localStorage.getItem(CUSTOM_LOCALES_STORAGE_KEY)).toContain('送信');
    expect(t('composer.send')).toBe('送信');
    // Unmapped key falls back to baseLocale ('en')
    expect(t('common.cancel')).toBe('Cancel');

    // Hydrate from daemon discovers drop-in ~/.agentsec/locales/es.json
    const hydrated = await useI18nStore.getState().hydrateFromDaemon(fakeClient);
    expect(hydrated).toEqual({ ok: true, count: 1 });
    expect(useI18nStore.getState().customPacks.es?.messages['composer.send']).toBe('Enviar');

    // Deleting active custom locale gracefully falls back to its baseLocale
    useI18nStore.getState().setLocale('es');
    await useI18nStore.getState().deleteCustomPack('es', { client: fakeClient });
    expect(useI18nStore.getState().locale).toBe('en');
    expect(deleteLocale).toHaveBeenCalledWith('es');
  });

  it('gracefully degrades in offline/demo mode when daemon client lacks locale API or fails', async () => {
    const offlineClient = {
      saveLocale: vi.fn().mockRejectedValue(new Error('HTTP 404 /api/locales/ja')),
      listLocales: vi.fn().mockRejectedValue(new Error('Network offline')),
    } as unknown as DaemonClient;

    const saveRes = await useI18nStore.getState().saveCustomPack(
      {
        id: 'ja',
        name: '日本語',
        baseLocale: 'en',
        messages: { 'composer.send': '送信' },
      },
      { client: offlineClient, activate: true },
    );
    expect(saveRes.syncedToDaemon).toBe(false);
    expect(useI18nStore.getState().locale).toBe('ja');
    expect(t('composer.send')).toBe('送信');

    const syncRes = await useI18nStore.getState().hydrateFromDaemon(offlineClient);
    expect(syncRes).toEqual({ ok: false, count: 0 });
    // Local pack remains intact
    expect(useI18nStore.getState().customPacks.ja?.messages['composer.send']).toBe('送信');
  });

  it('rejects prototype-chain locale IDs in setLocale and strips forbidden keys during daemon hydration', async () => {
    useI18nStore.getState().setLocale('constructor');
    expect(useI18nStore.getState().locale).toBe('zh-CN');
    useI18nStore.getState().setLocale('toString');
    expect(useI18nStore.getState().locale).toBe('zh-CN');
    useI18nStore.getState().setLocale('__proto__');
    expect(useI18nStore.getState().locale).toBe('zh-CN');

    const maliciousMessages = JSON.parse(
      '{"composer.send": "送信", "__proto__": "bad", "constructor": "bad", "a.prototype.b": "bad"}',
    ) as Record<string, string>;
    const fakeClient = {
      listLocales: vi.fn().mockResolvedValue({
        ok: true,
        locales_dir: '/home/dev/.agentsec/locales',
        locales: [
          {
            id: 'constructor',
            name: 'Evil',
            baseLocale: 'en',
            keyCount: 1,
            updatedAt: '2026-12-23T12:00:00Z',
            messages: { 'composer.send': 'bad' },
          },
          {
            id: 'ja',
            name: '日本語',
            baseLocale: 'en',
            keyCount: 4,
            updatedAt: '2026-12-23T12:00:00Z',
            messages: maliciousMessages,
          },
        ],
      }),
    } as unknown as DaemonClient;

    await useI18nStore.getState().hydrateFromDaemon(fakeClient);
    const packs = useI18nStore.getState().customPacks;
    expect(Object.prototype.hasOwnProperty.call(packs, 'constructor')).toBe(false);
    expect(packs.ja?.messages).toEqual({ 'composer.send': '送信' });
    expect(Object.prototype.hasOwnProperty.call(packs.ja?.messages ?? {}, '__proto__')).toBe(
      false,
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
