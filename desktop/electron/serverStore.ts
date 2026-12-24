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

export class ServerConfigStore {
  private filePath: string;

  constructor(storageDir: string) {
    this.filePath = path.join(storageDir, 'servers.json');
  }

  list(): ServerProfile[] {
    try {
      if (!fs.existsSync(this.filePath)) {
        return this.defaultProfiles();
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(raw)) {
        return this.defaultProfiles();
      }
      return raw.filter(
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
