export type BuiltinLocaleId = 'zh-CN' | 'en' | 'fr' | 'ru';

export type LocaleId = BuiltinLocaleId | (string & {});

export type TranslationMessages = Record<string, string>;

export type TranslationParams = Record<string, string | number | boolean | null | undefined>;

export interface BuiltinLocaleMeta {
  id: BuiltinLocaleId;
  nativeName: string;
  englishName: string;
}

export interface CustomLocalePack {
  id: string;
  name: string;
  baseLocale: BuiltinLocaleId;
  messages: TranslationMessages;
  updatedAt: string;
  source?: 'local' | 'daemon' | 'synced';
}

export interface LocaleOption {
  id: string;
  name: string;
  isBuiltin: boolean;
  hasOverride: boolean;
  baseLocale?: BuiltinLocaleId;
  keyCount?: number;
  source?: 'builtin' | 'local' | 'daemon' | 'synced';
  updatedAt?: string;
}

export interface DaemonLocaleSummary {
  id: string;
  name: string;
  baseLocale: string;
  keyCount: number;
  updatedAt: string;
  messages?: TranslationMessages;
}

export interface DaemonLocaleListResponse {
  ok: boolean;
  locales_dir: string;
  locales: DaemonLocaleSummary[];
}

export interface DaemonLocaleItemResponse {
  ok: boolean;
  locale: DaemonLocaleSummary & {
    messages: TranslationMessages;
  };
}
