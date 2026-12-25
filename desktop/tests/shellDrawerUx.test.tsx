import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DaemonClient } from '../src/api/client';
import { App } from '../src/App';
import { isShellToggleShortcut } from '../src/components/ShellDrawer';
import { BUILTIN_MESSAGES, type BuiltinLocaleId } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { getDaemonClient, useWorkbenchStore } from '../src/store/workbenchStore';

interface MockTerminalRecord {
  id: number;
  disposed: boolean;
  focusCalls: number;
  writes: Array<string | Uint8Array>;
  customKeyHandler: ((ev: KeyboardEvent) => boolean) | null;
  selection: string;
  options: Record<string, unknown>;
}

const terminalRecords: MockTerminalRecord[] = [];
const fitCalls: number[] = [];

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 120;
    rows = 24;
    record: MockTerminalRecord;
    constructor(options: Record<string, unknown> = {}) {
      this.record = {
        id: terminalRecords.length + 1,
        disposed: false,
        focusCalls: 0,
        writes: [],
        customKeyHandler: null,
        selection: '',
        options,
      };
      terminalRecords.push(this.record);
    }
    loadAddon() {}
    open() {}
    write(chunk: string | Uint8Array) {
      this.record.writes.push(chunk);
    }
    focus() {
      this.record.focusCalls += 1;
    }
    getSelection() {
      return this.record.selection;
    }
    attachCustomKeyEventHandler(fn: (ev: KeyboardEvent) => boolean) {
      this.record.customKeyHandler = fn;
    }
    onData() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    dispose() {
      this.record.disposed = true;
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit() {
      fitCalls.push(Date.now());
    }
  },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class MockWebglAddon {
    onContextLoss() {}
    dispose() {}
  },
}));

