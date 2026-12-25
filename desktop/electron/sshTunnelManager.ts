import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { Client, type ConnectConfig } from 'ssh2';
import {
  expandTilde,
  loadUserSshConfig,
  parseProxyJump,
  resolveHostFromConfig,
} from './sshConfigParser';
import type { ServerConnectionResult, ServerProfile, SshJumpHop } from './types';

const DEFAULT_DAEMON_PORT = 17830;
const DEFAULT_SSH_KEYS = [
  '~/.ssh/id_ed25519',
  '~/.ssh/id_ecdsa',
  '~/.ssh/id_rsa',
];

interface ActiveTunnel {
  serverId: string;
  clients: Client[];
  localServer: net.Server;
  sockets: Set<net.Socket>;
  localPort: number;
  remotePort: number;
  token: string;
}

export interface SshTunnelManagerOptions {
  onTunnelClosed?: (serverId: string, localPort: number) => void;
}

/**
 * Quote an arbitrary string safely for POSIX sh using single quotes.
 * Every embedded single quote is encoded as '\''.
 */
export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a POSIX-safe shell expression for remoteAgentSecHome.
 * - Rejects NUL/CR/LF control characters.
 * - Explicitly recognizes default `$HOME/.agentsec`, `$HOME/...`, `${HOME}/...`, and `~/...`
 *   prefixes, expanding only `$HOME` safely and single-quoting the suffix.
 * - Single-quotes any other literal path (e.g. absolute paths) so shell metacharacters
 *   (`;`, `$()`, backticks, pipes, redirects, backslashes, spaces) are never interpreted.
 */
export function buildRemoteHomeShellExpr(remoteHome?: string): string {
  const raw = remoteHome ?? '$HOME/.agentsec';
  if (/[\0\r\n]/.test(raw)) {
    throw new Error('Invalid remoteAgentSecHome: control characters (\\0, \\r, \\n) are not allowed');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return `"$HOME"/${posixSingleQuote('.agentsec')}`;
  }
  if (trimmed === '$HOME' || trimmed === '${HOME}' || trimmed === '~') {
    return '"$HOME"';
  }
  if (trimmed.startsWith('$HOME/')) {
    const rest = trimmed.slice('$HOME/'.length);
    return rest ? `"$HOME"/${posixSingleQuote(rest)}` : '"$HOME"';
  }
  if (trimmed.startsWith('${HOME}/')) {
    const rest = trimmed.slice('${HOME}/'.length);
    return rest ? `"$HOME"/${posixSingleQuote(rest)}` : '"$HOME"';
  }
  if (trimmed.startsWith('~/')) {
    const rest = trimmed.slice('~/'.length);
    return rest ? `"$HOME"/${posixSingleQuote(rest)}` : '"$HOME"';
  }
  return posixSingleQuote(trimmed);
}

export function buildRemoteDaemonProbeCommand(
  remoteHome: string,
  autoStartDaemon: boolean,
): string {
  const homeExpr = buildRemoteHomeShellExpr(remoteHome);
  return [
    `H=${homeExpr}`,
    `if [ ! -f "$H/daemon.json" ] && ${autoStartDaemon ? 'true' : 'false'}; then`,
    '  (command -v agentsec >/dev/null 2>&1 && agentsec daemon start >/dev/null 2>&1) || true',
    'fi',
    'PORT=""; TOKEN=""',
    'if [ -f "$H/daemon.json" ]; then PORT=$(python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(d.get(\'port\',\'\'))" "$H/daemon.json" 2>/dev/null || true); fi',
    'if [ -f "$H/daemon.token" ]; then TOKEN=$(tr -d "\\r\\n" < "$H/daemon.token" 2>/dev/null || true); fi',
    'printf "%s\\n%s\\n" "$PORT" "$TOKEN"',
  ].join('\n');
}

interface RemoteDaemonMeta {
  port: number;
  token: string;
}

function readSshConfigRaw(homeDir = os.homedir()): string {
  const p = path.join(homeDir, '.ssh', 'config');
  try {
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  } catch {
    return '';
  }
}

