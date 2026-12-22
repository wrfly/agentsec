import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalDaemonInfo, ServerProfile } from './types';

const DEFAULT_LOCAL_PORT = 17830;

export function detectLocalDaemon(homeDir = os.homedir()): LocalDaemonInfo {
  const agentsecHome = process.env.AGENTSEC_HOME || path.join(homeDir, '.agentsec');
  const daemonJsonPath = path.join(agentsecHome, 'daemon.json');
  const tokenPath = path.join(agentsecHome, 'daemon.token');

  let port = DEFAULT_LOCAL_PORT;
  let url = `http://127.0.0.1:${DEFAULT_LOCAL_PORT}`;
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
      if (typeof parsed.port === 'number' && parsed.port > 0) {
        port = parsed.port;
      }
      url = parsed.url || `http://${parsed.host || '127.0.0.1'}:${port}`;
      pid = parsed.pid;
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
