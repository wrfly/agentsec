import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalDaemonInfo, ServerProfile } from './types';

const DEFAULT_LOCAL_HOST = '127.0.0.1';
const DEFAULT_LOCAL_PORT = 17830;

export interface LocalAgentSecConfig {
  agentsecHome: string;
  daemonHost: string;
  daemonPort: number;
  tmuxSession: string;
  secretaryAgent: string;
  hostMode: string;
}

export function resolveAgentSecHome(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = env.AGENTSEC_HOME?.trim();
  return raw ? path.resolve(raw) : path.join(homeDir, '.agentsec');
}

export function readLocalAgentSecConfig(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): LocalAgentSecConfig {
  const agentsecHome = resolveAgentSecHome(homeDir, env);
  const configPath = path.join(agentsecHome, 'config.json');

  let daemonHost = DEFAULT_LOCAL_HOST;
  let daemonPort = DEFAULT_LOCAL_PORT;
  let tmuxSession = 'agentsec';
  let secretaryAgent = 'claude';
  let hostMode = 'tmux';

  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.daemon_host === 'string' && parsed.daemon_host.trim()) {
        daemonHost = parsed.daemon_host.trim();
      }
      if (typeof parsed.daemon_port === 'number' && parsed.daemon_port > 0 && parsed.daemon_port <= 65535) {
        daemonPort = parsed.daemon_port;
      } else if (typeof parsed.daemon_port === 'string') {
        const parsedPort = Number.parseInt(parsed.daemon_port, 10);
        if (Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
          daemonPort = parsedPort;
        }
      }
      if (typeof parsed.tmux_session === 'string' && parsed.tmux_session.trim()) {
        tmuxSession = parsed.tmux_session.trim();
      }
      if (typeof parsed.secretary_agent === 'string' && parsed.secretary_agent.trim()) {
        secretaryAgent = parsed.secretary_agent.trim().toLowerCase();
      }
      if (typeof parsed.host === 'string' && parsed.host.trim()) {
        hostMode = parsed.host.trim().toLowerCase();
      }
    }
  } catch {
    // Ignore malformed config.json
  }

  return {
    agentsecHome,
    daemonHost,
    daemonPort,
    tmuxSession,
    secretaryAgent,
    hostMode,
  };
}

export function detectLocalDaemon(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): LocalDaemonInfo {
  const cfg = readLocalAgentSecConfig(homeDir, env);
  const agentsecHome = cfg.agentsecHome;
  const daemonJsonPath = path.join(agentsecHome, 'daemon.json');
  const tokenPath = path.join(agentsecHome, 'daemon.token');

  let host = cfg.daemonHost;
  let port = cfg.daemonPort;
  let url = `http://${host}:${port}`;
  let pid: number | undefined;
  let found = false;

  try {
    if (fs.existsSync(daemonJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(daemonJsonPath, 'utf8')) as {
        port?: number;
        host?: string;
        url?: string;
        pid?: number;
      };
      if (typeof parsed.host === 'string' && parsed.host.trim()) {
        host = parsed.host.trim();
      }
      if (typeof parsed.port === 'number' && parsed.port > 0 && parsed.port <= 65535) {
        port = parsed.port;
      }
      url = (typeof parsed.url === 'string' && parsed.url.trim())
        ? parsed.url.trim().replace(/\/+$/, '')
        : `http://${host}:${port}`;
      pid = typeof parsed.pid === 'number' ? parsed.pid : undefined;
      found = true;
    }
  } catch {
    // Ignore malformed daemon.json
  }

  let token = '';
  try {
    if (fs.existsSync(tokenPath)) {
      token = fs.readFileSync(tokenPath, 'utf8').trim();
    }
  } catch {
    // Ignore unreadable token
  }

  return { found, url, port, token, pid };
}

export function resolveInitialProfile(
  profiles: ServerProfile[],
  preferredActiveId?: string | null,
): ServerProfile | null {
  if (profiles.length === 0) return null;
  const cleanPreferred = (preferredActiveId || '').trim();
  if (cleanPreferred && cleanPreferred !== 'all') {
    const exact = profiles.find((p) => p.id === cleanPreferred);
    if (exact) return exact;
  }
  const autoLocal = profiles.find((p) => p.kind === 'local' && p.autoConnect !== false);
  if (autoLocal) return autoLocal;
  const autoAny = profiles.find((p) => p.autoConnect !== false);
  if (autoAny) return autoAny;
  return profiles[0] ?? null;
}

export class ServerConfigStore {
  private filePath: string;
  private activeFilePath: string;

  constructor(storageDir: string) {
    this.filePath = path.join(storageDir, 'servers.json');
    this.activeFilePath = path.join(storageDir, 'active-server.json');
  }

  list(): ServerProfile[] {
    try {
      if (!fs.existsSync(this.filePath)) {
        return this.defaultProfiles();
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
      const items = Array.isArray(raw)
        ? raw
        : raw &&
            typeof raw === 'object' &&
            Array.isArray((raw as { profiles?: unknown }).profiles)
          ? (raw as { profiles: unknown[] }).profiles
          : null;
      if (!items) {
        return this.defaultProfiles();
      }
      return items.filter(
        (item): item is ServerProfile =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as ServerProfile).id === 'string' &&
          typeof (item as ServerProfile).name === 'string',
      );
    } catch {
      return this.defaultProfiles();
    }
  }

  getActiveServerId(): string | null {
    try {
      if (!fs.existsSync(this.activeFilePath)) {
        return null;
      }
      const parsed = JSON.parse(fs.readFileSync(this.activeFilePath, 'utf8')) as {
        activeServerId?: unknown;
      };
      if (
        typeof parsed?.activeServerId === 'string' &&
        parsed.activeServerId.trim() &&
        parsed.activeServerId.trim() !== 'all'
      ) {
        return parsed.activeServerId.trim();
      }
    } catch {
      // Ignore malformed active-server.json
    }
    return null;
  }

  setActiveServerId(serverId: string | null): void {
    const clean = (serverId || '').trim();
    if (!clean || clean === 'all') {
      try {
        if (fs.existsSync(this.activeFilePath)) {
          fs.unlinkSync(this.activeFilePath);
        }
      } catch {
        // ignore
      }
      return;
    }
    const dir = path.dirname(this.activeFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.activeFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({ activeServerId: clean }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    fs.renameSync(tmpPath, this.activeFilePath);
  }

  save(profile: ServerProfile): ServerProfile[] {
    const list = this.list();
    const idx = list.findIndex((s) => s.id === profile.id);
    if (idx >= 0) {
      list[idx] = profile;
    } else {
      list.push(profile);
    }
    this.write(list);
    return list;
  }

  remove(serverId: string): ServerProfile[] {
    const next = this.list().filter((s) => s.id !== serverId);
    this.write(next);
    if (this.getActiveServerId() === serverId) {
      this.setActiveServerId(null);
    }
    return next;
  }

  private defaultProfiles(): ServerProfile[] {
    const local = detectLocalDaemon();
    return [
      {
        id: 'local',
        name: 'Local Daemon',
        kind: 'local',
        url: local.url,
        token: local.token,
        color: '#22c55e',
        autoConnect: true,
      },
    ];
  }

  private write(profiles: ServerProfile[]): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(profiles, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, this.filePath);
  }
}
