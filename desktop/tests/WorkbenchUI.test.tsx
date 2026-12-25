import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { useReviewStore } from '../src/review/reviewStore';

describe('AgentSec Desktop Workbench UI', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
  });

  it('renders demo workbench, hides steps/sub-workers tree on secretary, supports worker Dive into Workers + Esc return, and native permission banner', async () => {
    render(<App />);

    // Wait for Demo Workbench to hydrate
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Check right-hand Decision Queue and Cost/Quota display, while steps/sub-worker tree is removed on secretary
    expect(screen.getByText(/决策队列/)).toBeInTheDocument();
    expect(screen.getByText(/今日花费 & agy 额度/)).toBeInTheDocument();
    expect(screen.queryByTestId('worker-subtasks-inspector')).not.toBeInTheDocument();
    expect(screen.queryByText('步骤与子 Worker 树')).not.toBeInTheDocument();

    // Select worker as-tmux-core from SessionSidebar
    const sidebar = screen.getByLabelText('项目与会话列表');
    fireEvent.click(within(sidebar).getByRole('button', { name: /^as-tmux-core\b/ }));

    // Permission approval banner appears
    let banner!: HTMLElement;
    await waitFor(() => {
      banner = screen.getByRole('alert', { name: '权限审批横幅' });
      expect(banner).toBeInTheDocument();
    });
    expect(banner).toHaveTextContent(/允许执行测试命令？/);

    // Click Approve (1) button -> banner disappears
    fireEvent.click(screen.getByRole('button', { name: '批准 (1)' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert', { name: '权限审批横幅' })).not.toBeInTheDocument();
    });

    // Non-secretary worker RightInspector renders steps & delegated children -> dive into child worker
    const workerInspector = screen.getByTestId('worker-subtasks-inspector');
    fireEvent.click(
      within(workerInspector).getByRole('button', { name: /as-tmux-cc-parser/ }),
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '返回' })).toBeInTheDocument();
    });

    // Press Esc to pop back to parent worker breadcrumb
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument();
      expect(within(screen.getByTestId('worker-subtasks-inspector')).getByText('as-tmux-core')).toBeInTheDocument();
    });
  });

  it('annotates Git Diff lines, queues in persistent Review Draft Tray, and submits via_secretary', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Switch to Git Diff view tab
    fireEvent.click(screen.getByRole('tab', { name: /Diff/ }));
    await waitFor(() => {
      expect(screen.getAllByText('core/review_api.py').length).toBeGreaterThanOrEqual(1);
    });

    // Click quick annotate button on a diff line -> opens annotation composer directly
    const annotateBtns = screen.getAllByTitle('批注此行');
    fireEvent.click(annotateBtns[2]);

    // Enter comment directly (no intermediate "批注" button click required) and add to draft tray
    const textarea = screen.getByPlaceholderText(/输入批注意见/);
    expect(textarea).toHaveFocus();
    fireEvent.change(textarea, { target: { value: '请补充空列表边界处理' } });
    fireEvent.click(screen.getByRole('button', { name: '加入批注草稿箱' }));

    // Review Draft Tray shows 1 queued annotation
    await waitFor(() => {
      expect(screen.getByText(/批注草稿箱（已攒 1 条）/)).toBeInTheDocument();
    });
    expect(screen.getAllByText('请补充空列表边界处理').length).toBeGreaterThanOrEqual(2);

    // Switch route target to via_secretary and submit
    fireEvent.click(screen.getByRole('button', { name: /转交秘书统筹/ }));
    fireEvent.click(screen.getByRole('button', { name: /打包转交秘书 \(1\)/ }));

    // Draft tray disappears after submission
    await waitFor(() => {
      expect(screen.queryByText(/批注草稿箱（已攒 1 条）/)).not.toBeInTheDocument();
    });
  });

  it('opens Command Palette on Cmd/Ctrl+K and resolves a Decision Queue card', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/批注草稿在 Daemon 重启后的保留周期/)).toBeInTheDocument();
    });

    // Open Command Palette with Ctrl+K
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByRole('dialog', { name: '全局快速跳转' })).toBeInTheDocument();

    // Close with Escape
    const paletteInput = screen.getByPlaceholderText(/搜索服务器、项目、Worker 或命令/);
    fireEvent.keyDown(paletteInput, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '全局快速跳转' })).not.toBeInTheDocument();

    // Resolve decision #14 via recommended option button
    fireEvent.click(screen.getByRole('button', { name: /14 天后自动归档/ }));
    await waitFor(() => {
      expect(
        screen.queryByText(/批注草稿在 Daemon 重启后的保留周期/),
      ).not.toBeInTheDocument();
    });
  });

  it('switches sidebar grouping modes and opens .md Report view', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Sidebar only exposes project & status grouping (no redundant multi-server grouping)
    expect(screen.queryByRole('tab', { name: '服务器' })).not.toBeInTheDocument();
    expect(screen.getAllByText(/tokyo-build-02/).length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('tab', { name: '状态' }));
    expect(screen.getByText('等你处理')).toBeInTheDocument();

    // Open .md Report tab
    fireEvent.click(screen.getByRole('tab', { name: /报告/ }));
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: /AgentSec 跨平台桌面端架构设计/ }),
      ).toBeInTheDocument();
    });
  });

  it('renders dedicated Reminders card, creates a new reminder, and cancels an existing one', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    });

    // Dedicated card displays all pending rN reminders with repeat badge, target tags, and full text
    expect(screen.getByText('r147')).toBeInTheDocument();
    expect(screen.getByText('r148')).toBeInTheDocument();
    expect(screen.getByText('每 1d')).toBeInTheDocument();
    expect(screen.getByText(/汇总三条战线 PR 状态并生成今日进展简报/)).toBeInTheDocument();
    expect(screen.getByText(/检查 tmux -CC 断线重连压测结果并确认是否合入/)).toBeInTheDocument();

    // Legacy single-line duplicate summary in Cost card is removed
    expect(screen.queryByText(/下次定时：/)).not.toBeInTheDocument();

    // Expand "+ 新建提醒" collapsible natural-language form and create a reminder
    fireEvent.click(screen.getByRole('button', { name: '新建提醒' }));
    const nlInput = screen.getByLabelText('自然语言提醒');
    const createBtn = screen.getByRole('button', { name: '创建提醒' });
    expect(createBtn).toBeDisabled();

    fireEvent.change(nlInput, {
      target: { value: '+30m every 12h as-tmux-core 核对回归测试日志' },
    });
    expect(screen.getByTestId('reminder-parse-preview')).toHaveTextContent(
      /解析结果：30分钟后.*每 12 小时.*提醒 as-tmux-core：核对回归测试日志/,
    );
    expect(createBtn).toBeEnabled();
    fireEvent.click(createBtn);

    await waitFor(() => {
      expect(screen.getByText('r149')).toBeInTheDocument();
    });
    expect(screen.getByText('每 12h')).toBeInTheDocument();
    expect(screen.getByText('核对回归测试日志')).toBeInTheDocument();

    // Form collapses automatically after creation
    expect(screen.queryByLabelText('自然语言提醒')).not.toBeInTheDocument();

    // One-click cancel removes r147 from the list
    fireEvent.click(screen.getByRole('button', { name: '取消定时任务 r147' }));
    await waitFor(() => {
      expect(screen.queryByText('r147')).not.toBeInTheDocument();
    });
    expect(screen.getByText('r148')).toBeInTheDocument();
    expect(screen.getByText('r149')).toBeInTheDocument();
  });
});
