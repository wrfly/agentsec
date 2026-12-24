import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { DesktopBridge, LocalBootstrapState, ServerProfile } from '../src/types/protocol';

function createMockDaemonFetch(tokenExpected: string) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (auth !== `Bearer ${tokenExpected}`) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    if (url.includes('/api/state')) {
      return new Response(
        JSON.stringify({
          server: {
            server_id: 'local',
            hostname: 'devbox',
            platform: 'linux',
            version: '1.0',
            home: '/home/dev/.agentsec',
          },
          sessions: [
            {
              name: 'worker-alpha',
              role: 'worker',
              engine: 'agy',
              status: 'running',
              dir: '/repo',
              has_pty: true,
            },
            {
              name: 'secretary',
              role: 'secretary',
              engine: 'agy',
              status: 'idle',
              dir: '/home/dev/.agentsec',
              has_pty: true,
            },
          ],
          decisions: [],
          todos: [],
          reminders: [],
          updated_at: '2026-12-24T04:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/turns')) {
      return new Response(
        JSON.stringify({
          session: 'secretary',
          engine: 'agy',
          turns: [],
          tui_state: { status: 'idle' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/inspector')) {
      return new Response(
        JSON.stringify({
          session: 'secretary',
          worker_meta: { name: 'secretary', role: 'secretary', engine: 'agy', status: 'idle' },
          steps: [],
          children: [],
          git_diff: { repo_dir: '', files: [] },
          reports: [],
          leftovers: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/locales')) {
      return new Response(JSON.stringify({ ok: true, locales: [] }), { status: 200 });
    }
    if (url.includes('/api/reviews/drafts')) {
      return new Response(JSON.stringify({ draft: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
}

function createFakeElectronBridge(overrides: Partial<DesktopBridge> = {}): {
  bridge: DesktopBridge;
  emitBootstrapState: (state: LocalBootstrapState) => void;
} {
  const bootstrapListeners = new Set<(state: LocalBootstrapState) => void>();
  let savedServers: ServerProfile[] = [];

  const bridge: DesktopBridge = {
    isElectron: true,
    platform: 'linux',
    getAppInfo: vi.fn(async () => ({ platform: 'linux', version: '0.1.0', electronVersion: '43.0.0' })),
    listServers: vi.fn(async () => savedServers),
    saveServer: vi.fn(async (profile: ServerProfile) => {
      savedServers = [...savedServers.filter((s) => s.id !== profile.id), profile];
      return savedServers;
    }),
    removeServer: vi.fn(async (id: string) => {
      savedServers = savedServers.filter((s) => s.id !== id);
      return savedServers;
    }),
    detectLocalDaemon: vi.fn(async () => ({
      found: true,
      url: 'http://127.0.0.1:17830',
      port: 17830,
      token: 'fresh-token-abc',
      pid: 1234,
    })),
    bootstrapLocal: vi.fn(async (): Promise<LocalBootstrapState> => ({
      phase: 'ready',
      daemonRunning: true,
      secretaryRunning: true,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: 'fresh-token-abc',
      startedDaemon: true,
      startedSecretary: true,
      updatedAt: Date.now(),
    })),
    getBootstrapState: vi.fn(async (): Promise<LocalBootstrapState> => ({
      phase: 'idle',
      daemonRunning: false,
      secretaryRunning: false,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: '',
      updatedAt: Date.now(),
    })),
    onBootstrapStateChange: vi.fn((listener) => {
      bootstrapListeners.add(listener);
      return () => bootstrapListeners.delete(listener);
    }),
    importSshConfig: vi.fn(async () => []),
    connectServer: vi.fn(async (profile) => ({
      serverId: profile.id,
      connected: true,
      localUrl: profile.url || 'http://127.0.0.1:17830',
      wsBaseUrl: 'ws://127.0.0.1:17830',
      token: profile.token || 'fresh-token-abc',
      remotePort: 17830,
    })),
    disconnectServer: vi.fn(async () => ({ ok: true })),
    readClipboardImage: vi.fn(async () => null),
    writeClipboardText: vi.fn(async () => ({ ok: true })),
    pickFiles: vi.fn(async () => []),
    showNotification: vi.fn(async () => ({ ok: true })),
    openExternal: vi.fn(async () => ({ ok: true })),
    onNavigate: vi.fn(() => () => {}),
    minimizeWindow: vi.fn(async () => ({ ok: true })),
    toggleMaximizeWindow: vi.fn(async () => ({ maximized: false })),
    closeWindow: vi.fn(async () => ({ ok: true })),
    isWindowMaximized: vi.fn(async () => false),
    onWindowMaximizedChange: vi.fn(() => () => {}),
    ...overrides,
  };

  return {
    bridge,
    emitBootstrapState: (state) => {
      for (const l of bootstrapListeners) l(state);
    },
  };
}

describe('Desktop auto-bootstrap zero-friction renderer UX', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useWorkbenchStore.setState({
      mode: 'demo',
      servers: {},
      serverOrder: [],
      selectedServerId: '',
      activeSessionName: 'secretary',
      localBootstrap: null,
      toast: null,
    });
  });

  afterEach(() => {
    cleanup();
    delete window.desktopBridge;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('shows live startup progress, then auto-connects with fresh token and selects secretary', async () => {
    let resolveBoot!: (state: LocalBootstrapState) => void;
    const bootPromise = new Promise<LocalBootstrapState>((resolve) => {
      resolveBoot = resolve;
    });

    const { bridge, emitBootstrapState } = createFakeElectronBridge({
      bootstrapLocal: vi.fn(() => bootPromise),
    });
    window.desktopBridge = bridge;
    globalThis.fetch = createMockDaemonFetch('fresh-token-abc') as unknown as typeof fetch;

    render(<App />);

    // Initially shows checking progress (no error alert)
    await waitFor(() => {
      expect(screen.getByText('正在检测本机服务...')).toBeInTheDocument();
    });

    // Progresses to starting daemon
    emitBootstrapState({
      phase: 'starting_daemon',
      daemonRunning: false,
      secretaryRunning: false,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: '',
      updatedAt: Date.now(),
    });
    await waitFor(() => {
      expect(screen.getByText('正在启动本机 Daemon...')).toBeInTheDocument();
    });

    // Progresses to starting secretary
    emitBootstrapState({
      phase: 'starting_secretary',
      daemonRunning: true,
      secretaryRunning: false,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: 'fresh-token-abc',
      updatedAt: Date.now(),
    });
    await waitFor(() => {
      expect(screen.getByText('正在拉起秘书会话...')).toBeInTheDocument();
    });

    // Finishes ready -> connects live daemon with fresh token & selects `secretary` (even though worker-alpha is first in sessions[])
    resolveBoot({
      phase: 'ready',
      daemonRunning: true,
      secretaryRunning: true,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: 'fresh-token-abc',
      startedDaemon: true,
      startedSecretary: true,
      updatedAt: Date.now(),
    });

    await waitFor(() => {
      const s = useWorkbenchStore.getState();
      expect(s.mode).toBe('live');
      expect(s.selectedServerId).toBe('local');
      expect(s.activeSessionName).toBe('secretary');
      expect(s.servers.local?.connectionStatus).toBe('connected');
      expect(s.servers.local?.token).toBe('fresh-token-abc');
    });

    // Overlay vanishes once live server is connected
    expect(screen.queryByLabelText('本机服务自动启动状态')).not.toBeInTheDocument();
  });

  it('displays error details with one-click Retry Startup button and recovers cleanly on retry', async () => {
    let attempt = 0;
    const { bridge } = createFakeElectronBridge({
      bootstrapLocal: vi.fn(async (): Promise<LocalBootstrapState> => {
        attempt += 1;
        if (attempt === 1) {
          return {
            phase: 'error',
            daemonRunning: false,
            secretaryRunning: false,
            daemonUrl: 'http://127.0.0.1:17830',
            daemonPort: 17830,
            token: '',
            error: 'Could not locate the `agentsec` CLI binary.',
            detail: 'Checked ~/.local/bin/agentsec and PATH.',
            updatedAt: Date.now(),
          };
        }
        return {
          phase: 'ready',
          daemonRunning: true,
          secretaryRunning: true,
          daemonUrl: 'http://127.0.0.1:17830',
          daemonPort: 17830,
          token: 'retried-token-777',
          startedDaemon: true,
          startedSecretary: true,
          updatedAt: Date.now(),
        };
      }),
      detectLocalDaemon: vi.fn(async () => ({
        found: attempt >= 2,
        url: 'http://127.0.0.1:17830',
        port: 17830,
        token: attempt >= 2 ? 'retried-token-777' : '',
      })),
      connectServer: vi.fn(async (profile) => ({
        serverId: profile.id,
        connected: true,
        localUrl: 'http://127.0.0.1:17830',
        wsBaseUrl: 'ws://127.0.0.1:17830',
        token: 'retried-token-777',
        remotePort: 17830,
      })),
    });
    window.desktopBridge = bridge;
    globalThis.fetch = createMockDaemonFetch('retried-token-777') as unknown as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('本机服务启动失败')).toBeInTheDocument();
      expect(screen.getByText('Could not locate the `agentsec` CLI binary.')).toBeInTheDocument();
      expect(screen.getByText('Checked ~/.local/bin/agentsec and PATH.')).toBeInTheDocument();
    });

    // Click "重试启动"
    fireEvent.click(screen.getByRole('button', { name: '重试启动' }));

    await waitFor(() => {
      const s = useWorkbenchStore.getState();
      expect(s.mode).toBe('live');
      expect(s.servers.local?.connectionStatus).toBe('connected');
      expect(s.activeSessionName).toBe('secretary');
    });
    expect(screen.queryByText('本机服务启动失败')).not.toBeInTheDocument();
  });

  it('allows falling back to Offline Demo from the bootstrap error panel', async () => {
    const { bridge } = createFakeElectronBridge({
      bootstrapLocal: vi.fn(async (): Promise<LocalBootstrapState> => ({
        phase: 'error',
        daemonRunning: false,
        secretaryRunning: false,
        daemonUrl: 'http://127.0.0.1:17830',
        daemonPort: 17830,
        token: '',
        error: 'tmux not installed',
        updatedAt: Date.now(),
      })),
    });
    window.desktopBridge = bridge;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('tmux not installed')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '进入离线演示' }));

    await waitFor(() => {
      expect(useWorkbenchStore.getState().mode).toBe('demo');
    });
    expect(screen.queryByText('tmux not installed')).not.toBeInTheDocument();
  });

  it('syncs immediately to in-flight main-process bootstrap phase on renderer mount', async () => {
    let resolveBoot!: (state: LocalBootstrapState) => void;
    const bootPromise = new Promise<LocalBootstrapState>((resolve) => {
      resolveBoot = resolve;
    });

    const { bridge } = createFakeElectronBridge({
      getBootstrapState: vi.fn(async (): Promise<LocalBootstrapState> => ({
        phase: 'starting_secretary',
        daemonRunning: true,
        secretaryRunning: false,
        daemonUrl: 'http://127.0.0.1:17830',
        daemonPort: 17830,
        token: 'fresh-token-abc',
        updatedAt: Date.now(),
      })),
      bootstrapLocal: vi.fn(() => bootPromise),
    });
    window.desktopBridge = bridge;
    globalThis.fetch = createMockDaemonFetch('fresh-token-abc') as unknown as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('正在拉起秘书会话...')).toBeInTheDocument();
    });

    resolveBoot({
      phase: 'ready',
      daemonRunning: true,
      secretaryRunning: true,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: 'fresh-token-abc',
      updatedAt: Date.now(),
    });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().servers.local?.connectionStatus).toBe('connected');
    });
  });

  it('skips local bootstrap for remote-only configs and clears bootstrap state once a remote server connects', async () => {
    const remoteProfile: ServerProfile = {
      id: 'remote-prod',
      name: 'Prod Box',
      kind: 'direct_url',
      url: 'http://127.0.0.1:18888',
      token: 'remote-tok',
      autoConnect: true,
    };
    const localProfile: ServerProfile = {
      id: 'local',
      name: 'Local Daemon',
      kind: 'local',
      url: 'http://127.0.0.1:17830',
      token: '',
      autoConnect: true,
    };

    // Case 1: local fails, remote connects -> localBootstrap cleared so later disconnect doesn't resurrect overlay
    const { bridge } = createFakeElectronBridge({
      listServers: vi.fn(async () => [localProfile, remoteProfile]),
      bootstrapLocal: vi.fn(async (): Promise<LocalBootstrapState> => ({
        phase: 'error',
        daemonRunning: false,
        secretaryRunning: false,
        daemonUrl: 'http://127.0.0.1:17830',
        daemonPort: 17830,
        token: '',
        error: 'local unavailable',
        updatedAt: Date.now(),
      })),
      connectServer: vi.fn(async (profile) => ({
        serverId: profile.id,
        connected: true,
        localUrl: profile.url || 'http://127.0.0.1:18888',
        wsBaseUrl: 'ws://127.0.0.1:18888',
        token: profile.token || 'remote-tok',
      })),
    });
    window.desktopBridge = bridge;
    globalThis.fetch = createMockDaemonFetch('remote-tok') as unknown as typeof fetch;

    render(<App />);

    await waitFor(() => {
      const s = useWorkbenchStore.getState();
      expect(s.servers['remote-prod']?.connectionStatus).toBe('connected');
      expect(s.localBootstrap).toBeNull();
    });

    // Simulate transient WS disconnect on remote server: stale local error overlay must NOT reappear
    useWorkbenchStore.setState((s) => ({
      servers: {
        ...s.servers,
        'remote-prod': {
          ...s.servers['remote-prod'],
          connectionStatus: 'disconnected',
        },
      },
    }));
    expect(screen.queryByLabelText('本机服务自动启动状态')).not.toBeInTheDocument();
  });
});
