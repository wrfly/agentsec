import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  ArrowUp,
  ChevronDown,
  CornerUpLeft,
  Loader2,
  Mic,
  Paperclip,
  Plus,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { DaemonHttpError } from '../api/client';
import { useI18n } from '../i18n';
import {
  formatReplyQuoteMessage,
  rememberReplySourceHint,
  summarizeReplyText,
} from '../review/replyQuote';
import {
  getSessionPromptDialog,
  hasActiveSessionDialog,
  modelCatalogCacheKey,
  normalizeCatalogEngine,
  sessionCacheKey,
  useWorkbenchStore,
} from '../store/workbenchStore';
import type {
  ModelCatalogItem,
  SlashCommandItem,
  TuiPromptDialog,
  UploadedAttachment,
} from '../types/protocol';
import {
  extractFilesFromClipboard,
  extractFilesFromDrop,
  uploadAttachmentList,
} from '../utils/attachments';
import {
  ModelPickerPopover,
  computeModelPickerPopoverPosition,
  type ModelPickerPopoverPosition,
} from './ModelPickerPopover';

export const LEGACY_FALLBACK_MODELS: Record<string, ModelCatalogItem[]> = {
  agy: [
    { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
    { id: 'default', label: '默认 (default)' },
  ],
  claude: [
    { id: 'opus', label: 'Claude Opus' },
    { id: 'sonnet', label: 'Claude Sonnet' },
    { id: 'haiku', label: 'Claude Haiku' },
    { id: 'default', label: '默认 (default)' },
  ],
  codex: [
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { id: 'gpt-5.4', label: 'GPT-5.4' },
    { id: 'default', label: '默认 (default)' },
  ],
  cursor: [
    { id: 'auto', label: 'Auto (default)' },
    {
      id: 'gemini-4-neon[context=1m,reasoning_effort=high]',
      label: 'Gemini 4 Neon (1M High)',
    },
    { id: 'gpt-5.6-sol-high', label: 'GPT-5.6 Sol 1M High' },
    { id: 'default', label: '默认 (default)' },
  ],
};

export const FALLBACK_SLASH_COMMANDS: Record<string, SlashCommandItem[]> = {
  agy: [
    { command: '/compact', usage: '/compact', description: 'Compact conversation context', category: 'context', supports_args: false },
    { command: '/clear', usage: '/clear', description: 'Clear conversation and start fresh', category: 'context', supports_args: false },
    { command: '/model', usage: '/model <name>', description: 'Switch active session model', category: 'model', supports_args: true },
    { command: '/voice', usage: '/voice', description: 'Start native voice input', category: 'voice', supports_args: true },
    { command: '/voice dictate', usage: '/voice dictate', description: 'Start microphone dictation', category: 'voice', supports_args: false },
    { command: '/voice live', usage: '/voice live', description: 'Start live voice call', category: 'voice', supports_args: false },
    { command: '/voice stop', usage: '/voice stop', description: 'Stop active voice input', category: 'voice', supports_args: false },
    { command: '/voice mute', usage: '/voice mute', description: 'Toggle microphone mute', category: 'voice', supports_args: false },
    { command: '/status', usage: '/status', description: 'Show session status and quota', category: 'info', supports_args: false },
    { command: '/cost', usage: '/cost', description: 'Show usage and cost', category: 'info', supports_args: false },
    { command: '/plan', usage: '/plan', description: 'Enter planning mode', category: 'mode', supports_args: true },
    { command: '/review', usage: '/review', description: 'Review current changes', category: 'workflow', supports_args: true },
    { command: '/settings', usage: '/settings', description: 'Open CLI settings', category: 'config', supports_args: false },
    { command: '/help', usage: '/help', description: 'Show available CLI commands', category: 'info', supports_args: false },
  ],
  claude: [
    { command: '/compact', usage: '/compact', description: 'Compact conversation context', category: 'context', supports_args: true },
    { command: '/clear', usage: '/clear', description: 'Clear conversation history', category: 'context', supports_args: false },
    { command: '/model', usage: '/model <name>', description: 'Switch active session model', category: 'model', supports_args: true },
    { command: '/voice', usage: '/voice', description: 'Toggle native voice dictation', category: 'voice', supports_args: false },
    { command: '/status', usage: '/status', description: 'Show session status', category: 'info', supports_args: false },
    { command: '/cost', usage: '/cost', description: 'Show token usage and cost', category: 'info', supports_args: false },
    { command: '/context', usage: '/context', description: 'Inspect context window usage', category: 'context', supports_args: false },
    { command: '/plan', usage: '/plan', description: 'Toggle planning mode', category: 'mode', supports_args: true },
    { command: '/review', usage: '/review', description: 'Review current changes', category: 'workflow', supports_args: true },
    { command: '/memory', usage: '/memory', description: 'Inspect or edit memory files', category: 'config', supports_args: false },
    { command: '/mcp', usage: '/mcp', description: 'Show MCP server status', category: 'info', supports_args: false },
    { command: '/settings', usage: '/settings', description: 'Open CLI settings', category: 'config', supports_args: false },
    { command: '/help', usage: '/help', description: 'Show available CLI commands', category: 'info', supports_args: false },
  ],
  codex: [
    { command: '/compact', usage: '/compact', description: 'Compact conversation context', category: 'context', supports_args: false },
    { command: '/clear', usage: '/clear', description: 'Clear conversation and start fresh', category: 'context', supports_args: false },
    { command: '/model', usage: '/model <name>', description: 'Switch active session model', category: 'model', supports_args: true },
    { command: '/status', usage: '/status', description: 'Show session status and limits', category: 'info', supports_args: false },
    { command: '/review', usage: '/review', description: 'Review workspace changes', category: 'workflow', supports_args: true },
    { command: '/diff', usage: '/diff', description: 'Show git diff summary', category: 'workflow', supports_args: false },
    { command: '/plan', usage: '/plan', description: 'Switch into planning mode', category: 'mode', supports_args: true },
    { command: '/permissions', usage: '/permissions', description: 'Inspect or change approval policy', category: 'config', supports_args: false },
    { command: '/help', usage: '/help', description: 'Show available CLI commands', category: 'info', supports_args: false },
  ],
  cursor: [
    { command: '/compact', usage: '/compact', description: 'Compact conversation context', category: 'context', supports_args: false },
    { command: '/clear', usage: '/clear', description: 'Clear conversation history', category: 'context', supports_args: false },
    { command: '/model', usage: '/model <name>', description: 'Switch active session model', category: 'model', supports_args: true },
    { command: '/status', usage: '/status', description: 'Show session status', category: 'info', supports_args: false },
    { command: '/plan', usage: '/plan', description: 'Enter planning mode', category: 'mode', supports_args: true },
    { command: '/review', usage: '/review', description: 'Review current changes', category: 'workflow', supports_args: true },
    { command: '/help', usage: '/help', description: 'Show available CLI commands', category: 'info', supports_args: false },
  ],
};

export function formatCompactModelChip(rawModel?: string): string {
  const m = (rawModel || '').trim();
  if (!m) return 'default';
  const low = m.toLowerCase();
  if (low === 'gemini-pro-orchestrator-neon') return 'Orchestrator (Neon)';
  if (low === 'gemini-pro-orchestrator') return 'Orchestrator (Carbon)';
  const gemMatch = m.match(/^Gemini(?:\s+\d+)?\s+([A-Za-z]+)(?:\s*\(([^)]+)\))?$/i);
  if (gemMatch) {
    return gemMatch[2] ? `${gemMatch[1]} (${gemMatch[2]})` : gemMatch[1];
  }
  const slugMatch = m.match(/^gemini-(?:\d+-)?([a-z]+)-([a-z]+)$/i);
  if (slugMatch) {
    const fam = slugMatch[1][0].toUpperCase() + slugMatch[1].slice(1).toLowerCase();
    const tier =
      slugMatch[2].toLowerCase() === 'xhigh'
        ? 'XHigh'
        : slugMatch[2][0].toUpperCase() + slugMatch[2].slice(1).toLowerCase();
    return `${fam} (${tier})`;
  }
  const agyClaudeMatch = m.match(
    /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)-(xhigh|high|medium|low)$/i,
  );
  if (agyClaudeMatch) {
    const fam =
      agyClaudeMatch[1][0].toUpperCase() + agyClaudeMatch[1].slice(1).toLowerCase();
    const tier =
      agyClaudeMatch[4].toLowerCase() === 'xhigh'
        ? 'XHigh'
        : agyClaudeMatch[4][0].toUpperCase() +
          agyClaudeMatch[4].slice(1).toLowerCase();
    return `${fam} ${agyClaudeMatch[2]}.${agyClaudeMatch[3]} (${tier})`;
  }
  return m;
}

