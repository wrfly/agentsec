import { create } from 'zustand';
import { getDesktopBridge } from '../api/bridge';
import { HttpDaemonClient, type DaemonClient } from '../api/client';
import { DEMO_SERVER_PROFILES, MockServerAdapter } from '../api/mockAdapter';
import { useReviewStore } from '../review/reviewStore';
import type {
  AttachmentUploadRequest,
  CreateReminderRequest,
  DaemonState,
  FileContentResponse,
  ServerProfile,
  ServerRuntimeEntry,
  SessionInspector,
  SessionSummary,
  SessionTurnsResponse,
  SpawnSessionRequest,
  TuiPromptDialog,
  TuiState,
  Turn,
  UploadedAttachment,
  WorkerControlAction,
  WsEventMessage,
} from '../types/protocol';

export type GroupByMode = 'project' | 'server' | 'status';
export type ViewTab = 'stream' | 'report' | 'diff';
export type TerminalMode = 'closed' | 'bottom' | 'split';
export type ThemeMode = 'dark' | 'light';

export interface BreadcrumbItem {
  serverId: string;
  sessionName: string;
}

export interface ToastMessage {
  id: number;
  message: string;
  kind: 'info' | 'success' | 'error';
}

const clientsRegistry = new Map<string, DaemonClient>();
const wsUnsubs = new Map<string, () => void>();

export function getDaemonClient(serverId: string): DaemonClient | undefined {
  return clientsRegistry.get(serverId);
}

export function sessionCacheKey(serverId: string, sessionName: string): string {
  return `${serverId}::${sessionName}`;
}

function getInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem('agentsec.desktop.theme');
    if (saved === 'light' || saved === 'dark') return saved;
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: light)').matches
    ) {
      return 'light';
    }
  } catch {
    // ignore
  }
  return 'dark';
}

interface WorkbenchState {
  mode: 'demo' | 'live';
  servers: Record<string, ServerRuntimeEntry>;
  serverOrder: string[];
  activeServerId: string; // 'all' or a specific serverId
  selectedServerId: string;
  activeSessionName: string;
  navStack: BreadcrumbItem[];
  groupBy: GroupByMode;
  viewTab: ViewTab;
  selectedReportPath: string | null;
  terminalMode: TerminalMode;
  theme: ThemeMode;
  outlineOpen: boolean;
  commandPaletteOpen: boolean;
  addServerModalOpen: boolean;
  spawnModalOpen: boolean;
  turnsCache: Record<string, SessionTurnsResponse>;
  inspectorCache: Record<string, SessionInspector>;
  fileCache: Record<string, FileContentResponse>;
  loadingSession: boolean;
  toast: ToastMessage | null;

  bootstrap: (opts?: { forceDemo?: boolean }) => Promise<void>;
  enterDemoMode: () => Promise<void>;
  addAndConnectServer: (profile: ServerProfile) => Promise<void>;
  removeServer: (serverId: string) => Promise<void>;
  selectServer: (serverIdOrAll: string) => void;
  selectSession: (
    serverId: string,
    sessionName: string,
    opts?: { resetBreadcrumbs?: boolean },
  ) => Promise<void>;
  diveIntoWorker: (serverId: string, workerName: string) => Promise<void>;
  popBreadcrumb: () => Promise<boolean>;
  jumpBreadcrumb: (index: number) => Promise<void>;
  setGroupBy: (mode: GroupByMode) => void;
  setViewTab: (tab: ViewTab) => void;
  selectReport: (filePath: string) => Promise<void>;
  setTerminalMode: (mode: TerminalMode) => void;
  toggleTerminalDrawer: () => void;
  toggleTheme: () => void;
  toggleOutline: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setAddServerModalOpen: (open: boolean) => void;
  setSpawnModalOpen: (open: boolean) => void;
  showToast: (message: string, kind?: ToastMessage['kind']) => void;
  clearToast: () => void;

  // Domain actions
  sendMessage: (text: string, attachments?: UploadedAttachment[]) => Promise<void>;
  sendTuiAction: (keys: string[]) => Promise<void>;
  controlSession: (action: WorkerControlAction) => Promise<void>;
  spawnSession: (req: SpawnSessionRequest) => Promise<void>;
  decideQueueItem: (serverId: string, num: number, answer: string) => Promise<void>;
  completeNotice: (serverId: string, num: number) => Promise<void>;
  createReminder: (serverId: string, req: CreateReminderRequest) => Promise<void>;
  cancelReminder: (serverId: string, rid: string) => Promise<void>;
  uploadAttachment: (req: AttachmentUploadRequest) => Promise<UploadedAttachment>;
  handleWsEvent: (serverId: string, event: WsEventMessage) => void;
  refreshActiveSession: () => Promise<void>;
}

