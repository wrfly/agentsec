import { shouldSuppressOwnWorkspaceTrustNotification } from '../src/utils/dialogNotifications';
import { isSafeExternalHttpUrl } from '../src/utils/url';

export { isSafeExternalHttpUrl, shouldSuppressOwnWorkspaceTrustNotification };

export function resolveDevServerOrigin(devUrl?: string): string | null {
  if (!devUrl) return null;
  try {
    const parsed = new URL(devUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // ignore invalid dev URL
  }
  return null;
}

export function isAllowedAppNavigation(
  targetUrl: string,
  allowedDevOrigin: string | null,
): boolean {
  if (!allowedDevOrigin) return false;
  try {
    const parsed = new URL(targetUrl);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === allowedDevOrigin
    );
  } catch {
    return false;
  }
}

export function handleWebContentsNavigation(
  event: { preventDefault: () => void },
  targetUrl: string,
  allowedDevOrigin: string | null,
  openExternal: (url: string) => unknown,
): void {
  if (isAllowedAppNavigation(targetUrl, allowedDevOrigin)) {
    return;
  }
  event.preventDefault();
  if (isSafeExternalHttpUrl(targetUrl)) {
    void Promise.resolve(openExternal(targetUrl)).catch(() => {});
  }
}

export function parseLoopbackPort(urlString: string): number | null {
  try {
    const parsed = new URL(urlString);
    if (
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]') &&
      parsed.port
    ) {
      const port = Number.parseInt(parsed.port, 10);
      return Number.isFinite(port) && port > 0 && port <= 65535 ? port : null;
    }
  } catch {
    // ignore invalid URL
  }
  return null;
}

/**
 * Tracks allowed loopback ports for Origin header rewriting.
 * Per-server ports are automatically released when a server disconnects or is removed.
 */
export class LoopbackPortRegistry {
  private readonly pinnedPorts: Set<number>;
  private readonly serverPorts = new Map<string, number>();

  constructor(initialPinnedPorts: Iterable<number> = []) {
    this.pinnedPorts = new Set(initialPinnedPorts);
  }

  registerPinnedUrl(urlString: string): number | null {
    const port = parseLoopbackPort(urlString);
    if (port !== null) {
      this.pinnedPorts.add(port);
    }
    return port;
  }

  registerServerUrl(serverId: string, urlString: string): number | null {
    const port = parseLoopbackPort(urlString);
    if (port !== null) {
      this.serverPorts.set(serverId, port);
    } else {
      this.serverPorts.delete(serverId);
    }
    return port;
  }

  unregisterServer(serverId: string): number | undefined {
    const prev = this.serverPorts.get(serverId);
    this.serverPorts.delete(serverId);
    return prev;
  }

  clearServers(): void {
    this.serverPorts.clear();
  }

  has(port: number): boolean {
    if (this.pinnedPorts.has(port)) return true;
    for (const p of this.serverPorts.values()) {
      if (p === port) return true;
    }
    return false;
  }

  listAllowedPorts(): number[] {
    const all = new Set<number>(this.pinnedPorts);
    for (const p of this.serverPorts.values()) {
      all.add(p);
    }
    return Array.from(all).sort((a, b) => a - b);
  }
}
