import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { DaemonHttpError, HttpDaemonClient } from '../src/api/client';
import { useReviewStore } from '../src/review/reviewStore';
import { getDaemonClient, useWorkbenchStore } from '../src/store/workbenchStore';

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
});
