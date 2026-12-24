import fs from 'node:fs';
import path from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerBar } from '../src/components/ComposerBar';
import { SettingsModal } from '../src/components/SettingsModal';
import { StreamView } from '../src/components/StreamView';
import { useI18nStore } from '../src/i18n';
import {
  DEFAULT_VOICE_SETTINGS_PUBLIC,
  sessionCacheKey,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';

describe('Gemini-Style Capsule Composer, Slash Commands, Background Event Filtering & Voice Dictation', () => {
  const originalBridge = window.desktopBridge;
  const originalMediaDevices = navigator.mediaDevices;
  const originalMediaRecorder = globalThis.MediaRecorder;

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
      settingsTab: 'voice',
      voiceSettings: { ...DEFAULT_VOICE_SETTINGS_PUBLIC },
      voiceActiveBySession: {},
      commandsCache: {},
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
              {
                name: 'codex-worker',
                role: 'worker',
                engine: 'codex',
                model: 'gpt-5.4',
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
        'ssh-prod': {
          profile: {
            id: 'ssh-prod',
            name: 'prod-gpu',
            kind: 'ssh',
            ssh: { hostName: 'prod-gpu' },
          },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: 'ssh-prod',
              hostname: 'prod-gpu',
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
      serverOrder: ['local', 'ssh-prod'],
      turnsCache: {},
    });
  });

  afterEach(() => {
    window.desktopBridge = originalBridge;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMediaDevices,
    });
    if (originalMediaRecorder) {
      globalThis.MediaRecorder = originalMediaRecorder;
    } else {
      // @ts-expect-error cleanup test stub
      delete globalThis.MediaRecorder;
    }
    vi.restoreAllMocks();
  });

  it('filters out redundant [后台事件] and [agentsec 通知]/[agentsec 进度] system cards in StreamView while preserving normal dialogue and real system notices', () => {
    const turns: Turn[] = [
      {
        turn_id: 'sys-bg-1',
        role: 'system',
        timestamp: '10:00:00',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '[后台事件] 收到 worker 汇报（install-wowtype · DONE）',
          },
        ],
      },
      {
        turn_id: 'sys-bg-2',
        role: 'system',
        timestamp: '10:00:01',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '[agentsec 通知] worker 汇报已到达',
          },
        ],
      },
      {
        turn_id: 'sys-bg-3',
        role: 'system',
        timestamp: '10:00:02',
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: '[agentsec 进度] 后台同步进度',
          },
        ],
      },
      {
        turn_id: 'u-1',
        role: 'user',
        timestamp: '10:00:05',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '帮我看下构建状态' }],
      },
      {
        turn_id: 'a-1',
        role: 'assistant',
        timestamp: '10:00:08',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '构建已全部通过。' }],
      },
      {
        turn_id: 'sys-real-1',
        role: 'system',
        timestamp: '10:00:10',
        blocks: [{ block_index: 0, type: 'markdown', raw_markdown: '会话已重新连接' }],
      },
    ];

    render(<StreamView serverId="local" sessionName="secretary" turns={turns} />);

    expect(screen.queryByText(/收到 worker 汇报/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\[agentsec 通知\]/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\[agentsec 进度\]/)).not.toBeInTheDocument();
    expect(screen.getByText('帮我看下构建状态')).toBeInTheDocument();
    expect(screen.getByText('构建已全部通过。')).toBeInTheDocument();
    expect(screen.getByText('会话已重新连接')).toBeInTheDocument();
  });

  it('opens slash autocomplete menu on `/`, filters commands, supports keyboard navigation, IME guard, Tab fill & Enter execute', async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({ sendMessage: sendSpy });

    render(<ComposerBar sessionName="secretary" />);
    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;

    // Typing `/` opens upward slash command menu
    fireEvent.change(textarea, { target: { value: '/' } });
    const menu = screen.getByTestId('composer-slash-menu');
    expect(menu).toBeInTheDocument();
    expect(within(menu).getByText('/compact')).toBeInTheDocument();
    expect(within(menu).getByText('/clear')).toBeInTheDocument();

    // Filter with `/co`
    fireEvent.change(textarea, { target: { value: '/co' } });
    expect(within(menu).getByText('/compact')).toBeInTheDocument();
    expect(within(menu).getByText('/cost')).toBeInTheDocument();
    expect(within(menu).queryByText('/clear')).not.toBeInTheDocument();

    // IME composing Enter must NOT execute command prematurely
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);

    // ArrowDown moves to `/cost`, Enter executes it directly
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith('/cost', [], undefined);
    });

    // Tab fills `/model ` so user can type argument; Esc closes menu
    fireEvent.change(textarea, { target: { value: '/mod' } });
    expect(screen.getByTestId('composer-slash-menu')).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(textarea.value).toBe('/model ');
    expect(screen.queryByTestId('composer-slash-menu')).not.toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: '/st' } });
    expect(screen.getByTestId('composer-slash-menu')).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.queryByTestId('composer-slash-menu')).not.toBeInTheDocument();
  });

  it('hides microphone button by default, allows enabling and switching 3 modes in Settings, and supports local/API audio transcription on remote SSH servers', async () => {
    const saveVoiceSettings = vi.fn(async (update) => {
      const prev = useWorkbenchStore.getState().voiceSettings;
      return {
        ...prev,
        ...update,
        hasApiKey:
          typeof update.apiKey === 'string' ? update.apiKey.length > 0 : prev.hasApiKey,
        apiKeyMask:
          typeof update.apiKey === 'string' && update.apiKey.length > 8
            ? `${update.apiKey.slice(0, 3)}••••${update.apiKey.slice(-4)}`
            : prev.apiKeyMask,
      };
    });
    const transcribeVoice = vi.fn().mockResolvedValue({
      ok: true,
      text: '请帮我检查构建日志',
      engine: 'api',
    });

    window.desktopBridge = {
      isElectron: true,
      platform: 'linux',
      getAppInfo: vi.fn().mockResolvedValue({ platform: 'linux', version: '0.1.0', electronVersion: '43' }),
      listServers: vi.fn().mockResolvedValue([]),
      saveServer: vi.fn().mockResolvedValue([]),
      removeServer: vi.fn().mockResolvedValue([]),
      detectLocalDaemon: vi.fn().mockResolvedValue({ found: true, url: 'http://127.0.0.1:17830', port: 17830, token: 't' }),
      importSshConfig: vi.fn().mockResolvedValue([]),
      connectServer: vi.fn(),
      disconnectServer: vi.fn(),
      readClipboardImage: vi.fn().mockResolvedValue(null),
      writeClipboardText: vi.fn().mockResolvedValue({ ok: true }),
      pickFiles: vi.fn().mockResolvedValue([]),
      showNotification: vi.fn().mockResolvedValue({ ok: true }),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      onNavigate: vi.fn(() => () => {}),
      minimizeWindow: vi.fn().mockResolvedValue({ ok: true }),
      toggleMaximizeWindow: vi.fn().mockResolvedValue({ maximized: false }),
      closeWindow: vi.fn().mockResolvedValue({ ok: true }),
      isWindowMaximized: vi.fn().mockResolvedValue(false),
      onWindowMaximizedChange: vi.fn(() => () => {}),
      getVoiceSettings: vi.fn().mockImplementation(async () => useWorkbenchStore.getState().voiceSettings),
      saveVoiceSettings,
      detectLocalVoice: vi.fn().mockResolvedValue({ available: false, backends: [], hint: 'install whisper-cli' }),
      transcribeVoice,
    };

    // Mock MediaDevices & MediaRecorder
    const stopTrackSpy = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopTrackSpy }],
        }),
      },
    });

    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state: 'inactive' | 'recording' = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: BlobEvent) => void) | null = null;
      onstop: (() => void) | null = null;

      start() {
        this.state = 'recording';
      }

      stop() {
        this.state = 'inactive';
        const chunk = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
        Object.defineProperty(chunk, 'arrayBuffer', {
          value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
        });
        this.ondataavailable?.({ data: chunk } as BlobEvent);
        this.onstop?.();
      }
    }
    globalThis.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;

    // 1. Default OFF: microphone button is completely hidden
    const { rerender } = render(
      <>
        <SettingsModal />
        <ComposerBar sessionName="secretary" />
      </>,
    );
    expect(screen.queryByRole('button', { name: '开始语音输入' })).not.toBeInTheDocument();

    // 2. Open Settings -> 语音听写 tab, enable dictation, switch to API Key mode & save key
    useWorkbenchStore.setState({ settingsModalOpen: true, settingsTab: 'voice' });
    const voicePane = await screen.findByTestId('voice-settings-pane');
    fireEvent.click(within(voicePane).getByLabelText(/在输入框中启用语音听写按钮/));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '开始语音输入' })).toBeInTheDocument();
    });

    fireEvent.click(within(voicePane).getByRole('radio', { name: /云端 API Key/ }));
    const apiKeyInput = await within(voicePane).findByLabelText(/API Key/);
    fireEvent.change(apiKeyInput, {
      target: { value: 'sk-live-secret9999' },
    });
    fireEvent.click(within(voicePane).getByRole('button', { name: '保存语音配置' }));

    await waitFor(() => {
      expect(within(voicePane).getByText(/sk-••••9999/)).toBeInTheDocument();
    });

    // 3. Switch to REMOTE SSH server -> API/Local mode still works seamlessly and inserts text at cursor!
    useWorkbenchStore.setState({ settingsModalOpen: false, selectedServerId: 'ssh-prod' });
    rerender(
      <>
        <SettingsModal />
        <ComposerBar sessionName="secretary" />
      </>,
    );

    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '你好，' } });
    textarea.setSelectionRange(3, 3);

    const micBtn = screen.getByRole('button', { name: '开始语音输入' });
    expect(micBtn).not.toBeDisabled();
    fireEvent.click(micBtn);

    const stopBtn = await screen.findByRole('button', { name: '停止语音输入' });
    expect(stopBtn).toHaveClass('recording');
    expect(screen.getByRole('button', { name: '取消本次录音' })).toBeInTheDocument();

    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(transcribeVoice).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'api', mimeType: 'audio/webm' }),
      );
      expect(textarea.value).toBe('你好， 请帮我检查构建日志');
    });
    expect(stopTrackSpy).toHaveBeenCalled();

    // 4. Switch to CLI `/voice` mode: disabled on remote SSH server, enabled on local agy, disabled on codex
    act(() => {
      useWorkbenchStore.setState({
        voiceSettings: { ...useWorkbenchStore.getState().voiceSettings, mode: 'cli' },
        selectedServerId: 'ssh-prod',
      });
    });
    expect(screen.getByRole('button', { name: '开始语音输入' })).toBeDisabled();

    const toggleCliSpy = vi.fn().mockResolvedValue({ ok: true, active: true, command: '/voice' });
    act(() => {
      useWorkbenchStore.setState({
        selectedServerId: 'local',
        toggleCliVoice: toggleCliSpy,
      });
    });
    const localCliMic = screen.getByRole('button', { name: '开始语音输入' });
    expect(localCliMic).not.toBeDisabled();
    fireEvent.click(localCliMic);
    await waitFor(() => {
      expect(toggleCliSpy).toHaveBeenCalledWith({ action: 'start', mode: 'default' });
    });

    // When active, button switches to pulsing stop state
    act(() => {
      useWorkbenchStore.setState({
        voiceActiveBySession: { [sessionCacheKey('local', 'secretary')]: true },
      });
    });
    expect(screen.getByRole('button', { name: '停止语音输入' })).toHaveClass('recording');

    // Unsupported engine (codex) disables CLI `/voice` button
    rerender(
      <>
        <SettingsModal />
        <ComposerBar sessionName="codex-worker" />
      </>,
    );
    expect(screen.getByRole('button', { name: '开始语音输入' })).toBeDisabled();
  });

  it('gracefully degrades in pure Web mode (non-Electron) when clicking voice button in local/api mode', async () => {
    window.desktopBridge = undefined;
    const toastSpy = vi.fn();
    useWorkbenchStore.setState({
      voiceSettings: {
        ...DEFAULT_VOICE_SETTINGS_PUBLIC,
        enabled: true,
        mode: 'local',
      },
      showToast: toastSpy,
    });

    render(<ComposerBar sessionName="secretary" />);
    fireEvent.click(screen.getByRole('button', { name: '开始语音输入' }));

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.stringContaining('桌面端'),
        'info',
      );
    });
  });

  it('stops microphone tracks on global Esc (even when mic button has focus), when voice is disabled mid-recording, and on unmount during pending getUserMedia', async () => {
    window.desktopBridge = {
      isElectron: true,
      platform: 'linux',
      getAppInfo: vi.fn().mockResolvedValue({ platform: 'linux', version: '0.1.0', electronVersion: '43' }),
      listServers: vi.fn().mockResolvedValue([]),
      saveServer: vi.fn().mockResolvedValue([]),
      removeServer: vi.fn().mockResolvedValue([]),
      detectLocalDaemon: vi.fn().mockResolvedValue({ found: true, url: 'http://127.0.0.1:17830', port: 17830, token: 't' }),
      importSshConfig: vi.fn().mockResolvedValue([]),
      connectServer: vi.fn(),
      disconnectServer: vi.fn(),
      readClipboardImage: vi.fn().mockResolvedValue(null),
      writeClipboardText: vi.fn().mockResolvedValue({ ok: true }),
      pickFiles: vi.fn().mockResolvedValue([]),
      showNotification: vi.fn().mockResolvedValue({ ok: true }),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      onNavigate: vi.fn(() => () => {}),
      minimizeWindow: vi.fn().mockResolvedValue({ ok: true }),
      toggleMaximizeWindow: vi.fn().mockResolvedValue({ maximized: false }),
      closeWindow: vi.fn().mockResolvedValue({ ok: true }),
      isWindowMaximized: vi.fn().mockResolvedValue(false),
      onWindowMaximizedChange: vi.fn(() => () => {}),
      getVoiceSettings: vi.fn().mockResolvedValue({ ...DEFAULT_VOICE_SETTINGS_PUBLIC, enabled: true, mode: 'local' }),
      saveVoiceSettings: vi.fn(),
      detectLocalVoice: vi.fn().mockResolvedValue({ available: false, backends: [] }),
      transcribeVoice: vi.fn().mockResolvedValue({ ok: true, text: 'should not run' }),
    };

    const stopTrackSpy1 = vi.fn();
    const stopTrackSpy2 = vi.fn();
    let pendingResolve: ((stream: MediaStream) => void) | null = null;
    const getUserMediaSpy = vi
      .fn()
      .mockResolvedValueOnce({ getTracks: () => [{ stop: stopTrackSpy1 }] })
      .mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            pendingResolve = resolve;
          }),
      );

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state: 'inactive' | 'recording' = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: BlobEvent) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;

      start() {
        this.state = 'recording';
      }

      stop() {
        this.state = 'inactive';
        this.onstop?.();
      }
    }
    globalThis.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;

    useWorkbenchStore.setState({
      voiceSettings: { ...DEFAULT_VOICE_SETTINGS_PUBLIC, enabled: true, mode: 'local' },
    });

    const { unmount } = render(<ComposerBar sessionName="secretary" />);
    const micBtn = screen.getByRole('button', { name: '开始语音输入' });
    micBtn.focus();
    fireEvent.click(micBtn);

    await screen.findByRole('button', { name: '停止语音输入' });

    // Press Escape on window while focus is NOT inside textarea -> must cancel and release mic track
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(stopTrackSpy1).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: '开始语音输入' })).toBeInTheDocument();
    });
    expect(window.desktopBridge.transcribeVoice).not.toHaveBeenCalled();

    // Unmount while second getUserMedia() is still pending -> late stream must immediately stop tracks
    fireEvent.click(screen.getByRole('button', { name: '开始语音输入' }));
    unmount();
    await act(async () => {
      pendingResolve?.({ getTracks: () => [{ stop: stopTrackSpy2 }] } as unknown as MediaStream);
    });
    expect(stopTrackSpy2).toHaveBeenCalledTimes(1);
  });

  it('clamps upward ModelPickerPopover max-height and viewport position via fixed portal above trigger', async () => {
    render(<ComposerBar sessionName="secretary" />);
    const capsule = screen.getByTestId('composer-capsule');
    const trigger = within(capsule).getByRole('button', { name: '切换模型' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 260,
      bottom: 292,
      left: 220,
      right: 340,
      width: 120,
      height: 32,
      x: 220,
      y: 260,
      toJSON: () => ({}),
    });

    fireEvent.click(trigger);

    await waitFor(() => {
      const menu = screen.getByRole('menu', { name: '切换模型菜单' });
      expect(menu).toBeInTheDocument();
      // Fixed portal: 260 - 48 = 212px max-height so popover never clips past titlebar/triage bar,
      // and left is clamped >= 12px so narrow windows never clip the left edge
      expect(menu.style.position).toBe('fixed');
      expect(menu.style.maxHeight).toBe('212px');
      expect(Number.parseInt(menu.style.left, 10)).toBeGreaterThanOrEqual(12);
    });
  });

  it('renders concise single-line placeholder across all 4 built-in locales and keeps empty textarea strictly single-line even in narrow viewports', async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({ sendMessage: sendSpy });

    const cases: Array<{ locale: 'zh-CN' | 'en' | 'fr' | 'ru'; expected: string }> = [
      { locale: 'zh-CN', expected: '发消息给 secretary' },
      { locale: 'en', expected: 'Message secretary' },
      { locale: 'fr', expected: 'Écrire à secretary' },
      { locale: 'ru', expected: 'Написать secretary' },
    ];

    const { rerender, unmount } = render(<ComposerBar sessionName="secretary" />);

    for (const { locale, expected } of cases) {
      act(() => {
        useI18nStore.getState().setLocale(locale);
      });
      for (const shortcut of ['enter', 'mod_enter'] as const) {
        act(() => {
          useWorkbenchStore.setState({ sendShortcut: shortcut });
        });
        const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
        expect(textarea.placeholder).toBe(expected);
        expect(textarea.placeholder).not.toMatch(/Shift\+Enter|Ctrl\/⌘|粘贴|paste|coller|вставка/i);
      }
    }

    // Even when a narrow viewport, long session name, or long custom locale placeholder
    // would cause scrollHeight > 36 while empty, empty composer textarea stays locked to 36px
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    let mockScrollHeight = 72;
    let mockClientWidth = 240;
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => mockScrollHeight,
    });
    Object.defineProperty(textarea, 'clientWidth', {
      configurable: true,
      get: () => mockClientWidth,
    });

    rerender(<ComposerBar sessionName="as-very-long-worker-session-name-that-could-wrap" />);
    expect(textarea.style.height).toBe('36px');
    expect(textarea.style.overflowY).toBe('hidden');

    act(() => {
      useI18nStore.setState({
        locale: 'custom-verbose',
        customPacks: {
          'custom-verbose': {
            id: 'custom-verbose',
            name: 'Verbose Custom',
            baseLocale: 'en',
            messages: {
              'composer.placeholderEnter':
                'A very long custom locale placeholder for {session} that would wrap onto multiple lines if not locked to single-line',
              'composer.placeholderModEnter':
                'A very long custom locale placeholder for {session} that would wrap onto multiple lines if not locked to single-line',
            },
            updatedAt: '2026-12-24T00:00:00Z',
          },
        },
      });
    });
    expect(textarea.placeholder).toContain('as-very-long-worker-session-name-that-could-wrap');
    expect(textarea.style.height).toBe('36px');
    expect(textarea.style.overflowY).toBe('hidden');

    mockClientWidth = 180;
    fireEvent(window, new Event('resize'));
    expect(textarea.style.height).toBe('36px');
    expect(textarea.style.overflowY).toBe('hidden');

    // Non-empty multiline text expands naturally, clamps to 160px with auto scroll on long paste,
    // and collapses back to 36px with hidden overflow after sending clears the input
    fireEvent.change(textarea, { target: { value: 'line 1\nline 2' } });
    expect(textarea.style.height).toBe('74px');
    expect(textarea.style.overflowY).toBe('hidden');

    mockScrollHeight = 240;
    fireEvent.change(textarea, {
      target: { value: Array.from({ length: 12 }, (_, i) => `pasted line ${i + 1}`).join('\n') },
    });
    expect(textarea.style.height).toBe('160px');
    expect(textarea.style.overflowY).toBe('auto');

    act(() => {
      useWorkbenchStore.setState({ sendShortcut: 'enter' });
    });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(textarea.value).toBe('');
      expect(textarea.style.height).toBe('36px');
      expect(textarea.style.overflowY).toBe('hidden');
    });

    // CSS guarantees single-line ellipsis truncation for ::placeholder and initial 36px height
    // without collapsing the shared SelectionAnnotationOverlay multi-line textarea
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/theme.css'),
      'utf-8',
    );
    expect(css).toMatch(/\.composer-textarea\s*\{[^}]*height:\s*36px;[^}]*min-height:\s*36px;/s);
    expect(css).toMatch(
      /\.composer-textarea::placeholder\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s,
    );
    expect(css).toMatch(
      /\.composer-textarea\.selection-popover-textarea\s*\{[^}]*height:\s*auto;[^}]*min-height:\s*52px;[^}]*overflow-y:\s*auto;[^}]*resize:\s*vertical;/s,
    );
    expect(css).toMatch(
      /\.composer-textarea\.selection-popover-textarea::placeholder\s*\{[^}]*white-space:\s*normal;/s,
    );

    unmount();
  });
});
