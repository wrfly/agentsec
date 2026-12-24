import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  detectLocalDaemon,
  readLocalAgentSecConfig,
  resolveAgentSecHome,
  type LocalAgentSecConfig,
} from './serverStore';
import type { BootstrapPhase, LocalBootstrapState, LocalDaemonInfo } from './types';

export const BOOTSTRAP_CLEAN_ENV_KEYS = [
  'TMUX',
  'TMUX_PANE',
  'AGENTSEC_WORKER',
  'AGENTSEC_SECRETARY',
  'AGENTSEC_BRIDGE_SOCK',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'CLAUDE_CODE_DISABLE_AGENT_VIEW',
] as const;

export interface HttpJsonResponse {
  ok: boolean;
  status: number;
  body: unknown;
}

export interface DetachedLaunchHandle {
  pid?: number;
  getExitCode(): number | null;
  getSpawnError(): Error | null;
  readLogTail(): string;
}

export interface LocalBootstrapDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  moduleDir?: string;
  cwd?: string;
  daemonTimeoutMs?: number;
  secretaryTimeoutMs?: number;
  pollIntervalMs?: number;
  detectLocalDaemon?: (homeDir: string, env: NodeJS.ProcessEnv) => LocalDaemonInfo;
  readLocalConfig?: (homeDir: string, env: NodeJS.ProcessEnv) => LocalAgentSecConfig;
  resolveBinary?: (env: NodeJS.ProcessEnv, homeDir: string, extraSearchDirs?: string[]) => string | null;
  httpGetJson?: (url: string, headers?: Record<string, string>, timeoutMs?: number) => Promise<HttpJsonResponse>;
  spawnDetached?: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    logFilePath: string,
  ) => DetachedLaunchHandle;
  probeTmuxSecretary?: (tmuxSession: string, env: NodeJS.ProcessEnv) => boolean;
  isProcessAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onStateChange?: (state: LocalBootstrapState) => void;
}

function compareSemverDesc(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function discoverNvmBinDirs(homeDir: string): string[] {
  const nvmDir = path.join(homeDir, '.nvm', 'versions', 'node');
  try {
    if (!fs.existsSync(nvmDir)) return [];
    const entries = fs
      .readdirSync(nvmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort(compareSemverDesc);
    return entries.map((ver) => path.join(nvmDir, ver, 'bin'));
  } catch {
    return [];
  }
}

/**
 * Augment PATH for GUI-launched desktop apps (.desktop / macOS .app) that inherit a minimal
 * environment missing ~/.local/bin, agy, nvm/node, homebrew, tmux, etc.
 */
export function buildAugmentedPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  extraDirs: string[] = [],
  platform: NodeJS.Platform = process.platform,
): string {
  const delimiter = platform === 'win32' ? ';' : ':';
  const existing = (env.PATH || '').split(delimiter).filter(Boolean);
  const userBins = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'bin'),
    path.join(homeDir, 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.fnm', 'current', 'bin'),
    path.join(homeDir, '.asdf', 'shims'),
    path.join(homeDir, '.mise', 'shims'),
    ...discoverNvmBinDirs(homeDir),
  ];
  const systemBins =
    platform === 'win32'
      ? []
      : [
          '/opt/homebrew/bin',
          '/opt/homebrew/sbin',
          '/usr/local/bin',
          '/usr/local/sbin',
          '/usr/bin',
          '/bin',
          '/usr/sbin',
          '/sbin',
        ];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of [...extraDirs, ...existing, ...userBins, ...systemBins]) {
    const clean = dir.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.join(delimiter);
}

/**
 * Build a clean, deterministic environment for spawning `agentsec daemon start` and
 * `agentsec start -d` so they share the exact same `AGENTSEC_HOME` and default tmux socket
 * (`TMUX_TMPDIR` preserved as-is, `TMUX` / `TMUX_PANE` stripped) as a normal terminal `agentsec`.
 */
export function buildBootstrapEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  agentsecBin?: string | null,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of BOOTSTRAP_CLEAN_ENV_KEYS) {
    delete env[key];
  }
  env.HOME = env.HOME || homeDir;
  env.AGENTSEC_HOME = resolveAgentSecHome(homeDir, baseEnv);
  const extraDirs = agentsecBin ? [path.dirname(agentsecBin)] : [];
  env.PATH = buildAugmentedPath(baseEnv, homeDir, extraDirs, platform);
  return env;
}

