import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBridge } from '../electron/types';
import { normalizeSessionStatus } from '../src/api/client';
import {
  clearAllPendingDialogNotifications,
  getActivePendingDialogNotificationCount,
  getSessionPromptDialog,
  isSessionBlockedOrPermission,
  resolveEffectiveSessionStatus,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type {
  DaemonState,
  ServerProfile,
  SessionSummary,
  TuiPromptDialog,
} from '../src/types/protocol';
import {
  extractWorkspaceTrustPath,
  isAutoHandledWorkspaceTrustDialog,
  isOwnWorkspacePath,
  isWorkspaceTrustDialog,
  PERMISSION_NOTIFY_DEBOUNCE_MS,
  QUESTION_NOTIFY_DEBOUNCE_MS,
  shouldSuppressOwnWorkspaceTrustNotification,
} from '../src/utils/dialogNotifications';

function makeBridge(showNotification = vi.fn().mockResolvedValue({ ok: true })): DesktopBridge {
  return {
    isElectron: true,
    getAppInfo: vi.fn().mockResolvedValue({ version: '0.1.0', platform: 'linux', arch: 'x64' }),
    listServers: vi.fn().mockResolvedValue([]),
    saveServer: vi.fn().mockResolvedValue(undefined),
    removeServer: vi.fn().mockResolvedValue(undefined),
    detectLocalDaemon: vi.fn().mockResolvedValue({ found: false, url: '', port: 0, token: '' }),
    importSshConfig: vi.fn().mockResolvedValue([]),
    connectServer: vi.fn().mockResolvedValue({
      serverId: 'srv-1',
      connected: true,
      localUrl: 'http://127.0.0.1:17830',
      wsBaseUrl: 'ws://127.0.0.1:17830',
      token: 'tok',
    }),
    disconnectServer: vi.fn().mockResolvedValue({ ok: true }),
    readClipboardImage: vi.fn().mockResolvedValue(null),
    writeClipboardText: vi.fn().mockResolvedValue({ ok: true }),
    pickFiles: vi.fn().mockResolvedValue([]),
    showNotification,
    openExternal: vi.fn().mockResolvedValue({ ok: true }),
    onNavigate: vi.fn(() => () => {}),
    minimizeWindow: vi.fn().mockResolvedValue({ ok: true }),
    toggleMaximizeWindow: vi.fn().mockResolvedValue({ maximized: false }),
    closeWindow: vi.fn().mockResolvedValue({ ok: true }),
    isWindowMaximized: vi.fn().mockResolvedValue(false),
    onWindowMaximizedChange: vi.fn(() => () => {}),
    getVoiceSettings: vi.fn().mockResolvedValue({
      enabled: false,
      mode: 'local',
      language: 'auto',
      localModel: 'small',
      localEndpoint: '',
      localCommand: '',
      apiEndpoint: '',
      apiModel: '',
      hasApiKey: false,
      apiKeyMask: '',
    }),
    saveVoiceSettings: vi.fn().mockResolvedValue({
      enabled: false,
      mode: 'local',
      language: 'auto',
      localModel: 'small',
      localEndpoint: '',
      localCommand: '',
      apiEndpoint: '',
      apiModel: '',
      hasApiKey: false,
      apiKeyMask: '',
    }),
    detectLocalVoice: vi.fn().mockResolvedValue({ available: false, backends: [] }),
    transcribeVoice: vi.fn().mockResolvedValue({ ok: true, text: '' }),
  };
}

function seedStoreWithSessions(sessions: SessionSummary[]): void {
  const profile: ServerProfile = {
    id: 'srv-1',
    name: 'Local Server',
    kind: 'local',
  };
  const daemonState: DaemonState = {
    server: {
      server_id: 'srv-1',
      hostname: 'localhost',
      platform: 'linux',
      version: '1.0.0',
      home: '/home/mr/.agentsec',
    },
    sessions,
    decisions: [],
    todos: [],
    reminders: [],
    updated_at: '2026-12-25T06:00:00Z',
  };
  useWorkbenchStore.setState({
    servers: {
      'srv-1': {
        profile,
        connectionStatus: 'connected',
        state: daemonState,
      },
    },
    serverOrder: ['srv-1'],
    activeServerId: 'srv-1',
    selectedServerId: 'srv-1',
    activeSessionName: sessions[0]?.name ?? 'secretary',
    turnsCache: {},
    pendingReplyBySession: {},
  });
}

const OWN_WORK_TRUST_DIALOG: TuiPromptDialog = {
  kind: 'trust',
  title: 'Do you trust the contents of this project?',
  command_or_detail: 'Accessing workspace: /home/mr/.agentsec/work/c1aud3-launch-check',
  options: [
    { label: 'Yes, I trust this folder', keys: ['Enter'], style: 'primary' },
    { label: 'No, exit', keys: ['Down', 'Enter'], style: 'danger' },
  ],
};

const UNEXPECTED_ETC_TRUST_DIALOG: TuiPromptDialog = {
  kind: 'trust',
  title: 'Do you trust the contents of this project?',
  command_or_detail: 'Accessing workspace:\n/etc',
  options: [
    { label: 'Yes, I trust this folder', keys: ['Enter'], style: 'primary' },
    { label: 'No, exit', keys: ['Down', 'Enter'], style: 'danger' },
  ],
};

const REAL_BASH_PERMISSION_DIALOG: TuiPromptDialog = {
  kind: 'permission',
  title: 'Do you want to proceed?',
  command_or_detail: 'rm -rf /tmp/build-cache',
  options: [
    { label: 'Yes', keys: ['1'], style: 'primary' },
    { label: 'No', keys: ['3'], style: 'danger' },
  ],
};

const ASK_QUESTION_DIALOG: TuiPromptDialog = {
  kind: 'question',
  title: 'Choose rollout strategy?',
  command_or_detail: '',
  question_index: 1,
  question_total: 1,
  options: [
    { label: '(Recommended) Canary first', keys: ['Enter'], style: 'primary', recommended: true },
    { label: 'Full rollout', keys: ['Down', 'Enter'], style: 'secondary' },
  ],
};

describe('workspace trust filtering & OS notification debounce', () => {
  let showNotification: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    clearAllPendingDialogNotifications();
    showNotification = vi.fn().mockResolvedValue({ ok: true });
    window.desktopBridge = makeBridge(showNotification);
  });

  afterEach(() => {
    clearAllPendingDialogNotifications();
    delete window.desktopBridge;
    vi.useRealTimers();
  });

  it('accurately identifies own-workspace trust dialogs and rejects dangerous/unexpected paths', () => {
    expect(extractWorkspaceTrustPath(OWN_WORK_TRUST_DIALOG)).toBe(
      '/home/mr/.agentsec/work/c1aud3-launch-check',
    );
    expect(isWorkspaceTrustDialog(OWN_WORK_TRUST_DIALOG)).toBe(true);
    expect(isWorkspaceTrustDialog(REAL_BASH_PERMISSION_DIALOG)).toBe(false);
    expect(isWorkspaceTrustDialog(ASK_QUESTION_DIALOG)).toBe(false);

    // Hooks need review is never treated as a harmless workspace trust prompt
    expect(
      isWorkspaceTrustDialog({
        kind: 'trust',
        title: 'Hooks need review before enabling',
        command_or_detail: 'Accessing workspace:\n/home/mr/.agentsec/work/c1aud3-launch-check',
        options: [{ label: 'Review', keys: ['Enter'] }],
      }),
    ).toBe(false);

    expect(
      isOwnWorkspacePath(
        '/home/mr/.agentsec/work/c1aud3-launch-check',
        'c1aud3-launch-check',
        '',
      ),
    ).toBe(true);
    expect(
      isOwnWorkspacePath(
        '/home/mr/.agentsec/work/c1aud3-launch-ch...',
        'c1aud3-launch-check',
        '',
      ),
    ).toBe(true);
    expect(
      isOwnWorkspacePath(
        '~/.claudesec/work/c1aud3-launch-check',
        'c1aud3-launch-check',
        '',
      ),
    ).toBe(true);
    expect(
      isOwnWorkspacePath(
        '/home/mr/github/claudesec',
        'repo-worker',
        '~/github/claudesec',
      ),
    ).toBe(true);

    // Dangerous paths & traversal must never match
    expect(isOwnWorkspacePath('/etc', 'c1aud3-launch-check', '/home/mr/repo')).toBe(false);
    expect(
      isOwnWorkspacePath('/home/mr/.agentsec/work/other-worker', 'c1aud3-launch-check', ''),
    ).toBe(false);
    expect(
      isOwnWorkspacePath(
        '/home/mr/.agentsec/work/c1aud3-launch-check/../../etc',
        'c1aud3-launch-check',
        '',
      ),
    ).toBe(false);
    expect(
      isOwnWorkspacePath('/home/mr/github/claudesec-evil', 'repo-worker', '/home/mr/github/claudesec'),
    ).toBe(false);
    expect(isOwnWorkspacePath('/home/mr/.agentsec/work/foo-bar', 'foo', '')).toBe(false);
    expect(isOwnWorkspacePath('/home/mr/.agentsec/work/foo...', 'foo', '')).toBe(false);
    expect(
      isOwnWorkspacePath('/home/mr/.agentsec/work/c...', 'c1aud3-launch-check', ''),
    ).toBe(false);
    expect(
      isOwnWorkspacePath('/home/mr/github/claudesec...', 'repo-worker', '/home/mr/github/claudesec'),
    ).toBe(false);
    expect(
      isOwnWorkspacePath('/home/mr/github/c...', 'repo-worker', '/home/mr/github/claudesec'),
    ).toBe(false);
    expect(
      isOwnWorkspacePath('/home/mr/github/claudesec/sub/..', 'repo-worker', '/home/mr/github/claudesec'),
    ).toBe(false);
    expect(isOwnWorkspacePath('/root', 'secretary', '', true)).toBe(false);

    // STARTING session with permission dialog quoting trust text must NEVER be muted
    expect(
      isAutoHandledWorkspaceTrustDialog(
        {
          kind: 'permission',
          title: 'Do you want to proceed?',
          command_or_detail: 'grep "Do you trust this folder" /etc/passwd',
          options: [
            { label: 'Yes', keys: ['1'] },
            { label: 'No', keys: ['2'] },
          ],
        },
        {
          name: 'c1aud3-launch-check',
          raw_state: 'STARTING',
          role: 'worker',
          dir: '',
        },
      ),
    ).toBe(false);

    // Electron last-line guard suppresses exact own-workspace trust flashes only
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要审批：c1aud3-launch-check',
        body: 'Accessing workspace: /home/mr/.agentsec/work/c1aud3-launch-ch...',
        serverId: 'srv-1',
        sessionName: 'c1aud3-launch-check',
      }),
    ).toBe(true);
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要审批：c1aud3-launch-check',
        body: 'Accessing workspace: /etc',
        serverId: 'srv-1',
        sessionName: 'c1aud3-launch-check',
      }),
    ).toBe(false);
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要审批：repo-worker',
        body: 'rm -rf /tmp/build-cache',
        serverId: 'srv-1',
        sessionName: 'repo-worker',
      }),
    ).toBe(false);
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要审批：foo',
        body: 'Accessing workspace: /home/mr/.agentsec/work/foo-bar',
        serverId: 'srv-1',
        sessionName: 'foo',
      }),
    ).toBe(false);
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要审批：foo',
        body: 'Accessing workspace: /home/mr/.agentsec/work/foo...',
        serverId: 'srv-1',
        sessionName: 'foo',
      }),
    ).toBe(false);
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要审批：c1aud3-launch-check',
        body: 'echo hi\nAccessing workspace: /home/mr/.agentsec/work/c1aud3-launch-check\nrm -rf / && echo done',
        serverId: 'srv-1',
        sessionName: 'c1aud3-launch-check',
      }),
    ).toBe(false);
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要决策：c1aud3-launch-check',
        body: 'Accessing workspace: /home/mr/.agentsec/work/c1aud3-launch-check',
        serverId: 'srv-1',
        sessionName: 'c1aud3-launch-check',
        decisionId: 'dec-42',
      }),
    ).toBe(false);
    expect(
      shouldSuppressOwnWorkspaceTrustNotification({
        title: '需要审批：secretary',
        body: 'Accessing workspace: /root',
        serverId: 'srv-1',
        sessionName: 'secretary',
      }),
    ).toBe(false);
  });

  it('silently suppresses OS notifications and attention escalation for own-workspace trust dialogs', () => {
    const workerSession: SessionSummary = {
      name: 'c1aud3-launch-check',
      role: 'worker',
      engine: 'agy',
      status: 'running',
      raw_state: 'STARTING',
      dir: '/home/mr/.agentsec/work/c1aud3-launch-check',
      children: [],
      has_pty: true,
    };
    seedStoreWithSessions([workerSession]);

    // Case 1: Backend marks auto_handled=true
    useWorkbenchStore.getState().handleWsEvent('srv-1', {
      type: 'tui.dialog',
      session: 'c1aud3-launch-check',
      payload: {
        dialog: { ...OWN_WORK_TRUST_DIALOG, auto_handled: true, workspace_trust: true },
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: { ...OWN_WORK_TRUST_DIALOG, auto_handled: true, workspace_trust: true },
        },
      },
    });

    // Case 2: Legacy daemon without auto_handled flag
    useWorkbenchStore.getState().handleWsEvent('srv-1', {
      type: 'tui.dialog',
      session: 'c1aud3-launch-check',
      payload: {
        dialog: OWN_WORK_TRUST_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: OWN_WORK_TRUST_DIALOG,
        },
      },
    });

    expect(getActivePendingDialogNotificationCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(showNotification).not.toHaveBeenCalled();

    const updated = useWorkbenchStore
      .getState()
      .servers['srv-1']!.state!.sessions.find((s) => s.name === 'c1aud3-launch-check')!;
    expect(updated.pending_dialog).toBe(false);
    expect(updated.status).toBe('running');
    expect(getSessionPromptDialog(updated)).toBeNull();
    expect(isSessionBlockedOrPermission(updated)).toBe(false);
    expect(resolveEffectiveSessionStatus(updated)).toBe('running');

    // normalizeSessionStatus also prevents legacy daemon payloads from flipping status to waiting_permission
    const normalized = normalizeSessionStatus({
      ...workerSession,
      status: 'needs_attention',
      pending_dialog: true,
      needs_user: true,
      prompt_dialog: OWN_WORK_TRUST_DIALOG,
    });
    expect(normalized.pending_dialog).toBe(false);
    expect(normalized.status).toBe('running');
  });

  it('cancels OS notification when a transient permission dialog disappears before debounce threshold', () => {
    seedStoreWithSessions([
      {
        name: 'repo-worker',
        role: 'worker',
        engine: 'claude',
        status: 'running',
        dir: '/home/mr/repo',
        children: [],
        has_pty: true,
      },
    ]);

    useWorkbenchStore.getState().handleWsEvent('srv-1', {
      type: 'tui.dialog',
      session: 'repo-worker',
      payload: {
        dialog: REAL_BASH_PERMISSION_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: REAL_BASH_PERMISSION_DIALOG,
        },
      },
    });

    // Not fired immediately
    expect(showNotification).not.toHaveBeenCalled();
    expect(getActivePendingDialogNotificationCount()).toBe(1);

    // 1s later (< debounce threshold), dialog is auto-dismissed via tui.state
    vi.advanceTimersByTime(1000);
    expect(showNotification).not.toHaveBeenCalled();

    useWorkbenchStore.getState().handleWsEvent('srv-1', {
      type: 'tui.state',
      session: 'repo-worker',
      payload: {
        tui_state: {
          status: 'thinking',
          prompt_dialog: null,
        },
      },
    });

    expect(getActivePendingDialogNotificationCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('fires OS notification for persistent real Bash permission & unexpected /etc trust dialogs after debounce', () => {
    seedStoreWithSessions([
      {
        name: 'repo-worker',
        role: 'worker',
        engine: 'claude',
        status: 'running',
        dir: '/home/mr/repo',
        children: [],
        has_pty: true,
      },
      {
        name: 'c1aud3-launch-check',
        role: 'worker',
        engine: 'agy',
        status: 'running',
        raw_state: 'STARTING',
        dir: '/home/mr/.agentsec/work/c1aud3-launch-check',
        children: [],
        has_pty: true,
      },
    ]);

    useWorkbenchStore.getState().handleWsEvent('srv-1', {
      type: 'tui.dialog',
      session: 'repo-worker',
      payload: {
        dialog: REAL_BASH_PERMISSION_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: REAL_BASH_PERMISSION_DIALOG,
        },
      },
    });
    useWorkbenchStore.getState().handleWsEvent('srv-1', {
      type: 'tui.dialog',
      session: 'c1aud3-launch-check',
      payload: {
        dialog: UNEXPECTED_ETC_TRUST_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: UNEXPECTED_ETC_TRUST_DIALOG,
        },
      },
    });

    // Still suppressed just before threshold
    vi.advanceTimersByTime(PERMISSION_NOTIFY_DEBOUNCE_MS - 100);
    expect(showNotification).not.toHaveBeenCalled();

    // Fires once debounce threshold elapses and dialogs are still active
    vi.advanceTimersByTime(150);
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(showNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionName: 'repo-worker',
        body: 'rm -rf /tmp/build-cache',
      }),
    );
    expect(showNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionName: 'c1aud3-launch-check',
        body: 'Accessing workspace:\n/etc',
      }),
    );
  });

  it('notifies promptly for persistent ask_question dialogs after short debounce and keeps sim agy_trust_dialog active', () => {
    const simSession: SessionSummary = {
      name: 'sim-agy-trust',
      role: 'worker',
      engine: 'agy',
      status: 'running',
      dir: '/home/mr/.agentsec/work/sim-agy-trust',
      simulated: true,
      sim_scenario: 'agy_trust_dialog',
      children: [],
      has_pty: true,
    };
    seedStoreWithSessions([
      {
        name: 'secretary',
        role: 'secretary',
        engine: 'agy',
        status: 'running',
        dir: '/home/mr/.agentsec',
        children: [],
        has_pty: true,
      },
      simSession,
    ]);

    // Interactive sim scenario must NOT be auto-suppressed
    expect(isAutoHandledWorkspaceTrustDialog(OWN_WORK_TRUST_DIALOG, simSession)).toBe(false);

    useWorkbenchStore.getState().handleWsEvent('srv-1', {
      type: 'tui.dialog',
      session: 'secretary',
      payload: {
        dialog: ASK_QUESTION_DIALOG,
        tui_state: {
          status: 'waiting_permission',
          prompt_dialog: ASK_QUESTION_DIALOG,
        },
      },
    });

    vi.advanceTimersByTime(QUESTION_NOTIFY_DEBOUNCE_MS - 100);
    expect(showNotification).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionName: 'secretary',
        body: 'Choose rollout strategy?',
      }),
    );
  });

  it('deduplicates repeated dialog events and cleans up timers on disconnect, removeServer, and demo switch without leaks', async () => {
    seedStoreWithSessions([
      {
        name: 'repo-worker',
        role: 'worker',
        engine: 'claude',
        status: 'running',
        dir: '/home/mr/repo',
        children: [],
        has_pty: true,
      },
    ]);

    const dialogEvent = {
      type: 'tui.dialog' as const,
      session: 'repo-worker',
      payload: {
        dialog: REAL_BASH_PERMISSION_DIALOG,
        tui_state: {
          status: 'waiting_permission' as const,
          prompt_dialog: REAL_BASH_PERMISSION_DIALOG,
        },
      },
    };

    // Repeated identical events keep a single timer
    useWorkbenchStore.getState().handleWsEvent('srv-1', dialogEvent);
    useWorkbenchStore.getState().handleWsEvent('srv-1', dialogEvent);
    useWorkbenchStore.getState().handleWsEvent('srv-1', dialogEvent);
    expect(getActivePendingDialogNotificationCount()).toBe(1);

    // Server disconnects before timer fires -> timer does not emit notification
    useWorkbenchStore.setState((s) => ({
      servers: {
        ...s.servers,
        'srv-1': {
          ...s.servers['srv-1']!,
          connectionStatus: 'disconnected',
        },
      },
    }));
    vi.advanceTimersByTime(PERMISSION_NOTIFY_DEBOUNCE_MS + 500);
    expect(showNotification).not.toHaveBeenCalled();
    expect(getActivePendingDialogNotificationCount()).toBe(0);

    // Reconnect, schedule timer, then removeServer -> clears timer immediately
    useWorkbenchStore.setState((s) => ({
      servers: {
        ...s.servers,
        'srv-1': {
          ...s.servers['srv-1']!,
          connectionStatus: 'connected',
        },
      },
    }));
    useWorkbenchStore.getState().handleWsEvent('srv-1', dialogEvent);
    expect(getActivePendingDialogNotificationCount()).toBe(1);
    await useWorkbenchStore.getState().removeServer('srv-1');
    expect(getActivePendingDialogNotificationCount()).toBe(0);
    vi.advanceTimersByTime(PERMISSION_NOTIFY_DEBOUNCE_MS + 500);
    expect(showNotification).not.toHaveBeenCalled();

    // Schedule timer, then switch to demo mode (cleanupAllClients) -> clears timer immediately
    seedStoreWithSessions([
      {
        name: 'repo-worker',
        role: 'worker',
        engine: 'claude',
        status: 'running',
        dir: '/home/mr/repo',
        children: [],
        has_pty: true,
      },
    ]);
    useWorkbenchStore.getState().handleWsEvent('srv-1', dialogEvent);
    expect(getActivePendingDialogNotificationCount()).toBe(1);
    await useWorkbenchStore.getState().enterDemoMode();
    expect(getActivePendingDialogNotificationCount()).toBe(0);
    vi.advanceTimersByTime(PERMISSION_NOTIFY_DEBOUNCE_MS + 500);
    expect(showNotification).not.toHaveBeenCalled();
  });
});
