import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveInitialProfile, ServerConfigStore } from '../electron/serverStore';
import { LoopbackPortRegistry } from '../electron/security';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import {
  ACTIVE_SERVER_STORAGE_KEY,
  getDaemonClient,
  loadSavedActiveServerId,
  resolveStartupProfile,
  sessionCacheKey,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { DesktopBridge, ServerProfile } from '../src/types/protocol';

function createDaemonFetchByHost(datasets: Record<string, { hostname: string; workerName: string; turnText: string }>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const matchedPort = Object.keys(datasets).find((port) => url.includes(`:${port}`));
    const ds = matchedPort ? datasets[matchedPort] : Object.values(datasets)[0];

    if (url.includes('/api/state')) {
      return new Response(
        JSON.stringify({
          server: {
            server_id: ds.hostname,
            hostname: ds.hostname,
            platform: 'linux',
            version: '2.0',
            home: `/home/dev/.agentsec`,
          },
          sessions: [
            {
              name: 'secretary',
              role: 'secretary',
              engine: 'agy',
              status: 'idle',
              dir: '/repo',
              has_pty: true,
            },
            {
              name: ds.workerName,
              role: 'worker',
              engine: 'claude',
              status: 'running',
              repo_name: 'agentsec',
              dir: '/repo',
              has_pty: true,
            },
          ],
          decisions: [],
          todos: [],
          reminders: [],
          updated_at: '2026-12-25T10:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/turns')) {
      return new Response(
        JSON.stringify({
          session: 'secretary',
          engine: 'agy',
          turns: [
            {
              turn_id: `turn-${ds.hostname}-1`,
              role: 'assistant',
              timestamp: '10:00:00',
              blocks: [{ block_index: 0, type: 'markdown', raw_markdown: ds.turnText }],
            },
          ],
          tui_state: { status: 'idle', prompt_dialog: null },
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
          git_diff: { repo_dir: '/repo', files: [] },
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

function createBridge(profiles: ServerProfile[], portById: Record<string, number>) {
  let saved = [...profiles];
  const connectServer = vi.fn(async (profile: ServerProfile) => {
    const port = portById[profile.id] ?? 17830;
    return {
      serverId: profile.id,
      connected: true,
      localUrl: `http://127.0.0.1:${port}`,
      wsBaseUrl: `ws://127.0.0.1:${port}`,
      token: `tok-${profile.id}`,
      remotePort: 17830,
    };
  });
  const disconnectServer = vi.fn(async () => ({ ok: true }));
  const saveServer = vi.fn(async (profile: ServerProfile) => {
    saved = [...saved.filter((p) => p.id !== profile.id), profile];
    return saved;
  });
  const removeServer = vi.fn(async (id: string) => {
    saved = saved.filter((p) => p.id !== id);
    return saved;
  });

  const bridge: DesktopBridge = {
    isElectron: true,
    platform: 'linux',
    getAppInfo: vi.fn(async () => ({
      platform: 'linux',
      version: '0.2.0',
      electronVersion: '43.10.1',
    })),
    listServers: vi.fn(async () => saved),
    saveServer,
    removeServer,
    detectLocalDaemon: vi.fn(async () => ({
      found: true,
      url: 'http://127.0.0.1:17830',
      port: 17830,
      token: 'tok-local',
      pid: 1001,
    })),
    bootstrapLocal: vi.fn(async () => ({
      phase: 'ready' as const,
      daemonRunning: true,
      secretaryRunning: true,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: 'tok-local',
      updatedAt: Date.now(),
    })),
    getBootstrapState: vi.fn(async () => ({
      phase: 'ready' as const,
      daemonRunning: true,
      secretaryRunning: true,
      daemonUrl: 'http://127.0.0.1:17830',
      daemonPort: 17830,
      token: 'tok-local',
      updatedAt: Date.now(),
    })),
    onBootstrapStateChange: vi.fn(() => () => {}),
    importSshConfig: vi.fn(async () => []),
    connectServer,
    disconnectServer,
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
  };

  return { bridge, connectServer, disconnectServer, saveServer, removeServer };
}

describe('Single Active Secretary Architecture & Minimalist UI', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    delete window.desktopBridge;
    useWorkbenchStore.setState({
      mode: 'demo',
      savedProfiles: [],
      servers: {},
      serverOrder: [],
      activeServerId: '',
      selectedServerId: '',
      activeSessionName: 'secretary',
      localBootstrap: null,
      settingsModalOpen: false,
      settingsTab: 'appearance',
      toast: null,
    });
  });

  afterEach(() => {
    cleanup();
    delete window.desktopBridge;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('connects only 1 server on startup from legacy multi-server config, hides server chrome locally, and cleanly disconnects + resets state when switching to remote SSH', async () => {
    const localProfile: ServerProfile = {
      id: 'local',
      name: 'Local Daemon',
      kind: 'local',
      url: 'http://127.0.0.1:17830',
      token: 'tok-local',
      autoConnect: true,
    };
    const remoteProfile: ServerProfile = {
      id: 'ssh-syd',
      name: 'syd-gpu',
      kind: 'ssh',
      ssh: { alias: 'syd-gpu', hostName: '10.0.1.42', user: 'dev' },
      autoConnect: true,
    };

    const { bridge, connectServer, disconnectServer } = createBridge(
      [localProfile, remoteProfile],
      { local: 17830, 'ssh-syd': 18901 },
    );
    window.desktopBridge = bridge;
    globalThis.fetch = createDaemonFetchByHost({
      '17830': {
        hostname: 'local-host',
        workerName: 'w-local-only',
        turnText: 'Local secretary greeting',
      },
      '18901': {
        hostname: 'syd-gpu-host',
        workerName: 'w-remote-gpu',
        turnText: 'Remote syd-gpu secretary greeting',
      },
    }) as unknown as typeof fetch;

    render(<App />);

    // 1. Startup connects ONLY Local Daemon (never concurrently connecting ssh-syd!)
    await waitFor(() => {
      const s = useWorkbenchStore.getState();
      expect(s.mode).toBe('live');
      expect(s.activeServerId).toBe('local');
      expect(s.serverOrder).toEqual(['local']);
      expect(Object.keys(s.servers)).toEqual(['local']);
      expect(s.savedProfiles.map((p) => p.id)).toEqual(['local', 'ssh-syd']);
    });
    expect(connectServer).toHaveBeenCalledTimes(1);
    expect(connectServer).toHaveBeenCalledWith(expect.objectContaining({ id: 'local' }));
    expect(getDaemonClient('local')).toBeDefined();
    expect(getDaemonClient('ssh-syd')).toBeUndefined();

    // Local UI invariants: no remote badges, no server switcher, no "Local Daemon" prefix in topbar or sidebar
    expect(screen.queryByTestId('topbar-remote-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-remote-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('titlebar-remote-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('statusbar-server-trigger')).not.toBeInTheDocument();
    const sidebar = screen.getByLabelText('项目与会话列表');
    expect(within(sidebar).getByText('工作区')).toBeInTheDocument();
    expect(within(sidebar).getByText('w-local-only')).toBeInTheDocument();
    expect(within(sidebar).queryByText('w-remote-gpu')).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('tab', { name: '服务器' })).not.toBeInTheDocument();
    expect(screen.getByText('Local secretary greeting')).toBeInTheDocument();

    // Seed an active shell tab & cached file on local to prove full state reset on switch
    act(() => {
      useWorkbenchStore.setState({
        shellTabs: [
          {
            id: 'sh-local-1',
            serverId: 'local',
            title: 'bash',
            shellName: 'bash',
            cwd: '/repo',
            host: '',
            hostAlias: '',
            remote: false,
            alive: true,
            exitCode: null,
          },
        ],
        activeShellTabId: 'sh-local-1',
        shellDrawerOpen: true,
        fileCache: { 'local::README.md': { path: 'README.md', content: 'old local file' } },
      });
    });

    // 2. Open "⋮" menu -> click "连接..." -> lands directly on Settings → 连接 tab
    const titlebar = screen.getByTestId('window-titlebar');
    fireEvent.click(within(titlebar).getByRole('button', { name: '更多与设置' }));
    const moreMenu = screen.getByRole('menu', { name: '更多操作与设置菜单' });
    fireEvent.click(within(moreMenu).getByRole('menuitem', { name: /连接\.\.\./ }));

    const settingsDialog = await screen.findByRole('dialog', { name: '设置中心' });
    expect(within(settingsDialog).getByRole('tab', { name: '连接' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // No "All Servers" row exists in Connection settings
    expect(within(settingsDialog).queryByText(/全部服务器/)).not.toBeInTheDocument();

    // 3. Switch to remote SSH profile "syd-gpu"
    const profileList = within(settingsDialog).getByTestId('settings-profile-list');
    fireEvent.click(within(profileList).getByRole('button', { name: /syd-gpu.*切换/ }));

    await waitFor(() => {
      const s = useWorkbenchStore.getState();
      expect(s.activeServerId).toBe('ssh-syd');
      expect(s.selectedServerId).toBe('ssh-syd');
      expect(s.serverOrder).toEqual(['ssh-syd']);
      expect(Object.keys(s.servers)).toEqual(['ssh-syd']);
    });

    // Old connection was cleanly disconnected & client swapped
    expect(disconnectServer).toHaveBeenCalledWith('local');
    expect(getDaemonClient('local')).toBeUndefined();
    expect(getDaemonClient('ssh-syd')).toBeDefined();
    expect(localStorage.getItem(ACTIVE_SERVER_STORAGE_KEY)).toBe('ssh-syd');

    // All stale per-server caches, shells, and old workers are completely cleared (zero ghosts)
    const afterSwitch = useWorkbenchStore.getState();
    expect(afterSwitch.shellTabs).toEqual([]);
    expect(afterSwitch.shellDrawerOpen).toBe(false);
    expect(afterSwitch.fileCache['local::README.md']).toBeUndefined();
    expect(afterSwitch.turnsCache[sessionCacheKey('local', 'secretary')]).toBeUndefined();
    expect(afterSwitch.inspectorCache[sessionCacheKey('local', 'secretary')]).toBeUndefined();

    // Close settings and verify Remote UI displays minimal remote badge in topbar, titlebar & statusbar
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByText('Remote syd-gpu secretary greeting')).toBeInTheDocument();
    });
    expect(screen.queryByText('Local secretary greeting')).not.toBeInTheDocument();
    expect(within(sidebar).getByText('w-remote-gpu')).toBeInTheDocument();
    expect(within(sidebar).queryByText('w-local-only')).not.toBeInTheDocument();
    expect(screen.getByTestId('topbar-remote-badge')).toHaveTextContent('syd-gpu');
    expect(screen.getByTestId('statusbar-remote-badge')).toHaveTextContent('syd-gpu');
    expect(screen.getByTestId('titlebar-remote-badge')).toHaveTextContent('syd-gpu');

    // Late WS event from old disconnected server must be safely ignored
    act(() => {
      useWorkbenchStore.getState().handleWsEvent('local', {
        id: 999,
        type: 'turn.appended',
        session: 'secretary',
        payload: {
          turn: {
            turn_id: 'ghost-turn',
            role: 'assistant',
            timestamp: '10:01:00',
            blocks: [{ block_index: 0, type: 'markdown', raw_markdown: 'Ghost local turn' }],
          },
        },
      });
    });
    expect(
      useWorkbenchStore.getState().turnsCache[sessionCacheKey('local', 'secretary')],
    ).toBeUndefined();
    expect(screen.queryByText('Ghost local turn')).not.toBeInTheDocument();
  });

  it('migrates legacy localStorage & servers.json cleanly (ignores legacy "all", coerces groupBy="server", persists active-server.json)', () => {
    // 1. Legacy active_server_id='all' in localStorage is safely ignored
    localStorage.setItem(ACTIVE_SERVER_STORAGE_KEY, 'all');
    expect(loadSavedActiveServerId()).toBeNull();

    // 2. resolveStartupProfile falls back cleanly when preferredId is 'all' or missing
    const profiles: ServerProfile[] = [
      { id: 'ssh-1', name: 'Remote 1', kind: 'ssh', ssh: { hostName: '10.0.0.1' }, autoConnect: true },
      { id: 'local', name: 'Local Daemon', kind: 'local', url: 'http://127.0.0.1:17830', autoConnect: true },
    ];
    expect(resolveStartupProfile(profiles, 'all')?.id).toBe('local');
    expect(resolveStartupProfile(profiles, 'ssh-1')?.id).toBe('ssh-1');
    expect(resolveStartupProfile(profiles, 'deleted-id')?.id).toBe('local');
    expect(resolveInitialProfile(profiles, 'all')?.id).toBe('local');
    expect(resolveInitialProfile(profiles, 'ssh-1')?.id).toBe('ssh-1');

    // 3. Coerce legacy groupBy='server' safely to 'project'
    useWorkbenchStore.getState().setGroupBy('server' as unknown as 'project');
    expect(useWorkbenchStore.getState().groupBy).toBe('project');

    // 4. Electron ServerConfigStore backward compatibility with legacy array servers.json + active-server.json
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsec-serverstore-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'servers.json'),
        JSON.stringify(profiles, null, 2),
        'utf8',
      );
      const store = new ServerConfigStore(tmpDir);
      expect(store.list().map((p) => p.id)).toEqual(['ssh-1', 'local']);
      expect(store.getActiveServerId()).toBeNull();

      store.setActiveServerId('ssh-1');
      expect(store.getActiveServerId()).toBe('ssh-1');

      // Setting legacy 'all' clears active server ID cleanly
      store.setActiveServerId('all');
      expect(store.getActiveServerId()).toBeNull();

      // Removing active server clears active-server.json
      store.setActiveServerId('ssh-1');
      store.remove('ssh-1');
      expect(store.list().map((p) => p.id)).toEqual(['local']);
      expect(store.getActiveServerId()).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5. LoopbackPortRegistry.clearServers() releases per-server ports while preserving pinned ports
    const registry = new LoopbackPortRegistry([17830]);
    registry.registerServerUrl('ssh-1', 'http://127.0.0.1:41234');
    expect(registry.has(17830)).toBe(true);
    expect(registry.has(41234)).toBe(true);
    registry.clearServers();
    expect(registry.has(17830)).toBe(true);
    expect(registry.has(41234)).toBe(false);
  });

  it('allows removing a saved remote profile from Settings -> Connection without leaving stale profiles', async () => {
    const localProfile: ServerProfile = {
      id: 'local',
      name: 'Local Daemon',
      kind: 'local',
      url: 'http://127.0.0.1:17830',
      token: 'tok-local',
      autoConnect: true,
    };
    const remoteProfile: ServerProfile = {
      id: 'ssh-old',
      name: 'old-box',
      kind: 'ssh',
      ssh: { alias: 'old-box', hostName: '10.0.1.99' },
      autoConnect: false,
    };

    const { bridge, removeServer } = createBridge(
      [localProfile, remoteProfile],
      { local: 17830, 'ssh-old': 18902 },
    );
    window.desktopBridge = bridge;
    globalThis.fetch = createDaemonFetchByHost({
      '17830': {
        hostname: 'local-host',
        workerName: 'w-local',
        turnText: 'Ready',
      },
    }) as unknown as typeof fetch;

    render(<App />);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeServerId).toBe('local');
    });

    act(() => {
      useWorkbenchStore.getState().openSettingsModal('servers');
    });
    const dialog = await screen.findByRole('dialog', { name: '设置中心' });

    // Local Daemon has no delete button; remote profile has delete button
    expect(
      within(dialog).queryByRole('button', { name: '删除连接配置 Local Daemon' }),
    ).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除连接配置 old-box' }));

    await waitFor(() => {
      expect(removeServer).toHaveBeenCalledWith('ssh-old');
      expect(useWorkbenchStore.getState().savedProfiles.map((p) => p.id)).toEqual(['local']);
    });
  });

  it('restores persisted remote server from bridge.getActiveServerId() (skipping local bootstrap), supports clickable titlebar remote badge, and auto-bootstraps local daemon when switching back to Local', async () => {
    const localProfile: ServerProfile = {
      id: 'local',
      name: 'Local Daemon',
      kind: 'local',
      url: 'http://127.0.0.1:17830',
      token: 'tok-local',
      autoConnect: true,
    };
    const remoteProfile: ServerProfile = {
      id: 'ssh-syd',
      name: 'syd-gpu',
      kind: 'ssh',
      ssh: { alias: 'syd-gpu', hostName: '10.0.1.42', user: 'dev' },
      autoConnect: true,
    };

    let localBootstrapped = false;
    const { bridge } = createBridge(
      [localProfile, remoteProfile],
      { local: 17830, 'ssh-syd': 18901 },
    );
    bridge.getActiveServerId = vi.fn(async () => 'ssh-syd');
    bridge.detectLocalDaemon = vi.fn(async () => ({
      found: localBootstrapped,
      url: 'http://127.0.0.1:17830',
      port: 17830,
      token: localBootstrapped ? 'tok-local' : '',
    }));
    bridge.bootstrapLocal = vi.fn(async () => {
      localBootstrapped = true;
      return {
        phase: 'ready' as const,
        daemonRunning: true,
        secretaryRunning: true,
        daemonUrl: 'http://127.0.0.1:17830',
        daemonPort: 17830,
        token: 'tok-local',
        updatedAt: Date.now(),
      };
    });
    window.desktopBridge = bridge;
    globalThis.fetch = createDaemonFetchByHost({
      '17830': {
        hostname: 'local-host',
        workerName: 'w-local-booted',
        turnText: 'Local bootstrapped hello',
      },
      '18901': {
        hostname: 'syd-gpu-host',
        workerName: 'w-remote-syd',
        turnText: 'Remote syd hello',
      },
    }) as unknown as typeof fetch;

    // localStorage is empty; renderer must still honor Electron's active-server.json ('ssh-syd')
    expect(localStorage.getItem(ACTIVE_SERVER_STORAGE_KEY)).toBeNull();
    render(<App />);

    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeServerId).toBe('ssh-syd');
      expect(screen.getByText('Remote syd hello')).toBeInTheDocument();
    });
    // Local bootstrap was skipped when starting directly into remote secretary
    expect(bridge.bootstrapLocal).not.toHaveBeenCalled();

    // Clicking titlebar-remote-badge opens Settings -> Connection directly
    fireEvent.click(screen.getByTestId('titlebar-remote-badge'));
    const dialog = await screen.findByRole('dialog', { name: '设置中心' });
    expect(within(dialog).getByRole('tab', { name: '连接' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Switching back to Local Daemon when local daemon wasn't running auto-bootstraps it cleanly
    const profileList = within(dialog).getByTestId('settings-profile-list');
    fireEvent.click(within(profileList).getByRole('button', { name: /Local Daemon.*切换/ }));

    await waitFor(() => {
      expect(bridge.bootstrapLocal).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().activeServerId).toBe('local');
      expect(useWorkbenchStore.getState().servers.local?.connectionStatus).toBe('connected');
    });
  });

  it('disconnects newly opened SSH tunnel and preserves prior active_server_id when getState() fails during switchServer()', async () => {
    const localProfile: ServerProfile = {
      id: 'local',
      name: 'Local Daemon',
      kind: 'local',
      url: 'http://127.0.0.1:17830',
      token: 'tok-local',
      autoConnect: true,
    };
    const brokenRemote: ServerProfile = {
      id: 'ssh-broken',
      name: 'broken-box',
      kind: 'ssh',
      ssh: { alias: 'broken-box', hostName: '10.0.9.9', user: 'dev' },
      autoConnect: false,
    };

    const { bridge, disconnectServer } = createBridge(
      [localProfile, brokenRemote],
      { local: 17830, 'ssh-broken': 18999 },
    );
    window.desktopBridge = bridge;
    const baseFetch = createDaemonFetchByHost({
      '17830': {
        hostname: 'local-host',
        workerName: 'w-local',
        turnText: 'Local alive',
      },
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(':18999')) {
        return new Response(JSON.stringify({ error: 'daemon unreachable' }), { status: 502 });
      }
      return baseFetch(input);
    }) as unknown as typeof fetch;

    render(<App />);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeServerId).toBe('local');
      expect(localStorage.getItem(ACTIVE_SERVER_STORAGE_KEY)).toBe('local');
    });

    await expect(
      useWorkbenchStore.getState().switchServer(brokenRemote),
    ).rejects.toThrow();

    // Newly opened SSH tunnel for ssh-broken must be torn down to prevent zombie tunnel leak
    expect(disconnectServer).toHaveBeenCalledWith('ssh-broken');
    // Failed switch must not overwrite persisted active_server_id with the broken target
    expect(localStorage.getItem(ACTIVE_SERVER_STORAGE_KEY)).toBe('local');
  });
});