function loadPrivateKeyBuffer(identityFiles: string[] = []): Buffer | undefined {
  const candidates = [
    ...identityFiles.map((f) => expandTilde(f)),
    ...DEFAULT_SSH_KEYS.map((f) => expandTilde(f)),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        return fs.readFileSync(file);
      }
    } catch {
      // Skip unreadable key files
    }
  }
  return undefined;
}

function connectSingleClient(config: ConnectConfig): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;

    const onReady = () => {
      if (settled) return;
      settled = true;
      client.removeListener('error', onError);
      // Keep a persistent no-op error listener so post-handshake socket errors never crash main
      client.on('error', () => {});
      resolve(client);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      client.removeListener('ready', onReady);
      client.end();
      reject(err);
    };

    client.once('ready', onReady);
    client.once('error', onError);
    client.connect(config);
  });
}

function openForwardOut(
  client: Client,
  dstHost: string,
  dstPort: number,
): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, dstHost, dstPort, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(stream);
    });
  });
}

function execRemoteCommand(client: Client, command: string, timeoutMs = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error(`SSH command timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        if (!done) {
          done = true;
          reject(err);
        }
        return;
      }
      stream.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      stream.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      stream.on('close', (code: number | null) => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        if (code === 0 || stdout.trim()) {
          resolve(stdout);
        } else {
          reject(new Error(stderr.trim() || `Remote command exited with code ${code}`));
        }
      });
    });
  });
}

function buildSshConnectConfig(params: {
  host: string;
  port?: number;
  user?: string;
  identityFiles?: string[];
  sock?: Duplex;
}): ConnectConfig {
  const privateKey = loadPrivateKeyBuffer(params.identityFiles);
  const config: ConnectConfig = {
    host: params.host,
    port: params.port ?? 22,
    username: params.user || os.userInfo().username,
    readyTimeout: 15000,
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
  };
  if (params.sock) {
    config.sock = params.sock;
  }
  if (process.env.SSH_AUTH_SOCK) {
    config.agent = process.env.SSH_AUTH_SOCK;
  }
  if (privateKey) {
    config.privateKey = privateKey;
  }
  return config;
}

export class SshTunnelManager {
  private activeTunnel: ActiveTunnel | null = null;
  private connectingServerId: string | null = null;
  private connectSeq = 0;
  private readonly onTunnelClosed?: (serverId: string, localPort: number) => void;

  constructor(options: SshTunnelManagerOptions = {}) {
    this.onTunnelClosed = options.onTunnelClosed;
  }

  getActiveServerId(): string | null {
    return this.activeTunnel?.serverId ?? null;
  }

  listActiveServerIds(): string[] {
    return this.activeTunnel ? [this.activeTunnel.serverId] : [];
  }

  getLocalPort(serverId?: string): number | undefined {
    if (!this.activeTunnel) return undefined;
    if (serverId && this.activeTunnel.serverId !== serverId) return undefined;
    return this.activeTunnel.localPort;
  }

  async connect(profile: ServerProfile): Promise<ServerConnectionResult> {
    if (profile.kind !== 'ssh' || !profile.ssh) {
      throw new Error(`Profile ${profile.id} is not an SSH server profile`);
    }

    // Reuse existing active tunnel if it already targets this server and is listening
    const existing = this.activeTunnel;
    if (existing && existing.serverId === profile.id && existing.localServer.listening) {
      return {
        serverId: profile.id,
        connected: true,
        localUrl: `http://127.0.0.1:${existing.localPort}`,
        wsBaseUrl: `ws://127.0.0.1:${existing.localPort}`,
        token: existing.token,
        remotePort: existing.remotePort,
      };
    }

    // Single active secretary invariant: tear down any previous SSH tunnel before opening a new one
    const mySeq = ++this.connectSeq;
    this.connectingServerId = profile.id;
    this.teardownActiveTunnel();

    const ensureNotSuperseded = () => {
      if (this.connectSeq !== mySeq) {
        throw new Error('SSH tunnel connection was superseded');
      }
    };

    const sshConfigRaw = readSshConfigRaw();
    const ssh = profile.ssh;
    const resolvedTarget = ssh.alias && sshConfigRaw
      ? resolveHostFromConfig(ssh.alias, sshConfigRaw)
      : undefined;

    const targetHost = ssh.hostName || resolvedTarget?.hostName;
    if (!targetHost) {
      if (this.connectSeq === mySeq) {
        this.connectingServerId = null;
      }
      throw new Error(`SSH hostName is required for server ${profile.name}`);
    }
    const targetPort = ssh.port ?? resolvedTarget?.port ?? 22;
    const targetUser = ssh.user ?? resolvedTarget?.user;
    const targetIdentityFiles = [
      ...(ssh.identityFiles ?? []),
      ...(resolvedTarget?.identityFiles ?? []),
    ];

    const jumpHops: SshJumpHop[] = ssh.proxyJump
      ? parseProxyJump(ssh.proxyJump)
      : resolvedTarget?.proxyJump ?? [];

    const clients: Client[] = [];
    let localServer: net.Server | undefined;
    let activeSockets: Set<net.Socket> | undefined;
    try {
      let currentSock: Duplex | undefined;

      // Establish ProxyJump chain hop-by-hop using pure JS ssh2
      for (const hop of jumpHops) {
        ensureNotSuperseded();
        const resolvedHop = sshConfigRaw
          ? resolveHostFromConfig(hop.host, sshConfigRaw)
          : undefined;
        const hopHost = resolvedHop?.hostName || hop.host;
        const hopPort = hop.port ?? resolvedHop?.port ?? 22;
        const hopUser = hop.user ?? resolvedHop?.user;
        const hopKeys = resolvedHop?.identityFiles ?? [];

        const hopClient = await connectSingleClient(
          buildSshConnectConfig({
            host: hopHost,
            port: hopPort,
            user: hopUser,
            identityFiles: hopKeys,
            sock: currentSock,
          }),
        );
        clients.push(hopClient);
        ensureNotSuperseded();

        // Next hop target
        const nextIdx = jumpHops.indexOf(hop) + 1;
        if (nextIdx < jumpHops.length) {
          const nextHop = jumpHops[nextIdx];
          const resolvedNext = sshConfigRaw
            ? resolveHostFromConfig(nextHop.host, sshConfigRaw)
            : undefined;
          currentSock = await openForwardOut(
            hopClient,
            resolvedNext?.hostName || nextHop.host,
            nextHop.port ?? resolvedNext?.port ?? 22,
          );
        } else {
          currentSock = await openForwardOut(hopClient, targetHost, targetPort);
        }
        ensureNotSuperseded();
      }

      const targetClient = await connectSingleClient(
        buildSshConnectConfig({
          host: targetHost,
          port: targetPort,
          user: targetUser,
          identityFiles: targetIdentityFiles,
          sock: currentSock,
        }),
      );
      clients.push(targetClient);
      ensureNotSuperseded();

      const meta = await this.discoverRemoteDaemon(targetClient, {
        fallbackPort: ssh.remoteDaemonPort ?? DEFAULT_DAEMON_PORT,
        fallbackToken: profile.token ?? '',
        remoteHome: ssh.remoteAgentSecHome ?? '$HOME/.agentsec',
        autoStartDaemon: ssh.autoStartDaemon ?? true,
      });
      ensureNotSuperseded();

      const forwarder = await this.createLoopbackForwarder(
        targetClient,
        meta.port,
        ssh.remoteUdsPath,
      );
      localServer = forwarder.server;
      activeSockets = forwarder.sockets;
      const addr = localServer.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to obtain loopback port for SSH tunnel');
      }

      // If another connect() or disconnectAll() happened while we were handshaking, abort cleanly
      ensureNotSuperseded();

      const tunnel: ActiveTunnel = {
        serverId: profile.id,
        clients,
        localServer,
        sockets: activeSockets,
        localPort: addr.port,
        remotePort: meta.port,
        token: meta.token,
      };
      this.activeTunnel = tunnel;
      this.connectingServerId = null;

      const handleClientClosed = () => {
        if (this.activeTunnel === tunnel) {
          this.disconnect(profile.id);
        }
      };
      for (const client of clients) {
        client.on('close', handleClientClosed);
        client.on('error', handleClientClosed);
      }

      return {
        serverId: profile.id,
        connected: true,
        localUrl: `http://127.0.0.1:${addr.port}`,
        wsBaseUrl: `ws://127.0.0.1:${addr.port}`,
        token: meta.token,
        remotePort: meta.port,
      };
    } catch (err) {
      if (this.connectSeq === mySeq) {
        this.connectingServerId = null;
      }
      if (activeSockets) {
        for (const sock of activeSockets) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        activeSockets.clear();
      }
      if (localServer) {
        try {
          localServer.close();
        } catch {
          // ignore
        }
      }
      for (const c of clients.reverse()) {
        try {
          c.end();
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  private async discoverRemoteDaemon(
    client: Client,
    opts: {
      fallbackPort: number;
      fallbackToken: string;
      remoteHome: string;
      autoStartDaemon: boolean;
    },
  ): Promise<RemoteDaemonMeta> {
    // Validate & construct probe command outside catch so invalid inputs fail fast
    const probeCmd = buildRemoteDaemonProbeCommand(opts.remoteHome, opts.autoStartDaemon);

    try {
      const output = await execRemoteCommand(client, probeCmd, 12000);
      const [portLine = '', tokenLine = ''] = output.split(/\r?\n/);
      const parsedPort = Number.parseInt(portLine.trim(), 10);
      return {
        port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : opts.fallbackPort,
        token: tokenLine.trim() || opts.fallbackToken,
      };
    } catch {
      return {
        port: opts.fallbackPort,
        token: opts.fallbackToken,
      };
    }
  }

  createLoopbackForwarder(
    client: Pick<Client, 'forwardOut' | 'openssh_forwardOutStreamLocal'>,
    remotePort: number,
    remoteUdsPath?: string,
  ): Promise<{ server: net.Server; sockets: Set<net.Socket> }> {
    return new Promise((resolve, reject) => {
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once('close', () => {
          sockets.delete(socket);
        });

        const onForward = (err: Error | undefined, stream: Duplex) => {
          if (err) {
            socket.destroy();
            return;
          }
          if (socket.destroyed) {
            stream.destroy();
            return;
          }
          socket.pipe(stream);
          stream.pipe(socket);
          socket.on('error', () => {
            if (!stream.destroyed) stream.destroy();
          });
          stream.on('error', () => {
            if (!socket.destroyed) socket.destroy();
          });
          socket.once('close', () => {
            if (!stream.destroyed) stream.destroy();
          });
          stream.once('close', () => {
            if (!socket.destroyed) socket.destroy();
          });
        };

        if (remoteUdsPath) {
          client.openssh_forwardOutStreamLocal(remoteUdsPath, onForward);
        } else {
          client.forwardOut('127.0.0.1', 0, '127.0.0.1', remotePort, onForward);
        }
      });

      server.once('error', (err) => {
        try {
          server.close();
        } catch {
          // ignore
        }
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        server.removeAllListeners('error');
        resolve({ server, sockets });
      });
    });
  }

  private teardownActiveTunnel(): void {
    const tunnel = this.activeTunnel;
    if (!tunnel) return;
    this.activeTunnel = null;
    for (const sock of tunnel.sockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    tunnel.sockets.clear();
    try {
      tunnel.localServer.close();
    } catch {
      // ignore
    }
    for (const c of [...tunnel.clients].reverse()) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    this.onTunnelClosed?.(tunnel.serverId, tunnel.localPort);
  }

  disconnect(serverId?: string): void {
    if (serverId) {
      const matchesActive = this.activeTunnel?.serverId === serverId;
      const matchesConnecting = this.connectingServerId === serverId;
      if (!matchesActive && !matchesConnecting) {
        return;
      }
      if (matchesConnecting) {
        this.connectingServerId = null;
      }
    } else {
      this.connectingServerId = null;
    }
    this.connectSeq += 1;
    this.teardownActiveTunnel();
  }

  disconnectAll(): void {
    this.connectingServerId = null;
    this.connectSeq += 1;
    this.teardownActiveTunnel();
  }

  static listImportedSshHosts() {
    return loadUserSshConfig();
  }
}
