import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '../src/api/client';
import { ComposerBar } from '../src/components/ComposerBar';
import { BUILTIN_MESSAGES, useI18nStore, type BuiltinLocaleId } from '../src/i18n';
import {
  DEFAULT_VOICE_SETTINGS_PUBLIC,
  sessionCacheKey,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { TuiPromptDialog, UploadedAttachment } from '../src/types/protocol';

const QUESTION_DIALOG: TuiPromptDialog = {
  kind: 'question',
  title: '是否接入轻量模型兜底？',
  command_or_detail: 'Question 1/1: 是否接入轻量模型兜底？',
  question_index: 1,
  question_total: 1,
  options: [
    { index: 0, label: '(Recommended) 轻量模型兜底', keys: ['Enter'], recommended: true },
    { index: 1, label: '先不做', keys: ['Down', 'Enter'] },
    { index: 2, label: 'Write-in...', keys: ['Down', 'Down', 'Enter'], is_write_in: true },
  ],
};

const PERMISSION_DIALOG: TuiPromptDialog = {
  kind: 'permission',
  title: 'Allow Bash(rm -rf dist)?',
  command_or_detail: 'Allow Bash(rm -rf dist)?',
  options: [
    { index: 0, label: 'Allow once', keys: ['1'] },
    { index: 1, label: 'Deny', keys: ['3'] },
  ],
};

describe('ComposerBar active-dialog guard & 409 dialog_active draft/attachment preservation', () => {
  const originalBridge = window.desktopBridge;

  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useWorkbenchStore.setState({
      mode: 'live',
      selectedServerId: 'local',
      activeSessionName: 'secretary',
      sendShortcut: 'enter',
      modelPickerOpen: false,
      settingsModalOpen: false,
      voiceSettings: { ...DEFAULT_VOICE_SETTINGS_PUBLIC },
      voiceActiveBySession: {},
      commandsCache: {},
      toast: null,
      servers: {
        local: {
          profile: { id: 'local', name: 'Local Daemon', kind: 'local' },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'local',
              hostname: 'local-box',
              platform: 'linux',
              version: 'v1',
              home: '/home/dev/.agentsec',
            },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'agy',
                model: 'gemini-4-neon-high',
                status: 'idle',
                dir: '/home/dev/repo',
              },
            ],
            decisions: [],
            todos: [],
            reminders: [],
            updated_at: new Date().toISOString(),
          },
        },
      },
      serverOrder: ['local'],
      turnsCache: {},
    });
  });

  afterEach(() => {
    window.desktopBridge = originalBridge;
    vi.restoreAllMocks();
  });

  it('blocks Enter and Send button with gentle hint while ask_question or permission activeDialog is open, preserving draft and attachments until resolved', async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    const uploadedAtt: UploadedAttachment = {
      id: 'att-shot-1',
      filename: 'evidence.png',
      mime_type: 'image/png',
      path: '/home/dev/.agentsec/attachments/evidence.png',
      size: 2048,
      preview_data_url: 'data:image/png;base64,iVBORw0KGgo=',
    };
    const uploadSpy = vi.fn().mockResolvedValue(uploadedAtt);
    window.desktopBridge = {
      ...window.desktopBridge,
      isElectron: false,
      pickFiles: vi.fn().mockResolvedValue([
        {
          filename: 'evidence.png',
          mime_type: 'image/png',
          data_base64: 'iVBORw0KGgo=',
          preview_data_url: 'data:image/png;base64,iVBORw0KGgo=',
        },
      ]),
    } as typeof window.desktopBridge;

    useWorkbenchStore.setState({
      sendMessage: sendSpy,
      uploadAttachment: uploadSpy,
    });

    const { rerender } = render(
      <ComposerBar sessionName="secretary" activeDialog={QUESTION_DIALOG} />,
    );

    // Gentle hint banner visible, NEVER any Force Send button
    const guard = screen.getByTestId('composer-dialog-guard');
    expect(guard).toHaveTextContent(/选择框/);
    expect(screen.queryByRole('button', { name: /强制发送|Force Send/ })).not.toBeInTheDocument();

    // User drafts text & attaches screenshot
    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '顺便帮我看下这个报错截图' } });
    fireEvent.click(screen.getByRole('button', { name: '添加附件' }));
    await waitFor(() => {
      expect(screen.getByText('evidence.png')).toBeInTheDocument();
    });

    // Send button is disabled while dialog is active
    const sendBtn = screen.getByRole('button', { name: '发送' });
    expect(sendBtn).toBeDisabled();

    // Pressing Enter does NOT send and preserves draft + attachment
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(textarea.value).toBe('顺便帮我看下这个报错截图');
    expect(screen.getByText('evidence.png')).toBeInTheDocument();
    expect(useWorkbenchStore.getState().toast?.message).toMatch(/选择框/);

    // Permission dialog shows confirmation hint & still blocks sending
    rerender(<ComposerBar sessionName="secretary" activeDialog={PERMISSION_DIALOG} />);
    expect(screen.getByTestId('composer-dialog-guard')).toHaveTextContent(/确认框/);
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();

    // Once activeDialog clears (answered or skipped), preserved draft & attachment send cleanly
    rerender(<ComposerBar sessionName="secretary" activeDialog={null} />);
    expect(screen.queryByTestId('composer-dialog-guard')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送' })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith(
        '顺便帮我看下这个报错截图',
        [uploadedAtt],
        undefined,
      );
    });
    expect(textarea.value).toBe('');
  });

  it('detects active dialog from workbenchStore turnsCache even when activeDialog prop is omitted', () => {
    const key = sessionCacheKey('local', 'secretary');
    useWorkbenchStore.setState({
      turnsCache: {
        [key]: {
          session: 'secretary',
          engine: 'agy',
          turns: [],
          offset: 0,
          tui_state: {
            status: 'waiting_permission',
            has_user_draft: false,
            prompt_dialog: QUESTION_DIALOG,
          },
        },
      },
    });

    const sendSpy = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({ sendMessage: sendSpy });

    render(<ComposerBar sessionName="secretary" />);
    expect(screen.getByTestId('composer-dialog-guard')).toBeInTheDocument();
    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '不应该发出去' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(textarea.value).toBe('不应该发出去');
  });

  it('preserves draft text and uploaded attachments on 409 dialog_active without ever rendering Force Send button', async () => {
    const uploadedAtt: UploadedAttachment = {
      id: 'att-shot-409',
      filename: 'crash.png',
      mime_type: 'image/png',
      path: '/home/dev/.agentsec/attachments/crash.png',
      size: 4096,
      preview_data_url: 'data:image/png;base64,iVBORw0KGgo=',
    };
    const uploadSpy = vi.fn().mockResolvedValue(uploadedAtt);
    const sendSpy = vi.fn().mockRejectedValue(
      new DaemonHttpError(
        409,
        '/api/sessions/secretary/send',
        JSON.stringify({
          ok: false,
          reason: 'dialog_active',
          error: 'Target terminal has an active prompt dialog; resolve or skip it before sending input',
        }),
      ),
    );
    window.desktopBridge = {
      ...window.desktopBridge,
      isElectron: false,
      pickFiles: vi.fn().mockResolvedValue([
        {
          filename: 'crash.png',
          mime_type: 'image/png',
          data_base64: 'iVBORw0KGgo=',
          preview_data_url: 'data:image/png;base64,iVBORw0KGgo=',
        },
      ]),
    } as typeof window.desktopBridge;

    useWorkbenchStore.setState({
      sendMessage: sendSpy,
      uploadAttachment: uploadSpy,
    });

    render(<ComposerBar sessionName="secretary" />);
    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '帮我分析这张崩溃截图' } });
    fireEvent.click(screen.getByRole('button', { name: '添加附件' }));
    await waitFor(() => {
      expect(screen.getByText('crash.png')).toBeInTheDocument();
    });

    // Race window: activeDialog wasn't in UI yet, user clicks Send -> backend returns 409 dialog_active
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(screen.getByTestId('composer-dialog-guard')).toBeInTheDocument();
    });

    // Draft AND attachment MUST remain 100% intact
    expect(textarea.value).toBe('帮我分析这张崩溃截图');
    expect(screen.getByText('crash.png')).toBeInTheDocument();
    // Force Send button MUST NEVER appear for dialog_active
    expect(screen.queryByRole('button', { name: /强制发送|Force Send/ })).not.toBeInTheDocument();
    expect(useWorkbenchStore.getState().toast?.kind).toBe('error');
    expect(useWorkbenchStore.getState().toast?.message).toMatch(/弹窗/);
  });

  it('keeps all 5 new dialog-guard composer i18n keys aligned across zh-CN, en, fr, and ru', () => {
    const requiredKeys = [
      'composer.dialogActiveQuestionHint',
      'composer.dialogActivePermissionHint',
      'composer.dialogActiveConflictMessage',
      'composer.dialogActiveToast',
      'composer.dialogActiveSendTitle',
    ];
    const locales: BuiltinLocaleId[] = ['zh-CN', 'en', 'fr', 'ru'];
    for (const loc of locales) {
      for (const k of requiredKeys) {
        const val = BUILTIN_MESSAGES[loc][k];
        expect(typeof val, `${loc}:${k}`).toBe('string');
        expect(val.trim().length, `${loc}:${k} non-empty`).toBeGreaterThan(0);
      }
    }
  });

  it('does not block ComposerBar for auto-handled own-workspace trust dialogs (PR #74 compatibility)', () => {
    const key = sessionCacheKey('local', 'secretary');
    const ownTrustDialog: TuiPromptDialog = {
      kind: 'trust',
      title: 'Do you trust the contents of this directory?',
      command_or_detail: '/home/dev/repo',
      workspace_trust: true,
      auto_handled: true,
      trust_path: '/home/dev/repo',
      options: [{ index: 0, label: 'Yes, trust this folder', keys: ['1'] }],
    };
    useWorkbenchStore.setState({
      turnsCache: {
        [key]: {
          session: 'secretary',
          engine: 'agy',
          turns: [],
          offset: 0,
          tui_state: {
            status: 'waiting_permission',
            has_user_draft: false,
            prompt_dialog: ownTrustDialog,
          },
        },
      },
    });

    render(<ComposerBar sessionName="secretary" />);
    expect(screen.queryByTestId('composer-dialog-guard')).not.toBeInTheDocument();
  });

  it('preserves reply quote target alongside draft text when blocked by active dialog or 409 dialog_active', async () => {
    const key = sessionCacheKey('local', 'secretary');
    const sendSpy = vi.fn().mockRejectedValue(
      new DaemonHttpError(
        409,
        '/api/sessions/secretary/send',
        JSON.stringify({
          ok: false,
          reason: 'dialog_active',
          error: 'Target terminal has an active prompt dialog',
        }),
      ),
    );
    useWorkbenchStore.setState({
      sendMessage: sendSpy,
      replyTargetBySession: {
        [key]: {
          turnId: 'turn-42',
          role: 'assistant',
          excerpt: 'Original assistant recommendation',
        },
      },
    });

    render(<ComposerBar sessionName="secretary" />);
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();
    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '同意这条建议' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(screen.getByTestId('composer-dialog-guard')).toBeInTheDocument();
    });

    expect(textarea.value).toBe('同意这条建议');
    expect(screen.getByTestId('composer-reply-bar')).toBeInTheDocument();
    expect(useWorkbenchStore.getState().replyTargetBySession[key]?.turnId).toBe('turn-42');
    expect(screen.queryByRole('button', { name: /强制发送|Force Send/ })).not.toBeInTheDocument();
  });
});