export function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveAgentSecBinary(opts: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  moduleDir?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  extraSearchDirs?: string[];
  checkExecutable?: (p: string) => boolean;
} = {}): string | null {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const moduleDir = opts.moduleDir ?? __dirname;
  const cwd = opts.cwd ?? process.cwd();
  const platform = opts.platform ?? process.platform;
  const checkExec = opts.checkExecutable ?? ((p: string) => isExecutableFile(p, platform));
  const delimiter = platform === 'win32' ? ';' : ':';

  const candidates: string[] = [];
  if (env.AGENTSEC_BIN?.trim()) {
    candidates.push(path.resolve(env.AGENTSEC_BIN.trim()));
  }
  // Repo relative paths:
  // - Compiled bundle lives at desktop/out/electron/main.cjs -> ../../../bin/agentsec
  // - Source module lives at desktop/electron/localBootstrap.ts -> ../../bin/agentsec
  candidates.push(
    path.resolve(moduleDir, '../../../bin/agentsec'),
    path.resolve(moduleDir, '../../bin/agentsec'),
    path.resolve(cwd, '../bin/agentsec'),
    path.resolve(cwd, 'bin/agentsec'),
    path.join(homeDir, '.local', 'bin', 'agentsec'),
  );

  const augmentedPath = buildAugmentedPath(env, homeDir, opts.extraSearchDirs ?? [], platform);
  for (const dir of augmentedPath.split(delimiter)) {
    if (dir) {
      candidates.push(path.join(dir, 'agentsec'));
    }
  }

  const seen = new Set<string>();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (checkExec(cand)) {
      return cand;
    }
  }
  return null;
}

export function defaultHttpGetJson(
  urlString: string,
  headers: Record<string, string> = {},
  timeoutMs = 1500,
): Promise<HttpJsonResponse> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(urlString);
    } catch {
      resolve({ ok: false, status: 0, body: null });
      return;
    }

    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          Origin: `http://${parsed.hostname}:${parsed.port || 80}`,
          Accept: 'application/json',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          let body: unknown = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            body = text;
          }
          resolve({ ok: status >= 200 && status < 300, status, body });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, body: null });
    });
    req.on('error', () => {
      resolve({ ok: false, status: 0, body: null });
    });
    req.end();
  });
}

let cachedSystemdRunAvailable: boolean | null = null;

export function isSystemdUserScopeAvailable(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'linux') return false;
  if (cachedSystemdRunAvailable !== null) return cachedSystemdRunAvailable;
  try {
    const res = spawnSync(
      'systemd-run',
      ['--user', '--scope', '--quiet', '--', 'true'],
      {
        env,
        stdio: 'ignore',
        timeout: 2000,
      },
    );
    cachedSystemdRunAvailable = res.status === 0;
  } catch {
    cachedSystemdRunAvailable = false;
  }
  return cachedSystemdRunAvailable;
}

export function redactSensitiveLogText(content: string): string {
  return content
    .replace(/([?&]token=)[^\s&'"<>]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
}

function readTailSafe(filePath: string, maxChars = 1200): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    const content = redactSensitiveLogText(fs.readFileSync(filePath, 'utf8').trim());
    if (content.length <= maxChars) return content;
    return content.slice(content.length - maxChars).trim();
  } catch {
    return '';
  }
}

export function defaultSpawnDetached(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  logFilePath: string,
  platform: NodeJS.Platform = process.platform,
): DetachedLaunchHandle {
  const dir = path.dirname(logFilePath);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // ignore mkdir race
  }

  let logFd: number | null = null;
  try {
    logFd = fs.openSync(logFilePath, 'w', 0o600);
    if (platform !== 'win32') {
      try {
        fs.fchmodSync(logFd, 0o600);
      } catch {
        // ignore unsupported fs fchmod
      }
    }
  } catch {
    logFd = null;
  }

  const useSystemd = isSystemdUserScopeAvailable(env, platform);
  const spawnCmd = useSystemd ? 'systemd-run' : command;
  const spawnArgs = useSystemd
    ? ['--user', '--scope', '--collect', '--quiet', '--', command, ...args]
    : args;

  let exitCode: number | null = null;
  let spawnError: Error | null = null;
  let child: ChildProcess | null = null;

  try {
    child = spawn(spawnCmd, spawnArgs, {
      env,
      detached: true,
      stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
      windowsHide: true,
    });
    child.once('error', (err) => {
      spawnError = err;
    });
    child.once('exit', (code, signal) => {
      exitCode = code !== null ? code : signal ? -1 : 0;
    });
    // Completely decouple child from Electron process exit lifecycle.
    child.unref();
  } catch (err) {
    spawnError = err instanceof Error ? err : new Error(String(err));
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
    }
  }

  return {
    pid: child?.pid,
    getExitCode: () => exitCode,
    getSpawnError: () => spawnError,
    readLogTail: () => readTailSafe(logFilePath),
  };
}

