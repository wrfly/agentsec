import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAugmentedPath,
  buildBootstrapEnv,
  isAgentSecRunProcess,
  LocalBootstrapManager,
  redactSensitiveLogText,
  resolveAgentSecBinary,
  type DetachedLaunchHandle,
  type HttpJsonResponse,
} from '../electron/localBootstrap';
import { detectLocalDaemon, readLocalAgentSecConfig } from '../electron/serverStore';
import type { LocalBootstrapState } from '../electron/types';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('localBootstrap CLI/PATH/env & config helpers', () => {
  it('reads custom daemon host/port and tmux_session from config.json when daemon.json is absent', () => {
    const home = makeTempDir('agentsec-cfg-');
    const agentsecHome = path.join(home, '.agentsec');
    fs.mkdirSync(agentsecHome, { recursive: true });
    fs.writeFileSync(
      path.join(agentsecHome, 'config.json'),
      JSON.stringify({
        daemon_host: '127.0.0.1',
        daemon_port: 19444,
        tmux_session: 'agentsec-custom',
        secretary_agent: 'agy',
      }),
    );

    const cfg = readLocalAgentSecConfig(home, {});
    expect(cfg.daemonPort).toBe(19444);
    expect(cfg.tmuxSession).toBe('agentsec-custom');
    expect(cfg.secretaryAgent).toBe('agy');

    const local = detectLocalDaemon(home, {});
    expect(local.found).toBe(false);
    expect(local.port).toBe(19444);
    expect(local.url).toBe('http://127.0.0.1:19444');
    expect(local.token).toBe('');
  });

  it('builds a clean tmux/home env matching terminal `agentsec` and augments GUI PATH', () => {
    const home = makeTempDir('agentsec-env-');
    const nvmBin = path.join(home, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
    fs.mkdirSync(nvmBin, { recursive: true });

    const env = buildBootstrapEnv(
      {
        PATH: '/usr/bin:/bin',
        TMUX: '/tmp/tmux-1001/some-other-socket,999,0',
        TMUX_PANE: '%87',
        TMUX_TMPDIR: '/custom/tmux/tmp',
        AGENTSEC_WORKER: 'some-worker',
        AGENTSEC_SECRETARY: '1',
        AGENTSEC_BRIDGE_SOCK: '/tmp/bridge.sock',
        CLAUDE_CODE_DISABLE_AGENT_VIEW: '1',
      },
      home,
      '/opt/agentsec/bin/agentsec',
      'linux',
    );

    expect(env.TMUX).toBeUndefined();
    expect(env.TMUX_PANE).toBeUndefined();
    expect(env.AGENTSEC_WORKER).toBeUndefined();
    expect(env.AGENTSEC_SECRETARY).toBeUndefined();
    expect(env.AGENTSEC_BRIDGE_SOCK).toBeUndefined();
    expect(env.CLAUDE_CODE_DISABLE_AGENT_VIEW).toBeUndefined();
    // Preserve TMUX_TMPDIR when explicitly set so desktop & terminal share the same socket dir
    expect(env.TMUX_TMPDIR).toBe('/custom/tmux/tmp');
    expect(env.AGENTSEC_HOME).toBe(path.join(home, '.agentsec'));

    const pathParts = (env.PATH || '').split(':');
    expect(pathParts[0]).toBe('/opt/agentsec/bin');
    expect(pathParts).toContain(path.join(home, '.local', 'bin'));
    expect(pathParts).toContain(path.join(home, '.gemini', 'antigravity-cli', 'bin'));
    expect(pathParts).toContain(nvmBin);
    expect(pathParts).toContain('/usr/local/bin');

    // When TMUX_TMPDIR is unset, never invent one (default tmux socket matches terminal)
    const defaultEnv = buildBootstrapEnv({ PATH: '/usr/bin' }, home, null, 'linux');
    expect(defaultEnv.TMUX_TMPDIR).toBeUndefined();
    expect(buildAugmentedPath({ PATH: '/usr/bin:/usr/bin' }, home, [], 'linux').split(':').filter((p) => p === '/usr/bin')).toHaveLength(1);
  });

  it('resolves agentsec CLI in strict priority: AGENTSEC_BIN -> repo bin -> ~/.local/bin -> PATH', () => {
    const home = makeTempDir('agentsec-bin-');
    const customBin = path.join(home, 'custom', 'agentsec');
    const repoBin = path.join(home, 'repo', 'bin', 'agentsec');
    const localBin = path.join(home, '.local', 'bin', 'agentsec');
    const pathBin = path.join(home, 'extra', 'agentsec');

    const existing = new Set<string>([customBin, repoBin, localBin, pathBin]);
    const check = (p: string) => existing.has(p);

    // 1. AGENTSEC_BIN wins
    expect(
      resolveAgentSecBinary({
        env: { AGENTSEC_BIN: customBin, PATH: path.dirname(pathBin) },
        homeDir: home,
        moduleDir: path.join(home, 'repo', 'desktop', 'out', 'electron'),
        cwd: home,
        checkExecutable: check,
      }),
    ).toBe(customBin);

    // 2. Repo-relative bin/agentsec wins over ~/.local/bin
    existing.delete(customBin);
    expect(
      resolveAgentSecBinary({
        env: { PATH: path.dirname(pathBin) },
        homeDir: home,
        moduleDir: path.join(home, 'repo', 'desktop', 'out', 'electron'),
        cwd: home,
        checkExecutable: check,
      }),
    ).toBe(repoBin);

    // 3. ~/.local/bin/agentsec wins over generic PATH
    existing.delete(repoBin);
    expect(
      resolveAgentSecBinary({
        env: { PATH: path.dirname(pathBin) },
        homeDir: home,
        moduleDir: path.join(home, 'repo', 'desktop', 'out', 'electron'),
        cwd: home,
        checkExecutable: check,
      }),
    ).toBe(localBin);

    // 4. Falls back to PATH
    existing.delete(localBin);
    expect(
      resolveAgentSecBinary({
        env: { PATH: path.dirname(pathBin) },
        homeDir: home,
        moduleDir: path.join(home, 'repo', 'desktop', 'out', 'electron'),
        cwd: home,
        checkExecutable: check,
      }),
    ).toBe(pathBin);
  });
});

describe('LocalBootstrapManager idempotency, cold start, token refresh & fault tolerance', () => {
  function makeHandle(opts: { exitCode?: number | null; spawnError?: Error | null; logTail?: string } = {}): DetachedLaunchHandle {
    return {
      pid: 4242,
      getExitCode: () => opts.exitCode ?? 0,
      getSpawnError: () => opts.spawnError ?? null,
      readLogTail: () => opts.logTail ?? '',
    };
  }

  it('skips both daemon and secretary launches when both are already running', async () => {
    const home = makeTempDir('agentsec-both-up-');
    const agentsecHome = path.join(home, '.agentsec');
    fs.mkdirSync(agentsecHome, { recursive: true });
    fs.writeFileSync(path.join(agentsecHome, 'daemon.json'), JSON.stringify({ port: 17830, url: 'http://127.0.0.1:17830', pid: 100 }));
    fs.writeFileSync(path.join(agentsecHome, 'daemon.token'), 'existing-token-123\n');

    const spawnDetached = vi.fn();
    const phases: string[] = [];
    const manager = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      resolveBinary: () => '/usr/local/bin/agentsec',
      spawnDetached,
      probeTmuxSecretary: () => false,
      sleep: async () => {},
      httpGetJson: async (url): Promise<HttpJsonResponse> => {
        if (url.endsWith('/api/health')) {
          return { ok: true, status: 200, body: { ok: true, pid: 100 } };
        }
        if (url.endsWith('/api/state')) {
          return {
            ok: true,
            status: 200,
            body: {
              secretary: { runtime: 'external' },
              sessions: [{ name: 'secretary', role: 'secretary', has_pty: true }],
            },
          };
        }
        return { ok: false, status: 404, body: null };
      },
      onStateChange: (s: LocalBootstrapState) => phases.push(s.phase),
    });

    const result = await manager.ensureReady();
    expect(result.phase).toBe('ready');
    expect(result.daemonRunning).toBe(true);
    expect(result.secretaryRunning).toBe(true);
    expect(result.startedDaemon).toBe(false);
    expect(result.startedSecretary).toBe(false);
    expect(result.token).toBe('existing-token-123');
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(phases).toEqual(['checking', 'ready']);
  });

  it('starts only daemon when daemon is down, refreshes newly generated token, and spares running secretary', async () => {
    const home = makeTempDir('agentsec-only-daemon-');
    const agentsecHome = path.join(home, '.agentsec');
    fs.mkdirSync(agentsecHome, { recursive: true });

    let daemonUp = false;
    const spawnDetached = vi.fn((_cmd: string, args: string[]) => {
      if (args[0] === 'daemon' && args[1] === 'start') {
        daemonUp = true;
        // Simulate cold generation of daemon.json & daemon.token
        fs.writeFileSync(
          path.join(agentsecHome, 'daemon.json'),
          JSON.stringify({ port: 17830, url: 'http://127.0.0.1:17830', pid: 2222 }),
        );
        fs.writeFileSync(path.join(agentsecHome, 'daemon.token'), 'fresh-cold-token-xyz\n');
      }
      return makeHandle({ exitCode: 0 });
    });

    const phases: string[] = [];
    const manager = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      resolveBinary: () => '/opt/bin/agentsec',
      spawnDetached,
      probeTmuxSecretary: () => false,
      sleep: async () => {},
      httpGetJson: async (url, headers): Promise<HttpJsonResponse> => {
        if (url.endsWith('/api/health')) {
          return daemonUp
            ? { ok: true, status: 200, body: { ok: true } }
            : { ok: false, status: 0, body: null };
        }
        if (url.endsWith('/api/state')) {
          expect(headers?.Authorization).toBe('Bearer fresh-cold-token-xyz');
          return {
            ok: true,
            status: 200,
            body: {
              secretary: { runtime: 'external' },
              sessions: [{ name: 'secretary', role: 'secretary', has_pty: true }],
            },
          };
        }
        return { ok: false, status: 404, body: null };
      },
      onStateChange: (s) => phases.push(s.phase),
    });

    const result = await manager.ensureReady();
    expect(result.phase).toBe('ready');
    expect(result.startedDaemon).toBe(true);
    expect(result.startedSecretary).toBe(false);
    expect(result.token).toBe('fresh-cold-token-xyz');
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(spawnDetached.mock.calls[0][1]).toEqual(['daemon', 'start']);
    expect(phases).toEqual(['checking', 'starting_daemon', 'ready']);
  });

  it('starts only secretary when daemon is already healthy and secretary is not running', async () => {
    const home = makeTempDir('agentsec-only-sec-');
    const agentsecHome = path.join(home, '.agentsec');
    fs.mkdirSync(agentsecHome, { recursive: true });
    fs.writeFileSync(path.join(agentsecHome, 'daemon.json'), JSON.stringify({ port: 17830, url: 'http://127.0.0.1:17830', pid: 100 }));
    fs.writeFileSync(path.join(agentsecHome, 'daemon.token'), 'tok-existing\n');

    let secUp = false;
    const spawnDetached = vi.fn((_cmd: string, args: string[]) => {
      if (args[0] === 'start' && args[1] === '-d') {
        secUp = true;
      }
      return makeHandle({ exitCode: 0 });
    });

    const phases: string[] = [];
    const manager = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      resolveBinary: () => '/opt/bin/agentsec',
      spawnDetached,
      probeTmuxSecretary: () => false,
      sleep: async () => {},
      httpGetJson: async (url): Promise<HttpJsonResponse> => {
        if (url.endsWith('/api/health')) {
          return { ok: true, status: 200, body: { ok: true } };
        }
        if (url.endsWith('/api/state')) {
          return {
            ok: true,
            status: 200,
            body: {
              secretary: { runtime: 'external' },
              sessions: [{ name: 'secretary', role: 'secretary', has_pty: secUp }],
            },
          };
        }
        return { ok: false, status: 404, body: null };
      },
      onStateChange: (s) => phases.push(s.phase),
    });

    const result = await manager.ensureReady();
    expect(result.phase).toBe('ready');
    expect(result.startedDaemon).toBe(false);
    expect(result.startedSecretary).toBe(true);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    expect(spawnDetached.mock.calls[0][1]).toEqual(['start', '-d']);
    expect(phases).toEqual(['checking', 'starting_secretary', 'ready']);
  });

  it('cold-starts both daemon and secretary sequentially and deduplicates concurrent ensureReady calls', async () => {
    const home = makeTempDir('agentsec-cold-');
    const agentsecHome = path.join(home, '.agentsec');
    fs.mkdirSync(agentsecHome, { recursive: true });

    let daemonPolls = 0;
    let secPolls = 0;
    let daemonLaunched = false;
    let secLaunched = false;

    const spawnDetached = vi.fn((_cmd: string, args: string[]) => {
      if (args[0] === 'daemon') daemonLaunched = true;
      if (args[0] === 'start') secLaunched = true;
      return makeHandle({ exitCode: 0 });
    });

    const phases: string[] = [];
    const manager = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      resolveBinary: () => '/opt/bin/agentsec',
      spawnDetached,
      probeTmuxSecretary: () => false,
      sleep: async () => {},
      httpGetJson: async (url): Promise<HttpJsonResponse> => {
        if (url.endsWith('/api/health')) {
          if (!daemonLaunched) return { ok: false, status: 0, body: null };
          daemonPolls += 1;
          if (daemonPolls >= 2) {
            fs.writeFileSync(
              path.join(agentsecHome, 'daemon.json'),
              JSON.stringify({ port: 17830, url: 'http://127.0.0.1:17830', pid: 555 }),
            );
            fs.writeFileSync(path.join(agentsecHome, 'daemon.token'), 'cold-token-999\n');
            return { ok: true, status: 200, body: { ok: true } };
          }
          return { ok: false, status: 0, body: null };
        }
        if (url.endsWith('/api/state')) {
          if (secLaunched) secPolls += 1;
          return {
            ok: true,
            status: 200,
            body: {
              secretary: { runtime: 'external' },
              sessions: [{ name: 'secretary', role: 'secretary', has_pty: secPolls >= 2 }],
            },
          };
        }
        return { ok: false, status: 404, body: null };
      },
      onStateChange: (s) => phases.push(s.phase),
    });

    // Fire two concurrent ensureReady() calls (e.g. app.whenReady + renderer mount)
    const [r1, r2] = await Promise.all([manager.ensureReady(), manager.ensureReady()]);
    expect(r1.phase).toBe('ready');
    expect(r2.phase).toBe('ready');
    expect(r1.token).toBe('cold-token-999');
    expect(r1.startedDaemon).toBe(true);
    expect(r1.startedSecretary).toBe(true);
    expect(spawnDetached).toHaveBeenCalledTimes(2);
    expect(phases).toEqual(['checking', 'starting_daemon', 'starting_secretary', 'ready']);
  });

  it('reports crisp error with log detail on daemon startup timeout and allows subsequent retry', async () => {
    const home = makeTempDir('agentsec-timeout-');
    const agentsecHome = path.join(home, '.agentsec');
    fs.mkdirSync(agentsecHome, { recursive: true });

    let clock = 1000;
    let allowDaemonStart = false;
    let daemonUp = false;
    const spawnDetached = vi.fn(() => {
      if (allowDaemonStart) {
        daemonUp = true;
        fs.writeFileSync(path.join(agentsecHome, 'daemon.token'), 'recovered-token\n');
      }
      return makeHandle({
        exitCode: allowDaemonStart ? 0 : null,
        logTail: 'python3: No module named something',
      });
    });

    const manager = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      daemonTimeoutMs: 500,
      pollIntervalMs: 200,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      resolveBinary: () => '/opt/bin/agentsec',
      spawnDetached,
      probeTmuxSecretary: () => daemonUp,
      httpGetJson: async (url): Promise<HttpJsonResponse> => {
        if (url.endsWith('/api/health')) {
          return daemonUp
            ? { ok: true, status: 200, body: { ok: true } }
            : { ok: false, status: 0, body: null };
        }
        return {
          ok: true,
          status: 200,
          body: {
            secretary: { runtime: 'external' },
            sessions: [{ name: 'secretary', has_pty: daemonUp }],
          },
        };
      },
    });

    const failRes = await manager.ensureReady();
    expect(failRes.phase).toBe('error');
    expect(failRes.error).toContain('Timed out waiting for local daemon');
    expect(failRes.detail).toContain('python3: No module named something');

    // Retry after fixing environment launches daemon cleanly and reads fresh token
    allowDaemonStart = true;
    const retryRes = await manager.ensureReady();
    expect(retryRes.phase).toBe('ready');
    expect(retryRes.token).toBe('recovered-token');
  });

  it('fails fast when agentsec binary is missing or exits non-zero', async () => {
    const home = makeTempDir('agentsec-missing-');
    const managerMissing = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      resolveBinary: () => null,
      httpGetJson: async () => ({ ok: false, status: 0, body: null }),
    });
    const res1 = await managerMissing.ensureReady();
    expect(res1.phase).toBe('error');
    expect(res1.error).toContain('agentsec');

    const managerCrash = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      resolveBinary: () => '/opt/bin/agentsec',
      spawnDetached: () => makeHandle({ exitCode: 1, logTail: 'tmux: command not found' }),
      probeTmuxSecretary: () => false,
      sleep: async () => {},
      httpGetJson: async (url) =>
        url.endsWith('/api/health')
          ? { ok: true, status: 200, body: { ok: true } }
          : { ok: true, status: 200, body: { secretary: { runtime: 'external' }, sessions: [{ name: 'secretary', has_pty: false }] } },
    });
    fs.mkdirSync(path.join(home, '.agentsec'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agentsec', 'daemon.token'), 'tok-1\n');

    const res2 = await managerCrash.ensureReady();
    expect(res2.phase).toBe('error');
    expect(res2.error).toContain('exit code 1');
    expect(res2.detail).toContain('tmux: command not found');
  });

  it('rejects non-agentsec PIDs in run.pid (reboot PID reuse) and redacts tokens from log tails', () => {
    // Current vitest worker PID is alive, yet is not an `agentsec run` process
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect(isAgentSecRunProcess(process.pid, process.platform)).toBe(false);
    }
    expect(
      redactSensitiveLogText(
        'cockpit: http://127.0.0.1:17830/?token=secret-abc_123\nAuthorization: Bearer top.secret.jwt',
      ),
    ).toBe('cockpit: http://127.0.0.1:17830/?token=[REDACTED]\nAuthorization: Bearer [REDACTED]');
  });

  it('preserves config.json fallback daemon URL when daemon.json points to a stale port', async () => {
    const home = makeTempDir('agentsec-stale-port-');
    const agentsecHome = path.join(home, '.agentsec');
    fs.mkdirSync(agentsecHome, { recursive: true });
    fs.writeFileSync(
      path.join(agentsecHome, 'config.json'),
      JSON.stringify({ daemon_host: '127.0.0.1', daemon_port: 18999 }),
    );
    // Stale daemon.json on dead port 17830
    fs.writeFileSync(
      path.join(agentsecHome, 'daemon.json'),
      JSON.stringify({ port: 17830, url: 'http://127.0.0.1:17830', pid: 999999 }),
    );
    fs.writeFileSync(path.join(agentsecHome, 'daemon.token'), 'tok-fallback-8999\n');

    const seenStateUrls: string[] = [];
    const spawnDetached = vi.fn();
    const manager = new LocalBootstrapManager({
      homeDir: home,
      env: {},
      resolveBinary: () => '/opt/bin/agentsec',
      spawnDetached,
      probeTmuxSecretary: () => false,
      sleep: async () => {},
      httpGetJson: async (url): Promise<HttpJsonResponse> => {
        if (url === 'http://127.0.0.1:18999/api/health') {
          return { ok: true, status: 200, body: { ok: true } };
        }
        if (url.endsWith('/api/state')) {
          seenStateUrls.push(url);
          if (url === 'http://127.0.0.1:18999/api/state') {
            return {
              ok: true,
              status: 200,
              body: {
                secretary: { runtime: 'external' },
                sessions: [{ name: 'secretary', has_pty: true }],
              },
            };
          }
        }
        return { ok: false, status: 0, body: null };
      },
    });

    const result = await manager.ensureReady();
    expect(result.phase).toBe('ready');
    expect(result.daemonUrl).toBe('http://127.0.0.1:18999');
    expect(result.daemonPort).toBe(18999);
    expect(result.token).toBe('tok-fallback-8999');
    expect(seenStateUrls).toEqual(['http://127.0.0.1:18999/api/state']);
    expect(spawnDetached).not.toHaveBeenCalled();
  });
});
