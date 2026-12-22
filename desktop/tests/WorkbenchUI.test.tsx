import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../src/App';
import { useReviewStore } from '../src/review/reviewStore';

describe('AgentSec Desktop Workbench UI', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
  });

  it('renders demo workbench, supports Dive into Workers + Esc return, and native permission banner', async () => {
    render(<App />);

    // Wait for Demo Workbench to hydrate
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Check right-hand Decision Queue and Cost/Quota display
    expect(screen.getByText(/决策队列/)).toBeInTheDocument();
    expect(screen.getByText(/今日花费 & agy 额度/)).toBeInTheDocument();

    // Dive into worker as-tmux-core from Right Inspector children list
    const diveBtn = screen.getByRole('button', { name: /as-tmux-core.*等待批准/ });
    fireEvent.click(diveBtn);

    // Permission approval banner appears
    await waitFor(() => {
      expect(screen.getByRole('alert', { name: '权限审批横幅' })).toBeInTheDocument();
    });
    expect(screen.getByText(/允许执行测试命令？/)).toBeInTheDocument();

    // Click Approve (1) button -> banner disappears
    fireEvent.click(screen.getByRole('button', { name: '批准 (1)' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert', { name: '权限审批横幅' })).not.toBeInTheDocument();
    });

    // Press Esc to pop back to secretary breadcrumb
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });
  });

  it('annotates Git Diff lines, queues in persistent Review Draft Tray, and submits via_secretary', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Switch to Git Diff view tab
    fireEvent.click(screen.getByRole('tab', { name: /实时 Git Diff/ }));
    await waitFor(() => {
      expect(screen.getAllByText('core/review_api.py').length).toBeGreaterThanOrEqual(1);
    });

    // Click quick annotate button on a diff line
    const annotateBtns = screen.getAllByTitle('批注此行');
    fireEvent.click(annotateBtns[2]);

    // Click "+ 批注 (C)" in floating toolbar
    fireEvent.click(screen.getByRole('button', { name: /\+ 批注/ }));

    // Enter comment and add to draft tray
    const textarea = screen.getByPlaceholderText(/输入批注意见/);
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

    // Switch sidebar grouping to 服务器 and 状态
    fireEvent.click(screen.getByRole('tab', { name: '服务器' }));
    expect(screen.getAllByText(/tokyo-build-02/).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('tab', { name: '状态' }));
    expect(screen.getByText('等你处理')).toBeInTheDocument();

    // Open .md Report tab
    fireEvent.click(screen.getByRole('tab', { name: /报告阅读/ }));
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: /AgentSec 跨平台桌面端架构设计/ }),
      ).toBeInTheDocument();
    });
  });
});