describe('VS Code-style Integrated Shell Drawer (Ctrl+`, Multi-Tab, Keep-Alive & 4-Locale)', () => {
  beforeEach(() => {
    localStorage.clear();
    terminalRecords.length = 0;
    fitCalls.length = 0;
    useReviewStore.getState().resetAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('matches only exact Ctrl+` shortcut and rejects Alt/Meta/plain backquote', () => {
    expect(
      isShellToggleShortcut({
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        code: 'Backquote',
        key: '`',
      }),
    ).toBe(true);
    expect(
      isShellToggleShortcut({
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        code: 'Backquote',
        key: 'Dead',
      }),
    ).toBe(true);
    expect(
      isShellToggleShortcut({
        ctrlKey: true,
        altKey: true,
        metaKey: false,
        code: 'Backquote',
        key: '`',
      }),
    ).toBe(false);
    expect(
      isShellToggleShortcut({
        ctrlKey: true,
        altKey: false,
        metaKey: true,
        code: 'Backquote',
        key: '`',
      }),
    ).toBe(false);
    expect(
      isShellToggleShortcut({
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        code: 'Backquote',
        key: '`',
      }),
    ).toBe(false);
  });

  it('opens on Ctrl+`, auto-creates first shell in current session dir/host, focuses xterm, and keeps alive when hidden', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    const serverId = useWorkbenchStore.getState().selectedServerId;
    const client = getDaemonClient(serverId)!;
    const createSpy = vi.spyOn(client, 'createShell');
    const deleteSpy = vi.spyOn(client, 'deleteShell');

    // Initially closed and not mounted
    expect(screen.queryByTestId('shell-drawer')).not.toBeInTheDocument();
    expect(useWorkbenchStore.getState().shellDrawerOpen).toBe(false);

    // Press Ctrl+` while focus is inside the composer textarea
    const textarea = document.querySelector('textarea');
    expect(textarea).toBeTruthy();
    textarea!.focus();
    fireEvent.keyDown(textarea!, {
      key: '`',
      code: 'Backquote',
      ctrlKey: true,
      altKey: false,
      metaKey: false,
    });

    await waitFor(() => {
      expect(screen.getByTestId('shell-drawer')).toBeInTheDocument();
      expect(useWorkbenchStore.getState().shellTabs.length).toBe(1);
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    const firstTab = useWorkbenchStore.getState().shellTabs[0];
    expect(screen.getByTestId(`shell-tab-${firstTab.id}`)).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Wait for xterm instance to mount, configure dark theme & blinking cursor, and receive focus
    await waitFor(() => {
      expect(terminalRecords.length).toBe(1);
      expect(terminalRecords[0].focusCalls).toBeGreaterThanOrEqual(1);
    });
    expect(terminalRecords[0].options.cursorBlink).toBe(true);
    expect((terminalRecords[0].options.theme as Record<string, string>).background).toBe(
      '#0a0c10',
    );
    // xterm custom key handler lets Ctrl+` pass through without sending NUL
    expect(
      terminalRecords[0].customKeyHandler?.(
        new KeyboardEvent('keydown', { key: '`', code: 'Backquote', ctrlKey: true }),
      ),
    ).toBe(false);

    // Repeated Ctrl+` keydown (holding key down) must be suppressed without flickering drawer
    const repeatEvent = new KeyboardEvent('keydown', {
      key: '`',
      code: 'Backquote',
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      repeat: true,
      cancelable: true,
    });
    window.dispatchEvent(repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(useWorkbenchStore.getState().shellDrawerOpen).toBe(true);

    // Press Ctrl+` again -> hides panel WITHOUT calling deleteShell or disposing xterm!
    fireEvent.keyDown(window, {
      key: '`',
      code: 'Backquote',
      ctrlKey: true,
      altKey: false,
      metaKey: false,
    });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().shellDrawerOpen).toBe(false);
    });
    const hiddenDrawer = screen.getByTestId('shell-drawer');
    expect(hiddenDrawer).toHaveClass('is-hidden');
    expect(hiddenDrawer).toHaveAttribute('aria-hidden', 'true');
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(terminalRecords[0].disposed).toBe(false);
    expect(useWorkbenchStore.getState().shellTabs.length).toBe(1);

    // Press Ctrl+` a third time -> instantly re-shows SAME tab without creating a new shell!
    const prevFocusCount = terminalRecords[0].focusCalls;
    fireEvent.keyDown(window, {
      key: '`',
      code: 'Backquote',
      ctrlKey: true,
      altKey: false,
      metaKey: false,
    });

    await waitFor(() => {
      expect(useWorkbenchStore.getState().shellDrawerOpen).toBe(true);
      expect(terminalRecords[0].focusCalls).toBeGreaterThan(prevFocusCount);
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(terminalRecords.length).toBe(1);
    expect(screen.getByTestId('shell-drawer')).not.toHaveClass('is-hidden');
  });

  it('supports multi-tab creation, switching without disposal, maximize/restore, and DELETE cleanup on tab close', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    const serverId = useWorkbenchStore.getState().selectedServerId;
    const client = getDaemonClient(serverId)!;
    const deleteSpy = vi.spyOn(client, 'deleteShell');

    // Open via BottomStatusBar dedicated Shell button (distinct from Ctrl+J Agent TUI)
    fireEvent.click(screen.getByTestId('statusbar-shell-btn'));

    await waitFor(() => {
      expect(useWorkbenchStore.getState().shellTabs.length).toBe(1);
      expect(terminalRecords.length).toBe(1);
    });
    expect(useWorkbenchStore.getState().terminalMode).toBe('closed');

    // Create a second Shell Tab via `+` button
    fireEvent.click(screen.getByTestId('shell-new-tab-btn'));
    await waitFor(() => {
      expect(useWorkbenchStore.getState().shellTabs.length).toBe(2);
      expect(terminalRecords.length).toBe(2);
    });

    const [tab1, tab2] = useWorkbenchStore.getState().shellTabs;
    expect(useWorkbenchStore.getState().activeShellTabId).toBe(tab2.id);
    expect(screen.getByTestId(`shell-pane-${tab2.id}`)).toHaveStyle({ display: 'flex' });
    expect(screen.getByTestId(`shell-pane-${tab1.id}`)).toHaveStyle({ display: 'none' });

    // Switch back to Tab 1 -> Tab 2 stays mounted and NOT disposed
    fireEvent.click(screen.getByTestId(`shell-tab-${tab1.id}`));
    expect(useWorkbenchStore.getState().activeShellTabId).toBe(tab1.id);
    expect(screen.getByTestId(`shell-pane-${tab1.id}`)).toHaveStyle({ display: 'flex' });
    expect(screen.getByTestId(`shell-pane-${tab2.id}`)).toHaveStyle({ display: 'none' });
    expect(terminalRecords[0].disposed).toBe(false);
    expect(terminalRecords[1].disposed).toBe(false);

    // Toggle maximize / restore
    fireEvent.click(screen.getByTestId('shell-maximize-btn'));
    expect(screen.getByTestId('shell-drawer')).toHaveClass('maximized');
    fireEvent.click(screen.getByTestId('shell-maximize-btn'));
    expect(screen.getByTestId('shell-drawer')).not.toHaveClass('maximized');

    // Close Tab 2 via `×` -> calls DELETE /api/shells/<tab2.id> & disposes only Tab 2
    fireEvent.click(screen.getByTestId(`shell-tab-close-${tab2.id}`));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(tab2.id);
      expect(useWorkbenchStore.getState().shellTabs.length).toBe(1);
    });
    expect(terminalRecords[1].disposed).toBe(true);
    expect(terminalRecords[0].disposed).toBe(false);

    // Close last remaining Tab 1 -> calls DELETE and closes drawer cleanly
    fireEvent.click(screen.getByTestId(`shell-tab-close-${tab1.id}`));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(tab1.id);
      expect(useWorkbenchStore.getState().shellTabs.length).toBe(0);
      expect(useWorkbenchStore.getState().shellDrawerOpen).toBe(false);
    });
    expect(terminalRecords[0].disposed).toBe(true);
    expect(screen.queryByTestId('shell-drawer')).not.toBeInTheDocument();
  });

  it('passes active session remote host and cwd when creating a shell on a --host worker', async () => {
    await useWorkbenchStore.getState().enterDemoMode();
    const state = useWorkbenchStore.getState();
    const serverId = state.selectedServerId;
    const remoteSession = state.servers[serverId]?.state?.sessions.find((s) => Boolean(s.host));
    expect(remoteSession).toBeTruthy();

    await act(async () => {
      await useWorkbenchStore.getState().selectSession(serverId, remoteSession!.name);
    });

    const client = getDaemonClient(serverId)!;
    const createSpy = vi.spyOn(client, 'createShell');

    await act(async () => {
      await useWorkbenchStore.getState().toggleShellDrawer();
    });

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: remoteSession!.dir,
        host: remoteSession!.host,
      }),
    );
    const createdTab = useWorkbenchStore.getState().shellTabs[0];
    expect(createdTab.remote).toBe(true);
    expect(createdTab.host).toBe(remoteSession!.host);
  });

  it('supports Ctrl+Shift+C / Ctrl+Shift+V clipboard copy/paste and keeps dark scrollbar CSS in Light theme', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue('echo copied');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, readText },
    });

    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    const serverId = useWorkbenchStore.getState().selectedServerId;
    const client = getDaemonClient(serverId)! as DaemonClient &
      Required<Pick<DaemonClient, 'openShellStream'>>;
    const sentInputs: Array<string | Uint8Array> = [];
    const origOpen = client.openShellStream.bind(client);
    vi.spyOn(client, 'openShellStream').mockImplementation((id, cols, rows, opts) => {
      const handle = origOpen(id, cols, rows, opts);
      const origSend = handle.sendInput.bind(handle);
      handle.sendInput = (d) => {
        sentInputs.push(d);
        origSend(d);
      };
      return handle;
    });

    act(() => {
      useWorkbenchStore.getState().setThemePreference('light');
    });
    await act(async () => {
      await useWorkbenchStore.getState().toggleShellDrawer();
    });
    await waitFor(() => {
      expect(terminalRecords.length).toBe(1);
    });

    terminalRecords[0].selection = 'selected terminal text';
    const copyRes = terminalRecords[0].customKeyHandler?.(
      new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true }),
    );
    expect(copyRes).toBe(false);
    expect(writeText).toHaveBeenCalledWith('selected terminal text');

    const pasteRes = terminalRecords[0].customKeyHandler?.(
      new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true }),
    );
    expect(pasteRes).toBe(false);
    await waitFor(() => {
      expect(sentInputs).toContain('echo copied');
    });

    // Verify theme.css enforces dark background and dark scrollbars for .shell-drawer & .shell-mount
    const css = readFileSync(resolve(__dirname, '../src/styles/theme.css'), 'utf8');
    expect(css).toContain('.shell-drawer');
    expect(css).toContain('color-scheme: dark;');
    expect(css).toContain('.shell-mount .xterm-viewport');
    expect(css).toContain('background-color: #0a0c10 !important;');
  });

  it('aligns all new integrated shell keys and placeholders across zh-CN, en, fr, and ru', () => {
    const shellKeys = [
      'shell.ariaLabel',
      'shell.resizeAria',
      'shell.resizeTitle',
      'shell.tabsAria',
      'shell.closeTabAria',
      'shell.closeTabTitle',
      'shell.newTabAria',
      'shell.newTabTitle',
      'shell.maximizeAria',
      'shell.maximizeTitle',
      'shell.restoreAria',
      'shell.restoreTitle',
      'shell.hideAria',
      'shell.hideTitle',
      'shell.starting',
      'shell.createFirst',
      'shell.exitedBanner',
      'shell.disconnectedBanner',
      'statusbar.shellAria',
      'statusbar.shellLabel',
      'statusbar.shellOpenTitle',
      'statusbar.shellHideTitle',
      'palette.cmdShellLabel',
      'palette.cmdShellSub',
      'shortcuts.globalShell',
      'toast.shellUnavailable',
      'toast.shellCreateFailed',
    ];
    const locales: BuiltinLocaleId[] = ['zh-CN', 'en', 'fr', 'ru'];
    const extractVars = (s: string) => (s.match(/\{[a-zA-Z0-9_]+\}/g) ?? []).sort();

    for (const key of shellKeys) {
      const baseVars = extractVars(BUILTIN_MESSAGES['zh-CN'][key]);
      for (const loc of locales) {
        const val = BUILTIN_MESSAGES[loc][key];
        expect(typeof val, `${loc}:${key}`).toBe('string');
        expect(val.trim().length, `${loc}:${key}`).toBeGreaterThan(0);
        expect(extractVars(val), `${loc}:${key} placeholders`).toEqual(baseVars);
      }
    }
  });
});
