import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { ComposerBar } from '../src/components/ComposerBar';
import { StreamView } from '../src/components/StreamView';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import {
  getInitialSendShortcut,
  SEND_SHORTCUT_STORAGE_KEY,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { Turn } from '../src/types/protocol';

describe('Configurable Send Shortcut (Default Enter + IME Guard) & Worker Sub-Task Visibility', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
    delete window.desktopBridge;
    useWorkbenchStore.setState({
      sendShortcut: 'enter',
      groupBy: 'project',
      focusOnly: false,
      settingsModalOpen: false,
      settingsTab: 'appearance',
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      memoryInsightsOpen: false,
      simModalOpen: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.desktopBridge;
  });

  it('defaults to Enter to send (Shift+Enter newline), strictly blocks IME composition, and switches to Ctrl/Cmd+Enter with persistence and dynamic hints', async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({
      sendShortcut: 'enter',
      sendMessage: sendSpy,
    });

    const { unmount } = render(<ComposerBar sessionName="worker-alpha" />);

    const textarea = screen.getByPlaceholderText(
      /发消息给 worker-alpha（Enter 发送 · Shift\+Enter 换行/,
    ) as HTMLTextAreaElement;
    const sendBtn = screen.getByRole('button', { name: '发送' });

    // Redundant bottom shortcut hint row is removed to keep composer compact
    expect(screen.queryByTestId('composer-shortcut-hint')).not.toBeInTheDocument();
    expect(sendBtn).toHaveAttribute('title', '发送消息（Enter 发送，Shift+Enter 换行）');

    // 1. IME composition via native isComposing -> Enter must NOT send
    fireEvent.change(textarea, { target: { value: 'zhongwen' } });
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
    expect(sendSpy).not.toHaveBeenCalled();

    // 2. IME composition via keyCode === 229 -> Enter must NOT send
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
    expect(sendSpy).not.toHaveBeenCalled();

    // 3. IME composition via compositionStart / compositionEnd -> Enter must NOT send during composition
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);

    // 4. Shift+Enter inserts newline and must NOT send
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(sendSpy).not.toHaveBeenCalled();

    // 5. Plain Enter (non-composing) sends immediately!
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith('zhongwen', [], undefined);
    });

    // 6. Switch to mod_enter -> persists to localStorage and updates placeholder & send tooltip
    act(() => {
      useWorkbenchStore.getState().setSendShortcut('mod_enter');
    });
    expect(localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY)).toBe('mod_enter');
    expect(
      screen.getByPlaceholderText(/发消息给 worker-alpha（Ctrl\/⌘\+Enter 发送 · Enter 换行/),
    ).toBeInTheDocument();
    expect(sendBtn).toHaveAttribute(
      'title',
      '发送消息（Ctrl/⌘+Enter 发送，Enter 换行）',
    );

    // Plain Enter must NOT send in mod_enter mode
    sendSpy.mockClear();
    fireEvent.change(textarea, { target: { value: 'multiline draft' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();

    // IME composing with Ctrl+Enter also blocked
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, keyCode: 229 });
    expect(sendSpy).not.toHaveBeenCalled();

    // Ctrl+Enter sends in mod_enter mode
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith('multiline draft', [], undefined);
    });

    // Meta+Enter also sends in mod_enter mode
    sendSpy.mockClear();
    fireEvent.change(textarea, { target: { value: 'cmd enter msg' } });
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith('cmd enter msg', [], undefined);
    });

    unmount();
  });

  it('configures send shortcut inside Settings (both Appearance & Shortcuts tabs) and syncs shortcut cheatsheet & ComposerBar live', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    // Default ComposerBar placeholder & send tooltip reflect Enter; no redundant footer hint row
    expect(screen.queryByTestId('composer-shortcut-hint')).not.toBeInTheDocument();
    expect(
      screen.getByPlaceholderText(/Enter 发送 · Shift\+Enter 换行/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送' })).toHaveAttribute(
      'title',
      '发送消息（Enter 发送，Shift+Enter 换行）',
    );

    // Press F1 -> opens Settings directly on Shortcuts tab
    fireEvent.keyDown(window, { key: 'F1' });
    const dialog = await screen.findByRole('dialog', { name: '设置中心' });
    expect(within(dialog).getByRole('tab', { name: '快捷键' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    const group = within(dialog).getByRole('radiogroup', { name: '消息发送快捷键选择' });
    const enterRadio = within(group).getByRole('radio', {
      name: 'Enter 发送 / Shift+Enter 换行',
    });
    const modEnterRadio = within(group).getByRole('radio', {
      name: 'Ctrl/⌘+Enter 发送 / Enter 换行',
    });
    expect(enterRadio).toHaveAttribute('aria-checked', 'true');
    expect(modEnterRadio).toHaveAttribute('aria-checked', 'false');

    // Switch to Ctrl/⌘+Enter inside Settings
    fireEvent.click(modEnterRadio);
    expect(modEnterRadio).toHaveAttribute('aria-checked', 'true');
    expect(localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY)).toBe('mod_enter');
    expect(
      screen.getByPlaceholderText(/Ctrl\/⌘\+Enter 发送 · Enter 换行/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送' })).toHaveAttribute(
      'title',
      '发送消息（Ctrl/⌘+Enter 发送，Enter 换行）',
    );

    // Also reflected inside Appearance tab
    fireEvent.click(within(dialog).getByRole('tab', { name: '外观与显示' }));
    const appGroup = within(dialog).getByRole('radiogroup', { name: '消息发送快捷键选择' });
    expect(
      within(appGroup).getByRole('radio', { name: 'Ctrl/⌘+Enter 发送 / Enter 换行' }),
    ).toHaveAttribute('aria-checked', 'true');

    // Switch back to Enter
    fireEvent.click(
      within(appGroup).getByRole('radio', { name: 'Enter 发送 / Shift+Enter 换行' }),
    );
    expect(localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY)).toBe('enter');
    expect(
      screen.getByPlaceholderText(/Enter 发送 · Shift\+Enter 换行/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送' })).toHaveAttribute(
      'title',
      '发送消息（Enter 发送，Shift+Enter 换行）',
    );
  });

  it('shows delegated sub-workers in sidebar hierarchy, internal subagents/steps/children in RightInspector, and live-updates via WS inspector.updated', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const sidebar = screen.getByLabelText('项目与会话列表');
    // 1. In default Project grouping, delegated child worker is nested under its parent with parent badge
    const parentCard = within(sidebar).getByRole('button', { name: /^as-tmux-core\b/ });
    const childCard = within(sidebar).getByRole('button', { name: /^as-tmux-cc-parser\b/ });
    expect(parentCard).toHaveTextContent('3 子任务');
    expect(childCard).toHaveClass('is-subtask');
    expect(childCard).toHaveAttribute('data-delegated-by', 'as-tmux-core');
    expect(childCard).toHaveTextContent('为 as-tmux-core');

    // 2. Click parent worker -> RightInspector displays Steps, Internal Sub-Tasks (Subagents + Bg Task), AND Delegated Sub-Workers
    fireEvent.click(parentCard);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeSessionName).toBe('as-tmux-core');
    });

    const inspector = screen.getByLabelText('Worker 检查器');
    expect(within(inspector).getByTestId('inspector-steps-list')).toHaveTextContent(
      '执行步骤 (2/4)',
    );
    const subtasksList = within(inspector).getByTestId('inspector-subtasks-list');
    expect(subtasksList).toHaveTextContent('内部子任务 / Subagents (2)');
    expect(subtasksList).toHaveTextContent('1 进行中');
    expect(subtasksList).toHaveTextContent('审计 tmux -CC 重连状态机边界');
    expect(subtasksList).toHaveTextContent('压测 %output:off 带宽占用');

    const childrenList = within(inspector).getByTestId('inspector-children-list');
    expect(childrenList).toHaveTextContent('as-tmux-cc-parser');

    // 3. Dive into delegated child worker -> shows parent navigation pill
    fireEvent.click(within(childrenList).getByRole('button', { name: /as-tmux-cc-parser/ }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeSessionName).toBe('as-tmux-cc-parser');
    });

    // 4. Switch to an empty worker (docs-cleanup) where RightInspector starts hidden,
    //    then receive live WS `inspector.updated` with Claude subagent + steps -> RightInspector opens immediately!
    fireEvent.click(within(sidebar).getByRole('button', { name: /docs-cleanup/ }));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeSessionName).toBe('docs-cleanup');
    });
    act(() => {
      useWorkbenchStore.setState((s) => ({
        inspectorCache: {
          ...s.inspectorCache,
          'demo-syd::docs-cleanup': {
            session: 'docs-cleanup',
            worker_meta: { name: 'docs-cleanup', role: 'worker', engine: 'claude' },
            steps: [],
            subtasks: [],
            children: [],
            leftovers: [],
            reports: [],
            git_diff: { repo_dir: '/home/dev/github/claudesec', branch: 'main', files: [] },
          },
        },
      }));
    });
    await waitFor(() => {
      expect(screen.queryByLabelText('Worker 检查器')).not.toBeInTheDocument();
    });

    // Simulate live WS `inspector.updated` pushed from daemon poller
    act(() => {
      useWorkbenchStore.getState().handleWsEvent('demo-syd', {
        type: 'inspector.updated',
        session: 'docs-cleanup',
        payload: {
          session: 'docs-cleanup',
          steps: [
            { index: 1, title: '扫描 README 过期截图', status: 'done' },
            { index: 2, title: '更新多语言文档链接', status: 'in_progress' },
          ],
          subtasks: [
            {
              id: 'agent-doc-1',
              title: 'Check broken markdown anchors',
              kind: 'subagent',
              status: 'running',
              engine: 'claude',
              agent_type: 'Explore',
              detail: 'Scanning docs/*.md for dead anchors',
            },
          ],
        },
      });
    });

    await waitFor(() => {
      const liveInspector = screen.getByLabelText('Worker 检查器');
      expect(liveInspector).toHaveTextContent('执行步骤 (1/2)');
      expect(liveInspector).toHaveTextContent('扫描 README 过期截图');
      expect(liveInspector).toHaveTextContent('Check broken markdown anchors');
      expect(liveInspector).toHaveTextContent('1 进行中');
    });
  });

  it('highlights subagent and delegation calls directly on StreamView ToolGroupBlock summary', () => {
    const turns: Turn[] = [
      {
        turn_id: 'w-t1',
        role: 'assistant',
        timestamp: '15:20:00',
        author: 'worker-sub',
        blocks: [
          {
            block_index: 0,
            type: 'tool_group',
            raw_markdown: '',
            tool_calls: [
              {
                id: 'tc-1',
                name: 'read_file',
                summary: 'core/daemon.py',
                status: 'done',
              },
              {
                id: 'tc-2',
                name: 'invoke_subagent',
                summary: 'Codebase Researcher (research)',
                status: 'running',
              },
            ],
          },
        ],
      },
    ];

    render(<StreamView serverId="srv-1" sessionName="worker-sub" turns={turns} />);
    const groupBlock = screen.getByTestId('tool-group-block');
    expect(groupBlock).toHaveTextContent('含 1 个子任务');
    expect(groupBlock).toHaveTextContent('invoke_subagent: Codebase Researcher (research)');
  });

  it('falls back to enter on invalid localStorage send_shortcut and renders delegated sub-workers cleanly across project/server/status groupings', async () => {
    localStorage.setItem(SEND_SHORTCUT_STORAGE_KEY, 'invalid_mode_xyz');
    expect(getInitialSendShortcut()).toBe('enter');
    localStorage.setItem(SEND_SHORTCUT_STORAGE_KEY, 'mod_enter');
    expect(getInitialSendShortcut()).toBe('mod_enter');
    localStorage.removeItem(SEND_SHORTCUT_STORAGE_KEY);
    expect(getInitialSendShortcut()).toBe('enter');

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '并行战线总览' })).toBeInTheDocument();
    });

    const sidebar = screen.getByLabelText('项目与会话列表');

    // 1. Project grouping: delegated child appears once, indented under parent
    expect(
      within(sidebar).getAllByRole('button', { name: /^as-tmux-cc-parser\b/ }),
    ).toHaveLength(1);

    // 2. Server grouping: delegated child appears once, still nested under parent
    fireEvent.click(within(sidebar).getByRole('tab', { name: '服务器' }));
    const serverChildCards = within(sidebar).getAllByRole('button', {
      name: /^as-tmux-cc-parser\b/,
    });
    expect(serverChildCards).toHaveLength(1);
    expect(serverChildCards[0]).toHaveClass('is-subtask');
    expect(serverChildCards[0]).toHaveTextContent('为 as-tmux-core');

    // 3. Status grouping: delegated child appears once with parent tag, click navigates cleanly, and group collapse/expand works
    fireEvent.click(within(sidebar).getByRole('tab', { name: '状态' }));
    const statusChildCards = within(sidebar).getAllByRole('button', {
      name: /^as-tmux-cc-parser\b/,
    });
    expect(statusChildCards).toHaveLength(1);
    expect(statusChildCards[0]).toHaveTextContent('为 as-tmux-core');

    fireEvent.click(statusChildCards[0]);
    await waitFor(() => {
      expect(useWorkbenchStore.getState().activeSessionName).toBe('as-tmux-cc-parser');
    });

    // Collapse and re-expand the status group containing as-tmux-cc-parser
    const runningGroup = sidebar.querySelector('[data-status-group="running"]') as HTMLElement;
    expect(runningGroup).toBeTruthy();
    const toggleBtn = within(runningGroup).getByRole('button', { expanded: true });
    fireEvent.click(toggleBtn);
    expect(within(sidebar).queryByRole('button', { name: /^as-tmux-cc-parser\b/ })).toBeNull();
    fireEvent.click(
      within(sidebar.querySelector('[data-status-group="running"]') as HTMLElement).getByRole(
        'button',
        { expanded: false },
      ),
    );
    expect(
      within(sidebar).getByRole('button', { name: /^as-tmux-cc-parser\b/ }),
    ).toBeInTheDocument();
  });

  it('aligns ComposerBar attach button, textarea, and send button to a consistent 38px control height and auto-grows cleanly across lines', async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({
      sendShortcut: 'enter',
      sendMessage: sendSpy,
    });

    const { container, rerender, unmount } = render(<ComposerBar sessionName="secretary" />);
    const row = container.querySelector('.composer-row') as HTMLElement;
    const attachBtn = screen.getByRole('button', { name: '添加附件' });
    const textarea = screen.getByPlaceholderText(/发消息给 secretary/) as HTMLTextAreaElement;
    const sendBtn = screen.getByRole('button', { name: '发送' });

    expect(row).toBeTruthy();
    expect(attachBtn).toHaveClass('composer-attach-btn');
    expect(textarea).toHaveClass('composer-textarea');
    expect(sendBtn).toHaveClass('composer-send-btn');

    // Initial single-line height is strictly 38px (matching both 38px side buttons) with hidden overflow
    expect(textarea.style.height).toBe('38px');
    expect(textarea.style.overflowY).toBe('hidden');

    // Simulate multiline content (e.g. 3 lines -> scrollHeight 76 + 2px border = 78px)
    let mockScrollHeight = 76;
    let mockClientWidth = 600;
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => mockScrollHeight,
    });
    Object.defineProperty(textarea, 'clientWidth', {
      configurable: true,
      get: () => mockClientWidth,
    });
    fireEvent.change(textarea, { target: { value: 'line 1\nline 2\nline 3' } });
    expect(textarea.style.height).toBe('78px');
    expect(textarea.style.overflowY).toBe('hidden');

    // Window resize narrows container causing text to wrap taller without text changing
    mockClientWidth = 320;
    mockScrollHeight = 96;
    fireEvent(window, new Event('resize'));
    expect(textarea.style.height).toBe('98px');

    // Oversized content is clamped at max-height 120px and enables vertical scrolling
    mockScrollHeight = 260;
    fireEvent.change(textarea, { target: { value: 'a\nb\nc\nd\ne\nf\ng\nh' } });
    expect(textarea.style.height).toBe('120px');
    expect(textarea.style.overflowY).toBe('auto');

    // Clearing after send resets height back to 38px
    mockScrollHeight = 36;
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(textarea.style.height).toBe('38px');
      expect(textarea.style.overflowY).toBe('hidden');
    });

    // Switching session re-syncs height cleanly back to 38px even after manual vertical resize
    textarea.style.height = '104px';
    rerender(<ComposerBar sessionName="worker-alpha" />);
    expect(textarea.style.height).toBe('38px');

    // Verify theme.css defines compact composer-bar padding, matching 38px heights, and removes dead hint row
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/theme.css'),
      'utf-8',
    );
    expect(css).toMatch(/\.composer-bar\s*\{[^}]*padding:\s*6px 12px;/s);
    expect(css).not.toContain('.composer-footer-row');
    expect(css).not.toContain('.composer-shortcut-hint');
    expect(css).toMatch(/\.composer-row\s*\{[^}]*align-items:\s*flex-end;/s);
    expect(css).toMatch(/\.composer-attach-btn\s*\{[^}]*width:\s*38px;[^}]*height:\s*38px;/s);
    expect(css).toMatch(/\.composer-textarea\s*\{[^}]*min-height:\s*38px;[^}]*resize:\s*none;[^}]*padding:\s*8px 10px;[^}]*line-height:\s*20px;/s);
    expect(css).toMatch(/\.composer-send-btn\s*\{[^}]*height:\s*38px;/s);

    unmount();
  });
});
