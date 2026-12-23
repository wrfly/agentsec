import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { DaemonHttpError, HttpDaemonClient } from '../src/api/client';
import {
  matchesMemoryTarget,
  normalizeHourStats,
} from '../src/components/MemoryInsightsDrawer';
import { useReviewStore } from '../src/review/reviewStore';
import {
  getDaemonClient,
  isClosableDoneWorker,
  sessionCacheKey,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { MemoryItem, SessionSummary, SessionTurnsResponse } from '../src/types/protocol';
import { isSafeExternalHttpUrl } from '../src/utils/url';

describe('Attention UX, Memory v2, Insights & Zero-Sub Sim Sandbox', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
    useWorkbenchStore.setState({
      focusOnly: false,
      memoryInsightsOpen: false,
      memoryInsightsTab: 'memory',
      simModalOpen: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('aggregates cross-server attention signals, supports one-click approve/decide/todo, and enters zero-interruption cruise mode', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('region', { name: '注意力焦点栏' })).toBeInTheDocument();
    });

    const triage = screen.getByRole('region', { name: '注意力焦点栏' });
    // Demo servers have: 1 blocked/permission (as-tmux-core), 2 decisions (#14, #15), 3 todos (syd #8, #9 + local #1)
    expect(within(triage).getByRole('button', { name: /阻塞\/审批\s*1/ })).toBeInTheDocument();
    expect(within(triage).getByRole('button', { name: /待拍板决策\s*2/ })).toBeInTheDocument();
    expect(within(triage).getByRole('button', { name: /待办事项\s*3/ })).toBeInTheDocument();

    // 1. One-click approve permission directly from Attention Triage Bar without switching away from secretary
    fireEvent.click(within(triage).getByRole('button', { name: '一键批准 as-tmux-core' }));
    await waitFor(() => {
      expect(within(triage).getByRole('button', { name: /阻塞\/审批\s*0/ })).toBeDisabled();
    });
    // Still viewing secretary
    expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();

    // 2. Expand pending decisions and quick-adopt recommended choices for #14 and #15
    fireEvent.click(within(triage).getByRole('button', { name: /待拍板决策\s*2/ }));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '快速拍板面板' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '采纳推荐决策 #14' }));
    await waitFor(() => {
      expect(within(triage).getByRole('button', { name: /待拍板决策\s*1/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '采纳推荐决策 #15' }));
    await waitFor(() => {
      expect(within(triage).getByRole('button', { name: /待拍板决策\s*0/ })).toBeDisabled();
    });

    // 3. Expand open todos and complete all 3 across demo-syd & demo-local
    fireEvent.click(within(triage).getByRole('button', { name: /待办事项\s*3/ }));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '待办快速处理面板' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '焦点栏完成待办 #8' }));
    fireEvent.click(screen.getByRole('button', { name: '焦点栏完成待办 #9' }));
    fireEvent.click(screen.getByRole('button', { name: '焦点栏完成待办 #1' }));

    // 4. All three signals == 0 -> calm zero-interruption cruise capsule appears
    await waitFor(() => {
      expect(
        screen.getByText(/✓ 零打扰巡航中 · \d+ 个任务后台推进/),
      ).toBeInTheDocument();
    });
  });

  it('filters sidebar sessions with Focus Mode and cleans up DONE workers via Close DONE', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('as-lint-sweep')).toBeInTheDocument();
    });

    const sidebar = screen.getByLabelText('项目与会话列表');
    expect(within(sidebar).getByText('gpu-bench-runner')).toBeInTheDocument();
    expect(within(sidebar).getByText('as-lint-sweep')).toBeInTheDocument();

    // Enable Focus Mode -> background running & DONE workers are filtered out
    const focusBtn = within(sidebar).getByRole('button', { name: /仅看需我介入 \(Focus\)/ });
    fireEvent.click(focusBtn);
    expect(focusBtn).toHaveAttribute('aria-pressed', 'true');
    expect(within(sidebar).queryByText('gpu-bench-runner')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('as-lint-sweep')).not.toBeInTheDocument();
    expect(within(sidebar).getByText('as-tmux-core')).toBeInTheDocument();

    // Exit Focus Mode
    fireEvent.click(focusBtn);
    expect(within(sidebar).getByText('as-lint-sweep')).toBeInTheDocument();

    // Click Close DONE (1) -> removes finished DONE worker as-lint-sweep
    const closeDoneBtn = within(sidebar).getByRole('button', { name: /收起已完结 \(1\)/ });
    fireEvent.click(closeDoneBtn);

    await waitFor(() => {
      expect(within(sidebar).queryByText('as-lint-sweep')).not.toBeInTheDocument();
    });
    // Running worker remains intact
    expect(within(sidebar).getByText('gpu-bench-runner')).toBeInTheDocument();
  });

  it('renders Memory v2 health summary, search/type filter, bidirectional [[link]] jump, and ProjectMemoryBrief preview', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Open Memory & Insights drawer
    fireEvent.click(screen.getByRole('button', { name: '记忆与洞察' }));
    const drawer = await screen.findByRole('dialog', { name: '记忆与洞察中心' });

    // Health summary cards + warning banner
    await waitFor(() => {
      expect(within(drawer).getByLabelText('记忆健康度摘要')).toBeInTheDocument();
    });
    const healthBar = within(drawer).getByLabelText('记忆健康度摘要');
    expect(within(healthBar).getByText('孤儿文件')).toBeInTheDocument();
    expect(within(healthBar).getByText('疑似重复')).toBeInTheDocument();
    expect(within(drawer).getByText(/健康检查提示/)).toBeInTheDocument();

    // Filter by type: architecture
    const typeGroup = within(drawer).getByRole('group', { name: '记忆类型筛选' });
    fireEvent.click(within(typeGroup).getByRole('button', { name: 'architecture' }));
    await waitFor(() => {
      expect(within(drawer).getByRole('heading', { name: /Desktop 工作台高信噪比三栏/ })).toBeInTheDocument();
    });

    // Reset filter to all & search keyword
    fireEvent.click(within(typeGroup).getByRole('button', { name: '全部' }));
    const searchInput = within(drawer).getByLabelText('检索记忆');
    fireEvent.change(searchInput, { target: { value: '注意力优先' } });
    await waitFor(() => {
      expect(within(drawer).getByRole('heading', { name: /注意力优先：只升级真正阻塞的决策/ })).toBeInTheDocument();
    });

    // Click bidirectional [[preference-concise-zh-en]] link -> jumps cleanly even across previous search filter
    const wikiButtons = within(drawer).getAllByRole('button', {
      name: /\[\[preference-concise-zh-en\]\]/,
    });
    fireEvent.click(wikiButtons[0]);
    await waitFor(() => {
      expect(
        within(drawer).getByRole('heading', { name: /极简结论先行 \+ 中英混排专业术语/ }),
      ).toBeInTheDocument();
    });

    // Preview ProjectMemoryBrief
    const projectDirInput = within(drawer).getByLabelText('项目目录');
    fireEvent.change(projectDirInput, { target: { value: '/home/dev/github/claudesec' } });
    fireEvent.click(within(drawer).getByRole('button', { name: '预览派单简报' }));

    await waitFor(() => {
      expect(within(drawer).getByText(/ProjectMemoryBrief ·/)).toBeInTheDocument();
    });
  });

  it('gracefully falls back when backend returns 404 on /api/memory or /api/insights', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    vi.spyOn(client, 'getMemory').mockRejectedValue(
      new DaemonHttpError(404, '/api/memory', 'Not Found'),
    );
    vi.spyOn(client, 'getInsights').mockRejectedValue(
      new DaemonHttpError(404, '/api/insights', 'Not Found'),
    );

    fireEvent.click(screen.getByRole('button', { name: '记忆与洞察' }));
    const drawer = await screen.findByRole('dialog', { name: '记忆与洞察中心' });

    await waitFor(() => {
      expect(
        within(drawer).getByText(/当前节点后端尚未升级「记忆库 v2」接口/),
      ).toBeInTheDocument();
    });

    fireEvent.click(within(drawer).getByRole('tab', { name: /注意力与沟通洞察/ }));
    await waitFor(() => {
      expect(
        within(drawer).getByText(/当前节点后端尚未升级「注意力与沟通洞察」接口/),
      ).toBeInTheDocument();
    });
  });

  it('renders Attention Leverage KPIs, Preferred Style, Anti-Patterns, and distribution charts in Insights tab', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '记忆与洞察' }));
    const drawer = await screen.findByRole('dialog', { name: '记忆与洞察中心' });
    fireEvent.click(within(drawer).getByRole('tab', { name: /注意力与沟通洞察/ }));

    await waitFor(() => {
      expect(within(drawer).getByLabelText('注意力杠杆指标卡')).toBeInTheDocument();
    });

    expect(within(drawer).getByText('4.8x')).toBeInTheDocument();
    expect(within(drawer).getByText('78%')).toBeInTheDocument();
    expect(within(drawer).getByText('86%')).toBeInTheDocument();
    expect(within(drawer).getByText('42 字')).toBeInTheDocument();
    expect(within(drawer).getByText(/用户偏好沟通方式 \(Preferred Style\)/)).toBeInTheDocument();
    expect(within(drawer).getByText(/严禁踩雷项 \(Anti-Patterns\)/)).toBeInTheDocument();
    expect(within(drawer).getByText(/高频项目分布/)).toBeInTheDocument();
    expect(within(drawer).getByLabelText('活跃时段条形图')).toBeInTheDocument();
    expect(within(drawer).getByText(/纠偏分类统计/)).toBeInTheDocument();
  });

  it('launches a zero-subscription simulated session via SimSandboxModal and displays live trust dialog', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '模拟演练' }));
    const modal = await screen.findByRole('dialog', { name: '零订阅模拟演练' });

    // Choose agy engine & agy_trust_dialog scenario
    fireEvent.click(within(modal).getByRole('button', { name: /agy/i }));
    fireEvent.click(within(modal).getByRole('radio', { name: /AGY 工作区信任弹窗/ }));
    fireEvent.change(within(modal).getByPlaceholderText('sim-perm-check'), {
      target: { value: 'sim-agy-trust' },
    });
    fireEvent.click(within(modal).getByRole('button', { name: '启动零订阅演练' }));

    // Modal closes and drills into sim-agy-trust with live permission/trust dialog banner
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '零订阅模拟演练' })).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByRole('alert', { name: '权限审批横幅' })).toBeInTheDocument();
    });
    expect(screen.getByText(/AGY 工作区信任确认（模拟演练）/)).toBeInTheDocument();

    // Also appears in Attention Triage Bar for one-click approve
    const triage = screen.getByRole('region', { name: '注意力焦点栏' });
    expect(within(triage).getByRole('button', { name: '一键批准 sim-agy-trust' })).toBeInTheDocument();
  });

  it('swallows rejected promises in RightInspector action buttons without unhandled rejections (rv-as42)', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('r147')).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    const mockCancel = vi
      .spyOn(client, 'cancelReminder')
      .mockRejectedValue(new DaemonHttpError(404, '/api/reminders/r147', 'Not Found'));
    const mockDecide = vi
      .spyOn(client, 'decideQueueItem')
      .mockRejectedValue(new Error('Network offline'));
    const mockComplete = vi
      .spyOn(client, 'completeNotice')
      .mockRejectedValue(new Error('Network offline'));

    fireEvent.click(screen.getByRole('button', { name: '取消定时任务 r147' }));
    fireEvent.click(screen.getByRole('button', { name: /14 天后自动归档/ }));
    fireEvent.click(screen.getByRole('button', { name: '完成待办 #8' }));

    await waitFor(() => {
      expect(mockCancel).toHaveBeenCalledTimes(1);
      expect(mockDecide).toHaveBeenCalledTimes(1);
      expect(mockComplete).toHaveBeenCalledTimes(1);
    });
  });

  it('HttpDaemonClient calls exact API contract routes for memory, memory/brief, insights, and sim/run', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new HttpDaemonClient({
      serverId: 'srv-1',
      baseUrl: 'http://127.0.0.1:17830',
      token: 'secret-token',
    });

    await client.getMemory({ q: 'worktree', project: 'agentsec', type: 'project' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:17830/api/memory?q=worktree&project=agentsec&type=project',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
      }),
    );

    await client.getMemoryItem('notes/feedback-attention-first.md');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:17830/api/memory/item?file=notes%2Ffeedback-attention-first.md',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
      }),
    );

    await client.getMemoryBrief({
      project_dir: '/home/dev/github/claudesec',
      prompt: 'attention bar',
      top_k: 5,
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:17830/api/memory/brief',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          project_dir: '/home/dev/github/claudesec',
          prompt: 'attention bar',
          top_k: 5,
        }),
      }),
    );

    await client.getInsights();
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:17830/api/insights',
      expect.objectContaining({ method: 'GET' }),
    );

    await client.runSimulation({
      engine: 'claude',
      scenario: 'claude_permission_gui_approve',
      name: 'sim-test',
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:17830/api/sim/run',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          engine: 'claude',
          scenario: 'claude_permission_gui_approve',
          name: 'sim-test',
        }),
      }),
    );
  });

  // ---------- rv-as45 Regression Tests ----------

  it('Close DONE strictly guards against discussing, pending_dialog, turnsCache dialog, unresolved decisions, active/dialog children, and secretary (rv-as45 #1)', async () => {
    const baseWorker = (overrides: Partial<SessionSummary>): SessionSummary => ({
      name: 'w-clean',
      role: 'worker',
      engine: 'claude',
      status: 'done',
      raw_state: 'DONE',
      dir: '/tmp/repo',
      ...overrides,
    });

    const dialogObj = {
      kind: 'permission',
      title: 'Allow Bash?',
      command_or_detail: 'rm -rf /tmp/x',
      options: [{ label: 'Approve', keys: ['1'] }],
    };

    const secretaryDone: SessionSummary = {
      name: 'secretary',
      role: 'secretary',
      engine: 'agy',
      status: 'done',
      raw_state: 'DONE',
      dir: '/tmp/repo',
    };
    const secretaryMasquerade = baseWorker({ name: 'secretary', role: 'worker' });
    const discussingWithRawDone = baseWorker({
      name: 'w-discuss-raw',
      status: 'discussing',
      discuss: true,
      raw_state: 'DONE',
    });
    const doneWithDiscussFlag = baseWorker({
      name: 'w-done-discuss',
      status: 'done',
      discuss: true,
    });
    const dialogWithRawDone = baseWorker({
      name: 'w-dialog-raw',
      status: 'waiting_permission',
      pending_dialog: true,
      raw_state: 'DONE',
    });
    const doneWithPendingDialog = baseWorker({
      name: 'w-done-dialog',
      status: 'done',
      pending_dialog: true,
    });
    const doneWithTurnsDialog = baseWorker({ name: 'w-turns-dialog' });
    const doneWithTodoDecision = baseWorker({ name: 'w-todo-dec' });
    const doneWithDoingDecision = baseWorker({ name: 'w-doing-dec' });
    const doneWithAnsweredDecision = baseWorker({ name: 'w-answered-dec' });
    const doneWithRunningChild = baseWorker({
      name: 'w-parent-running',
      children: ['w-child-running'],
    });
    const childRunning = baseWorker({
      name: 'w-child-running',
      status: 'running',
      raw_state: 'RUNNING',
      delegated_by: 'w-parent-running',
    });
    const doneWithDialogChild = baseWorker({
      name: 'w-parent-child-dialog',
      children: ['w-child-dialog'],
    });
    const childDialog = baseWorker({
      name: 'w-child-dialog',
      status: 'done',
      pending_dialog: true,
      delegated_by: 'w-parent-child-dialog',
    });
    const doneWithCleanChild = baseWorker({
      name: 'w-parent-clean',
      children: ['w-child-done'],
    });
    const childDone = baseWorker({
      name: 'w-child-done',
      status: 'done',
      delegated_by: 'w-parent-clean',
    });

    const allSessions: SessionSummary[] = [
      secretaryDone,
      discussingWithRawDone,
      doneWithDiscussFlag,
      dialogWithRawDone,
      doneWithPendingDialog,
      doneWithTurnsDialog,
      doneWithTodoDecision,
      doneWithDoingDecision,
      doneWithAnsweredDecision,
      doneWithRunningChild,
      childRunning,
      doneWithDialogChild,
      childDialog,
      doneWithCleanChild,
      childDone,
    ];

    const turnsCache: Record<string, SessionTurnsResponse> = {
      [sessionCacheKey('srv-1', 'w-turns-dialog')]: {
        session: 'w-turns-dialog',
        engine: 'claude',
        turns: [],
        tui_state: { status: 'waiting_permission', prompt_dialog: dialogObj },
      },
    };

    const decisions = [
      {
        id: 'd-todo',
        number: 101,
        status: 'todo' as const,
        worker: 'w-todo-dec',
        question: 'Proceed?',
        details: [],
        options: [],
      },
      {
        id: 'd-doing',
        number: 102,
        status: 'doing' as const,
        worker: 'w-doing-dec',
        question: 'Review?',
        details: [],
        options: [],
      },
      {
        id: 'd-ans',
        number: 103,
        status: 'answered' as const,
        worker: 'w-answered-dec',
        question: 'Done?',
        details: [],
        options: [],
      },
    ];

    const ctx = { serverId: 'srv-1', turnsCache, decisions };

    expect(isClosableDoneWorker(secretaryDone, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(secretaryMasquerade, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(discussingWithRawDone, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(doneWithDiscussFlag, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(dialogWithRawDone, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(doneWithPendingDialog, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(doneWithTurnsDialog, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(doneWithTodoDecision, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(doneWithDoingDecision, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(doneWithRunningChild, allSessions, ctx)).toBe(false);
    expect(isClosableDoneWorker(doneWithDialogChild, allSessions, ctx)).toBe(false);

    // Clean DONE workers (and answered decision / done children) ARE closable
    expect(isClosableDoneWorker(doneWithAnsweredDecision, allSessions, ctx)).toBe(true);
    expect(isClosableDoneWorker(doneWithCleanChild, allSessions, ctx)).toBe(true);
    expect(isClosableDoneWorker(childDone, allSessions, ctx)).toBe(true);

    // Store-level closeDoneWorkers() integration check
    await useWorkbenchStore.getState().enterDemoMode();
    const client = getDaemonClient('demo-syd')!;
    const controlSpy = vi.spyOn(client, 'controlSession');

    const sydEntry = useWorkbenchStore.getState().servers['demo-syd'];
    useWorkbenchStore.setState((s) => ({
      activeServerId: 'demo-syd',
      servers: {
        ...s.servers,
        'demo-syd': {
          ...sydEntry,
          state: {
            ...sydEntry.state!,
            sessions: [
              ...sydEntry.state!.sessions,
              discussingWithRawDone,
              dialogWithRawDone,
              doneWithTurnsDialog,
            ],
          },
        },
      },
      turnsCache: {
        ...s.turnsCache,
        [sessionCacheKey('demo-syd', 'w-turns-dialog')]: {
          session: 'w-turns-dialog',
          engine: 'claude',
          turns: [],
          tui_state: { status: 'waiting_permission', prompt_dialog: dialogObj },
        },
      },
    }));

    const closed = await useWorkbenchStore.getState().closeDoneWorkers();
    // Only the clean demo DONE worker (as-lint-sweep) should be closed
    expect(closed).toBe(1);
    expect(controlSpy).toHaveBeenCalledTimes(1);
    expect(controlSpy).toHaveBeenCalledWith('as-lint-sweep', 'close');
  });

  it('normalizeHourStats handles number[], {hour,count}[], Record, invalid values, and deduplicates hour keys (rv-as45 #2)', async () => {
    // 1. Plain number[] format
    expect(normalizeHourStats([21, 10, 14])).toEqual([
      { hour: '10h', count: 1, hasCount: false },
      { hour: '14h', count: 1, hasCount: false },
      { hour: '21h', count: 1, hasCount: false },
    ]);

    // 2. Object {hour, count}[] format
    expect(
      normalizeHourStats([
        { hour: 14, count: 12 },
        { hour: 9, count: 5 },
      ]),
    ).toEqual([
      { hour: '09h', count: 5, hasCount: true },
      { hour: '14h', count: 12, hasCount: true },
    ]);

    // 3. Mixed array with nulls, NaN, out-of-range numbers, invalid objects, and duplicate hours
    expect(
      normalizeHourStats([
        null,
        undefined,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        -1,
        24,
        10,
        10,
        { hour: 10, count: 8 },
        { hour: 'bad', count: 3 },
        { hour: 15, count: Number.NaN },
        { hour: 15, count: -2 },
        { hour: 15, count: 4 },
        { hour: 15, count: 9 },
      ]),
    ).toEqual([
      { hour: '10h', count: 8, hasCount: true },
      { hour: '15h', count: 4, hasCount: true },
    ]);

    // 4. Record<string, number> with invalid entries
    expect(
      normalizeHourStats({
        '9': 5,
        '99': 1,
        bad: 3,
        '14': Number.NaN,
        '21': 7,
      }),
    ).toEqual([
      { hour: '09h', count: 5, hasCount: true },
      { hour: '21h', count: 7, hasCount: true },
    ]);

    // 5. Render Insights tab with number[] peak_hours without crashing or duplicate keys
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    const baseInsights = await client.getInsights();
    vi.spyOn(client, 'getInsights').mockResolvedValue({
      ...baseInsights,
      activity: {
        ...baseInsights.activity,
        peak_hours: [10, 14, 21, 14, null as unknown as number, Number.NaN],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: '记忆与洞察' }));
    const drawer = await screen.findByRole('dialog', { name: '记忆与洞察中心' });
    fireEvent.click(within(drawer).getByRole('tab', { name: /注意力与沟通洞察/ }));

    const chart = await within(drawer).findByLabelText('活跃时段条形图');
    expect(within(chart).getByText('10h')).toBeInTheDocument();
    expect(within(chart).getByText('14h')).toBeInTheDocument();
    expect(within(chart).getByText('21h')).toBeInTheDocument();
    expect(within(chart).getAllByText('14h')).toHaveLength(1);
  });

  it('strictly restricts todo external links to http/https in AttentionTriageBar and RightInspector and catches openExternal errors (rv-as45 #3)', async () => {
    expect(isSafeExternalHttpUrl('https://github.com/wrfly/agentsec/pull/45')).toBe(true);
    expect(isSafeExternalHttpUrl('http://localhost:8080/docs')).toBe(true);
    expect(isSafeExternalHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeExternalHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeExternalHttpUrl('')).toBe(false);
    expect(isSafeExternalHttpUrl(undefined)).toBe(false);

    const openExternal = vi.fn().mockRejectedValue(new Error('desktop bridge failed'));
    window.desktopBridge = {
      isElectron: true,
      getAppInfo: vi.fn(),
      listServers: vi.fn(),
      saveServer: vi.fn(),
      removeServer: vi.fn(),
      detectLocalDaemon: vi.fn(),
      importSshConfig: vi.fn(),
      connectServer: vi.fn(),
      disconnectServer: vi.fn(),
      readClipboardImage: vi.fn(),
      writeClipboardText: vi.fn(),
      pickFiles: vi.fn(),
      showNotification: vi.fn(),
      openExternal,
      onNavigate: vi.fn(() => () => {}),
      minimizeWindow: vi.fn().mockResolvedValue({ ok: true }),
      toggleMaximizeWindow: vi.fn().mockResolvedValue({ maximized: false }),
      closeWindow: vi.fn().mockResolvedValue({ ok: true }),
      isWindowMaximized: vi.fn().mockResolvedValue(false),
      onWindowMaximizedChange: vi.fn(() => () => {}),
    };

    try {
      render(<App />);
      await waitFor(() => {
        expect(screen.getByRole('region', { name: '注意力焦点栏' })).toBeInTheDocument();
      });

      const sydEntry = useWorkbenchStore.getState().servers['demo-syd'];
      useWorkbenchStore.setState((s) => ({
        servers: {
          ...s.servers,
          'demo-syd': {
            ...sydEntry,
            state: {
              ...sydEntry.state!,
              todos: [
                {
                  id: 't-safe',
                  number: 51,
                  text: 'Safe HTTPS Todo',
                  url: 'https://github.com/wrfly/agentsec/pull/45',
                  status: 'open',
                },
                {
                  id: 't-js',
                  number: 52,
                  text: 'Malicious JS Todo',
                  url: 'javascript:alert(1)',
                  status: 'open',
                },
                {
                  id: 't-file',
                  number: 53,
                  text: 'Malicious File Todo',
                  url: 'file:///etc/passwd',
                  status: 'open',
                },
              ],
            },
          },
        },
      }));

      // RightInspector: only 1 safe link button rendered across the 3 todos
      await waitFor(() => {
        expect(screen.getByText('Malicious JS Todo')).toBeInTheDocument();
      });
      const inspectorLinks = screen.getAllByRole('button', { name: '打开外链' });
      expect(inspectorLinks).toHaveLength(1);
      fireEvent.click(inspectorLinks[0]);

      // AttentionTriageBar: expand todos panel and verify only 1 safe link button is rendered
      const triage = screen.getByRole('region', { name: '注意力焦点栏' });
      fireEvent.click(within(triage).getByRole('button', { name: /待办事项\s*4/ }));
      const todoPanel = await screen.findByRole('region', { name: '待办快速处理面板' });
      const triageLinks = within(todoPanel).getAllByRole('button', { name: '打开外链' });
      expect(triageLinks).toHaveLength(1);
      fireEvent.click(triageLinks[0]);

      await waitFor(() => {
        expect(openExternal).toHaveBeenCalledTimes(2);
      });
      expect(openExternal).toHaveBeenNthCalledWith(
        1,
        'https://github.com/wrfly/agentsec/pull/45',
      );
      expect(openExternal).toHaveBeenNthCalledWith(
        2,
        'https://github.com/wrfly/agentsec/pull/45',
      );
    } finally {
      delete window.desktopBridge;
    }
  });

  it('supports [[wikilink]] file stem jumping, memory body loading fallbacks without red alerts, structured broken_links, and safe demo switch (rv-as45 #4)', async () => {
    const sampleItem: MemoryItem = {
      name: 'Display Name',
      file: 'notes/Auth_Flow.md',
      title: 'Authentication Architecture',
      description: 'Auth overview',
      type: 'architecture',
      tags: ['auth'],
      related: [],
      updated_at: '2026-12-22T00:00:00Z',
    };
    expect(matchesMemoryTarget(sampleItem, 'auth_flow')).toBe(true);
    expect(matchesMemoryTarget(sampleItem, 'AUTH_FLOW.md')).toBe(true);
    expect(matchesMemoryTarget(sampleItem, 'notes/Auth_Flow.md')).toBe(true);
    expect(matchesMemoryTarget(sampleItem, 'display name')).toBe(true);
    expect(matchesMemoryTarget(sampleItem, 'authentication architecture')).toBe(true);
    expect(matchesMemoryTarget(sampleItem, 'unrelated')).toBe(false);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    const memItems: MemoryItem[] = [
      {
        name: 'Entry A',
        file: 'alpha-note.md',
        title: 'Alpha Memory',
        description: 'Alpha description',
        type: 'project',
        tags: ['alpha'],
        related: ['beta_stem_only'],
        updated_at: '2026-12-22T10:00:00Z',
        body: 'Inline body linking to [[BETA_STEM_ONLY]] directly.',
      },
      {
        name: 'Entry B',
        file: 'sub/beta_stem_only.md',
        path: '/home/dev/.agentsec/memory/beta_stem_only.md',
        title: 'Beta Memory',
        description: 'Beta description fallback',
        excerpt: 'Beta excerpt fallback',
        type: 'reference',
        tags: ['beta'],
        related: ['gamma_no_abs_path'],
        updated_at: '2026-12-22T11:00:00Z',
      },
      {
        name: 'Entry C',
        file: 'gamma_no_abs_path.md',
        title: 'Gamma Memory',
        description: 'Gamma description text',
        excerpt: 'Gamma excerpt text',
        type: 'feedback',
        tags: ['gamma'],
        related: [],
        updated_at: '2026-12-22T12:00:00Z',
      },
    ];

    vi.spyOn(client, 'getMemory').mockResolvedValue({
      items: memItems,
      health: {
        total: 3,
        indexed: 3,
        orphans: [],
        broken_links: [
          { source: 'alpha-note.md', target: 'missing.md', kind: 'wikilink' },
          'legacy-broken.md',
        ],
        duplicates: 0,
      },
      categories: { project: 1, reference: 1, feedback: 1 },
    });

    const getMemoryItemSpy = vi
      .spyOn(client, 'getMemoryItem')
      .mockRejectedValue(new DaemonHttpError(404, '/api/memory/item', 'Not Found'));
    const getFileContentSpy = vi
      .spyOn(client, 'getFileContent')
      .mockResolvedValue({
        path: '/home/dev/.agentsec/memory/beta_stem_only.md',
        content: 'Loaded via absolute path fallback! Link to [[gamma_no_abs_path]]',
      });

    fireEvent.click(screen.getByRole('button', { name: '记忆与洞察' }));
    const drawer = await screen.findByRole('dialog', { name: '记忆与洞察中心' });

    // 1. Entry A uses inline `body` without calling getMemoryItem/getFileContent
    await waitFor(() => {
      expect(within(drawer).getByText(/Inline body linking to/)).toBeInTheDocument();
    });
    expect(getMemoryItemSpy).not.toHaveBeenCalled();
    expect(getFileContentSpy).not.toHaveBeenCalled();

    // Structured broken_links array length (2) displayed cleanly
    expect(within(drawer).getByText(/2 处断链/)).toBeInTheDocument();

    // 2. Click [[BETA_STEM_ONLY]] -> matches Entry B via case-insensitive file stem!
    // Entry B has no inline content; getMemoryItem returns 404 -> falls back to getFileContent(item.path)
    fireEvent.click(within(drawer).getByRole('button', { name: /\[\[BETA_STEM_ONLY\]\]/ }));
    await waitFor(() => {
      expect(within(drawer).getByText(/Loaded via absolute path fallback!/)).toBeInTheDocument();
    });
    expect(getMemoryItemSpy).toHaveBeenCalledWith('sub/beta_stem_only.md');
    expect(getFileContentSpy).toHaveBeenCalledWith('/home/dev/.agentsec/memory/beta_stem_only.md');

    // 3. Click [[gamma_no_abs_path]] -> Entry C has NO absolute path; getMemoryItem returns 404
    // Must NOT call getFileContent; must gracefully show description + excerpt with NO alert role
    getFileContentSpy.mockClear();
    const gammaLinks = within(drawer).getAllByRole('button', {
      name: /\[\[gamma_no_abs_path\]\]/,
    });
    fireEvent.click(gammaLinks[0]);
    const detailPane = within(drawer).getByLabelText('记忆详情阅读器');
    await waitFor(() => {
      expect(within(detailPane).getByText('Gamma description text')).toBeInTheDocument();
      expect(within(detailPane).getByText('Gamma excerpt text')).toBeInTheDocument();
    });
    expect(getFileContentSpy).not.toHaveBeenCalled();
    expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('catches enterDemoMode rejection cleanly when switching to demo preview from 404 memory fallback (rv-as45 #4)', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    vi.spyOn(client, 'getMemory').mockRejectedValue(
      new DaemonHttpError(404, '/api/memory', 'Not Found'),
    );
    const enterDemoSpy = vi
      .spyOn(useWorkbenchStore.getState(), 'enterDemoMode')
      .mockRejectedValueOnce(new Error('demo init failed'));

    fireEvent.click(screen.getByRole('button', { name: '记忆与洞察' }));
    const drawer = await screen.findByRole('dialog', { name: '记忆与洞察中心' });
    const switchBtn = await within(drawer).findByRole('button', {
      name: /切换演示数据预览/,
    });
    fireEvent.click(switchBtn);

    await waitFor(() => {
      expect(enterDemoSpy).toHaveBeenCalledTimes(1);
    });
  });
});