export function defaultProbeTmuxSecretary(
  tmuxSession: string,
  env: NodeJS.ProcessEnv,
): boolean {
  try {
    const res = spawnSync(
      'tmux',
      [
        'list-panes',
        '-t',
        `=${tmuxSession}:secretary`,
        '-F',
        '#{pane_id}|#{@agentsec-role}|#{pane_dead}|#{pane_start_command}',
      ],
      {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      },
    );
    if (res.status !== 0 || !res.stdout) return false;
    const lines = res.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.some((line) => {
      const parts = line.split('|');
      const role = (parts[1] || '').trim();
      const dead = (parts[2] || '').trim();
      const startCmd = parts.slice(3).join('|').trim();
      return dead === '0' && (role === 'secretary' || /\bagentsec\b/.test(startCmd));
    });
  } catch {
    return false;
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function argvMatchesAgentSecRun(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === 'agentsec' || token.endsWith('/agentsec')) {
      return i + 1 < argv.length && argv[i + 1] === 'run';
    }
  }
  return false;
}

/**
 * Verify that `pid` is alive AND actually belongs to `agentsec run` (not a zombie or a
 * reused PID after machine reboot/crash), mirroring `is_agentsec_run` in `bin/agentsec`.
 */
export function isAgentSecRunProcess(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!defaultIsProcessAlive(pid)) return false;

  if (platform === 'linux') {
    try {
      const statRaw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statRaw.lastIndexOf(')');
      if (closeParen >= 0) {
        const state = statRaw.slice(closeParen + 1).trim().split(/\s+/)[0];
        if (state === 'Z') return false;
      }
    } catch {
      if (fs.existsSync('/proc/self')) return false;
    }
    try {
      const cmdRaw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const argv = cmdRaw.split('\0').filter(Boolean);
      return argvMatchesAgentSecRun(argv);
    } catch {
      return !fs.existsSync('/proc/self');
    }
  }

  if (platform === 'darwin') {
    try {
      const res = spawnSync('ps', ['-p', String(pid), '-o', 'args='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      });
      if (res.status === 0 && res.stdout) {
        const argv = res.stdout.trim().split(/\s+/).filter(Boolean);
        return argvMatchesAgentSecRun(argv);
      }
      return false;
    } catch {
      return true;
    }
  }

  return true;
}

function readLiveRunPid(
  agentsecHome: string,
  isAlive: (pid: number) => boolean,
): boolean {
  try {
    const runPidPath = path.join(agentsecHome, 'run.pid');
    if (!fs.existsSync(runPidPath)) return false;
    const pid = Number.parseInt(fs.readFileSync(runPidPath, 'utf8').trim(), 10);
    return isAlive(pid);
  } catch {
    return false;
  }
}

