import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handleWebContentsNavigation,
  isAllowedAppNavigation,
  isSafeExternalHttpUrl,
  LoopbackPortRegistry,
  resolveDevServerOrigin,
} from '../electron/security';
import { MarkdownRenderer, parseFencedCodeBlock } from '../src/components/MarkdownRenderer';
import { StreamView } from '../src/components/StreamView';
import { useReviewStore } from '../src/review/reviewStore';
import type { Turn } from '../src/types/protocol';

describe('Electron navigation & loopback origin security', () => {
  it('blocks all non-dev navigations and never opens file:// or javascript: externally', () => {
    const openExternal = vi.fn();

    // Production mode (allowedDevOrigin === null)
    const fileEvent = { preventDefault: vi.fn() };
    handleWebContentsNavigation(fileEvent, 'file:///tmp/evil.html', null, openExternal);
    expect(fileEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(openExternal).not.toHaveBeenCalled();

    const jsEvent = { preventDefault: vi.fn() };
    handleWebContentsNavigation(jsEvent, 'javascript:alert(1)', null, openExternal);
    expect(jsEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(openExternal).not.toHaveBeenCalled();

    const httpsEvent = { preventDefault: vi.fn() };
    handleWebContentsNavigation(httpsEvent, 'https://github.com/wrfly/agentsec', null, openExternal);
    expect(httpsEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://github.com/wrfly/agentsec');
  });

  it('allows only configured Vite dev server origin during development', () => {
    const devOrigin = resolveDevServerOrigin('http://localhost:5173/index.html');
    expect(devOrigin).toBe('http://localhost:5173');
    expect(isAllowedAppNavigation('http://localhost:5173/assets/app.js', devOrigin)).toBe(true);
    expect(isAllowedAppNavigation('http://localhost:5174/', devOrigin)).toBe(false);
    expect(isAllowedAppNavigation('file:///etc/passwd', devOrigin)).toBe(false);

    const openExternal = vi.fn();
    const sameOriginEvent = { preventDefault: vi.fn() };
    handleWebContentsNavigation(sameOriginEvent, 'http://localhost:5173/', devOrigin, openExternal);
    expect(sameOriginEvent.preventDefault).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();

    const fileRedirectEvent = { preventDefault: vi.fn() };
    handleWebContentsNavigation(fileRedirectEvent, 'file:///etc/hosts', devOrigin, openExternal);
    expect(fileRedirectEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('validates safe external http/https URLs strictly', () => {
    expect(isSafeExternalHttpUrl('https://example.com/path?a=1')).toBe(true);
    expect(isSafeExternalHttpUrl('http://127.0.0.1:8080')).toBe(true);
    expect(isSafeExternalHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeExternalHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalHttpUrl('')).toBe(false);
    expect(isSafeExternalHttpUrl('./relative.html')).toBe(false);
  });

  it('cleans up server ports from LoopbackPortRegistry on disconnect/remove', () => {
    const registry = new LoopbackPortRegistry([17830]);
    expect(registry.has(17830)).toBe(true);

    registry.registerServerUrl('ssh-syd', 'http://127.0.0.1:54321');
    registry.registerServerUrl('ssh-tok', 'http://127.0.0.1:54322');
    registry.registerServerUrl('remote-non-loopback', 'https://example.com:8443');

    expect(registry.has(54321)).toBe(true);
    expect(registry.has(54322)).toBe(true);
    expect(registry.has(8443)).toBe(false);

    // Disconnecting ssh-syd removes port 54321 while keeping 54322 and pinned 17830
    registry.unregisterServer('ssh-syd');
    expect(registry.has(54321)).toBe(false);
    expect(registry.has(54322)).toBe(true);
    expect(registry.has(17830)).toBe(true);

    // Two servers sharing a port: removing one keeps the port until both disconnect
    registry.registerServerUrl('direct-a', 'http://localhost:19001');
    registry.registerServerUrl('direct-b', 'http://127.0.0.1:19001');
    registry.unregisterServer('direct-a');
    expect(registry.has(19001)).toBe(true);
    registry.unregisterServer('direct-b');
    expect(registry.has(19001)).toBe(false);
  });
});

describe('MarkdownRenderer link interception & fenced code block parsing', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
    delete window.desktopBridge;
  });

  it('prevents default navigation on relative/empty/file links while allowing #hash and opening https externally', () => {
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

    const md = [
      '[External](https://example.com/docs)',
      '[Relative](./evil.html)',
      '[Empty]()',
      '[LocalFile](file:///etc/passwd)',
      '[InPage](#section-2)',
    ].join('\n\n');

    render(<MarkdownRenderer markdown={md} />);

    // External https -> prevented + openExternal called
    const extLink = screen.getByRole('link', { name: 'External' });
    const extNotPrevented = fireEvent.click(extLink);
    expect(extNotPrevented).toBe(false);
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');

    openExternal.mockClear();

    // Relative link -> prevented + openExternal NOT called
    const relLink = screen.getByRole('link', { name: 'Relative' });
    expect(fireEvent.click(relLink)).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();

    // Empty href="" -> prevented + openExternal NOT called
    const emptyLink = screen.getByText('Empty').closest('a')!;
    expect(fireEvent.click(emptyLink)).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();

    // file:// link -> prevented + openExternal NOT called
    const fileLink = screen.getByText('LocalFile').closest('a')!;
    expect(fireEvent.click(fileLink)).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();

    // In-page #hash -> NOT prevented + openExternal NOT called
    const hashLink = screen.getByRole('link', { name: 'InPage' });
    expect(fireEvent.click(hashLink)).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('strips markdown fences and extracts language from backend split_markdown_blocks code blocks', () => {
    expect(parseFencedCodeBlock('```python\ndef hi():\n    return 42\n```')).toEqual({
      language: 'python',
      code: 'def hi():\n    return 42',
    });

    expect(parseFencedCodeBlock('~~~bash\necho hello\n~~~')).toEqual({
      language: 'bash',
      code: 'echo hello',
    });

    // Unclosed streaming fence
    expect(parseFencedCodeBlock('```rust\nfn main() {')).toEqual({
      language: 'rust',
      code: 'fn main() {',
    });

    // Plain unfenced code keeps fallback language
    expect(parseFencedCodeBlock('const a = 1;', 'typescript')).toEqual({
      language: 'typescript',
      code: 'const a = 1;',
    });
  });

  it('renders fenced code blocks in StreamView without leaking backticks and with extracted language', () => {
    const turns: Turn[] = [
      {
        turn_id: 'turn-code-1',
        role: 'assistant',
        timestamp: '14:20:00',
        blocks: [
          {
            block_index: 0,
            type: 'code',
            raw_markdown: '```python\nprint("agentsec-ok")\n```',
          },
        ],
      },
    ];

    const { container } = render(
      <StreamView serverId="demo-syd" sessionName="secretary" turns={turns} />,
    );

    expect(screen.getByText('python')).toBeInTheDocument();
    const codeEl = container.querySelector('pre code');
    expect(codeEl?.textContent).toBe('print("agentsec-ok")');
    expect(codeEl?.textContent).not.toContain('```');
  });
});
