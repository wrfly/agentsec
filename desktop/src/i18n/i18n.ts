import enMessages from './locales/en.json';
import frMessages from './locales/fr.json';
import ruMessages from './locales/ru.json';
import zhCNMessages from './locales/zh-CN.json';
import type {
  BuiltinLocaleId,
  BuiltinLocaleMeta,
  CustomLocalePack,
  LocaleOption,
  TranslationMessages,
  TranslationParams,
} from './types';

export const DEFAULT_LOCALE: BuiltinLocaleId = 'zh-CN';

export const BUILTIN_LOCALES: readonly BuiltinLocaleMeta[] = [
  { id: 'zh-CN', nativeName: '简体中文', englishName: 'Simplified Chinese' },
  { id: 'en', nativeName: 'English', englishName: 'English' },
  { id: 'fr', nativeName: 'Français', englishName: 'French' },
  { id: 'ru', nativeName: 'Русский', englishName: 'Russian' },
] as const;

export const BUILTIN_MESSAGES: Record<BuiltinLocaleId, TranslationMessages> = {
  'zh-CN': zhCNMessages,
  en: enMessages,
  fr: frMessages,
  ru: ruMessages,
};

export type TranslationKey = keyof typeof zhCNMessages;

export const LOCALE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const FORBIDDEN_LOCALE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
export const MAX_LOCALE_JSON_BYTES = 512 * 1024;
export const MAX_LOCALE_KEYS = 5000;

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function hasForbiddenLocaleKey(key: string): boolean {
  if (!key) return false;
  if (FORBIDDEN_LOCALE_KEYS.has(key)) return true;
  return key.split('.').some((seg) => FORBIDDEN_LOCALE_KEYS.has(seg.trim()));
}