export class LocalBootstrapManager {
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly moduleDir: string;
  private readonly cwd: string;
  private readonly daemonTimeoutMs: number;
  private readonly secretaryTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly detectLocal: (homeDir: string, env: NodeJS.ProcessEnv) => LocalDaemonInfo;
  private readonly readConfig: (homeDir: string, env: NodeJS.ProcessEnv) => LocalAgentSecConfig;
  private readonly resolveBin: (
    env: NodeJS.ProcessEnv,
    homeDir: string,
    extraSearchDirs?: string[],
  ) => string | null;
  private readonly httpGet: (
    url: string,
    headers?: Record<string, string>,
    timeoutMs?: number,
  ) => Promise<HttpJsonResponse>;
  private readonly spawnDetached: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    logFilePath: string,
  ) => DetachedLaunchHandle;
  private readonly probeTmux: (tmuxSession: string, env: NodeJS.ProcessEnv) => boolean;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly onStateChange?: (state: LocalBootstrapState) => void;

  private state: LocalBootstrapState;
  private inFlight: Promise<LocalBootstrapState> | null = null;

  constructor(deps: LocalBootstrapDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.homeDir = deps.homeDir ?? os.homedir();
    this.env = deps.env ?? process.env;
    this.moduleDir = deps.moduleDir ?? __dirname;
    this.cwd = deps.cwd ?? process.cwd();
    this.daemonTimeoutMs = deps.daemonTimeoutMs ?? 15_000;
    this.secretaryTimeoutMs = deps.secretaryTimeoutMs ?? 20_000;
    this.pollIntervalMs = deps.pollIntervalMs ?? 250;
    this.detectLocal = deps.detectLocalDaemon ?? detectLocalDaemon;
    this.readConfig = deps.readLocalConfig ?? readLocalAgentSecConfig;
    this.resolveBin =
      deps.resolveBinary ??
      ((env, homeDir, extraSearchDirs) =>
        resolveAgentSecBinary({
          env,
          homeDir,
          moduleDir: this.moduleDir,
          cwd: this.cwd,
          platform: this.platform,
          extraSearchDirs,
        }));
    this.httpGet = deps.httpGetJson ?? defaultHttpGetJson;
    this.spawnDetached =
      deps.spawnDetached ??
      ((cmd, args, env, logFile) =>
        defaultSpawnDetached(cmd, args, env, logFile, this.platform));
    this.probeTmux = deps.probeTmuxSecretary ?? defaultProbeTmuxSecretary;
    this.isProcessAlive =
      deps.isProcessAlive ?? ((pid) => isAgentSecRunProcess(pid, this.platform));
    this.sleepFn =
      deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = deps.now ?? (() => Date.now());
    this.onStateChange = deps.onStateChange;

    const initial = this.detectLocal(this.homeDir, this.env);
    this.state = {
      phase: 'idle',
      daemonRunning: false,
      secretaryRunning: false,
      daemonUrl: initial.url,
      daemonPort: initial.port,
      token: initial.token,
      agentsecHome: resolveAgentSecHome(this.homeDir, this.env),
      updatedAt: this.nowFn(),
    };
  }

  getState(): LocalBootstrapState {
    return { ...this.state };
  }

  private emit(patch: Partial<LocalBootstrapState> & { phase: BootstrapPhase }): LocalBootstrapState {
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: this.nowFn(),
    };
    this.onStateChange?.({ ...this.state });
    return { ...this.state };
  }

  private async isDaemonHealthy(url: string): Promise<boolean> {
    const cleanUrl = url.replace(/\/+$/, '');
    const res = await this.httpGet(`${cleanUrl}/api/health`, {}, 1500);
    if (!res.ok) return false;
    if (res.body && typeof res.body === 'object' && 'ok' in res.body) {
      return Boolean((res.body as { ok?: unknown }).ok);
    }
    return true;
  }

  private async isSecretaryRunning(
    daemonUrl: string,
    token: string,
    cfg: LocalAgentSecConfig,
    cleanEnv: NodeJS.ProcessEnv,
  ): Promise<boolean> {
    if (cfg.hostMode === 'daemon' || cfg.secretaryAgent === 'direct') {
      return true;
    }

    const cleanUrl = daemonUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = token
      ? { Authorization: `Bearer ${token}` }
      : {};
    const stateRes = await this.httpGet(`${cleanUrl}/api/state`, headers, 2000);
    if (stateRes.ok && stateRes.body && typeof stateRes.body === 'object') {
      const data = stateRes.body as {
        secretary?: { runtime?: string };
        sessions?: Array<{ name?: string; has_pty?: boolean }>;
      };
      const runtime = (data.secretary?.runtime || '').trim().toLowerCase();
      if (runtime && runtime !== 'external') {
        return true;
      }
      if (
        Array.isArray(data.sessions) &&
        data.sessions.some((s) => s.name === 'secretary' && Boolean(s.has_pty))
      ) {
        return true;
      }
    }

    // Secondary check against local tmux & run.pid so we never disturb an already-running
    // secretary even if the daemon hasn't observed its pane yet.
    if (this.probeTmux(cfg.tmuxSession, cleanEnv)) {
      return true;
    }
    if (readLiveRunPid(cfg.agentsecHome, this.isProcessAlive)) {
      return true;
    }
    return false;
  }

  /**
   * Idempotently ensure both the local AgentSec daemon and the local secretary session are
   * running. Concurrent callers share the same in-flight promise.
   */
  ensureReady(): Promise<LocalBootstrapState> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.runEnsureReady().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runEnsureReady(): Promise<LocalBootstrapState> {
    const cfg = this.readConfig(this.homeDir, this.env);
    let local = this.detectLocal(this.homeDir, this.env);
    let startedDaemon = false;
    let startedSecretary = false;

    this.emit({
      phase: 'checking',
      daemonRunning: false,
      secretaryRunning: false,
      daemonUrl: local.url,
      daemonPort: local.port,
      token: local.token,
      agentsecHome: cfg.agentsecHome,
      startedDaemon: false,
      startedSecretary: false,
      error: undefined,
      detail: undefined,
    });

    let agentsecBin = this.resolveBin(this.env, this.homeDir);
    const cleanEnv = buildBootstrapEnv(this.env, this.homeDir, agentsecBin, this.platform);

    // 1. Check / start local daemon
    let fallbackEndpoint: { url: string; port: number } | null = null;
    const refreshLocal = (): LocalDaemonInfo => {
      const fresh = this.detectLocal(this.homeDir, this.env);
      if (fallbackEndpoint && fresh.url !== fallbackEndpoint.url) {
        return {
          ...fresh,
          url: fallbackEndpoint.url,
          port: fallbackEndpoint.port,
        };
      }
      return fresh;
    };

    let daemonHealthy = await this.isDaemonHealthy(local.url);
    if (!daemonHealthy) {
      // Also check configured port if daemon.json pointed at a stale port
      const cfgUrl = `http://${cfg.daemonHost}:${cfg.daemonPort}`;
      if (cfgUrl !== local.url) {
        daemonHealthy = await this.isDaemonHealthy(cfgUrl);
        if (daemonHealthy) {
          fallbackEndpoint = { url: cfgUrl, port: cfg.daemonPort };
          local = { ...local, url: cfgUrl, port: cfg.daemonPort };
        }
      }
    }

    if (!daemonHealthy) {
      if (!agentsecBin) {
        return this.emit({
          phase: 'error',
          daemonRunning: false,
          secretaryRunning: false,
          error: 'Could not locate the `agentsec` CLI binary.',
          detail:
            'Checked AGENTSEC_BIN, repository bin/agentsec, ~/.local/bin/agentsec, and PATH. Run ./install.sh or set AGENTSEC_BIN.',
        });
      }

      this.emit({
        phase: 'starting_daemon',
        daemonRunning: false,
        secretaryRunning: false,
        agentsecBin,
      });

      const daemonLogPath = path.join(cfg.agentsecHome, 'desktop-bootstrap-daemon.log');
      const handle = this.spawnDetached(agentsecBin, ['daemon', 'start'], cleanEnv, daemonLogPath);
      startedDaemon = true;

      const deadline = this.nowFn() + this.daemonTimeoutMs;
      while (this.nowFn() < deadline) {
        const spawnErr = handle.getSpawnError();
        if (spawnErr) {
          return this.emit({
            phase: 'error',
            daemonRunning: false,
            secretaryRunning: false,
            agentsecBin,
            startedDaemon,
            error: `Failed to launch local daemon: ${spawnErr.message}`,
            detail: handle.readLogTail() || undefined,
          });
        }

        local = this.detectLocal(this.homeDir, this.env);
        const healthy = await this.isDaemonHealthy(local.url);
        if (healthy && local.token) {
          daemonHealthy = true;
          break;
        }

        const exitCode = handle.getExitCode();
        if (exitCode !== null && exitCode !== 0) {
          // One last probe in case another launcher won a startup race
          local = this.detectLocal(this.homeDir, this.env);
          if ((await this.isDaemonHealthy(local.url)) && local.token) {
            daemonHealthy = true;
            break;
          }
          return this.emit({
            phase: 'error',
            daemonRunning: false,
            secretaryRunning: false,
            agentsecBin,
            startedDaemon,
            error: `Local daemon exited with code ${exitCode}.`,
            detail: handle.readLogTail() || undefined,
          });
        }

        await this.sleepFn(this.pollIntervalMs);
      }

      if (!daemonHealthy) {
        return this.emit({
          phase: 'error',
          daemonRunning: false,
          secretaryRunning: false,
          agentsecBin,
          startedDaemon,
          error: `Timed out waiting for local daemon at ${local.url}/api/health.`,
          detail: handle.readLogTail() || undefined,
        });
      }
    }

    // Re-read fresh daemon info & token once daemon is confirmed healthy
    local = refreshLocal();

    // 2. Check / start local secretary session (strictly idempotent)
    let secretaryRunning = await this.isSecretaryRunning(
      local.url,
      local.token,
      cfg,
      cleanEnv,
    );

    if (!secretaryRunning) {
      if (!agentsecBin) {
        agentsecBin = this.resolveBin(this.env, this.homeDir);
      }
      if (!agentsecBin) {
        return this.emit({
          phase: 'error',
          daemonRunning: true,
          secretaryRunning: false,
          daemonUrl: local.url,
          daemonPort: local.port,
          token: local.token,
          startedDaemon,
          error: 'Local daemon is running, but `agentsec` CLI could not be found to start the secretary.',
          detail:
            'Checked AGENTSEC_BIN, repository bin/agentsec, ~/.local/bin/agentsec, and PATH.',
        });
      }

      this.emit({
        phase: 'starting_secretary',
        daemonRunning: true,
        secretaryRunning: false,
        daemonUrl: local.url,
        daemonPort: local.port,
        token: local.token,
        agentsecBin,
        startedDaemon,
      });

      const secLogPath = path.join(cfg.agentsecHome, 'desktop-bootstrap-secretary.log');
      const secHandle = this.spawnDetached(agentsecBin, ['start', '-d'], cleanEnv, secLogPath);
      startedSecretary = true;

      const secDeadline = this.nowFn() + this.secretaryTimeoutMs;
      while (this.nowFn() < secDeadline) {
        const spawnErr = secHandle.getSpawnError();
        if (spawnErr) {
          return this.emit({
            phase: 'error',
            daemonRunning: true,
            secretaryRunning: false,
            daemonUrl: local.url,
            daemonPort: local.port,
            token: local.token,
            agentsecBin,
            startedDaemon,
            startedSecretary,
            error: `Failed to launch secretary session: ${spawnErr.message}`,
            detail: secHandle.readLogTail() || undefined,
          });
        }

        if (await this.isSecretaryRunning(local.url, local.token, cfg, cleanEnv)) {
          secretaryRunning = true;
          break;
        }

        const exitCode = secHandle.getExitCode();
        if (exitCode !== null && exitCode !== 0) {
          if (await this.isSecretaryRunning(local.url, local.token, cfg, cleanEnv)) {
            secretaryRunning = true;
            break;
          }
          return this.emit({
            phase: 'error',
            daemonRunning: true,
            secretaryRunning: false,
            daemonUrl: local.url,
            daemonPort: local.port,
            token: local.token,
            agentsecBin,
            startedDaemon,
            startedSecretary,
            error: `Failed to start secretary session (exit code ${exitCode}).`,
            detail: secHandle.readLogTail() || undefined,
          });
        }

        await this.sleepFn(this.pollIntervalMs);
      }

      if (!secretaryRunning) {
        return this.emit({
          phase: 'error',
          daemonRunning: true,
          secretaryRunning: false,
          daemonUrl: local.url,
          daemonPort: local.port,
          token: local.token,
          agentsecBin,
          startedDaemon,
          startedSecretary,
          error: 'Timed out waiting for local secretary session to become ready.',
          detail: secHandle.readLogTail() || undefined,
        });
      }
    }

    // Final refresh to ensure latest token & daemon URL are exposed to renderer
    local = refreshLocal();
    return this.emit({
      phase: 'ready',
      daemonRunning: true,
      secretaryRunning: true,
      daemonUrl: local.url,
      daemonPort: local.port,
      token: local.token,
      agentsecBin: agentsecBin ?? undefined,
      agentsecHome: cfg.agentsecHome,
      startedDaemon,
      startedSecretary,
      error: undefined,
      detail: undefined,
    });
  }
}