function cleanupAllClients(): void {
  for (const unsub of wsUnsubs.values()) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  wsUnsubs.clear();
  clientsRegistry.clear();
}

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  mode: 'demo',
  servers: {},
  serverOrder: [],
  activeServerId: 'all',
  selectedServerId: '',
  activeSessionName: 'secretary',
  navStack: [],
  groupBy: 'project',
  viewTab: 'stream',
  selectedReportPath: null,
  terminalMode: 'closed',
  theme: getInitialTheme(),
  outlineOpen: true,
  commandPaletteOpen: false,
  addServerModalOpen: false,
  spawnModalOpen: false,
  turnsCache: {},
  inspectorCache: {},
  fileCache: {},
  loadingSession: false,
  toast: null,

  showToast(message, kind = 'info') {
    const id = Date.now();
    set({ toast: { id, message, kind } });
    setTimeout(() => {
      if (get().toast?.id === id) {
        set({ toast: null });
      }
    }, 3600);
  },

  clearToast() {
    set({ toast: null });
  },

  async bootstrap(opts) {
    if (opts?.forceDemo) {
      await get().enterDemoMode();
      return;
    }

    const bridge = getDesktopBridge();
    bridge.onNavigate((payload) => {
      if (payload.serverId && payload.sessionName) {
        void get().selectSession(payload.serverId, payload.sessionName, {
          resetBreadcrumbs: true,
        });
      }
    });

    try {
      const saved = await bridge.listServers();
      const localInfo = await bridge.detectLocalDaemon();
      const profiles = saved.length > 0
        ? saved
        : localInfo.found
          ? [
              {
                id: 'local',
                name: 'Local Daemon',
                kind: 'local' as const,
                url: localInfo.url,
                token: localInfo.token,
                color: '#22c55e',
                autoConnect: true,
              },
            ]
          : [];

      if (profiles.length > 0 && bridge.isElectron) {
        let anyConnected = false;
        for (const p of profiles) {
          if (p.autoConnect !== false) {
            try {
              await get().addAndConnectServer(p);
              anyConnected = true;
            } catch {
              // Keep going to other profiles
            }
          }
        }
        if (anyConnected) {
          return;
        }
      }
    } catch {
      // Fall back to demo workbench
    }

    await get().enterDemoMode();
  },

  async enterDemoMode() {
    cleanupAllClients();
    const servers: Record<string, ServerRuntimeEntry> = {};
    const serverOrder: string[] = [];

    for (const profile of DEMO_SERVER_PROFILES) {
      const adapter = new MockServerAdapter(profile.id);
      clientsRegistry.set(profile.id, adapter);
      const state = await adapter.getState();
      servers[profile.id] = {
        profile,
        connectionStatus: 'connected',
        state,
      };
      serverOrder.push(profile.id);

      const unsub = adapter.subscribeEvents((ev) => {
        get().handleWsEvent(profile.id, ev);
      });
      wsUnsubs.set(profile.id, unsub);
    }

    const firstServerId = serverOrder[0] || 'demo-syd';
    set({
      mode: 'demo',
      servers,
      serverOrder,
      activeServerId: 'all',
      selectedServerId: firstServerId,
      activeSessionName: 'secretary',
      navStack: [{ serverId: firstServerId, sessionName: 'secretary' }],
      viewTab: 'stream',
      selectedReportPath: null,
      turnsCache: {},
      inspectorCache: {},
      fileCache: {},
    });

    await get().selectSession(firstServerId, 'secretary', { resetBreadcrumbs: true });
  },

  async addAndConnectServer(profile) {
    const bridge = getDesktopBridge();
    if (get().mode === 'demo' && profile.kind !== 'demo') {
      cleanupAllClients();
      set({
        mode: 'live',
        servers: {},
        serverOrder: [],
        turnsCache: {},
        inspectorCache: {},
        fileCache: {},
      });
    }

    if (profile.kind !== 'demo') {
      await bridge.saveServer(profile);
    }

    set((state) => ({
      servers: {
        ...state.servers,
        [profile.id]: {
          profile,
          connectionStatus: 'connecting',
        },
      },
      serverOrder: state.serverOrder.includes(profile.id)
        ? state.serverOrder
        : [...state.serverOrder, profile.id],
    }));

    try {
      const conn = await bridge.connectServer(profile);
      if (!conn.connected) {
        throw new Error(conn.error || 'Connection failed');
      }

      const client = new HttpDaemonClient({
        serverId: profile.id,
        baseUrl: conn.localUrl,
        wsBaseUrl: conn.wsBaseUrl,
        token: conn.token,
      });

      const daemonState = await client.getState();
      clientsRegistry.set(profile.id, client);

      wsUnsubs.get(profile.id)?.();
      const unsub = client.subscribeEvents(
        (ev) => get().handleWsEvent(profile.id, ev),
        (connected) => {
          set((s) => {
            const cur = s.servers[profile.id];
            if (!cur) return s;
            return {
              servers: {
                ...s.servers,
                [profile.id]: {
                  ...cur,
                  connectionStatus: connected ? 'connected' : 'disconnected',
                },
              },
            };
          });
        },
      );
      wsUnsubs.set(profile.id, unsub);

      set((state) => ({
        mode: 'live',
        servers: {
          ...state.servers,
          [profile.id]: {
            profile,
            connectionStatus: 'connected',
            localUrl: conn.localUrl,
            wsBaseUrl: conn.wsBaseUrl,
            token: conn.token,
            state: daemonState,
          },
        },
      }));

      const defaultSess = daemonState.sessions[0]?.name || 'secretary';
      await get().selectSession(profile.id, defaultSess, { resetBreadcrumbs: true });
      get().showToast(`已连接服务器 ${profile.name}`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set((state) => ({
        servers: {
          ...state.servers,
          [profile.id]: {
            profile,
            connectionStatus: 'error',
            error: msg,
          },
        },
      }));
      get().showToast(`连接 ${profile.name} 失败：${msg}`, 'error');
      throw err;
    }
  },

  async removeServer(serverId) {
    const bridge = getDesktopBridge();
    wsUnsubs.get(serverId)?.();
    wsUnsubs.delete(serverId);
    clientsRegistry.delete(serverId);
    await bridge.disconnectServer(serverId);
    await bridge.removeServer(serverId);

    set((state) => {
      const nextServers = { ...state.servers };
      delete nextServers[serverId];
      const nextOrder = state.serverOrder.filter((id) => id !== serverId);
      return {
        servers: nextServers,
        serverOrder: nextOrder,
        activeServerId:
          state.activeServerId === serverId ? 'all' : state.activeServerId,
      };
    });
  },

  selectServer(serverIdOrAll) {
    set({ activeServerId: serverIdOrAll });
    if (serverIdOrAll !== 'all') {
      const entry = get().servers[serverIdOrAll];
      const firstSession = entry?.state?.sessions[0]?.name;
      if (firstSession) {
        void get().selectSession(serverIdOrAll, firstSession, { resetBreadcrumbs: true });
      }
    }
  },

  async selectSession(serverId, sessionName, opts) {
    const client = clientsRegistry.get(serverId);
    const shouldReset = opts?.resetBreadcrumbs ?? true;

    set((state) => ({
      selectedServerId: serverId,
      activeSessionName: sessionName,
      loadingSession: true,
      selectedReportPath: null,
      navStack: shouldReset
        ? [{ serverId, sessionName }]
        : state.navStack.length > 0
          ? state.navStack
          : [{ serverId, sessionName }],
    }));

    if (!client) {
      set({ loadingSession: false });
      return;
    }

    try {
      const [turns, inspector] = await Promise.all([
        client.getSessionTurns(sessionName),
        client.getSessionInspector(sessionName),
      ]);
      const key = sessionCacheKey(serverId, sessionName);
      set((state) => ({
        turnsCache: { ...state.turnsCache, [key]: turns },
        inspectorCache: { ...state.inspectorCache, [key]: inspector },
        loadingSession: false,
      }));
      void useReviewStore.getState().hydrateFromServer(client, serverId, sessionName);
    } catch {
      set({ loadingSession: false });
    }
  },

  async diveIntoWorker(serverId, workerName) {
    const state = get();
    const curTop = state.navStack[state.navStack.length - 1];
    const nextStack =
      curTop && curTop.serverId === serverId && curTop.sessionName === workerName
        ? state.navStack
        : [...state.navStack, { serverId, sessionName: workerName }];

    set({ navStack: nextStack, viewTab: 'stream' });
    await get().selectSession(serverId, workerName, { resetBreadcrumbs: false });
  },

  async popBreadcrumb() {
    const stack = get().navStack;
    if (stack.length <= 1) return false;
    const nextStack = stack.slice(0, -1);
    const target = nextStack[nextStack.length - 1];
    set({ navStack: nextStack });
    await get().selectSession(target.serverId, target.sessionName, {
      resetBreadcrumbs: false,
    });
    return true;
  },

  async jumpBreadcrumb(index) {
    const stack = get().navStack;
    if (index < 0 || index >= stack.length) return;
    const nextStack = stack.slice(0, index + 1);
    const target = nextStack[nextStack.length - 1];
    set({ navStack: nextStack });
    await get().selectSession(target.serverId, target.sessionName, {
      resetBreadcrumbs: false,
    });
  },

  setGroupBy(mode) {
    set({ groupBy: mode });
  },

  setViewTab(tab) {
    set({ viewTab: tab });
    if (tab === 'report') {
      const { selectedServerId, activeSessionName, inspectorCache, selectedReportPath } =
        get();
      const insp = inspectorCache[sessionCacheKey(selectedServerId, activeSessionName)];
      if (!selectedReportPath && insp?.reports?.[0]?.path) {
        void get().selectReport(insp.reports[0].path);
      }
    }
  },

  async selectReport(filePath) {
    const { selectedServerId } = get();
    set({ selectedReportPath: filePath, viewTab: 'report' });
    const client = clientsRegistry.get(selectedServerId);
    if (!client) return;
    const cacheKey = `${selectedServerId}::${filePath}`;
    try {
      const content = await client.getFileContent(filePath);
      set((state) => ({
        fileCache: { ...state.fileCache, [cacheKey]: content },
      }));
    } catch (err) {
      get().showToast(
        `读取报告失败：${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  },

  setTerminalMode(mode) {
    set({ terminalMode: mode });
  },

  toggleTerminalDrawer() {
    set((state) => ({
      terminalMode: state.terminalMode === 'closed' ? 'bottom' : 'closed',
    }));
  },

  toggleTheme() {
    set((state) => {
      const next: ThemeMode = state.theme === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem('agentsec.desktop.theme', next);
      } catch {
        // ignore
      }
      return { theme: next };
    });
  },

  toggleOutline() {
    set((state) => ({ outlineOpen: !state.outlineOpen }));
  },

  setCommandPaletteOpen(open) {
    set({ commandPaletteOpen: open });
  },

  setAddServerModalOpen(open) {
    set({ addServerModalOpen: open });
  },

  setSpawnModalOpen(open) {
    set({ spawnModalOpen: open });
  },

  async sendMessage(text, attachments) {
    const { selectedServerId, activeSessionName } = get();
    const client = clientsRegistry.get(selectedServerId);
    if (!client || (!text.trim() && (!attachments || attachments.length === 0))) return;
    await client.sendMessage(activeSessionName, { text: text.trim(), attachments });
  },

  async sendTuiAction(keys) {
    const { selectedServerId, activeSessionName } = get();
    const client = clientsRegistry.get(selectedServerId);
    if (!client) return;
    await client.sendTuiAction(activeSessionName, keys);
    get().showToast(`已发送交互按键: ${keys.join(' ')}`, 'success');
  },

  async controlSession(action) {
    const { selectedServerId, activeSessionName } = get();
    const client = clientsRegistry.get(selectedServerId);
    if (!client) return;
    await client.controlSession(activeSessionName, action);
    get().showToast(`已执行控制指令: ${action}`, 'info');
  },

  async spawnSession(req) {
    const { selectedServerId } = get();
    const client = clientsRegistry.get(selectedServerId);
    if (!client) return;
    const res = await client.spawnSession(req);
    if (res.ok) {
      get().showToast(`已派发新 Worker: ${req.name}`, 'success');
      if (res.session) {
        await get().diveIntoWorker(selectedServerId, res.session);
      }
    }
  },

  async decideQueueItem(serverId, num, answer) {
    const client = clientsRegistry.get(serverId);
    if (!client) return;
    await client.decideQueueItem(num, answer);
    get().showToast(`已拍板决策 #${num}`, 'success');
  },

  async completeNotice(serverId, num) {
    const client = clientsRegistry.get(serverId);
    if (!client) return;
    await client.completeNotice(num);
    get().showToast(`已完成待办 #${num}`, 'success');
  },

  async createReminder(serverId, req) {
    const client = clientsRegistry.get(serverId);
    if (!client) return;
    try {
      const res = await client.createReminder(req);
      const fresh = await client.getState();
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry) return s;
        return {
          servers: {
            ...s.servers,
            [serverId]: { ...entry, state: fresh },
          },
        };
      });
      get().showToast(
        `已创建定时任务${res.id ? ` ${res.id}` : res.reminder?.id ? ` ${res.reminder.id}` : ''}`,
        'success',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`创建定时任务失败：${msg}`, 'error');
      throw err;
    }
  },

  async cancelReminder(serverId, rid) {
    const client = clientsRegistry.get(serverId);
    if (!client) return;
    try {
      await client.cancelReminder(rid);
      const fresh = await client.getState();
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry) return s;
        return {
          servers: {
            ...s.servers,
            [serverId]: { ...entry, state: fresh },
          },
        };
      });
      get().showToast(`已取消定时任务 ${rid}`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      get().showToast(`取消定时任务失败：${msg}`, 'error');
      throw err;
    }
  },

  async uploadAttachment(req) {
    const { selectedServerId } = get();
    const client = clientsRegistry.get(selectedServerId);
    if (!client) {
      throw new Error('No active server client');
    }
    return client.uploadAttachment(req);
  },

  async refreshActiveSession() {
    const { selectedServerId, activeSessionName } = get();
    if (!selectedServerId || !activeSessionName) return;
    await get().selectSession(selectedServerId, activeSessionName, {
      resetBreadcrumbs: false,
    });
  },

  handleWsEvent(serverId, event) {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const sessionName = event.session || String(payload.session || '');

    if (event.type === 'state.updated' && payload.state) {
      const nextState = payload.state as DaemonState;
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry) return s;
        return {
          servers: {
            ...s.servers,
            [serverId]: { ...entry, state: nextState },
          },
        };
      });
      return;
    }

    if (event.type === 'queue.updated' && Array.isArray(payload.decisions)) {
      set((s) => {
        const entry = s.servers[serverId];
        if (!entry?.state) return s;
        return {
          servers: {
            ...s.servers,
            [serverId]: {
              ...entry,
              state: {
                ...entry.state,
                decisions: payload.decisions as DaemonState['decisions'],
              },
            },
          },
        };
      });
      return;
    }

    if (
      (event.type === 'turn.appended' || event.type === 'turn.updated') &&
      sessionName &&
      payload.turn
    ) {
      const turn = payload.turn as Turn;
      const key = sessionCacheKey(serverId, sessionName);
      set((s) => {
        const existing = s.turnsCache[key];
        if (!existing) return s;
        const idx = existing.turns.findIndex((t) => t.turn_id === turn.turn_id);
        const nextTurns =
          idx >= 0
            ? existing.turns.map((t, i) => (i === idx ? turn : t))
            : [...existing.turns, turn];
        return {
          turnsCache: {
            ...s.turnsCache,
            [key]: { ...existing, turns: nextTurns },
          },
        };
      });
      return;
    }

    if ((event.type === 'tui.state' || event.type === 'tui.dialog') && sessionName) {
      const key = sessionCacheKey(serverId, sessionName);
      const nextTui = (payload.tui_state as TuiState | undefined) ?? undefined;
      const dialog = payload.dialog as TuiPromptDialog | undefined;
      set((s) => {
        const existing = s.turnsCache[key];
        if (!existing) return s;
        return {
          turnsCache: {
            ...s.turnsCache,
            [key]: {
              ...existing,
              tui_state: nextTui
                ? nextTui
                : {
                    ...existing.tui_state,
                    status: dialog ? 'waiting_permission' : existing.tui_state.status,
                    prompt_dialog: dialog ?? null,
                  },
            },
          },
        };
      });
      if (event.type === 'tui.dialog' && dialog) {
        void getDesktopBridge().showNotification({
          title: `需要审批：${sessionName}`,
          body: dialog.command_or_detail || dialog.title,
          serverId,
          sessionName,
        });
      }
      return;
    }

    if (event.type === 'review.submitted') {
      const routedTo = String(payload.routed_to || sessionName || 'agent');
      const count = Number(payload.count || 0);
      get().showToast(`已打包发送 ${count} 条批注至 ${routedTo}`, 'success');
    }
  },
}));

export function getAllVisibleSessions(
  servers: Record<string, ServerRuntimeEntry>,
  serverOrder: string[],
  activeServerId: string,
): Array<{ serverId: string; serverName: string; session: SessionSummary }> {
  const ids = activeServerId === 'all' ? serverOrder : [activeServerId];
  const result: Array<{ serverId: string; serverName: string; session: SessionSummary }> = [];
  for (const id of ids) {
    const entry = servers[id];
    if (!entry?.state) continue;
    for (const session of entry.state.sessions) {
      result.push({
        serverId: id,
        serverName: entry.profile.name,
        session,
      });
    }
  }
  return result;
}
