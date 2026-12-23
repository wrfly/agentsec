import { useCallback } from 'react';
import { buildLocaleOptions, resolveTranslation } from './i18n';
import { useI18nStore } from './i18nStore';
import type { TranslationParams } from './types';

export * from './types';
export * from './i18n';
export * from './i18nStore';

export function useI18n() {
  const locale = useI18nStore((s) => s.locale);
  const customPacks = useI18nStore((s) => s.customPacks);
  const daemonLocalesDir = useI18nStore((s) => s.daemonLocalesDir);
  const syncingDaemon = useI18nStore((s) => s.syncingDaemon);
  const setLocale = useI18nStore((s) => s.setLocale);
  const saveCustomPack = useI18nStore((s) => s.saveCustomPack);
  const deleteCustomPack = useI18nStore((s) => s.deleteCustomPack);
  const hydrateFromDaemon = useI18nStore((s) => s.hydrateFromDaemon);

  const translate = useCallback(
    (key: string, params?: TranslationParams) =>
      resolveTranslation(key, locale, customPacks, params),
    [locale, customPacks],
  );

  return {
    t: translate,
    locale,
    customPacks,
    localeOptions: buildLocaleOptions(customPacks),
    daemonLocalesDir,
    syncingDaemon,
    setLocale,
    saveCustomPack,
    deleteCustomPack,
    hydrateFromDaemon,
  };
}