const SLASH_QUERY_RE = /^\/([a-z0-9 _-]*)$/i;
const CLI_VOICE_ENGINES = new Set(['agy', 'claude', 'ttadk']);

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === 'function') {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read audio blob'));
    reader.readAsDataURL(blob);
  });
}

interface ComposerBarProps {
  sessionName: string;
  activeDialog?: TuiPromptDialog | null;
}

export const ComposerBar: React.FC<ComposerBarProps> = ({
  sessionName,
  activeDialog,
}) => {
  const { t } = useI18n();
  const {
    selectedServerId,
    serverEntry,
    turnsResp,
    sessionCommandsResp,
    cliVoiceActive,
    loadingModels,
    modelPickerOpen,
    terminalMode,
    anyModalOverlayOpen,
    replyTarget,
    composerFocusNonce,
    sendShortcut,
    voiceSettings,
    setModelPickerOpen,
    clearReplyTarget,
    fetchEngineModels,
    fetchSessionCommands,
    switchSessionModel,
    sendMessage,
    controlSession,
    toggleCliVoice,
    uploadAttachment,
    showToast,
  } = useWorkbenchStore(
    useShallow((s) => {
      const key = sessionCacheKey(s.selectedServerId, sessionName);
      return {
        selectedServerId: s.selectedServerId,
        serverEntry: s.servers[s.selectedServerId],
        turnsResp: s.turnsCache[key],
        sessionCommandsResp: s.commandsCache[key],
        cliVoiceActive: Boolean(s.voiceActiveBySession[key]),
        loadingModels: s.loadingModels,
        modelPickerOpen: s.modelPickerOpen,
        terminalMode: s.terminalMode,
        anyModalOverlayOpen:
          s.memoryInsightsOpen ||
          s.settingsModalOpen ||
          s.commandPaletteOpen ||
          s.addServerModalOpen ||
          s.simModalOpen ||
          s.helpModalOpen ||
          s.spawnModalOpen,
        replyTarget: s.replyTargetBySession[key] ?? null,
        composerFocusNonce: s.composerFocusNonce,
        sendShortcut: s.sendShortcut,
        voiceSettings: s.voiceSettings,
        setModelPickerOpen: s.setModelPickerOpen,
        clearReplyTarget: s.clearReplyTarget,
        fetchEngineModels: s.fetchEngineModels,
        fetchSessionCommands: s.fetchSessionCommands,
        switchSessionModel: s.switchSessionModel,
        sendMessage: s.sendMessage,
        controlSession: s.controlSession,
        toggleCliVoice: s.toggleCliVoice,
        uploadAttachment: s.uploadAttachment,
        showToast: s.showToast,
      };
    }),
  );

  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [draftConflict, setDraftConflict] = useState(false);
  const [dialogConflict, setDialogConflict] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);

  // Audio recording state for `local` & `api` voice dictation modes
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voiceTranscribing, setVoiceTranscribing] = useState(false);
  const [cliVoiceBusy, setCliVoiceBusy] = useState(false);

  const isComposingRef = useRef(false);
  const isMountedRef = useRef(true);
  const startingRecordingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const capsuleAnchorRef = useRef<HTMLDivElement | null>(null);
  const modelWrapRef = useRef<HTMLDivElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelPopoverRef = useRef<HTMLDivElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const discardRecordingRef = useRef(false);
  const [popoverBounds, setPopoverBounds] = useState<{
    maxHeight?: number;
    maxWidth?: number;
  }>({});
  const [modelPopoverPos, setModelPopoverPos] =
    useState<ModelPickerPopoverPosition | null>(null);

  const cacheKey = sessionCacheKey(selectedServerId, sessionName);
  const sessionMeta = serverEntry?.state?.sessions.find((s) => s.name === sessionName);
  const tuiStatus = turnsResp?.tui_state?.status || 'idle';
  const isActivelyGenerating =
    tuiStatus === 'thinking' || tuiStatus === 'tool' || tuiStatus === 'streaming';

  const resolvedDialog = useMemo<TuiPromptDialog | null>(() => {
    if (activeDialog !== undefined) return activeDialog;
    return sessionMeta
      ? getSessionPromptDialog(sessionMeta, turnsResp)
      : (turnsResp?.tui_state?.prompt_dialog ?? null);
  }, [activeDialog, sessionMeta, turnsResp]);

  const hasActiveDialog = Boolean(
    resolvedDialog || hasActiveSessionDialog(sessionMeta, turnsResp),
  );
  const isQuestionDialog = resolvedDialog?.kind === 'question';
  const prevHasActiveDialogRef = useRef(hasActiveDialog);

  const activeEngine = sessionMeta?.engine || turnsResp?.engine || 'claude';
  const normCatalogEngine = normalizeCatalogEngine(activeEngine);
  const activeModel = turnsResp?.live_model || sessionMeta?.model || '';
  const modelChipText = formatCompactModelChip(activeModel);
  const catalogKey = modelCatalogCacheKey(selectedServerId, normCatalogEngine);
  const dynamicCatalog = useWorkbenchStore((s) => s.modelsCatalogCache[catalogKey]);
  const allEngineModels: ModelCatalogItem[] =
    dynamicCatalog?.models && dynamicCatalog.models.length > 0
      ? dynamicCatalog.models
      : LEGACY_FALLBACK_MODELS[normCatalogEngine].map((m) =>
          m.id === 'default' ? { ...m, label: t('topbar.modelDefaultOption') } : m,
        );

  // Determine whether CLI native `/voice` is eligible on this session
  const serverKind = serverEntry?.profile.kind;
  const isLocalServer = !serverKind || serverKind === 'local' || serverKind === 'demo';
  const isRemoteSession = !isLocalServer || Boolean(sessionMeta?.host);
  const engineSupportsCliVoice = CLI_VOICE_ENGINES.has(String(activeEngine).toLowerCase());
  const cliVoiceSupported = !isRemoteSession && engineSupportsCliVoice;

  const rawSlashCommands: SlashCommandItem[] = useMemo(() => {
    const cached = sessionCommandsResp?.commands;
    if (cached && cached.length > 0) return cached;
    const base =
      FALLBACK_SLASH_COMMANDS[normCatalogEngine] ?? FALLBACK_SLASH_COMMANDS.claude;
    return isRemoteSession ? base.filter((c) => c.category !== 'voice') : base;
  }, [sessionCommandsResp, normCatalogEngine, isRemoteSession]);

  const slashMatch = useMemo(() => {
    if (text.includes('\n')) return null;
    const m = text.match(SLASH_QUERY_RE);
    if (!m) return null;
    return `/${m[1]}`.toLowerCase();
  }, [text]);

  const filteredSlashCommands = useMemo(() => {
    if (!slashMatch) return [];
    const query = slashMatch.trim();
    if (query === '/') return rawSlashCommands;
    const prefixHits: SlashCommandItem[] = [];
    const containsHits: SlashCommandItem[] = [];
    for (const item of rawSlashCommands) {
      const cmd = item.command.toLowerCase();
      if (cmd.startsWith(query)) prefixHits.push(item);
      else if (cmd.includes(query)) containsHits.push(item);
    }
    if (prefixHits.length > 0 || containsHits.length > 0) {
      return [...prefixHits, ...containsHits];
    }
    return rawSlashCommands.filter((item) =>
      item.description.toLowerCase().includes(query.slice(1)),
    );
  }, [slashMatch, rawSlashCommands]);

  const slashMenuOpen =
    !modelPickerOpen &&
    Boolean(slashMatch) &&
    slashDismissedFor !== text &&
    filteredSlashCommands.length > 0;

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatch]);

  useEffect(() => {
    if (slashDismissedFor !== null && slashDismissedFor !== text) {
      setSlashDismissedFor(null);
    }
  }, [text, slashDismissedFor]);

  useEffect(() => {
    if (!slashMatch || !selectedServerId) return;
    if (!sessionCommandsResp) {
      void fetchSessionCommands(selectedServerId, sessionName);
    }
  }, [slashMatch, selectedServerId, sessionName, sessionCommandsResp, fetchSessionCommands]);

  const hasBlockingUpperOverlay = useCallback(() => {
    if (
      anyModalOverlayOpen ||
      modelPickerOpen ||
      slashMenuOpen ||
      voiceRecording ||
      cliVoiceActive ||
      hasActiveDialog
    ) {
      return true;
    }
    if (
      typeof document !== 'undefined' &&
      document.querySelector(
        '[aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], .selection-popover, .selection-annotation-popover, [data-testid="selection-annotation-popover"], .statusbar-server-popover, .chrome-more-popover, .ask-question-dialog, .permission-banner',
      )
    ) {
      return true;
    }
    return false;
  }, [
    anyModalOverlayOpen,
    modelPickerOpen,
    slashMenuOpen,
    voiceRecording,
    cliVoiceActive,
    hasActiveDialog,
  ]);

  const lastFocusNonceRef = useRef(composerFocusNonce);
  useEffect(() => {
    if (composerFocusNonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = composerFocusNonce;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    if (typeof el.setSelectionRange === 'function') {
      try {
        el.setSelectionRange(len, len);
      } catch {
        // ignore selection range errors
      }
    }
  }, [composerFocusNonce]);

  useEffect(() => {
    if (!replyTarget || text) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (isComposingRef.current || e.isComposing || e.keyCode === 229) return;
      if (hasBlockingUpperOverlay()) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        target !== textareaRef.current &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      clearReplyTarget(selectedServerId, sessionName);
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [
    replyTarget,
    text,
    hasBlockingUpperOverlay,
    clearReplyTarget,
    selectedServerId,
    sessionName,
  ]);

  useEffect(() => {
    if (anyModalOverlayOpen && modelPickerOpen) {
      setModelPickerOpen(false);
    }
  }, [anyModalOverlayOpen, modelPickerOpen, setModelPickerOpen]);

  useEffect(() => {
    if (!modelPickerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (modelWrapRef.current && modelWrapRef.current.contains(target)) ||
        (modelPopoverRef.current && modelPopoverRef.current.contains(target))
      ) {
        return;
      }
      setModelPickerOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        setModelPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [modelPickerOpen, setModelPickerOpen]);

  useEffect(() => {
    if (!modelPickerOpen || !selectedServerId) return;
    void fetchEngineModels(selectedServerId, normCatalogEngine);
  }, [modelPickerOpen, selectedServerId, normCatalogEngine, fetchEngineModels]);

  useLayoutEffect(() => {
    if (!modelPickerOpen) {
      setModelPopoverPos(null);
      return;
    }
    const updatePosition = () => {
      const triggerEl = modelTriggerRef.current ?? modelWrapRef.current;
      if (!triggerEl) return;
      const rect = triggerEl.getBoundingClientRect();
      setModelPopoverPos(
        computeModelPickerPopoverPosition(
          rect,
          window.innerWidth,
          window.innerHeight,
        ),
      );
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updatePosition);
      if (capsuleAnchorRef.current) observer.observe(capsuleAnchorRef.current);
      if (modelTriggerRef.current) observer.observe(modelTriggerRef.current);
    }
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      observer?.disconnect();
    };
  }, [modelPickerOpen, terminalMode]);

  useLayoutEffect(() => {
    if (!slashMenuOpen) {
      setPopoverBounds({});
      return;
    }
    const updateBounds = () => {
      const anchor = capsuleAnchorRef.current ?? modelWrapRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const next: { maxHeight?: number; maxWidth?: number } = {};
      if (rect.top > 0) {
        // Reserve space for the topbar (48px) + safety margin (20px) so upward popovers never clip off-screen
        next.maxHeight = Math.max(160, Math.min(420, Math.floor(rect.top - 68)));
      }
      if (rect.width > 0) {
        next.maxWidth = Math.max(240, Math.min(460, Math.floor(rect.width)));
      }
      setPopoverBounds(next);
    };
    updateBounds();
    window.addEventListener('resize', updateBounds);
    return () => {
      window.removeEventListener('resize', updateBounds);
    };
  }, [slashMenuOpen]);

  const stopMediaTracks = useCallback(() => {
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      mediaStreamRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      discardRecordingRef.current = true;
      try {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
          mediaRecorderRef.current.stop();
        }
      } catch {
        // ignore
      }
      stopMediaTracks();
    };
  }, [stopMediaTracks]);

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!el.value) {
      el.style.height = '36px';
      el.style.overflowY = 'hidden';
      return;
    }
    el.style.height = '0px';
    const computed = window.getComputedStyle(el);
    const borderY =
      (parseFloat(computed.borderTopWidth) || 0) +
      (parseFloat(computed.borderBottomWidth) || 0);
    const rawHeight = el.scrollHeight > 0 ? el.scrollHeight + borderY : 36;
    const nextHeight = Math.min(160, Math.max(36, Math.ceil(rawHeight)));
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = rawHeight > 160 ? 'auto' : 'hidden';
  }, []);

  useEffect(() => {
    setDraftConflict(false);
    setDialogConflict(false);
  }, [sessionName]);

  useEffect(() => {
    if (hasActiveDialog) {
      setDraftConflict(false);
    } else if (prevHasActiveDialogRef.current) {
      setDialogConflict(false);
    }
    prevHasActiveDialogRef.current = hasActiveDialog;
  }, [hasActiveDialog]);

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [text, sessionName, syncTextareaHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    const handleResize = () => {
      const nextWidth = el.clientWidth;
      if (nextWidth !== lastWidth) {
        lastWidth = nextWidth;
        syncTextareaHeight();
      }
    };
    window.addEventListener('resize', handleResize);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        handleResize();
      });
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', handleResize);
      observer?.disconnect();
    };
  }, [syncTextareaHeight]);

  const handleSelectModel = async (targetModel: string) => {
    const clean = targetModel.trim();
    if (!clean || switchingModel) return;
    setSwitchingModel(true);
    try {
      await switchSessionModel(clean);
      setModelPickerOpen(false);
    } catch {
      // toast already shown by store
    } finally {
      setSwitchingModel(false);
    }
  };

  const dialogGuardHint = isQuestionDialog
    ? t('composer.dialogActiveQuestionHint')
    : t('composer.dialogActivePermissionHint');

  const handleSend = async (force = false, overrideText?: string) => {
    const rawPayload = overrideText !== undefined ? overrideText : text;
    if (sending || (!rawPayload.trim() && attachments.length === 0)) return;
    if (hasActiveDialog) {
      setDraftConflict(false);
      showToast(dialogGuardHint, 'info');
      return;
    }
    const isSlash = rawPayload.trim().startsWith('/');
    const activeReply = !isSlash && overrideText === undefined ? replyTarget : null;
    const payloadText = activeReply
      ? formatReplyQuoteMessage(activeReply, rawPayload)
      : rawPayload;
    setSending(true);
    try {
      if (activeReply) {
        rememberReplySourceHint(
          cacheKey,
          summarizeReplyText(activeReply.excerpt),
          activeReply.turnId,
        );
      }
      await sendMessage(payloadText, attachments, force ? { force: true } : undefined);
      setText('');
      setAttachments([]);
      if (activeReply) {
        clearReplyTarget(selectedServerId, sessionName);
      }
      setDraftConflict(false);
      setDialogConflict(false);
      setSlashDismissedFor(null);
    } catch (err) {
      if (err instanceof DaemonHttpError && err.status === 409) {
        const isDialogActive =
          err.reason === 'dialog_active' ||
          /\bdialog_active\b/.test(err.body || err.message);
        if (isDialogActive) {
          setDraftConflict(false);
          setDialogConflict(true);
          showToast(t('composer.dialogActiveToast'), 'error');
        } else {
          setDialogConflict(false);
          setDraftConflict(true);
          showToast(t('composer.draftConflictToast'), 'error');
        }
      } else {
        showToast(
          t('composer.sendFailed', {
            error: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
      }
    } finally {
      setSending(false);
    }
  };

  const applySlashCommand = (item: SlashCommandItem, mode: 'fill' | 'execute') => {
    const needsArg =
      Boolean(item.supports_args) &&
      item.command === '/model';
    if (mode === 'fill' || needsArg) {
      const nextVal = item.supports_args ? `${item.command} ` : item.command;
      setText(nextVal);
      setSlashDismissedFor(nextVal);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextVal.length, nextVal.length);
        }
      });
      return;
    }
    setSlashDismissedFor(null);
    void handleSend(false, item.command);
  };

  const insertTranscribedText = useCallback((inserted: string) => {
    const clean = inserted.trim();
    if (!clean) return;
    const el = textareaRef.current;
    setText((prev) => {
      if (!el || typeof el.selectionStart !== 'number') {
        return prev
          ? `${prev}${/[\s\n]$/.test(prev) ? '' : ' '}${clean}`
          : clean;
      }
      const start = el.selectionStart;
      const end = el.selectionEnd ?? start;
      const before = prev.slice(0, start);
      const after = prev.slice(end);
      const sepBefore = before && !/[\s\n]$/.test(before) ? ' ' : '';
      const sepAfter = after && !/^[\s\n]/.test(after) ? ' ' : '';
      const next = `${before}${sepBefore}${clean}${sepAfter}${after}`;
      const caret = before.length + sepBefore.length + clean.length;
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(caret, caret);
        }
      });
      return next;
    });
  }, []);

  const handleCancelRecording = useCallback(() => {
    if (!voiceRecording && !startingRecordingRef.current) return;
    discardRecordingRef.current = true;
    try {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
    } catch {
      // ignore
    }
    stopMediaTracks();
    setVoiceRecording(false);
    showToast(t('composer.voiceCancelled'), 'info');
  }, [voiceRecording, stopMediaTracks, showToast, t]);

  // Global Escape handler while recording (works even when focus is on the Mic button, not textarea)
  useEffect(() => {
    if (!voiceRecording) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleCancelRecording();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown, true);
    };
  }, [voiceRecording, handleCancelRecording]);

  // Always release microphone tracks if voice dictation is turned off or switched to CLI mode mid-recording
  useEffect(() => {
    if ((!voiceSettings.enabled || voiceSettings.mode === 'cli') && (voiceRecording || startingRecordingRef.current)) {
      discardRecordingRef.current = true;
      try {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
          mediaRecorderRef.current.stop();
        }
      } catch {
        // ignore
      }
      stopMediaTracks();
      setVoiceRecording(false);
    }
  }, [voiceSettings.enabled, voiceSettings.mode, voiceRecording, stopMediaTracks]);

  const handleVoiceClick = async () => {
    if (!voiceSettings.enabled) return;

    // Mode 1: Native CLI `/voice` (local agy/claude only)
    if (voiceSettings.mode === 'cli') {
      if (!cliVoiceSupported) {
        showToast(t('composer.voiceCliUnsupportedToast'), 'info');
        return;
      }
      if (cliVoiceBusy) return;
      setCliVoiceBusy(true);
      try {
        const res = await toggleCliVoice({
          action: cliVoiceActive ? 'stop' : 'start',
          mode: 'default',
        });
        if (!res || !res.ok) {
          showToast(
            t('composer.voiceFailed', {
              error: res?.error || res?.reason || 'unknown error',
            }),
            'error',
          );
        } else {
          showToast(
            res.active
              ? t('composer.voiceCliStarted')
              : t('composer.voiceCliStopped'),
            'info',
          );
        }
      } catch (err) {
        showToast(
          t('composer.voiceFailed', {
            error: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
      } finally {
        setCliVoiceBusy(false);
      }
      return;
    }

    // Mode 2 & 3: Desktop microphone recording -> Electron main process transcription (`local` | `api`)
    if (voiceTranscribing || startingRecordingRef.current) return;

    // Stop active recording & transcribe
    if (voiceRecording) {
      discardRecordingRef.current = false;
      try {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
          mediaRecorderRef.current.stop();
        }
      } catch (err) {
        setVoiceRecording(false);
        stopMediaTracks();
        showToast(
          t('composer.voiceFailed', {
            error: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
      }
      return;
    }

    const bridge = getDesktopBridge();
    if (!bridge.isElectron || typeof bridge.transcribeVoice !== 'function') {
      showToast(t('composer.voiceElectronRequired'), 'info');
      return;
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function' ||
      typeof MediaRecorder === 'undefined'
    ) {
      showToast(t('composer.voiceMicUnavailable'), 'error');
      return;
    }

    startingRecordingRef.current = true;
    discardRecordingRef.current = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Guard against unmount or cancel occurring while awaiting mic permission
      if (!isMountedRef.current || discardRecordingRef.current) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // ignore
          }
        }
        return;
      }
      stopMediaTracks();
      mediaStreamRef.current = stream;
      audioChunksRef.current = [];

      const preferredMime =
        typeof MediaRecorder.isTypeSupported === 'function' &&
        MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : typeof MediaRecorder.isTypeSupported === 'function' &&
              MediaRecorder.isTypeSupported('audio/webm')
            ? 'audio/webm'
            : '';

      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onerror = () => {
        audioChunksRef.current = [];
        stopMediaTracks();
        if (isMountedRef.current) {
          setVoiceRecording(false);
          showToast(t('composer.voiceFailed', { error: 'MediaRecorder error' }), 'error');
        }
      };

      recorder.onstop = () => {
        const wasDiscarded = discardRecordingRef.current;
        const chunks = audioChunksRef.current.slice();
        audioChunksRef.current = [];
        stopMediaTracks();
        if (isMountedRef.current) {
          setVoiceRecording(false);
        }

        if (wasDiscarded || !isMountedRef.current || chunks.length === 0) return;

        const mimeType = recorder.mimeType || preferredMime || 'audio/webm';
        const audioBlob = new Blob(chunks, { type: mimeType });
        setVoiceTranscribing(true);
        void blobToBase64(audioBlob)
          .then((audioBase64) =>
            bridge.transcribeVoice!({
              audioBase64,
              mimeType,
              mode: voiceSettings.mode,
              language: voiceSettings.language,
            }),
          )
          .then((result) => {
            if (!isMountedRef.current) return;
            if (!result.ok) {
              const detail = result.hint
                ? `${result.error || ''} ${result.hint}`.trim()
                : result.error || 'Transcription failed';
              showToast(t('composer.voiceFailed', { error: detail }), 'error');
              return;
            }
            if (result.text && result.text.trim()) {
              insertTranscribedText(result.text);
            } else {
              showToast(t('composer.voiceEmptyResult'), 'info');
            }
          })
          .catch((err) => {
            if (!isMountedRef.current) return;
            showToast(
              t('composer.voiceFailed', {
                error: err instanceof Error ? err.message : String(err),
              }),
              'error',
            );
          })
          .finally(() => {
            if (isMountedRef.current) {
              setVoiceTranscribing(false);
            }
          });
      };

      recorder.start();
      setVoiceRecording(true);
    } catch (err) {
      stopMediaTracks();
      if (isMountedRef.current) {
        setVoiceRecording(false);
        showToast(
          t('composer.voiceFailed', {
            error: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
      }
    } finally {
      startingRecordingRef.current = false;
    }
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    const files = await extractFilesFromClipboard(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      const uploaded = await uploadAttachmentList(files, uploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
      return;
    }
    const bridge = getDesktopBridge();
    if (bridge.isElectron) {
      const img = await bridge.readClipboardImage();
      if (img) {
        e.preventDefault();
        const uploaded = await uploadAttachmentList([img], uploadAttachment);
        setAttachments((prev) => [...prev, ...uploaded]);
      }
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    const files = await extractFilesFromDrop(e.dataTransfer);
    if (files.length > 0) {
      e.preventDefault();
      const uploaded = await uploadAttachmentList(files, uploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
    }
  };

  const handlePickFiles = async () => {
    const bridge = getDesktopBridge();
    const picked = await bridge.pickFiles();
    if (picked.length > 0) {
      const uploaded = await uploadAttachmentList(picked, uploadAttachment);
      setAttachments((prev) => [...prev, ...uploaded]);
    }
  };

  const hasContent = Boolean(text.trim() || attachments.length > 0);
  const isVoiceActive =
    voiceSettings.mode === 'cli' ? cliVoiceActive : voiceRecording;
  const isVoiceDisabled =
    voiceTranscribing ||
    cliVoiceBusy ||
    (voiceSettings.mode === 'cli' && !cliVoiceSupported);

  const voiceTooltip = (() => {
    if (voiceTranscribing) return t('composer.voiceTranscribingTitle');
    if (voiceSettings.mode === 'cli') {
      if (!cliVoiceSupported) {
        return isRemoteSession
          ? t('composer.voiceCliRemoteDisabledTitle')
          : t('composer.voiceCliEngineDisabledTitle', { engine: activeEngine });
      }
      return cliVoiceActive
        ? t('composer.voiceStopTitle')
        : t('composer.voiceStartCliTitle');
    }
    if (voiceRecording) return t('composer.voiceStopAndTranscribeTitle');
    return voiceSettings.mode === 'api'
      ? t('composer.voiceStartApiTitle')
      : t('composer.voiceStartLocalTitle');
  })();

  const showDialogGuardBanner = hasActiveDialog || dialogConflict;
  const dialogGuardBannerText = dialogConflict
    ? t('composer.dialogActiveConflictMessage')
    : dialogGuardHint;

  return (
    <div
      className="composer-bar"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => void handleDrop(e)}
    >
      {showDialogGuardBanner && (
        <div
          className="composer-dialog-guard"
          role="alert"
          data-testid="composer-dialog-guard"
        >
          <span className="composer-dialog-guard-text">
            <AlertTriangle size={13} className="composer-dialog-guard-icon" />
            <span>{dialogGuardBannerText}</span>
          </span>
          {dialogConflict && !hasActiveDialog && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              aria-label={t('common.close')}
              onClick={() => setDialogConflict(false)}
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {!showDialogGuardBanner && draftConflict && (
        <div
          className="composer-draft-conflict"
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '6px 12px',
            borderRadius: 12,
            background: 'var(--amber-soft)',
            border: '1px solid var(--amber)',
            fontSize: 12,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={13} style={{ color: 'var(--amber)', flexShrink: 0 }} />
            <span>{t('composer.draftConflictMessage')}</span>
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={sending}
              onClick={() => void handleSend(true)}
            >
              {t('composer.forceSend')}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setDraftConflict(false)}
            >
              {t('common.cancel')}
            </button>
          </span>
        </div>
      )}

      <div
        ref={capsuleAnchorRef}
        className="composer-capsule-anchor"
        style={
          {
            ...(popoverBounds.maxHeight
              ? { '--composer-popover-max-h': `${popoverBounds.maxHeight}px` }
              : {}),
            ...(popoverBounds.maxWidth
              ? { '--composer-popover-max-w': `${popoverBounds.maxWidth}px` }
              : {}),
          } as React.CSSProperties
        }
      >
        {slashMenuOpen && (
          <div
            className="composer-slash-popover"
            role="listbox"
            aria-label={t('composer.slashMenuAria')}
            data-testid="composer-slash-menu"
          >
            <div className="composer-slash-header">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Terminal size={11} />
                <span>{t('composer.slashMenuTitle', { engine: activeEngine })}</span>
              </span>
              <span className="composer-slash-hint">{t('composer.slashMenuHint')}</span>
            </div>
            <div className="composer-slash-list">
              {filteredSlashCommands.map((item, idx) => {
                const isSelected = idx === slashIndex;
                return (
                  <button
                    key={item.command}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`composer-slash-item ${isSelected ? 'active' : ''}`}
                    onMouseEnter={() => setSlashIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applySlashCommand(item, 'execute');
                    }}
                  >
                    <span className="composer-slash-cmd mono">{item.usage || item.command}</span>
                    <span className="composer-slash-desc">{item.description}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div
          className={`composer-capsule ${isVoiceActive ? 'is-recording' : ''} ${
            showDialogGuardBanner ? 'is-dialog-blocked' : ''
          } ${replyTarget ? 'has-reply-target' : ''}`}
          data-testid="composer-capsule"
        >
          {replyTarget && (
            <div
              className="composer-reply-bar"
              data-testid="composer-reply-bar"
              role="region"
              aria-label={t('composer.replyBarAria')}
            >
              <div className="composer-reply-bar-accent" aria-hidden="true" />
              <div className="composer-reply-bar-body">
                <div className="composer-reply-bar-header">
                  <CornerUpLeft size={11} aria-hidden="true" />
                  <span>
                    {t('composer.replyingTo', {
                      author:
                        replyTarget.role === 'user'
                          ? t('stream.replyAuthorSelf')
                          : sessionName,
                    })}
                  </span>
                </div>
                <div
                  className="composer-reply-bar-excerpt"
                  data-testid="composer-reply-excerpt"
                  title={replyTarget.excerpt}
                >
                  {replyTarget.excerpt}
                </div>
              </div>
              <button
                type="button"
                className="composer-reply-bar-close"
                data-testid="composer-reply-cancel"
                aria-label={t('composer.replyCancelAria')}
                title={t('composer.replyCancelTitle')}
                onClick={() => clearReplyTarget(selectedServerId, sessionName)}
              >
                <X size={13} />
              </button>
            </div>
          )}

          {attachments.length > 0 && (
            <div className="attachment-chips">
              {attachments.map((att) => (
                <span key={att.id} className="attachment-chip">
                  {att.preview_data_url ? (
                    <img
                      src={att.preview_data_url}
                      alt={att.filename}
                      className="attachment-thumb"
                    />
                  ) : (
                    <Paperclip size={12} />
                  )}
                  <span>{att.filename}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: 1 }}
                    aria-label={t('composer.removeAttachmentAria', { filename: att.filename })}
                    onClick={() =>
                      setAttachments((prev) => prev.filter((a) => a.id !== att.id))
                    }
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="composer-row">
            <button
              type="button"
              className="composer-icon-btn composer-attach-btn"
              title={t('composer.addAttachmentTitle')}
              aria-label={t('composer.addAttachmentAria')}
              onClick={() => void handlePickFiles()}
            >
              <Plus size={18} />
            </button>

            <textarea
              ref={textareaRef}
              className="composer-textarea"
              rows={1}
              placeholder={
                sendShortcut === 'enter'
                  ? t('composer.placeholderEnter', { session: sessionName })
                  : t('composer.placeholderModEnter', { session: sessionName })
              }
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => void handlePaste(e)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={(e) => {
                const nativeEvent = e.nativeEvent as KeyboardEvent & { keyCode?: number };
                const isImeComposing =
                  isComposingRef.current ||
                  Boolean(nativeEvent?.isComposing) ||
                  e.keyCode === 229 ||
                  nativeEvent?.keyCode === 229 ||
                  e.key === 'Process';
                if (isImeComposing) return;

                if (e.key === 'Escape' && voiceRecording) {
                  e.preventDefault();
                  e.stopPropagation();
                  handleCancelRecording();
                  return;
                }

                if (slashMenuOpen) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSlashIndex((i) => (i + 1) % filteredSlashCommands.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSlashIndex(
                      (i) =>
                        (i - 1 + filteredSlashCommands.length) %
                        filteredSlashCommands.length,
                    );
                    return;
                  }
                  if (e.key === 'Tab') {
                    e.preventDefault();
                    const picked = filteredSlashCommands[slashIndex];
                    if (picked) applySlashCommand(picked, 'fill');
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setSlashDismissedFor(text);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                    const picked = filteredSlashCommands[slashIndex];
                    if (picked) {
                      e.preventDefault();
                      applySlashCommand(picked, 'execute');
                      return;
                    }
                  }
                }

                if (
                  e.key === 'Escape' &&
                  replyTarget &&
                  !text &&
                  !e.defaultPrevented &&
                  !hasBlockingUpperOverlay()
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  clearReplyTarget(selectedServerId, sessionName);
                  return;
                }

                if (e.key !== 'Enter') return;

                if (sendShortcut === 'enter') {
                  if (!e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                } else if ((e.metaKey || e.ctrlKey) && !e.altKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />

            <div className="composer-inline-actions">
              {/* Embedded minimalist Model Switcher (opens ModelPickerPopover upward) */}
              <div
                ref={modelWrapRef}
                className="chrome-more-wrap composer-model-wrap"
                data-no-window-dblclick="true"
              >
                <button
                  ref={modelTriggerRef}
                  type="button"
                  className={`composer-model-btn ${modelPickerOpen ? 'active' : ''}`}
                  aria-label={t('topbar.modelSwitchAria')}
                  aria-haspopup="menu"
                  aria-expanded={modelPickerOpen}
                  title={t('topbar.modelSwitchTitle', {
                    model: activeModel || 'default',
                    engine: activeEngine,
                  })}
                  onClick={() => setModelPickerOpen(!modelPickerOpen)}
                >
                  <span className="composer-model-btn-label">{modelChipText}</span>
                  <ChevronDown size={12} style={{ flexShrink: 0, opacity: 0.72 }} />
                </button>

                {modelPickerOpen &&
                  (() => {
                    const pos =
                      modelPopoverPos ??
                      computeModelPickerPopoverPosition(
                        { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
                        typeof window !== 'undefined' ? window.innerWidth : 1200,
                        typeof window !== 'undefined' ? window.innerHeight : 800,
                      );
                    const popoverNode = (
                      <ModelPickerPopover
                        popoverRef={modelPopoverRef}
                        popoverClassName="model-picker-popover-fixed"
                        popoverStyle={{
                          position: 'fixed',
                          left: `${pos.left}px`,
                          bottom: `${pos.bottom}px`,
                          width: `${pos.width}px`,
                          maxHeight: `${pos.maxHeight}px`,
                        }}
                        activeEngine={activeEngine}
                        activeModel={activeModel}
                        models={allEngineModels}
                        loading={loadingModels}
                        hasDynamicCatalog={Boolean(dynamicCatalog)}
                        switching={switchingModel}
                        onRefresh={() =>
                          void fetchEngineModels(selectedServerId, normCatalogEngine, {
                            refresh: true,
                          })
                        }
                        onSelectModel={(modelId) => void handleSelectModel(modelId)}
                      />
                    );
                    return typeof document !== 'undefined' && document.body
                      ? createPortal(popoverNode, document.body)
                      : popoverNode;
                  })()}
              </div>

              {/* Voice Dictation Mic Button (hidden by default until enabled in Settings) */}
              {voiceSettings.enabled && (
                <div className="composer-voice-group">
                  {voiceRecording && voiceSettings.mode !== 'cli' && (
                    <button
                      type="button"
                      className="composer-icon-btn composer-voice-cancel-btn"
                      aria-label={t('composer.voiceCancelAria')}
                      title={t('composer.voiceCancelTitle')}
                      onClick={handleCancelRecording}
                    >
                      <X size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`composer-icon-btn composer-voice-btn ${
                      isVoiceActive ? 'recording' : ''
                    } ${voiceTranscribing ? 'transcribing' : ''}`}
                    aria-label={
                      isVoiceActive
                        ? t('composer.voiceStopAria')
                        : t('composer.voiceStartAria')
                    }
                    aria-pressed={isVoiceActive}
                    title={voiceTooltip}
                    disabled={isVoiceDisabled}
                    onClick={() => void handleVoiceClick()}
                  >
                    {voiceTranscribing || cliVoiceBusy ? (
                      <Loader2 size={16} className="spin" />
                    ) : isVoiceActive ? (
                      <>
                        <span className="composer-voice-pulse-dot" aria-hidden="true" />
                        <Square size={12} fill="currentColor" />
                      </>
                    ) : (
                      <Mic size={16} />
                    )}
                  </button>
                </div>
              )}

              {/* Interrupt button when empty & generating, otherwise circular Send button */}
              <div className="composer-send-group">
                {!hasContent && isActivelyGenerating ? (
                  <button
                    type="button"
                    className="composer-icon-btn composer-interrupt-btn"
                    aria-label={t('composer.interruptAria')}
                    title={t('composer.interruptTitle')}
                    onClick={() => void controlSession('interrupt')}
                  >
                    <Square size={13} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`composer-send-btn ${hasContent && !hasActiveDialog ? 'ready' : ''}`}
                    aria-label={t('composer.send')}
                    title={
                      hasActiveDialog
                        ? t('composer.dialogActiveSendTitle')
                        : sendShortcut === 'enter'
                          ? t('composer.sendTitleEnter')
                          : t('composer.sendTitleModEnter')
                    }
                    disabled={sending || !hasContent || hasActiveDialog}
                    onClick={() => void handleSend()}
                  >
                    <ArrowUp size={16} strokeWidth={2.25} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
