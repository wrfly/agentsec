import fs from 'node:fs';
import path from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ComposerBar } from '../src/components/ComposerBar';
import { GitDiffView, splitDiffFilePath } from '../src/components/GitDiffView';
import { MarkdownRenderer } from '../src/components/MarkdownRenderer';
import { MemoryInsightsDrawer } from '../src/components/MemoryInsightsDrawer';
import { computeModelPickerPopoverPosition } from '../src/components/ModelPickerPopover';
import { RightInspector } from '../src/components/RightInspector';
import { SelectionAnnotationOverlay } from '../src/components/SelectionAnnotationOverlay';
import { SessionSidebar } from '../src/components/SessionSidebar';
import { useI18nStore } from '../src/i18n';
import { buildCommentAnchor } from '../src/review/anchoring';
import { useWorkbenchStore } from '../src/store/workbenchStore';
import type { GitDiffResult, MemoryListResponse } from '../src/types/protocol';

const THEME_CSS = fs.readFileSync(
  path.resolve(__dirname, '../src/styles/theme.css'),
  'utf-8',
);

function getCssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = THEME_CSS.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : '';
}

describe('Desktop Overnight QA Polish Regression Suite (15 fixes)', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    delete window.desktopBridge;
    useWorkbenchStore.setState({
      modelPickerOpen: false,
      memoryInsightsOpen: false,
      settingsModalOpen: false,
      commandPaletteOpen: false,
      addServerModalOpen: false,
      simModalOpen: false,
      leftSidebarOpen: true,
      rightInspectorOpen: true,
      terminalMode: 'closed',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useI18nStore.getState().resetI18nState();
    delete window.desktopBridge;
  });

  it('[P1-1][P1-4][P1-5][P1-6][P2-4][P2-6] enforces CSS layout, scrollbar, wrapping, toast, and AskQuestion height invariants', () => {
    // P1-1: MemoryInsightsDrawer backdrop offset below 36px titlebar symmetric with bottom: 24px.
    // --titlebar-height: 36px MUST live on :root (NOT [data-theme='dark']), otherwise
    // .workbench-shell[data-theme='dark'] resets it back to 36px and breaks Web-mode 0px override.
    const drawerRule = getCssRule('.drawer-backdrop');
    expect(drawerRule).toContain('top: var(--titlebar-height, 36px)');
    expect(drawerRule).toContain('bottom: 24px');
    expect(THEME_CSS).toMatch(/:root\s*\{[^}]*--titlebar-height:\s*36px;/s);
    const darkThemeRule = THEME_CSS.match(/:root,\s*\[data-theme='dark'\]\s*\{([^}]*)\}/s)?.[1] ?? '';
    expect(darkThemeRule).not.toContain('--titlebar-height');
    expect(THEME_CSS).toMatch(
      /\.app-frame:not\(:has\(\.window-titlebar\)\)\s*\{[^}]*--titlebar-height:\s*0px;/s,
    );

    // P1-3: Fixed portaled ModelPickerPopover z-index floats above topbar/content/selection-popover (80)
    // while staying strictly below modal backdrops (100), drawer backdrop (105), and titlebar (120).
    const modelPopoverFixedRule = THEME_CSS.match(
      /\.chrome-more-popover\.model-picker-popover\.model-picker-popover-fixed\s*\{([^}]*)\}/s,
    )?.[1] ?? '';
    const modelZ = Number(modelPopoverFixedRule.match(/z-index:\s*(\d+)/)?.[1] ?? NaN);
    const modalZ = Number(getCssRule('.modal-backdrop').match(/z-index:\s*(\d+)/)?.[1] ?? NaN);
    const selectionZ = Number(getCssRule('.selection-popover').match(/z-index:\s*(\d+)/)?.[1] ?? NaN);
    expect(modelZ).toBeGreaterThan(selectionZ);
    expect(modelZ).toBeLessThan(modalZ);

    // P1-4: Dark & light color-scheme + unified subtle webkit scrollbars + dark terminal scrollbar protection
    expect(THEME_CSS).toMatch(/:root,\s*\[data-theme='dark'\]\s*\{[^}]*color-scheme:\s*dark;/s);
    expect(THEME_CSS).toMatch(/\[data-theme='light'\]\s*\{[^}]*color-scheme:\s*light;/s);
    expect(THEME_CSS).toMatch(/::-webkit-scrollbar\s*\{[^}]*width:\s*6px;/s);
    expect(THEME_CSS).toMatch(/::-webkit-scrollbar-track\s*\{[^}]*background:\s*transparent;/s);
    expect(getCssRule('.terminal-mount')).toContain('color-scheme: dark');

    // P1-5: Topbar is the sole slot for session ctx/cache metrics: keep session name prioritized,
    // compact metrics & hide server/parent prefix on narrow containers, and hide metrics before
    // pills can clip or squeeze the session name below 56px.
    // (.topbar itself MUST NOT declare container-type, so Web-mode SessionMoreMenu in .topbar-right
    // is never trapped in a lower stacking context).
    expect(getCssRule('.topbar')).not.toContain('container-type');
    expect(getCssRule('.topbar-left')).toContain('container-type: inline-size');
    expect(getCssRule('.breadcrumbs')).toContain('min-width: 56px');
    const baseMetricPillIdx = THEME_CSS.indexOf('\n.topbar-metric-pill {');
    const compactContainerIdx = THEME_CSS.indexOf('@container topbar-left (max-width: 380px)');
    expect(baseMetricPillIdx).toBeGreaterThan(-1);
    expect(compactContainerIdx).toBeGreaterThan(baseMetricPillIdx);
    expect(THEME_CSS).toMatch(/@container\s+topbar-left\s*\(max-width:\s*380px\)\s*\{[\s\S]*?\.topbar-metric-pill\s*\{/);
    expect(THEME_CSS).toMatch(/@container\s+topbar-left\s*\(max-width:\s*300px\)\s*\{[\s\S]*?\.topbar-session-metrics\s*\{[^}]*display:\s*none;/);
    expect(THEME_CSS).toMatch(/@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*?\.topbar-session-metrics\s*\{[^}]*display:\s*none;/);
    expect(getCssRule('.scroll-pane')).toContain('overflow-x: hidden');
    expect(getCssRule('.md-table-wrap')).toContain('overflow-x: auto');

    // P1-6: Ultra-long spaceless URL wrapping inside markdown bubbles without breaking code block horizontal scroll
    expect(THEME_CSS).toMatch(
      /\.md-body a,[\s\S]*?\.markdown-body code:not\(pre code\)\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/s,
    );
    expect(getCssRule('.md-body pre')).toContain('white-space: pre');
    expect(getCssRule('.md-body pre')).toContain('overflow-x: auto');

    // P2-4: Toast bounded max-width, wrapping, and positioned clear of bottom capsule composer
    const toastRule = getCssRule('.toast');
    expect(toastRule).toContain('max-width: min(520px, calc(100vw - 32px))');
    expect(toastRule).toContain('overflow-wrap: anywhere');
    expect(toastRule).toContain('top: calc(var(--titlebar-height, 36px) + 56px)');
    expect(toastRule).not.toContain('bottom: 34px');

    // P2-6: AskQuestionDialog max-height guarantee (including when bottom terminal drawer is open)
    const askRule = getCssRule('.ask-question-dialog');
    expect(askRule).toContain('max-height: min(46vh, 420px)');
    expect(askRule).toContain('overflow-y: auto');
    expect(THEME_CSS).toMatch(
      /\.content-column:has\(\.terminal-drawer\.bottom\)\s+\.ask-question-dialog\s*\{[^}]*max-height:\s*min\(32vh,\s*260px\);/s,
    );
  });

  it('[P1-2][P1-3] portals ModelPickerPopover with fixed viewport clamping for narrow windows and open terminal drawers', async () => {
    // Pure helper clamping checks
    // 1. Narrow 980x700 window where trigger right edge is near left side -> left clamped >= 12px
    const narrowPos = computeModelPickerPopoverPosition(
      { top: 610, right: 390, bottom: 642, left: 270, width: 120, height: 32 },
      980,
      700,
    );
    expect(narrowPos.width).toBe(460);
    expect(narrowPos.left).toBe(12);
    expect(narrowPos.bottom).toBe(700 - 610 + 8);
    expect(narrowPos.maxHeight).toBe(440);

    // 2. Terminal drawer open pushing composer trigger to top=360 -> maxHeight clamped to top - 48 = 312
    const withTermPos = computeModelPickerPopoverPosition(
      { top: 360, right: 760, bottom: 392, left: 640, width: 120, height: 32 },
      980,
      700,
    );
    expect(withTermPos.maxHeight).toBe(312);
    expect(withTermPos.left).toBe(300);
    expect(withTermPos.bottom).toBe(348);

    // 3. Very short viewport height -> maxHeight floor is 180 and bottom clamps so top >= 40px (never clips above titlebar)
    const tinyPos = computeModelPickerPopoverPosition(
      { top: 180, right: 500, bottom: 212, left: 380, width: 120, height: 32 },
      980,
      500,
    );
    expect(tinyPos.maxHeight).toBe(180);
    expect(500 - tinyPos.bottom - tinyPos.maxHeight).toBeGreaterThanOrEqual(40);

    // 4. Extreme tiny viewport (200px tall) and zero initial rect -> still fits strictly inside viewport
    const extremeTinyPos = computeModelPickerPopoverPosition(
      { top: 100, right: 200, bottom: 132, left: 80, width: 120, height: 32 },
      240,
      200,
    );
    expect(extremeTinyPos.left).toBeGreaterThanOrEqual(12);
    expect(extremeTinyPos.left + extremeTinyPos.width).toBeLessThanOrEqual(240 - 12);
    expect(extremeTinyPos.bottom).toBeGreaterThanOrEqual(12);
    expect(200 - extremeTinyPos.bottom - extremeTinyPos.maxHeight).toBeGreaterThanOrEqual(40);

    const zeroRectTinyPos = computeModelPickerPopoverPosition(
      { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
      980,
      200,
    );
    expect(zeroRectTinyPos.bottom).toBeGreaterThanOrEqual(12);
    expect(200 - zeroRectTinyPos.bottom - zeroRectTinyPos.maxHeight).toBeGreaterThanOrEqual(40);

    // Rendered integration check: ComposerBar portals ModelPickerPopover to document.body,
    // updates position on resize/scroll, and keeps outside click + Escape closing working.
    await useWorkbenchStore.getState().enterDemoMode();
    const { container } = render(<ComposerBar sessionName="secretary" />);

    const trigger = screen.getByRole('button', { name: '切换模型' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 340,
      right: 400,
      bottom: 372,
      left: 280,
      width: 120,
      height: 32,
      x: 280,
      y: 340,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.click(trigger);

    const menu = await screen.findByRole('menu', { name: '切换模型菜单' });
    // Portaled directly under document.body (outside .composer-model-wrap so overflow:hidden cannot clip it)
    expect(menu.parentElement).toBe(document.body);
    expect(container.contains(menu)).toBe(false);
    expect(menu).toHaveClass('model-picker-popover-fixed');
    expect(menu.style.position).toBe('fixed');
    expect(menu.style.maxHeight).toBe('292px'); // 340 - 48
    expect(Number.parseInt(menu.style.left, 10)).toBeGreaterThanOrEqual(12);

    // Clicking inside the portaled menu must NOT close it
    const customInput = within(menu).getByLabelText('自定义模型名');
    fireEvent.mouseDown(customInput);
    expect(screen.getByRole('menu', { name: '切换模型菜单' })).toBeInTheDocument();

    // Clicking outside closes it
    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: '切换模型菜单' })).not.toBeInTheDocument();
    });

    // Re-open and close with Escape -> must preventDefault so App breadcrumb Escape does NOT fire
    fireEvent.click(trigger);
    expect(await screen.findByRole('menu', { name: '切换模型菜单' })).toBeInTheDocument();
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    window.dispatchEvent(escEvent);
    expect(escEvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: '切换模型菜单' })).not.toBeInTheDocument();
    });

    // Atomic store mutual exclusion with MemoryInsights / Settings / CommandPalette
    act(() => {
      useWorkbenchStore.getState().setModelPickerOpen(true);
    });
    expect(useWorkbenchStore.getState().modelPickerOpen).toBe(true);
    act(() => {
      useWorkbenchStore.getState().openMemoryInsights('memory');
    });
    expect(useWorkbenchStore.getState().memoryInsightsOpen).toBe(true);
    expect(useWorkbenchStore.getState().modelPickerOpen).toBe(false);
    act(() => {
      useWorkbenchStore.getState().setModelPickerOpen(true);
    });
    expect(useWorkbenchStore.getState().modelPickerOpen).toBe(true);
    expect(useWorkbenchStore.getState().memoryInsightsOpen).toBe(false);
  });

  it('[P1-3][P2-6] enforces ModelPickerPopover mutual exclusion with BottomStatusBar/MoreMenu and adds .bottom class to bottom TerminalDrawer', async () => {
    const { container } = render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId('statusbar-server-trigger')).toBeInTheDocument();
    });

    // Open ModelPickerPopover, then click BottomStatusBar server switcher -> mutually exclusive
    const modelTrigger = screen.getByRole('button', { name: '切换模型' });
    fireEvent.click(modelTrigger);
    expect(await screen.findByRole('menu', { name: '切换模型菜单' })).toBeInTheDocument();

    const serverTrigger = screen.getByTestId('statusbar-server-trigger');
    fireEvent.mouseDown(serverTrigger);
    fireEvent.click(serverTrigger);
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: '切换模型菜单' })).not.toBeInTheDocument();
      expect(screen.getByTestId('statusbar-server-popover')).toBeInTheDocument();
    });

    // Clicking ModelPickerPopover trigger closes server popover and opens model picker
    fireEvent.mouseDown(modelTrigger);
    fireEvent.click(modelTrigger);
    await waitFor(() => {
      expect(screen.queryByTestId('statusbar-server-popover')).not.toBeInTheDocument();
      expect(screen.getByRole('menu', { name: '切换模型菜单' })).toBeInTheDocument();
    });

    // Clicking "⋮" menu closes ModelPickerPopover and opens more menu
    const moreBtn = screen.getByRole('button', { name: '更多与设置' });
    fireEvent.mouseDown(moreBtn);
    fireEvent.click(moreBtn);
    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: '切换模型菜单' })).not.toBeInTheDocument();
      expect(screen.getByRole('menu', { name: '更多操作与设置菜单' })).toBeInTheDocument();
    });

    // Open bottom terminal drawer -> .content-column contains .terminal-drawer.bottom so AskQuestionDialog CSS rule matches
    act(() => {
      useWorkbenchStore.getState().setTerminalMode('bottom');
    });
    await waitFor(() => {
      expect(container.querySelector('.content-column .terminal-drawer.bottom')).not.toBeNull();
    });
  });

  it('[P1-5] wraps markdown tables in .md-table-wrap so wide tables scroll internally', () => {
    const md = [
      '| Column A | Column B | Column C |',
      '| --- | --- | --- |',
      '| value-1 | value-2 | https://example.com/' + 'x'.repeat(120) + ' |',
    ].join('\n');

    const { container } = render(<MarkdownRenderer markdown={md} />);
    const wrap = container.querySelector('.md-body .md-table-wrap');
    expect(wrap).not.toBeNull();
    expect(wrap?.querySelector('table')).not.toBeNull();
  });

  it('[P1-7][P1-9] keeps decision submit & reminder actions single-line across locales and closes reminder form on Escape', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: '定时任务' })).toBeInTheDocument();
    });

    // Decision custom input + submit button classes and CSS nowrap protection
    const submitBtn = screen.getAllByRole('button', { name: '拍板' })[0];
    expect(submitBtn).toHaveClass('decision-submit-btn');
    expect(getCssRule('.decision-submit-btn')).toContain('white-space: nowrap');
    expect(getCssRule('.decision-submit-btn')).toContain('flex-shrink: 0');
    expect(getCssRule('.decision-custom-input')).toContain('min-width: 0');

    // Open reminder form -> verify dedicated 2-row footer & single-line action buttons
    fireEvent.click(screen.getByRole('button', { name: '新建提醒' }));
    const footer = screen.getByTestId('reminder-form-footer');
    const actionsRow = within(footer).getByTestId('reminder-form-actions');
    const createBtn = within(actionsRow).getByRole('button', { name: '创建提醒' });
    const cancelBtn = within(actionsRow).getByRole('button', { name: '取消' });
    expect(createBtn).toHaveClass('reminder-action-btn');
    expect(cancelBtn).toHaveClass('reminder-action-btn');
    expect(getCssRule('.reminder-action-btn')).toContain('white-space: nowrap');
    expect(getCssRule('.reminder-action-btn')).toContain('flex-shrink: 0');
    expect(getCssRule('.reminder-form-footer')).toContain('flex-direction: column');

    // Switch to French -> long label "Créer le rappel" stays in dedicated action row
    act(() => {
      useI18nStore.getState().setLocale('fr');
    });
    expect(within(actionsRow).getByRole('button', { name: 'Créer le rappel' })).toHaveClass(
      'reminder-action-btn',
    );

    // Press Escape inside reminder input -> closes reminder form cleanly without popping breadcrumbs
    const popSpy = vi.spyOn(useWorkbenchStore.getState(), 'popBreadcrumb');
    const remInput = screen.getByLabelText('Rappel en langage naturel');
    fireEvent.keyDown(remInput, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('reminder-form-footer')).not.toBeInTheDocument();
    });
    expect(popSpy).not.toHaveBeenCalled();

    // Re-open and press Escape on a button inside the form (non-input element) -> also closes cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Nouveau rappel' }));
    const cancelBtnFr = within(screen.getByTestId('reminder-form-actions')).getByRole('button', {
      name: 'Annuler',
    });
    fireEvent.keyDown(cancelBtnFr, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('reminder-form-footer')).not.toBeInTheDocument();
    });
    expect(popSpy).not.toHaveBeenCalled();

    // When an upper aria-modal dialog is open, reminder form yields Escape and does NOT close itself
    fireEvent.click(screen.getByRole('button', { name: 'Nouveau rappel' }));
    expect(screen.getByTestId('reminder-form-footer')).toBeInTheDocument();
    act(() => {
      useWorkbenchStore.getState().openSettingsModal('appearance');
    });
    const remInputWhileModal = screen.getByLabelText('Rappel en langage naturel');
    fireEvent.keyDown(remInputWhileModal, { key: 'Escape' });
    expect(screen.getByTestId('reminder-form-footer')).toBeInTheDocument();
  });

  it('[P1-8] wraps sidebar worker names in .session-name-text with ellipsis + full title and prevents badge/button wrapping', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const longWorkerName = 'as-ultra-long-worker-session-name-for-ellipsis-regression-check';
    const state = useWorkbenchStore.getState();
    const sid = state.serverOrder[0];
    const currentSessions = state.servers[sid].state!.sessions;

    useWorkbenchStore.setState({
      servers: {
        ...state.servers,
        [sid]: {
          ...state.servers[sid],
          state: {
            ...state.servers[sid].state!,
            sessions: [
              ...currentSessions,
              {
                name: longWorkerName,
                role: 'worker' as const,
                engine: 'agy' as const,
                status: 'waiting_permission' as const,
                dir: '/repo',
                pending_dialog: true,
              },
            ],
          },
        },
      },
    });

    const { container } = render(<SessionSidebar />);
    const nameSpan = container.querySelector(
      `.session-name-text[title="${longWorkerName}"]`,
    );
    expect(nameSpan).not.toBeNull();
    expect(nameSpan?.textContent).toBe(longWorkerName);

    const nameTextRule = getCssRule('.session-name-text');
    expect(nameTextRule).toContain('display: block');
    expect(nameTextRule).toContain('overflow: hidden');
    expect(nameTextRule).toContain('text-overflow: ellipsis');
    expect(nameTextRule).toContain('white-space: nowrap');

    const focusRule = getCssRule('.focus-toggle-btn');
    expect(focusRule).toContain('white-space: nowrap');
    expect(focusRule).toContain('text-overflow: ellipsis');
    expect(THEME_CSS).toMatch(/\.session-badge\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s);
  });

  it('[P2-1] hides score 0.00 badge in MemoryInsightsDrawer when not searching and shows score > 0 during search', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const mockFetchMemory = vi.fn().mockImplementation(
      async (_sid: string, opts?: { q?: string }): Promise<MemoryListResponse> => ({
        items: [
          {
            name: 'mem-1',
            title: 'Desktop QA Checklist',
            type: 'reference',
            description: 'Verification checklist for Electron 43 desktop builds',
            file: 'mem-1.md',
            updated_at: '2026-12-24T10:00:00Z',
            tags: ['qa'],
            related: [],
            score: opts?.q ? 0.87 : 0,
          },
        ],
        health: { total: 1, indexed: 1, orphans: 0, broken_links: 0, duplicates: 0 },
        categories: { reference: 1 },
      }),
    );

    useWorkbenchStore.setState({
      memoryInsightsOpen: true,
      memoryInsightsTab: 'memory',
      fetchMemory: mockFetchMemory,
    });

    render(<MemoryInsightsDrawer />);
    await screen.findByRole('button', { name: /Desktop QA Checklist/ });

    // Empty search query -> score 0.00 badge MUST NOT render
    expect(screen.queryByTestId('memory-score-badge')).not.toBeInTheDocument();
    expect(screen.queryByText(/score 0\.00/i)).not.toBeInTheDocument();

    // Non-empty search query with positive score -> score badge renders
    const searchInput = screen.getByLabelText('检索记忆');
    fireEvent.change(searchInput, { target: { value: 'Electron' } });
    const badge = await screen.findByTestId('memory-score-badge');
    expect(badge).toHaveTextContent('0.87');
  });

  it('[P2-3] splits long diff paths into basename + ellipsized directory with full path title', () => {
    expect(splitDiffFilePath('desktop/src/components/ModelPickerPopover.tsx')).toEqual({
      fileName: 'ModelPickerPopover.tsx',
      dirPath: 'desktop/src/components',
    });
    expect(splitDiffFilePath('README.md')).toEqual({
      fileName: 'README.md',
      dirPath: '',
    });

    const longPath = 'desktop/src/components/nested/ModelPickerPopover.tsx';
    const diff: GitDiffResult = {
      repo_dir: '/repo',
      branch: 'main',
      files: [
        {
          path: longPath,
          additions: 12,
          deletions: 3,
          patch: '@@ -1,1 +1,1 @@\n-old\n+new',
        },
      ],
    };

    const { container } = render(
      <GitDiffView serverId="demo-syd" sessionName="secretary" gitDiff={diff} />,
    );
    const fileBtn = container.querySelector('.diff-file-btn') as HTMLButtonElement;
    expect(fileBtn).toHaveAttribute('title', longPath);
    expect(fileBtn.querySelector('.diff-file-name')?.textContent).toBe(
      'ModelPickerPopover.tsx',
    );
    expect(fileBtn.querySelector('.diff-file-dir')?.textContent).toBe(
      'desktop/src/components/nested',
    );
    expect(getCssRule('.diff-file-dir')).toContain('text-overflow: ellipsis');
  });

  it('[P2-5] prevents SelectionAnnotationOverlay Esc hint truncation and WorkerSubtasksInspector title wrapping', async () => {
    // 1. SelectionAnnotationOverlay width & stacked footer CSS
    const anchor = buildCommentAnchor({
      sourceType: 'turn',
      fullText: 'Sample highlighted sentence for annotation.',
      startOffset: 0,
      endOffset: 18,
      turnId: 't1',
      blockIndex: 0,
    });

    const { container } = render(
      <SelectionAnnotationOverlay
        pending={{
          anchor,
          rect: { top: 260, left: 200, bottom: 280 },
        }}
        onDismiss={vi.fn()}
        onAddAnnotation={vi.fn()}
        onUploadAttachment={vi.fn()}
      />,
    );
    const popover = container.querySelector('.selection-popover') as HTMLElement;
    expect(Number.parseInt(popover.style.width, 10)).toBeGreaterThanOrEqual(380);
    expect(getCssRule('.selection-popover-footer')).toContain('flex-direction: column');
    expect(getCssRule('.selection-popover-hint')).toContain('white-space: normal');

    // 2. WorkerSubtasksInspector stacked heading with nowrap title + ellipsized long worker name
    await useWorkbenchStore.getState().enterDemoMode();
    const state = useWorkbenchStore.getState();
    const sid = state.serverOrder[0];
    const longWorker = 'as-very-long-worker-name-that-used-to-wrap-heading';
    const cacheKey = `${sid}::${longWorker}`;
    useWorkbenchStore.setState({
      selectedServerId: sid,
      activeServerId: sid,
      activeSessionName: longWorker,
      inspectorCache: {
        ...state.inspectorCache,
        [cacheKey]: {
          session: longWorker,
          worker_meta: { name: longWorker },
          steps: [{ title: 'Verify layout', status: 'in_progress' }],
          subtasks: [],
          children: [],
          git_diff: { repo_dir: '/repo', branch: 'main', files: [] },
          leftovers: [],
          reports: [],
        },
      },
    });

    render(<RightInspector />);
    const workerSection = screen.getByTestId('worker-subtasks-inspector');
    const heading = workerSection.querySelector('.worker-inspector-heading');
    expect(heading).not.toBeNull();
    const nameEl = heading?.querySelector('.worker-inspector-session-name');
    expect(nameEl).toHaveAttribute('title', longWorker);
    expect(getCssRule('.worker-inspector-title')).toContain('white-space: nowrap');
    expect(getCssRule('.worker-inspector-session-name')).toContain('text-overflow: ellipsis');
  });
});
