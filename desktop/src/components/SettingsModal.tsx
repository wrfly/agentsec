import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Check,
  Download,
  Globe,
  Info,
  Keyboard,
  Languages,
  Link2,
  Mic,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import {
  BUILTIN_LOCALES,
  buildLocaleExportDocument,
  isBuiltinLocale,
  parseLocaleImportJson,
  useI18n,
  type BuiltinLocaleId,
} from '../i18n';
import type {
  LocalVoiceDetection,
  ServerProfile,
  ServerRuntimeEntry,
  VoiceEngineMode,
} from '../types/protocol';

const EMPTY_SERVERS: Record<string, ServerRuntimeEntry> = {};
const EMPTY_SERVER_ORDER: string[] = [];
const EMPTY_PROFILES: ServerProfile[] = [];
import {
  getDaemonClient,
  isRemoteServerProfile,
  useWorkbenchStore,
  type SendShortcutMode,
  type SettingsTab,
  type ThemePreference,
} from '../store/workbenchStore';

function triggerJsonDownload(filename: string, data: unknown): void {
  const jsonText = `${JSON.stringify(data, null, 2)}\n`;
  if (
    typeof document === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return;
  }
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, 100);
}

export const SettingsModal: React.FC = () => {
  const {
    t,
    locale,
    customPacks,
    localeOptions,
    syncingDaemon,
    setLocale,
    saveCustomPack,
    deleteCustomPack,
    hydrateFromDaemon,
  } = useI18n();

  const {
    settingsModalOpen,
    settingsTab,
    mode,
    themePreference,
    leftSidebarOpen,
    rightInspectorOpen,
    outlineOpen,
    focusOnly,
    preferredTerminalMode,
    sendShortcut,
    voiceSettings,
    savedProfiles,
    servers,
    serverOrder,
    activeServerId,
    selectedServerId,
    setSettingsModalOpen,
    setSettingsTab,
    setThemePreference,
    setLeftSidebarOpen,
    setRightInspectorOpen,
    setOutlineOpen,
    setFocusOnly,
    setPreferredTerminalMode,
    setSendShortcut,
    loadVoiceSettings,
    updateVoiceSettings,
    switchServer,
    renameServer,
    removeServer,
    setAddServerModalOpen,
    refreshActiveServer,
    toggleDemoMode,
    showToast,
  } = useWorkbenchStore(
    useShallow((s) => ({
      settingsModalOpen: s.settingsModalOpen,
      settingsTab: s.settingsTab,
      mode: s.mode,
      themePreference: s.themePreference,
      leftSidebarOpen: s.leftSidebarOpen,
      rightInspectorOpen: s.rightInspectorOpen,
      outlineOpen: s.outlineOpen,
      focusOnly: s.focusOnly,
      preferredTerminalMode: s.preferredTerminalMode,
      sendShortcut: s.sendShortcut,
      voiceSettings: s.voiceSettings,
      savedProfiles: s.settingsModalOpen ? s.savedProfiles : EMPTY_PROFILES,
      servers: s.settingsModalOpen ? s.servers : EMPTY_SERVERS,
      serverOrder: s.settingsModalOpen ? s.serverOrder : EMPTY_SERVER_ORDER,
      activeServerId: s.activeServerId,
      selectedServerId: s.selectedServerId,
      setSettingsModalOpen: s.setSettingsModalOpen,
      setSettingsTab: s.setSettingsTab,
      setThemePreference: s.setThemePreference,
      setLeftSidebarOpen: s.setLeftSidebarOpen,
      setRightInspectorOpen: s.setRightInspectorOpen,
      setOutlineOpen: s.setOutlineOpen,
      setFocusOnly: s.setFocusOnly,
      setPreferredTerminalMode: s.setPreferredTerminalMode,
      setSendShortcut: s.setSendShortcut,
      loadVoiceSettings: s.loadVoiceSettings,
      updateVoiceSettings: s.updateVoiceSettings,
      switchServer: s.switchServer,
      renameServer: s.renameServer,
      removeServer: s.removeServer,
      setAddServerModalOpen: s.setAddServerModalOpen,
      refreshActiveServer: s.refreshActiveServer,
      toggleDemoMode: s.toggleDemoMode,
      showToast: s.showToast,
    })),
  );

  const [appInfo, setAppInfo] = useState<{
    platform: string;
    version: string;
    electronVersion: string;
  } | null>(null);
  const [renamingServerId, setRenamingServerId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  // Language import / override form state
  const [importOpen, setImportOpen] = useState(false);
  const [importLocaleId, setImportLocaleId] = useState('');
  const [importDisplayName, setImportDisplayName] = useState('');
  const [importBaseLocale, setImportBaseLocale] = useState<BuiltinLocaleId>('en');
  const [importJsonText, setImportJsonText] = useState('');
  const [importApplyNow, setImportApplyNow] = useState(true);
  const [importError, setImportError] = useState('');
  const [savingPack, setSavingPack] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Voice dictation settings form state
  const [voiceLanguage, setVoiceLanguage] = useState(voiceSettings.language);
  const [voiceLocalModel, setVoiceLocalModel] = useState(voiceSettings.localModel);
  const [voiceLocalEndpoint, setVoiceLocalEndpoint] = useState(voiceSettings.localEndpoint);
  const [voiceLocalCommand, setVoiceLocalCommand] = useState(voiceSettings.localCommand);
  const [voiceApiEndpoint, setVoiceApiEndpoint] = useState(voiceSettings.apiEndpoint);
  const [voiceApiModel, setVoiceApiModel] = useState(voiceSettings.apiModel);
  const [voiceApiKeyDraft, setVoiceApiKeyDraft] = useState('');
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [localVoiceDetection, setLocalVoiceDetection] = useState<LocalVoiceDetection | null>(null);
  const [detectingLocalVoice, setDetectingLocalVoice] = useState(false);

  const shortcutGroups = useMemo(
    () => [
      {
        title: t('shortcuts.groupGlobal'),
        items: [
          { keys: 'Ctrl / ⌘ + ,', desc: t('shortcuts.globalSettings') },
          { keys: 'Ctrl / ⌘ + K', desc: t('shortcuts.globalPalette') },
          { keys: 'Ctrl + `', desc: t('shortcuts.globalShell') },
          { keys: 'Ctrl / ⌘ + J', desc: t('shortcuts.globalTerminal') },
          { keys: 'Ctrl / ⌘ + B', desc: t('shortcuts.globalLeftSidebar') },
          { keys: 'Ctrl / ⌘ + Shift + B', desc: t('shortcuts.globalRightInspector') },
          { keys: 'F1', desc: t('shortcuts.globalF1') },
          { keys: t('shortcuts.globalDblClickKey'), desc: t('shortcuts.globalDblClick') },
        ],
      },
      {
        title: t('shortcuts.groupNav'),
        items: [
          { keys: 'j / k', desc: t('shortcuts.navJK') },
          { keys: 'Enter', desc: t('shortcuts.navEnter') },
          { keys: 'Esc', desc: t('shortcuts.navEsc') },
          { keys: '↑ / ↓ + Enter', desc: t('shortcuts.navPaletteArrows') },
        ],
      },
      {
        title: t('shortcuts.groupCompose'),
        items: [
          { keys: t('shortcuts.composeSelectKey'), desc: t('shortcuts.composeSelect') },
          { keys: 'Ctrl / ⌘ + C', desc: t('shortcuts.composeCopySelected') },
          { keys: 'Ctrl / ⌘ + V', desc: t('shortcuts.composePaste') },
          { keys: t('shortcuts.composeDropKey'), desc: t('shortcuts.composeDrop') },
          {
            keys: sendShortcut === 'enter' ? 'Enter' : 'Ctrl / ⌘ + Enter',
            desc: t('shortcuts.composeSend'),
          },
          {
            keys: sendShortcut === 'enter' ? 'Shift + Enter' : 'Enter',
            desc: t('shortcuts.composeNewline'),
          },
        ],
      },
      {
        title: t('shortcuts.groupTerminal'),
        items: [
          { keys: t('shortcuts.terminalUrlKey'), desc: t('shortcuts.terminalUrl') },
          { keys: t('shortcuts.terminalTriageKey'), desc: t('shortcuts.terminalTriage') },
        ],
      },
    ],
    [t, sendShortcut],
  );

  useEffect(() => {
    if (!settingsModalOpen || settingsTab !== 'about') return;
    let active = true;
    const bridge = getDesktopBridge();
    if (typeof bridge.getAppInfo === 'function') {
      void Promise.resolve(bridge.getAppInfo())
        .then((info) => {
          if (active && info) {
            setAppInfo(info);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [settingsModalOpen, settingsTab]);

  useEffect(() => {
    setVoiceLanguage(voiceSettings.language);
    setVoiceLocalModel(voiceSettings.localModel);
    setVoiceLocalEndpoint(voiceSettings.localEndpoint);
    setVoiceLocalCommand(voiceSettings.localCommand);
    setVoiceApiEndpoint(voiceSettings.apiEndpoint);
    setVoiceApiModel(voiceSettings.apiModel);
  }, [voiceSettings]);

  useEffect(() => {
    if (!settingsModalOpen || settingsTab !== 'voice') return;
    void loadVoiceSettings();
    const bridge = getDesktopBridge();
    if (typeof bridge.detectLocalVoice === 'function') {
      setDetectingLocalVoice(true);
      void bridge
        .detectLocalVoice()
        .then((res) => setLocalVoiceDetection(res))
        .catch(() => {})
        .finally(() => setDetectingLocalVoice(false));
    }
  }, [settingsModalOpen, settingsTab, loadVoiceSettings]);

  useEffect(() => {
    if (settingsModalOpen && contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
    if (!settingsModalOpen || settingsTab !== 'servers') {
      setRenamingServerId(null);
      setRenameDraft('');
    }
  }, [settingsModalOpen, settingsTab]);

  useEffect(() => {
    if (renamingServerId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingServerId]);

  const startRenameServer = (serverId: string, currentName: string) => {
    setRenamingServerId(serverId);
    setRenameDraft(currentName);
  };

  const cancelRenameServer = () => {
    setRenamingServerId(null);
    setRenameDraft('');
  };

  const commitRenameServer = async (serverId: string) => {
    await renameServer(serverId, renameDraft);
    setRenamingServerId(null);
    setRenameDraft('');
  };

  const handleExportLocale = (targetLocaleId: string) => {
    const doc = buildLocaleExportDocument(targetLocaleId, customPacks);
    const filename = `agentsec-locale-${targetLocaleId}.json`;
    triggerJsonDownload(filename, doc);
    showToast(t('language.toastExported', { filename }), 'success');
  };

  const handleSyncDaemonLocales = async () => {
    const client = getDaemonClient(selectedServerId);
    const res = await hydrateFromDaemon(client);
    if (res.ok) {
      showToast(t('language.toastSynced', { count: res.count }), 'success');
    } else {
      showToast(t('language.toastSyncUnavailable'), 'info');
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError('');
    try {
      const text = await file.text();
      setImportJsonText(text);
      const stem = file.name.replace(/\.json$/i, '').replace(/^agentsec-locale-/i, '').trim();
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const metaId =
            Object.prototype.hasOwnProperty.call(parsed, 'id') &&
            typeof parsed.id === 'string'
              ? parsed.id.trim()
              : '';
          const metaName =
            Object.prototype.hasOwnProperty.call(parsed, 'name') &&
            typeof parsed.name === 'string'
              ? parsed.name.trim()
              : '';
          const metaBase =
            Object.prototype.hasOwnProperty.call(parsed, 'baseLocale') &&
            typeof parsed.baseLocale === 'string'
              ? parsed.baseLocale.trim()
              : '';
          if (!importLocaleId.trim() && (metaId || stem)) {
            setImportLocaleId(metaId || stem);
          }
          if (!importDisplayName.trim() && metaName) {
            setImportDisplayName(metaName);
          }
          if (metaBase && isBuiltinLocale(metaBase)) {
            setImportBaseLocale(metaBase);
          }
        }
      } catch {
        if (!importLocaleId.trim() && stem) {
          setImportLocaleId(stem);
        }
      }
    } catch (err) {
      setImportError(
        t('language.errInvalidJson', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      e.target.value = '';
    }
  };

  const handleSaveCustomLocale = async (e: React.FormEvent) => {
    e.preventDefault();
    setImportError('');
    const parsed = parseLocaleImportJson(importJsonText, {
      localeIdOverride: importLocaleId.trim() || undefined,
      displayNameOverride: importDisplayName.trim() || undefined,
      baseLocaleOverride: importBaseLocale,
    });

    if (!parsed.ok) {
      setImportError(t(parsed.errorKey, parsed.errorParams));
      return;
    }

    setSavingPack(true);
    try {
      const client = getDaemonClient(selectedServerId);
      const res = await saveCustomPack(
        {
          id: parsed.id,
          name: parsed.name,
          baseLocale: parsed.baseLocale,
          messages: parsed.messages,
        },
        {
          client,
          activate: importApplyNow,
        },
      );
      const count = Object.keys(parsed.messages).length;
      if (res.syncedToDaemon) {
        showToast(t('language.toastSaved', { name: parsed.name, count }), 'success');
      } else {
        showToast(
          t('language.toastSavedLocalOnly', { name: parsed.name, count }),
          'success',
        );
      }
      setImportJsonText('');
      setImportLocaleId('');
      setImportDisplayName('');
      setImportOpen(false);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPack(false);
    }
  };

  const handleDeleteCustomPack = async (packId: string) => {
    const client = getDaemonClient(selectedServerId);
    await deleteCustomPack(packId, { client });
    showToast(t('language.toastDeleted', { id: packId }), 'info');
  };

  const handleToggleVoiceEnabled = async (nextEnabled: boolean) => {
    await updateVoiceSettings({ enabled: nextEnabled });
    showToast(
      nextEnabled ? t('voice.toastEnabled') : t('voice.toastDisabled'),
      'info',
    );
  };

  const handleSelectVoiceMode = async (nextMode: VoiceEngineMode) => {
    await updateVoiceSettings({ mode: nextMode });
  };

  const handleSaveVoiceConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setVoiceSaving(true);
    try {
      await updateVoiceSettings({
        language: voiceLanguage.trim() || 'auto',
        localModel: voiceLocalModel.trim() || 'small',
        localEndpoint: voiceLocalEndpoint.trim(),
        localCommand: voiceLocalCommand.trim(),
        apiEndpoint:
          voiceApiEndpoint.trim() ||
          'https://api.openai.com/v1/audio/transcriptions',
        apiModel: voiceApiModel.trim() || 'whisper-1',
        ...(voiceApiKeyDraft.trim() ? { apiKey: voiceApiKeyDraft.trim() } : {}),
      });
      setVoiceApiKeyDraft('');
      showToast(t('voice.toastSaved'), 'success');
      const bridge = getDesktopBridge();
      if (typeof bridge.detectLocalVoice === 'function') {
        void bridge
          .detectLocalVoice()
          .then((res) => setLocalVoiceDetection(res))
          .catch(() => {});
      }
    } finally {
      setVoiceSaving(false);
    }
  };

  const handleClearVoiceApiKey = async () => {
    await updateVoiceSettings({ apiKey: '' });
    setVoiceApiKeyDraft('');
    showToast(t('voice.toastApiKeyCleared'), 'info');
  };

  const handleDetectLocalVoice = async () => {
    const bridge = getDesktopBridge();
    if (typeof bridge.detectLocalVoice !== 'function') return;
    setDetectingLocalVoice(true);
    try {
      const res = await bridge.detectLocalVoice();
      setLocalVoiceDetection(res);
    } finally {
      setDetectingLocalVoice(false);
    }
  };

  if (!settingsModalOpen) return null;

  const activeServer = servers[selectedServerId];
  const serverInfo = activeServer?.state?.server;
  const builtinOptions = localeOptions.filter((o) => o.isBuiltin);
  const customOnlyOptions = localeOptions.filter((o) => !o.isBuiltin);
  const installedCustomPacks = Object.values(customPacks).sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  const mainNavTabs: Array<[SettingsTab, string, typeof Sliders]> = [
    ['appearance', t('settings.tabAppearance'), Sliders],
    ['voice', t('settings.tabVoice'), Mic],
    ['servers', t('settings.tabServers'), Link2],
    ['shortcuts', t('settings.tabShortcuts'), Keyboard],
  ];

  // Build unified saved connection profile list (includes active entry if test/demo seeded it directly)
  const connectionProfiles: ServerProfile[] = (() => {
    const seen = new Set<string>();
    const out: ServerProfile[] = [];
    for (const p of savedProfiles) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        out.push(p);
      }
    }
    for (const sid of serverOrder) {
      const entry = servers[sid];
      if (entry && !seen.has(sid)) {
        seen.add(sid);
        out.push(entry.profile);
      }
    }
    if (activeServer && !seen.has(activeServer.profile.id)) {
      seen.add(activeServer.profile.id);
      out.push(activeServer.profile);
    }
    return out;
  })();

  const formatProfileTarget = (p: ServerProfile): string => {
    if (p.kind === 'ssh' && p.ssh) {
      const host = p.ssh.alias || p.ssh.hostName;
      const userPrefix = p.ssh.user ? `${p.ssh.user}@` : '';
      return `${userPrefix}${host}`;
    }
    if (p.url) return p.url;
    return p.kind === 'local' ? '127.0.0.1:17830' : '';
  };

  const handleSwitchProfile = (profile: ServerProfile) => {
    const isAlreadyConnected =
      activeServerId === profile.id &&
      servers[profile.id]?.connectionStatus === 'connected';
    if (isAlreadyConnected) return;
    void switchServer(profile).catch(() => {});
  };

  return (
    <div
      className="modal-backdrop settings-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          setSettingsModalOpen(false);
        }
      }}
    >
      <div
        className="modal-card settings-center-card"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.dialogAria')}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setSettingsModalOpen(false);
          }
        }}
      >
        <div className="sidebar-title-row settings-center-header">
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontWeight: 600,
              fontSize: 14,
            }}
          >
            <Sliders size={15} style={{ color: 'var(--accent)' }} />
            <span>{t('settings.title')}</span>
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={t('settings.closeAria')}
            onClick={() => setSettingsModalOpen(false)}
          >
            <X size={14} />
          </button>
        </div>

        <div className="settings-center-body">
          <nav
            className="settings-center-nav"
            role="tablist"
            aria-label={t('settings.navAria')}
          >
            {mainNavTabs.map(([tab, label, Icon]) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={settingsTab === tab}
                className={`settings-nav-btn ${settingsTab === tab ? 'active' : ''}`}
                onClick={() => setSettingsTab(tab)}
              >
                <Icon size={14} />
                <span>{label}</span>
              </button>
            ))}

            <div className="settings-nav-spacer" />
            <div className="settings-nav-divider" />

            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === 'about'}
              className={`settings-nav-btn ${settingsTab === 'about' ? 'active' : ''}`}
              onClick={() => setSettingsTab('about')}
            >
              <Info size={14} />
              <span>{t('settings.tabAbout')}</span>
            </button>
          </nav>

          <div
            ref={contentRef}
            className="settings-center-content"
            role="tabpanel"
            data-testid="settings-center-content"
          >
            {settingsTab === 'appearance' && (
              <div className="settings-pane-stack">
                <section className="settings-section">
                  <div className="settings-section-title">{t('settings.themeTitle')}</div>
                  <div
                    className="segmented"
                    role="radiogroup"
                    aria-label={t('settings.themeGroupAria')}
                  >
                    {(
                      [
                        ['dark', t('settings.themeDark'), Moon],
                        ['light', t('settings.themeLight'), Sun],
                        ['system', t('settings.themeSystem'), Monitor],
                      ] as Array<[ThemePreference, string, typeof Moon]>
                    ).map(([val, label, Icon]) => (
                      <button
                        key={val}
                        type="button"
                        role="radio"
                        aria-checked={themePreference === val}
                        className={themePreference === val ? 'active' : ''}
                        onClick={() => setThemePreference(val)}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 5,
                        }}
                      >
                        <Icon size={12} />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>
                </section>

                {/* Language & Custom Locale Mapping */}
                <section
                  className="settings-section"
                  data-testid="settings-language-section"
                >
                  <div className="sidebar-title-row">
                    <span
                      className="settings-section-title"
                      style={{
                        marginBottom: 0,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <Languages size={13} style={{ color: 'var(--accent)' }} />
                      <span>{t('language.sectionTitle')}</span>
                    </span>
                    <span className="tag mono">{locale}</span>
                  </div>

                  <div className="settings-lang-row">
                    <select
                      className="input settings-lang-select"
                      aria-label={t('language.selectorAria')}
                      value={locale}
                      onChange={(e) => setLocale(e.target.value)}
                    >
                      <optgroup label={t('language.builtinGroup')}>
                        {builtinOptions.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.name} ({opt.id})
                            {opt.hasOverride ? ` · ${t('language.badgeOverride')}` : ''}
                          </option>
                        ))}
                      </optgroup>
                      {customOnlyOptions.length > 0 && (
                        <optgroup label={t('language.customGroup')}>
                          {customOnlyOptions.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.name} ({opt.id})
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  </div>

                  <div className="settings-action-wrap">
                    <button
                      type="button"
                      className="btn btn-sm"
                      title={t('language.exportTemplateTitle')}
                      onClick={() => handleExportLocale(locale)}
                    >
                      <Download size={12} />
                      <span>{t('language.exportTemplate')}</span>
                    </button>

                    <button
                      type="button"
                      className={`btn btn-sm ${importOpen ? 'btn-primary' : ''}`}
                      aria-expanded={importOpen}
                      onClick={() => {
                        setImportOpen((v) => !v);
                        setImportError('');
                      }}
                    >
                      <Upload size={12} />
                      <span>
                        {importOpen
                          ? t('language.importCancel')
                          : t('language.importToggle')}
                      </span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      title={t('language.syncDaemonTitle')}
                      disabled={syncingDaemon}
                      onClick={() => void handleSyncDaemonLocales()}
                    >
                      <RefreshCw size={12} />
                      <span>{t('language.syncDaemon')}</span>
                    </button>
                  </div>

                  <div className="settings-lang-hint">{t('language.fallbackHint')}</div>

                  {importOpen && (
                    <form
                      className="settings-lang-import-form"
                      data-testid="language-import-form"
                      onSubmit={(e) => void handleSaveCustomLocale(e)}
                    >
                      <div className="sidebar-title-row">
                        <span style={{ fontSize: 12, fontWeight: 600 }}>
                          {t('language.importPanelTitle')}
                        </span>
                        <div>
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept=".json,application/json"
                            aria-label={t('language.uploadFileBtn')}
                            style={{ display: 'none' }}
                            onChange={(e) => void handleFileUpload(e)}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => fileInputRef.current?.click()}
                          >
                            <Upload size={11} />
                            <span>{t('language.uploadFileBtn')}</span>
                          </button>
                        </div>
                      </div>

                      <div className="settings-lang-form-grid">
                        <label className="field-label">
                          <span>{t('language.localeIdLabel')}</span>
                          <input
                            className="input mono"
                            placeholder={t('language.localeIdPlaceholder')}
                            value={importLocaleId}
                            onChange={(e) => setImportLocaleId(e.target.value)}
                          />
                        </label>

                        <label className="field-label">
                          <span>{t('language.displayNameLabel')}</span>
                          <input
                            className="input"
                            placeholder={t('language.displayNamePlaceholder')}
                            value={importDisplayName}
                            onChange={(e) => setImportDisplayName(e.target.value)}
                          />
                        </label>
                      </div>

                      <label className="field-label">
                        <span>{t('language.baseLocaleLabel')}</span>
                        <select
                          className="input"
                          value={importBaseLocale}
                          onChange={(e) =>
                            setImportBaseLocale(e.target.value as BuiltinLocaleId)
                          }
                        >
                          {BUILTIN_LOCALES.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.nativeName} ({b.id})
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="field-label">
                        <span>{t('language.jsonContentLabel')}</span>
                        <textarea
                          className="input mono settings-lang-textarea"
                          rows={5}
                          placeholder={t('language.jsonContentPlaceholder')}
                          value={importJsonText}
                          onChange={(e) => {
                            setImportJsonText(e.target.value);
                            if (importError) setImportError('');
                          }}
                        />
                      </label>

                      <label className="settings-checkbox-row">
                        <input
                          type="checkbox"
                          checked={importApplyNow}
                          onChange={(e) => setImportApplyNow(e.target.checked)}
                        />
                        <span>{t('language.applyNow')}</span>
                      </label>

                      {importError && (
                        <div
                          role="alert"
                          style={{ fontSize: 11.5, color: 'var(--red)' }}
                        >
                          {importError}
                        </div>
                      )}

                      <div
                        style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}
                      >
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setImportOpen(false);
                            setImportError('');
                          }}
                        >
                          {t('common.cancel')}
                        </button>
                        <button
                          type="submit"
                          className="btn btn-sm btn-primary"
                          disabled={savingPack}
                        >
                          {savingPack
                            ? t('language.savingPack')
                            : t('language.savePack')}
                        </button>
                      </div>
                    </form>
                  )}

                  {installedCustomPacks.length > 0 && (
                    <div className="settings-lang-custom-list">
                      <div className="settings-lang-custom-heading">
                        {t('language.customListTitle', {
                          count: installedCustomPacks.length,
                        })}
                      </div>
                      {installedCustomPacks.map((pack) => {
                        const isOverride = isBuiltinLocale(pack.id);
                        const isActive = locale === pack.id;
                        const keyCount = Object.keys(pack.messages).length;
                        return (
                          <div
                            key={pack.id}
                            className={`settings-server-row ${isActive ? 'active' : ''}`}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                flexWrap: 'wrap',
                                minWidth: 0,
                              }}
                            >
                              <strong>{pack.name}</strong>
                              <span className="tag mono">{pack.id}</span>
                              <span className="tag">
                                {isOverride
                                  ? t('language.badgeOverride')
                                  : t('language.badgeCustom')}
                              </span>
                              <span className="tag mono">
                                {t('language.keysCount', { count: keyCount })}
                              </span>
                              <span className="tag">
                                {pack.source === 'daemon' || pack.source === 'synced'
                                  ? t('language.badgeDaemon')
                                  : t('language.badgeLocal')}
                              </span>
                            </div>
                            <div
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                flexShrink: 0,
                              }}
                            >
                              {isActive ? (
                                <span className="tag ok">{t('language.activeTag')}</span>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => setLocale(pack.id)}
                                >
                                  {t('language.useLocale')}
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                aria-label={t('language.exportPackAria', { id: pack.id })}
                                title={t('common.export')}
                                onClick={() => handleExportLocale(pack.id)}
                              >
                                <Download size={12} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                aria-label={t('language.deletePackAria', { id: pack.id })}
                                title={t('common.delete')}
                                onClick={() => void handleDeleteCustomPack(pack.id)}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section className="settings-section">
                  <div className="settings-section-title">{t('settings.layoutTitle')}</div>
                  <div className="settings-toggle-grid">
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={leftSidebarOpen}
                        onChange={(e) => setLeftSidebarOpen(e.target.checked)}
                      />
                      <span>{t('settings.toggleLeftSidebar')}</span>
                    </label>
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={rightInspectorOpen}
                        onChange={(e) => setRightInspectorOpen(e.target.checked)}
                      />
                      <span>{t('settings.toggleRightInspector')}</span>
                    </label>
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={outlineOpen}
                        onChange={(e) => setOutlineOpen(e.target.checked)}
                      />
                      <span>{t('settings.toggleOutline')}</span>
                    </label>
                    <label className="settings-checkbox-row">
                      <input
                        type="checkbox"
                        checked={focusOnly}
                        onChange={(e) => setFocusOnly(e.target.checked)}
                      />
                      <span>{t('settings.toggleFocusOnly')}</span>
                    </label>
                  </div>
                </section>

                <section className="settings-section">
                  <div className="settings-section-title">
                    {t('settings.terminalTitle')}
                  </div>
                  <div
                    className="segmented"
                    style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}
                    role="radiogroup"
                    aria-label={t('settings.terminalGroupAria')}
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={preferredTerminalMode === 'bottom'}
                      className={preferredTerminalMode === 'bottom' ? 'active' : ''}
                      onClick={() => setPreferredTerminalMode('bottom')}
                    >
                      {t('settings.terminalBottom')}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={preferredTerminalMode === 'split'}
                      className={preferredTerminalMode === 'split' ? 'active' : ''}
                      onClick={() => setPreferredTerminalMode('split')}
                    >
                      {t('settings.terminalSplit')}
                    </button>
                  </div>
                </section>

                <section
                  className="settings-section"
                  data-testid="settings-send-shortcut-section"
                >
                  <div className="settings-section-title">
                    {t('settings.sendShortcutTitle')}
                  </div>
                  <div
                    className="segmented"
                    style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}
                    role="radiogroup"
                    aria-label={t('settings.sendShortcutGroupAria')}
                  >
                    {(
                      [
                        ['enter', t('settings.sendShortcutEnter')],
                        ['mod_enter', t('settings.sendShortcutModEnter')],
                      ] as Array<[SendShortcutMode, string]>
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        role="radio"
                        aria-checked={sendShortcut === val}
                        className={sendShortcut === val ? 'active' : ''}
                        onClick={() => setSendShortcut(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="settings-lang-hint">{t('settings.sendShortcutHint')}</div>
                </section>
              </div>
            )}

            {settingsTab === 'voice' && (
              <div className="settings-pane-stack" data-testid="voice-settings-pane">
                <section className="settings-section">
                  <div className="settings-section-title">{t('voice.sectionTitle')}</div>
                  <label className="settings-checkbox-row voice-master-toggle">
                    <input
                      type="checkbox"
                      checked={voiceSettings.enabled}
                      onChange={(e) => void handleToggleVoiceEnabled(e.target.checked)}
                    />
                    <span>
                      <strong>{t('voice.enableLabel')}</strong>
                      <span className="voice-toggle-desc">{t('voice.enableHint')}</span>
                    </span>
                  </label>
                </section>

                <section className="settings-section">
                  <div className="settings-section-title">{t('voice.engineSectionTitle')}</div>
                  <div
                    className="voice-mode-grid"
                    role="radiogroup"
                    aria-label={t('voice.engineGroupAria')}
                  >
                    {(
                      [
                        ['local', t('voice.modeLocalTitle'), t('voice.modeLocalDesc')],
                        ['api', t('voice.modeApiTitle'), t('voice.modeApiDesc')],
                        ['cli', t('voice.modeCliTitle'), t('voice.modeCliDesc')],
                      ] as Array<[VoiceEngineMode, string, string]>
                    ).map(([m, label, desc]) => (
                      <button
                        key={m}
                        type="button"
                        role="radio"
                        aria-checked={voiceSettings.mode === m}
                        className={`voice-mode-card ${voiceSettings.mode === m ? 'active' : ''}`}
                        onClick={() => void handleSelectVoiceMode(m)}
                      >
                        <div className="voice-mode-card-title">
                          <span>{label}</span>
                          {voiceSettings.mode === m && (
                            <Check size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          )}
                        </div>
                        <div className="voice-mode-card-desc">{desc}</div>
                      </button>
                    ))}
                  </div>
                </section>

                {voiceSettings.mode !== 'cli' && (
                  <form className="settings-section voice-config-form" onSubmit={(e) => void handleSaveVoiceConfig(e)}>
                    <div className="voice-field-row">
                      <label className="voice-field-label" htmlFor="voice-lang-select">
                        {t('voice.languageLabel')}
                      </label>
                      <select
                        id="voice-lang-select"
                        className="input"
                        value={voiceLanguage}
                        onChange={(e) => setVoiceLanguage(e.target.value)}
                      >
                        <option value="auto">{t('voice.languageAuto')}</option>
                        <option value="zh">中文 (zh)</option>
                        <option value="en">English (en)</option>
                        <option value="fr">Français (fr)</option>
                        <option value="ru">Русский (ru)</option>
                        <option value="ja">日本語 (ja)</option>
                      </select>
                    </div>

                    {voiceSettings.mode === 'local' && (
                      <>
                        <div className="voice-field-row">
                          <label className="voice-field-label" htmlFor="voice-local-model">
                            {t('voice.localModelLabel')}
                          </label>
                          <input
                            id="voice-local-model"
                            className="input mono"
                            value={voiceLocalModel}
                            placeholder="small / base / medium / large-v3-turbo"
                            onChange={(e) => setVoiceLocalModel(e.target.value)}
                          />
                        </div>

                        <div className="voice-field-row">
                          <label className="voice-field-label" htmlFor="voice-local-endpoint">
                            {t('voice.localEndpointLabel')}
                          </label>
                          <input
                            id="voice-local-endpoint"
                            className="input mono"
                            value={voiceLocalEndpoint}
                            placeholder="http://127.0.0.1:8000/v1/audio/transcriptions"
                            onChange={(e) => setVoiceLocalEndpoint(e.target.value)}
                          />
                        </div>

                        <div className="voice-field-row">
                          <label className="voice-field-label" htmlFor="voice-local-cmd">
                            {t('voice.localCommandLabel')}
                          </label>
                          <input
                            id="voice-local-cmd"
                            className="input mono"
                            value={voiceLocalCommand}
                            placeholder="whisper-cli -m ~/.cache/whisper/ggml-small.bin -f {file}"
                            onChange={(e) => setVoiceLocalCommand(e.target.value)}
                          />
                        </div>

                        <div className="voice-detect-box">
                          <div className="sidebar-title-row">
                            <span className="voice-field-label">{t('voice.localDetectTitle')}</span>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={detectingLocalVoice}
                              onClick={() => void handleDetectLocalVoice()}
                            >
                              <RefreshCw size={11} />
                              <span>{t('voice.localDetectBtn')}</span>
                            </button>
                          </div>
                          {localVoiceDetection && localVoiceDetection.backends.length > 0 ? (
                            <div className="voice-detect-tags">
                              {localVoiceDetection.backends.map((b) => (
                                <span key={b.id} className="tag ok mono" title={b.path || ''}>
                                  {b.label}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <div className="settings-lang-hint">
                              {localVoiceDetection?.hint || t('voice.localDetectEmpty')}
                            </div>
                          )}
                        </div>
                      </>
                    )}

                    {voiceSettings.mode === 'api' && (
                      <>
                        <div className="voice-field-row">
                          <label className="voice-field-label" htmlFor="voice-api-endpoint">
                            {t('voice.apiEndpointLabel')}
                          </label>
                          <input
                            id="voice-api-endpoint"
                            className="input mono"
                            value={voiceApiEndpoint}
                            placeholder="https://api.openai.com/v1/audio/transcriptions"
                            onChange={(e) => setVoiceApiEndpoint(e.target.value)}
                          />
                        </div>

                        <div className="voice-field-row">
                          <label className="voice-field-label" htmlFor="voice-api-model">
                            {t('voice.apiModelLabel')}
                          </label>
                          <input
                            id="voice-api-model"
                            className="input mono"
                            value={voiceApiModel}
                            placeholder="whisper-1 / gpt-4o-mini-transcribe"
                            onChange={(e) => setVoiceApiModel(e.target.value)}
                          />
                        </div>

                        <div className="voice-field-row">
                          <label className="voice-field-label" htmlFor="voice-api-key">
                            {t('voice.apiKeyLabel')}
                          </label>
                          <div className="voice-key-input-row">
                            <input
                              id="voice-api-key"
                              type="password"
                              autoComplete="off"
                              className="input mono"
                              value={voiceApiKeyDraft}
                              placeholder={
                                voiceSettings.hasApiKey
                                  ? t('voice.apiKeyConfiguredPlaceholder', {
                                      mask: voiceSettings.apiKeyMask,
                                    })
                                  : t('voice.apiKeyPlaceholder')
                              }
                              onChange={(e) => setVoiceApiKeyDraft(e.target.value)}
                            />
                            {voiceSettings.hasApiKey && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => void handleClearVoiceApiKey()}
                              >
                                {t('voice.apiKeyClear')}
                              </button>
                            )}
                          </div>
                          <div className="settings-lang-hint">
                            {voiceSettings.hasApiKey
                              ? t('voice.apiKeySavedHint', { mask: voiceSettings.apiKeyMask })
                              : t('voice.apiKeySecurityHint')}
                          </div>
                        </div>
                      </>
                    )}

                    <div className="voice-form-actions">
                      <button
                        type="submit"
                        className="btn btn-sm btn-primary"
                        disabled={voiceSaving}
                      >
                        {t('voice.saveConfig')}
                      </button>
                    </div>
                  </form>
                )}

                {voiceSettings.mode === 'cli' && (
                  <section className="settings-section">
                    <div className="settings-lang-hint">{t('voice.modeCliDetailHint')}</div>
                  </section>
                )}
              </div>
            )}

            {settingsTab === 'servers' && (
              <div className="settings-pane-stack">
                {/* Active Single Secretary Connection Card */}
                <section
                  className="settings-section"
                  data-testid="settings-active-connection"
                >
                  <div className="sidebar-title-row">
                    <span className="settings-section-title" style={{ marginBottom: 0 }}>
                      {t('settings.connectionActiveTitle')}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!activeServer}
                      onClick={() => void refreshActiveServer()}
                    >
                      <RefreshCw size={12} />
                      <span>{t('settings.serversRefresh')}</span>
                    </button>
                  </div>

                  {activeServer ? (
                    <div className="settings-active-conn-card">
                      <div className="settings-active-conn-main">
                        <div className="settings-active-conn-name">
                          {isRemoteServerProfile(activeServer.profile) ? (
                            <Globe size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          ) : (
                            <Server size={14} style={{ color: 'var(--green)', flexShrink: 0 }} />
                          )}
                          <strong>{activeServer.profile.name}</strong>
                          <span className="tag mono">{activeServer.profile.kind}</span>
                          <span
                            className={`tag ${
                              activeServer.connectionStatus === 'connected'
                                ? 'ok'
                                : activeServer.connectionStatus === 'error'
                                  ? 'warn'
                                  : ''
                            }`}
                          >
                            {t(`conn.${activeServer.connectionStatus}`)}
                          </span>
                        </div>
                        {formatProfileTarget(activeServer.profile) && (
                          <div className="settings-active-conn-detail mono">
                            {formatProfileTarget(activeServer.profile)}
                          </div>
                        )}
                        {activeServer.error && (
                          <div className="settings-active-conn-error">
                            {activeServer.error}
                          </div>
                        )}
                      </div>
                      {activeServer.connectionStatus === 'error' && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => void switchServer(activeServer.profile).catch(() => {})}
                        >
                          {t('settings.connectionRetry')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="settings-lang-hint">
                      {t('settings.connectionNoneActive')}
                    </div>
                  )}
                </section>

                {/* Saved Connection Profiles (switch switches the single active secretary) */}
                <section className="settings-section" data-testid="settings-profile-list">
                  <div className="sidebar-title-row">
                    <span className="settings-section-title" style={{ marginBottom: 0 }}>
                      {t('settings.serversConnected', { count: connectionProfiles.length })}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => {
                        setSettingsModalOpen(false);
                        setAddServerModalOpen(true);
                      }}
                    >
                      <Plus size={12} />
                      <span>{t('settings.serversAddSsh')}</span>
                    </button>
                  </div>

                  <div className="settings-lang-hint" style={{ marginTop: 2, marginBottom: 8 }}>
                    {t('settings.connectionSingleHint')}
                  </div>

                  <div className="settings-server-list">
                    {connectionProfiles.map((profile) => {
                      const sid = profile.id;
                      const runtimeEntry = servers[sid];
                      const isCurrent =
                        activeServerId === sid ||
                        (!activeServerId && selectedServerId === sid);
                      const isEditing = renamingServerId === sid;
                      const targetDesc = formatProfileTarget(profile);
                      const canRemove = profile.kind !== 'local' && profile.kind !== 'demo';

                      if (isEditing) {
                        return (
                          <div
                            key={sid}
                            className={`settings-server-row editing ${
                              isCurrent ? 'active' : ''
                            }`}
                          >
                            <div className="settings-server-rename-form">
                              <Server
                                size={13}
                                style={{ color: 'var(--text-muted)', flexShrink: 0 }}
                              />
                              <input
                                ref={renameInputRef}
                                className="input settings-server-rename-input"
                                aria-label={t('settings.serversRenameInputAria')}
                                placeholder={t('settings.serversRenamePlaceholder')}
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void commitRenameServer(sid);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    cancelRenameServer();
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                aria-label={t('settings.serversRenameSaveAria')}
                                title={t('settings.serversRenameSaveTitle')}
                                onClick={() => void commitRenameServer(sid)}
                              >
                                <Check size={12} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                aria-label={t('settings.serversRenameCancelAria')}
                                title={t('settings.serversRenameCancelTitle')}
                                onClick={cancelRenameServer}
                              >
                                <X size={12} />
                              </button>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={sid}
                          className={`settings-server-row interactive ${
                            isCurrent ? 'active' : ''
                          }`}
                        >
                          <button
                            type="button"
                            className="settings-server-select-btn"
                            onClick={() => handleSwitchProfile(profile)}
                          >
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 7,
                                minWidth: 0,
                              }}
                            >
                              {isRemoteServerProfile(profile) ? (
                                <Globe
                                  size={13}
                                  style={{ color: 'var(--accent)', flexShrink: 0 }}
                                />
                              ) : (
                                <Server
                                  size={13}
                                  style={{ color: 'var(--text-muted)', flexShrink: 0 }}
                                />
                              )}
                              <strong className="settings-server-name">
                                {profile.name}
                              </strong>
                              <span className="tag mono">{profile.kind}</span>
                              {targetDesc && (
                                <span
                                  className="mono settings-server-target"
                                  title={targetDesc}
                                >
                                  {targetDesc}
                                </span>
                              )}
                            </span>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                flexShrink: 0,
                              }}
                            >
                              {isCurrent ? (
                                <>
                                  <span className="tag ok">
                                    {t('settings.serversCurrentView')}
                                  </span>
                                  {runtimeEntry && (
                                    <span
                                      className={`tag ${
                                        runtimeEntry.connectionStatus === 'connected'
                                          ? 'ok'
                                          : runtimeEntry.connectionStatus === 'error'
                                            ? 'warn'
                                            : ''
                                      }`}
                                    >
                                      {t(`conn.${runtimeEntry.connectionStatus}`)}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <span className="tag">
                                  {t('settings.connectionSwitchAction')}
                                </span>
                              )}
                            </span>
                          </button>

                          <button
                            type="button"
                            className="btn btn-ghost btn-sm settings-server-rename-btn"
                            aria-label={t('settings.serversRenameBtnAria', {
                              name: profile.name,
                            })}
                            title={t('settings.serversRenameBtnTitle')}
                            onClick={(e) => {
                              e.stopPropagation();
                              startRenameServer(sid, profile.name);
                            }}
                          >
                            <Pencil size={12} />
                          </button>

                          {canRemove && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm settings-server-delete-btn"
                              aria-label={t('settings.serversRemoveBtnAria', {
                                name: profile.name,
                              })}
                              title={t('settings.serversRemoveBtnTitle')}
                              onClick={(e) => {
                                e.stopPropagation();
                                void removeServer(sid);
                              }}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>

                <section className="settings-section">
                  <div className="sidebar-title-row settings-demo-row">
                    <div>
                      <div
                        className="settings-section-title"
                        style={{
                          marginBottom: 2,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <Sparkles size={13} style={{ color: 'var(--purple)' }} />
                        <span>{t('settings.demoTitle')}</span>
                        {mode === 'demo' && (
                          <span className="demo-chip">{t('common.enabled')}</span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        {t('settings.demoDesc')}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={mode === 'demo'}
                      aria-label={
                        mode === 'demo'
                          ? t('settings.demoTurnOffAria')
                          : t('settings.demoTurnOnAria')
                      }
                      className={`settings-switch ${mode === 'demo' ? 'checked' : ''}`}
                      onClick={() => void toggleDemoMode()}
                    >
                      <span className="settings-switch-thumb" />
                    </button>
                  </div>
                </section>
              </div>
            )}

            {settingsTab === 'shortcuts' && (
              <div className="settings-pane-stack">
                <section
                  className="settings-section"
                  data-testid="settings-send-shortcut-section"
                >
                  <div className="settings-section-title">
                    {t('settings.sendShortcutTitle')}
                  </div>
                  <div
                    className="segmented"
                    style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}
                    role="radiogroup"
                    aria-label={t('settings.sendShortcutGroupAria')}
                  >
                    {(
                      [
                        ['enter', t('settings.sendShortcutEnter')],
                        ['mod_enter', t('settings.sendShortcutModEnter')],
                      ] as Array<[SendShortcutMode, string]>
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        role="radio"
                        aria-checked={sendShortcut === val}
                        className={sendShortcut === val ? 'active' : ''}
                        onClick={() => setSendShortcut(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="settings-lang-hint">{t('settings.sendShortcutHint')}</div>
                </section>

                {shortcutGroups.map((group) => (
                  <section key={group.title} className="settings-section">
                    <div className="settings-section-title">{group.title}</div>
                    <div className="shortcut-table">
                      {group.items.map((item) => (
                        <div key={`${item.keys}-${item.desc}`} className="shortcut-row">
                          <span className="kbd">{item.keys}</span>
                          <span>{item.desc}</span>
                        </div>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}

            {settingsTab === 'about' && (
              <div className="settings-pane-stack">
                <section className="settings-section" style={{ fontSize: 12.5 }}>
                  <div className="settings-section-title">{t('settings.aboutTitle')}</div>
                  <div className="shortcut-table">
                    <div className="shortcut-row">
                      <span style={{ color: 'var(--text-muted)' }}>
                        {t('settings.aboutVersion')}
                      </span>
                      <span className="mono">{appInfo?.version || '0.1.0'}</span>
                    </div>
                    <div className="shortcut-row">
                      <span style={{ color: 'var(--text-muted)' }}>
                        {t('settings.aboutRuntime')}
                      </span>
                      <span className="mono">
                        {appInfo
                          ? `Electron ${appInfo.electronVersion} (${appInfo.platform})`
                          : 'Web / Renderer Mode'}
                      </span>
                    </div>
                    {serverInfo && (
                      <div className="shortcut-row">
                        <span style={{ color: 'var(--text-muted)' }}>
                          {t('settings.aboutNode')}
                        </span>
                        <span className="mono">
                          {serverInfo.hostname} · API {serverInfo.version}
                        </span>
                      </div>
                    )}
                  </div>
                </section>

                <section className="settings-section" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                  <div className="settings-section-title">
                    {t('settings.aboutTmuxTitle')}
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>
                    {t('settings.aboutTmuxDesc')}
                  </div>
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
