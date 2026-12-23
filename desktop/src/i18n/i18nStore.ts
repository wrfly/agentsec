import { create } from 'zustand';
import type { DaemonClient } from '../api/client';
import {
  DEFAULT_LOCALE,
  hasOwn,
  isBuiltinLocale,
  isValidLocaleId,
  normalizeBaseLocale,
  resolveTranslation,
  sanitizeLocaleMessages,
} from './i18n';
import type {
  BuiltinLocaleId,
  CustomLocalePack,
  TranslationMessages,
  TranslationParams,
} from './types';

export const LOCALE_STORAGE_KEY = 'agentsec.desktop.locale';
export const CUSTOM_LOCALES_STORAGE_KEY = 'agentsec.desktop.custom_locales.v1';

function syncDocumentLang(localeId: string): void {
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = localeId;
    }
  } catch {
    // ignore in non-DOM environments
  }
}

export function loadStoredLocale(): string {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_LOCALE;
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY)?.trim();
    if (saved && isValidLocaleId(saved)) {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_LOCALE;
}

export function saveStoredLocale(localeId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LOCALE_STORAGE_KEY, localeId);
  } catch {
    // ignore storage errors
  }
}

export function loadStoredCustomPacks(): Record<string, CustomLocalePack> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(CUSTOM_LOCALES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, CustomLocalePack> = {};
    for (const [id, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isValidLocaleId(id) || !val || typeof val !== 'object' || Array.isArray(val)) {
        continue;
      }
      const obj = val as Record<string, unknown>;
      const rawMsgs = obj.messages;
      if (!rawMsgs || typeof rawMsgs !== 'object' || Array.isArray(rawMsgs)) {
        continue;
      }
      const messages = sanitizeLocaleMessages(rawMsgs);
      result[id] = {
        id,
        name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id,
        baseLocale: normalizeBaseLocale(
          typeof obj.baseLocale === 'string' ? obj.baseLocale : undefined,
        ),
        messages,
        updatedAt:
          typeof obj.updatedAt === 'string' && obj.updatedAt
            ? obj.updatedAt
            : new Date().toISOString(),
        source:
          obj.source === 'daemon' || obj.source === 'synced' || obj.source === 'local'
            ? obj.source
            : 'local',
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function saveStoredCustomPacks(packs: Record<string, CustomLocalePack>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(CUSTOM_LOCALES_STORAGE_KEY, JSON.stringify(packs));
  } catch {
    // ignore storage quota errors
  }
}

interface I18nState {
  locale: string;
  customPacks: Record<string, CustomLocalePack>;
  daemonLocalesDir: string;
  syncingDaemon: boolean;

  setLocale: (localeId: string) => void;
  saveCustomPack: (
    pack: {
      id: string;
      name: string;
      baseLocale: BuiltinLocaleId;
      messages: TranslationMessages;
    },
    opts?: { client?: DaemonClient; activate?: boolean },
  ) => Promise<{ syncedToDaemon: boolean; error?: string }>;
  deleteCustomPack: (
    localeId: string,
    opts?: { client?: DaemonClient },
  ) => Promise<{ deletedFromDaemon: boolean }>;
  hydrateFromDaemon: (
    client?: DaemonClient,
  ) => Promise<{ ok: boolean; count: number }>;
  resetI18nState: () => void;
}

const initialCustomPacks = loadStoredCustomPacks();
const rawInitialLocale = loadStoredLocale();
const initialLocale =
  isBuiltinLocale(rawInitialLocale) || hasOwn(initialCustomPacks, rawInitialLocale)
    ? rawInitialLocale
    : DEFAULT_LOCALE;

syncDocumentLang(initialLocale);

export const useI18nStore = create<I18nState>((set, get) => ({
  locale: initialLocale,
  customPacks: initialCustomPacks,
  daemonLocalesDir: '',
  syncingDaemon: false,

  setLocale(localeId) {
    const clean = String(localeId || '').trim();
    if (!isValidLocaleId(clean)) return;
    if (!isBuiltinLocale(clean) && !hasOwn(get().customPacks, clean)) return;
    saveStoredLocale(clean);
    syncDocumentLang(clean);
    set({ locale: clean });
  },

  async saveCustomPack(input, opts) {
    const cleanId = input.id.trim();
    if (!isValidLocaleId(cleanId)) {
      throw new Error(`Invalid locale ID: ${input.id}`);
    }
    const now = new Date().toISOString();
    const cleanMessages = sanitizeLocaleMessages(input.messages);
    const localPack: CustomLocalePack = {
      id: cleanId,
      name: input.name.trim() || cleanId,
      baseLocale: normalizeBaseLocale(input.baseLocale),
      messages: cleanMessages,
      updatedAt: now,
      source: 'local',
    };

    const nextPacks = { ...get().customPacks, [cleanId]: localPack };
    saveStoredCustomPacks(nextPacks);
    set({ customPacks: nextPacks });

    if (opts?.activate) {
      saveStoredLocale(cleanId);
      syncDocumentLang(cleanId);
      set({ locale: cleanId });
    }

    const client = opts?.client;
    if (client && typeof client.saveLocale === 'function') {
      try {
        const res = await client.saveLocale(cleanId, {
          name: localPack.name,
          baseLocale: localPack.baseLocale,
          messages: localPack.messages,
        });
        const syncedPack: CustomLocalePack = {
          id: res.locale.id,
          name: res.locale.name || localPack.name,
          baseLocale: normalizeBaseLocale(res.locale.baseLocale),
          messages: res.locale.messages
            ? sanitizeLocaleMessages(res.locale.messages)
            : localPack.messages,
          updatedAt: res.locale.updatedAt || now,
          source: 'synced',
        };
        const updatedPacks = { ...get().customPacks, [cleanId]: syncedPack };
        saveStoredCustomPacks(updatedPacks);
        set({ customPacks: updatedPacks });
        return { syncedToDaemon: true };
      } catch (err) {
        return {
          syncedToDaemon: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return { syncedToDaemon: false };
  },

  async deleteCustomPack(localeId, opts) {
    const cleanId = localeId.trim();
    const curPacks = get().customPacks;
    const removed = hasOwn(curPacks, cleanId) ? curPacks[cleanId] : undefined;
    const nextPacks = { ...curPacks };
    delete nextPacks[cleanId];
    saveStoredCustomPacks(nextPacks);

    let nextLocale = get().locale;
    if (nextLocale === cleanId && !isBuiltinLocale(cleanId)) {
      nextLocale = removed?.baseLocale || DEFAULT_LOCALE;
      saveStoredLocale(nextLocale);
      syncDocumentLang(nextLocale);
    }

    set({ customPacks: nextPacks, locale: nextLocale });

    const client = opts?.client;
    if (client && typeof client.deleteLocale === 'function') {
      try {
        await client.deleteLocale(cleanId);
        return { deletedFromDaemon: true };
      } catch {
        return { deletedFromDaemon: false };
      }
    }
    return { deletedFromDaemon: false };
  },

  async hydrateFromDaemon(client) {
    if (!client || typeof client.listLocales !== 'function') {
      return { ok: false, count: 0 };
    }
    set({ syncingDaemon: true });
    try {
      const resp = await client.listLocales({ includeMessages: true });
      if (!resp || !Array.isArray(resp.locales)) {
        set({ syncingDaemon: false });
        return { ok: false, count: 0 };
      }

      const prevPacks = get().customPacks;
      const merged: Record<string, CustomLocalePack> = {};

      // Keep local-only packs that were not previously daemon-owned
      for (const [id, pack] of Object.entries(prevPacks)) {
        if (isValidLocaleId(id) && pack.source === 'local') {
          merged[id] = pack;
        }
      }

      for (const item of resp.locales) {
        if (!item || !isValidLocaleId(item.id)) continue;
        let rawMessages: unknown = item.messages;
        if (!rawMessages && typeof client.getLocale === 'function') {
          try {
            const full = await client.getLocale(item.id);
            rawMessages = full.locale.messages;
          } catch {
            continue;
          }
        }
        if (!rawMessages || typeof rawMessages !== 'object' || Array.isArray(rawMessages)) {
          continue;
        }
        const prevEntry = hasOwn(prevPacks, item.id) ? prevPacks[item.id] : undefined;
        merged[item.id] = {
          id: item.id,
          name: item.name || item.id,
          baseLocale: normalizeBaseLocale(item.baseLocale),
          messages: sanitizeLocaleMessages(rawMessages),
          updatedAt: item.updatedAt || new Date().toISOString(),
          source: prevEntry?.source === 'local' ? 'synced' : 'daemon',
        };
      }

      saveStoredCustomPacks(merged);

      // If saved locale in localStorage was a daemon custom pack, restore it now
      const storedLocale = loadStoredLocale();
      let nextLocale = get().locale;
      if (storedLocale !== nextLocale && hasOwn(merged, storedLocale)) {
        nextLocale = storedLocale;
        syncDocumentLang(nextLocale);
      } else if (!isBuiltinLocale(nextLocale) && !hasOwn(merged, nextLocale)) {
        nextLocale = DEFAULT_LOCALE;
        saveStoredLocale(nextLocale);
        syncDocumentLang(nextLocale);
      }

      set({
        customPacks: merged,
        locale: nextLocale,
        daemonLocalesDir: resp.locales_dir || '',
        syncingDaemon: false,
      });
      return { ok: true, count: resp.locales.length };
    } catch {
      set({ syncingDaemon: false });
      return { ok: false, count: 0 };
    }
  },

  resetI18nState() {
    saveStoredLocale(DEFAULT_LOCALE);
    saveStoredCustomPacks({});
    syncDocumentLang(DEFAULT_LOCALE);
    set({
      locale: DEFAULT_LOCALE,
      customPacks: {},
      daemonLocalesDir: '',
      syncingDaemon: false,
    });
  },
}));

/**
 * Imperative translate helper for non-React modules (stores, utils, notifications).
 */
export function t(key: string, params?: TranslationParams): string {
  const { locale, customPacks } = useI18nStore.getState();
  return resolveTranslation(key, locale, customPacks, params);
}
