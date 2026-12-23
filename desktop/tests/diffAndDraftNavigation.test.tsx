import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitDiffView } from '../src/components/GitDiffView';
import { ReviewDraftTray } from '../src/components/ReviewDraftTray';
import { TerminalDrawer } from '../src/components/TerminalDrawer';
import { buildCommentAnchor } from '../src/review/anchoring';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { GitDiffResult } from '../src/types/protocol';

const capturedWebLinksHandlers: Array<(ev: MouseEvent, uri: string) => void> = [];

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {
    constructor(handler?: (ev: MouseEvent, uri: string) => void) {
      if (handler) capturedWebLinksHandlers.push(handler);
    }
    activate() {}
    dispose() {}
  },
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class MockWebglAddon {
    onContextLoss() {}
    activate() {}
    dispose() {}
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit() {}
    activate() {}
    dispose() {}
  },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 100;
    rows = 24;
    loadAddon() {}
    open() {}
    write() {}
    onData() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    dispose() {}
  },
}));

describe('GitDiffView duplicate lines, data-line anchoring, scroll focus, DraftTray navigation & Terminal WebLinks', () => {
  beforeEach(async () => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
    capturedWebLinksHandlers.length = 0;
    delete window.desktopBridge;
    await useWorkbenchStore.getState().enterDemoMode();
  });

  it('anchors duplicate code lines to the exact clicked line instead of indexOf first match', () => {
    const diffWithDuplicates: GitDiffResult = {
      repo_dir: '/repo',
      branch: 'main',
      files: [
        {
          path: 'src/dup.py',
          additions: 4,
          deletions: 0,
          patch: [
            '@@ -1,6 +1,10 @@',
            ' def first_branch():',
            '+    return None',
            ' def second_branch():',
            '+    return None',
          ].join('\n'),
        },
      ],
    };

    render(
      <GitDiffView
        serverId="demo-syd"
        sessionName="secretary"
        gitDiff={diffWithDuplicates}
      />,
    );

    const annotateBtns = screen.getAllByTitle('批注此行');
    // Line 5 (index 4) is the SECOND "+    return None"
    fireEvent.click(annotateBtns[4]);
    fireEvent.click(screen.getByRole('button', { name: /\+ 批注/ }));
    fireEvent.change(screen.getByPlaceholderText(/输入批注意见/), {
      target: { value: '第二个分支应返回错误码' },
    });
    fireEvent.click(screen.getByRole('button', { name: '加入批注草稿箱' }));

    const draft = useReviewStore.getState().getDraft('demo-syd', 'secretary');
    expect(draft.items).toHaveLength(1);
    const anchor = draft.items[0].anchor;
    expect(anchor.source_type).toBe('git_diff');
    expect(anchor.line_start).toBe(5);
    expect(anchor.line_end).toBe(5);
    expect(anchor.quote.exact).toBe('+    return None');
    // Prefix must come from second_branch (line 4), NOT first_branch (line 2)
    expect(anchor.quote.prefix).toContain('second_branch');
    expect(anchor.quote.prefix).not.toContain('first_branch');
  });

  it('extracts DOM data-line start/end on mouse selection and scrolls + switches file on focusedItemId', async () => {
    const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});

    const multiFileDiff: GitDiffResult = {
      repo_dir: '/repo',
      branch: 'main',
      files: [
        {
          path: 'file_a.ts',
          additions: 2,
          deletions: 0,
          patch: '@@ -1,2 +1,4 @@\n+const alpha = 1;\n+const beta = 2;',
        },
        {
          path: 'file_b.ts',
          additions: 2,
          deletions: 0,
          patch: '@@ -1,2 +1,4 @@\n+const gamma = 3;\n+const delta = 4;',
        },
      ],
    };

    const { container } = render(
      <GitDiffView
        serverId="demo-syd"
        sessionName="secretary"
        gitDiff={multiFileDiff}
      />,
    );

    // Simulate mouse selection spanning data-line="2" to data-line="3" in file_a.ts
    const line2Code = container.querySelector('[data-line="2"] .diff-line-code')!;
    const line3Code = container.querySelector('[data-line="3"] .diff-line-code')!;
    const range = document.createRange();
    range.setStart(line2Code.firstChild!, 1);
    range.setEnd(line3Code.firstChild!, 10);
    range.getBoundingClientRect = () =>
      ({ top: 100, left: 200, right: 300, bottom: 120, width: 100, height: 20, x: 200, y: 100, toJSON: () => ({}) }) as DOMRect;

    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);

    fireEvent.mouseUp(container.querySelector('.diff-patch')!);
    fireEvent.click(screen.getByRole('button', { name: /\+ 批注/ }));
    fireEvent.change(screen.getByPlaceholderText(/输入批注意见/), {
      target: { value: '跨两行批注' },
    });
    fireEvent.click(screen.getByRole('button', { name: '加入批注草稿箱' }));

    const itemA = useReviewStore.getState().getDraft('demo-syd', 'secretary').items[0];
    expect(itemA.anchor.line_start).toBe(2);
    expect(itemA.anchor.line_end).toBe(3);

    // Add an item belonging to file_b.ts and focus it -> should switch to file_b.ts and scroll
    const anchorB = buildCommentAnchor({
      sourceType: 'git_diff',
      fullText: multiFileDiff.files[1].patch,
      startOffset: multiFileDiff.files[1].patch.indexOf('+const delta = 4;'),
      endOffset: multiFileDiff.files[1].patch.indexOf('+const delta = 4;') + '+const delta = 4;'.length,
      filePath: 'file_b.ts',
      lineStart: 3,
      lineEnd: 3,
    });
    let itemB!: ReturnType<ReturnType<typeof useReviewStore.getState>['addItem']>;
    act(() => {
      itemB = useReviewStore
        .getState()
        .addItem('demo-syd', 'secretary', anchorB, '检查 delta 命名');
      scrollSpy.mockClear();
      useReviewStore.getState().setFocusedItemId(itemB.id);
    });

    await waitFor(() => {
      expect(container.querySelector('.diff-patch')?.textContent).toContain('const delta = 4;');
      expect(scrollSpy).toHaveBeenCalled();
    });
    scrollSpy.mockRestore();
  });

  it('auto-switches viewTab and report file when clicking items in ReviewDraftTray', async () => {
    const store = useReviewStore.getState();
    const reportPath = '/home/dev/github/claudesec/docs/ssh-tunnel-security-audit.md';

    store.addItem(
      'demo-syd',
      'secretary',
      buildCommentAnchor({
        sourceType: 'git_diff',
        fullText: '+def format_review_bundle',
        startOffset: 0,
        endOffset: 25,
        filePath: 'core/review_api.py',
        lineStart: 4,
        lineEnd: 4,
      }),
      '检查 diff 逻辑',
    );
    store.addItem(
      'demo-syd',
      'secretary',
      buildCommentAnchor({
        sourceType: 'report_file',
        fullText: '127.0.0.1:0',
        startOffset: 0,
        endOffset: 11,
        filePath: reportPath,
      }),
      '检查安全报告',
    );
    store.addItem(
      'demo-syd',
      'secretary',
      buildCommentAnchor({
        sourceType: 'turn',
        fullText: '并行战线总览',
        startOffset: 0,
        endOffset: 6,
        turnId: 'sec-t2',
        blockIndex: 1,
        sectionHeading: '并行战线总览',
      }),
      '回到对话流',
    );

    render(<ReviewDraftTray serverId="demo-syd" sessionName="secretary" />);

    expect(useWorkbenchStore.getState().viewTab).toBe('stream');

    // Click git_diff item -> switches to 'diff'
    fireEvent.click(screen.getByText(/core\/review_api\.py:L4/).closest('button')!);
    expect(useWorkbenchStore.getState().viewTab).toBe('diff');

    // Click report_file item -> switches to 'report' & selects that reportPath
    fireEvent.click(screen.getByText(/ssh-tunnel-security-audit\.md/).closest('button')!);
    expect(useWorkbenchStore.getState().viewTab).toBe('report');
    expect(useWorkbenchStore.getState().selectedReportPath).toBe(reportPath);

    // Click turn item -> switches back to 'stream'
    fireEvent.click(screen.getByRole('button', { name: /并行战线总览/ }));
    expect(useWorkbenchStore.getState().viewTab).toBe('stream');
  });

  it('wires TerminalDrawer WebLinksAddon clicks to getDesktopBridge().openExternal', async () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true });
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

    render(<TerminalDrawer serverId="demo-syd" sessionName="secretary" mode="bottom" />);

    await waitFor(() => {
      expect(capturedWebLinksHandlers.length).toBeGreaterThanOrEqual(1);
    });

    capturedWebLinksHandlers[0](new MouseEvent('click'), 'https://github.com/wrfly/agentsec/pull/38');
    expect(openExternal).toHaveBeenCalledWith('https://github.com/wrfly/agentsec/pull/38');
  });
});