export function sanitizeLocaleMessages(raw: unknown): TranslationMessages {
  const out: TranslationMessages = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = k.trim();
    if (!cleanKey || hasForbiddenLocaleKey(cleanKey)) {
      continue;
    }
    if (typeof v === 'string') {
      Object.defineProperty(out, cleanKey, {
        value: v,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return out;
}

export function isBuiltinLocale(id: string): id is BuiltinLocaleId {
  return id === 'zh-CN' || id === 'en' || id === 'fr' || id === 'ru';
}

export function isValidLocaleId(id: string): boolean {
  const clean = String(id || '').trim();
  if (
    !clean ||
    clean.includes('/') ||
    clean.includes('\\') ||
    clean.includes('..') ||
    clean.includes('\0') ||
    FORBIDDEN_LOCALE_KEYS.has(clean)
  ) {
    return false;
  }
  return LOCALE_ID_REGEX.test(clean);
}

export function normalizeBaseLocale(raw?: string): BuiltinLocaleId {
  if (raw && isBuiltinLocale(raw)) {
    return raw;
  }
  return DEFAULT_LOCALE;
}

export function interpolate(
  template: string,
  params?: TranslationParams,
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
    const val = params[key];
    if (val === undefined || val === null) {
      return full;
    }
    return String(val);
  });
}

function pickNonEmpty(
  messages: TranslationMessages | undefined,
  key: string,
): string | undefined {
  if (!messages || !hasOwn(messages, key)) return undefined;
  const val = messages[key];
  if (typeof val === 'string' && val.trim().length > 0) {
    return val;
  }
  return undefined;
}

/**
 * Resolve a translation key with a guaranteed non-blank fallback chain:
 *   1. Custom pack / built-in override for `activeLocale`
 *   2. Built-in messages for `activeLocale` (if built-in) OR custom pack's `baseLocale`
 *   3. Built-in `en`
 *   4. Built-in `zh-CN`
 *   5. The literal `key` itself
 */
export function resolveTranslation(
  key: string,
  activeLocale: string,
  customPacks: Record<string, CustomLocalePack> = {},
  params?: TranslationParams,
): string {
  const custom = hasOwn(customPacks, activeLocale)
    ? customPacks[activeLocale]
    : undefined;
  let resolved = pickNonEmpty(custom?.messages, key);

  if (resolved === undefined && isBuiltinLocale(activeLocale)) {
    resolved = pickNonEmpty(BUILTIN_MESSAGES[activeLocale], key);
  }

  if (resolved === undefined && custom?.baseLocale && isBuiltinLocale(custom.baseLocale)) {
    resolved = pickNonEmpty(BUILTIN_MESSAGES[custom.baseLocale], key);
  }

  if (resolved === undefined) {
    resolved = pickNonEmpty(BUILTIN_MESSAGES.en, key);
  }

  if (resolved === undefined) {
    resolved = pickNonEmpty(BUILTIN_MESSAGES['zh-CN'], key);
  }

  return interpolate(resolved ?? key, params);
}

export function getResolvedCatalog(
  localeId: string,
  customPacks: Record<string, CustomLocalePack> = {},
): TranslationMessages {
  const out: TranslationMessages = {};
  const allKeys = new Set<string>(Object.keys(BUILTIN_MESSAGES['zh-CN']));
  const custom = hasOwn(customPacks, localeId) ? customPacks[localeId] : undefined;
  if (custom) {
    for (const k of Object.keys(custom.messages)) {
      if (!hasForbiddenLocaleKey(k)) {
        allKeys.add(k);
      }
    }
  }
  for (const key of allKeys) {
    if (hasForbiddenLocaleKey(key)) continue;
    Object.defineProperty(out, key, {
      value: resolveTranslation(key, localeId, customPacks),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

export function buildLocaleExportDocument(
  localeId: string,
  customPacks: Record<string, CustomLocalePack> = {},
): {
  id: string;
  name: string;
  baseLocale: BuiltinLocaleId;
  updatedAt: string;
  messages: TranslationMessages;
} {
  const custom = hasOwn(customPacks, localeId) ? customPacks[localeId] : undefined;
  const builtin = BUILTIN_LOCALES.find((l) => l.id === localeId);
  const baseLocale: BuiltinLocaleId = custom?.baseLocale
    ? normalizeBaseLocale(custom.baseLocale)
    : isBuiltinLocale(localeId)
      ? localeId
      : DEFAULT_LOCALE;
  return {
    id: localeId,
    name: custom?.name || builtin?.nativeName || localeId,
    baseLocale,
    updatedAt: new Date().toISOString(),
    messages: getResolvedCatalog(localeId, customPacks),
  };
}

export type FlattenResult =
  | { ok: true; messages: TranslationMessages }
  | { ok: false; errorKey: string; errorParams?: TranslationParams };

export function flattenLocaleMessages(
  raw: Record<string, unknown>,
  prefix = '',
  depth = 0,
  out: TranslationMessages = {},
): FlattenResult {
  if (depth > 8) {
    return {
      ok: false,
      errorKey: 'language.errInvalidJson',
      errorParams: { error: 'Max nesting depth exceeded' },
    };
  }
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = k.trim();
    if (!cleanKey) continue;
    const fullKey = prefix ? `${prefix}.${cleanKey}` : cleanKey;
    if (FORBIDDEN_LOCALE_KEYS.has(cleanKey) || hasForbiddenLocaleKey(fullKey)) {
      return {
        ok: false,
        errorKey: 'language.errInvalidJson',
        errorParams: { error: `Forbidden key "${fullKey}"` },
      };
    }
    if (typeof v === 'string') {
      if (Object.keys(out).length >= MAX_LOCALE_KEYS && !hasOwn(out, fullKey)) {
        return { ok: false, errorKey: 'language.errTooLarge' };
      }
      Object.defineProperty(out, fullKey, {
        value: v,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const nested = flattenLocaleMessages(
        v as Record<string, unknown>,
        fullKey,
        depth + 1,
        out,
      );
      if (!nested.ok) return nested;
    } else {
      return {
        ok: false,
        errorKey: 'language.errInvalidValue',
        errorParams: { key: fullKey },
      };
    }
  }
  return { ok: true, messages: out };
}

export type ParseImportResult =
  | {
      ok: true;
      id: string;
      name: string;
      baseLocale: BuiltinLocaleId;
      messages: TranslationMessages;
    }
  | {
      ok: false;
      errorKey: string;
      errorParams?: TranslationParams;
    };

export function parseLocaleImportJson(
  rawText: string,
  opts?: {
    localeIdOverride?: string;
    displayNameOverride?: string;
    baseLocaleOverride?: BuiltinLocaleId;
  },
): ParseImportResult {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { ok: false, errorKey: 'language.errEmptyJson' };
  }

  const byteLen =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(trimmed).byteLength
      : trimmed.length * 2;
  if (byteLen > MAX_LOCALE_JSON_BYTES) {
    return { ok: false, errorKey: 'language.errTooLarge' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      errorKey: 'language.errInvalidJson',
      errorParams: { error: err instanceof Error ? err.message : String(err) },
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errorKey: 'language.errMustBeObject' };
  }

  const obj = parsed as Record<string, unknown>;
  let metaId = '';
  let metaName = '';
  let metaBase = '';
  let rawMessages: Record<string, unknown>;

  if (hasOwn(obj, 'messages')) {
    const msgs = obj.messages;
    if (!msgs || typeof msgs !== 'object' || Array.isArray(msgs)) {
      return { ok: false, errorKey: 'language.errMustBeObject' };
    }
    rawMessages = msgs as Record<string, unknown>;
    if (hasOwn(obj, 'id') && typeof obj.id === 'string') metaId = obj.id.trim();
    if (hasOwn(obj, 'name') && typeof obj.name === 'string') metaName = obj.name.trim();
    if (hasOwn(obj, 'baseLocale') && typeof obj.baseLocale === 'string') {
      metaBase = obj.baseLocale.trim();
    } else if (hasOwn(obj, 'base_locale') && typeof obj.base_locale === 'string') {
      metaBase = obj.base_locale.trim();
    }
  } else {
    const meta = hasOwn(obj, '_meta') ? obj._meta : undefined;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const m = meta as Record<string, unknown>;
      if (hasOwn(m, 'id') && typeof m.id === 'string') metaId = m.id.trim();
      if (hasOwn(m, 'name') && typeof m.name === 'string') metaName = m.name.trim();
      if (hasOwn(m, 'baseLocale') && typeof m.baseLocale === 'string') {
        metaBase = m.baseLocale.trim();
      } else if (hasOwn(m, 'base_locale') && typeof m.base_locale === 'string') {
        metaBase = m.base_locale.trim();
      }
    }
    rawMessages = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (k === '_meta') continue;
      if (FORBIDDEN_LOCALE_KEYS.has(k.trim())) {
        return {
          ok: false,
          errorKey: 'language.errInvalidJson',
          errorParams: { error: `Forbidden key "${k.trim()}"` },
        };
      }
      Object.defineProperty(rawMessages, k, {
        value: v,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  const resolvedId = (opts?.localeIdOverride?.trim() || metaId).trim();
  if (!isValidLocaleId(resolvedId)) {
    return { ok: false, errorKey: 'language.errInvalidId' };
  }

  const flat = flattenLocaleMessages(rawMessages);
  if (!flat.ok) return flat;

  const builtinMatch = BUILTIN_LOCALES.find((b) => b.id === resolvedId);
  const resolvedName =
    opts?.displayNameOverride?.trim() ||
    metaName ||
    builtinMatch?.nativeName ||
    resolvedId;

  const resolvedBase: BuiltinLocaleId = opts?.baseLocaleOverride
    ? normalizeBaseLocale(opts.baseLocaleOverride)
    : metaBase && isBuiltinLocale(metaBase)
      ? metaBase
      : isBuiltinLocale(resolvedId)
        ? resolvedId
        : 'en';

  return {
    ok: true,
    id: resolvedId,
    name: resolvedName,
    baseLocale: resolvedBase,
    messages: flat.messages,
  };
}

export function buildLocaleOptions(
  customPacks: Record<string, CustomLocalePack>,
): LocaleOption[] {
  const options: LocaleOption[] = BUILTIN_LOCALES.map((b) => {
    const override = hasOwn(customPacks, b.id) ? customPacks[b.id] : undefined;
    return {
      id: b.id,
      name: override?.name || b.nativeName,
      isBuiltin: true,
      hasOverride: Boolean(override && Object.keys(override.messages).length > 0),
      baseLocale: b.id,
      keyCount: override ? Object.keys(override.messages).length : undefined,
      source: override ? override.source ?? 'local' : 'builtin',
      updatedAt: override?.updatedAt,
    };
  });

  const customOnly = Object.values(customPacks)
    .filter((p) => !isBuiltinLocale(p.id))
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const pack of customOnly) {
    options.push({
      id: pack.id,
      name: pack.name || pack.id,
      isBuiltin: false,
      hasOverride: false,
      baseLocale: pack.baseLocale,
      keyCount: Object.keys(pack.messages).length,
      source: pack.source ?? 'local',
      updatedAt: pack.updatedAt,
    });
  }

  return options;
}
