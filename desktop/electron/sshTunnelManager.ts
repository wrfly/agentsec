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
  localPort: number;
  remotePort: number;
  token: string;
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
      resolve(client);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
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
  private tunnels = new Map<string, ActiveTunnel>();

  listActiveServerIds(): string[] {
    return Array.from(this.tunnels.keys());
  }

  getLocalPort(serverId: string): number | undefined {
    return this.tunnels.get(serverId)?.localPort;
  }

  async connect(profile: ServerProfile): Promise<ServerConnectionResult> {
    if (profile.kind !== 'ssh' || !profile.ssh) {
      throw new Error(`Profile ${profile.id} is not an SSH server profile`);
    }

    // Reuse existing tunnel if still listening
    const existing = this.tunnels.get(profile.id);
    if (existing && existing.localServer.listening) {
      return {
        serverId: profile.id,
        connected: true,
        localUrl: `http://127.0.0.1:${existing.localPort}`,
        wsBaseUrl: `ws://127.0.0.1:${existing.localPort}`,
        token: existing.token,
        remotePort: existing.remotePort,
      };
    }

    const sshConfigRaw = readSshConfigRaw();
    const ssh = profile.ssh;
    const resolvedTarget = ssh.alias && sshConfigRaw
      ? resolveHostFromConfig(ssh.alias, sshConfigRaw)
      : undefined;

    const targetHost = ssh.hostName || resolvedTarget?.hostName;
    if (!targetHost) {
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
    try {
      let currentSock: Duplex | undefined;

      // Establish ProxyJump chain hop-by-hop using pure JS ssh2
      for (const hop of jumpHops) {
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

      const meta = await this.discoverRemoteDaemon(targetClient, {
        fallbackPort: ssh.remoteDaemonPort ?? DEFAULT_DAEMON_PORT,
        fallbackToken: profile.token ?? '',
        remoteHome: ssh.remoteAgentSecHome ?? '$HOME/.agentsec',
        autoStartDaemon: ssh.autoStartDaemon ?? true,
      });

      const localServer = await this.createLoopbackForwarder(
        targetClient,
        meta.port,
        ssh.remoteUdsPath,
      );
      const addr = localServer.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to obtain loopback port for SSH tunnel');
      }

      const tunnel: ActiveTunnel = {
        serverId: profile.id,
        clients,
        localServer,
        localPort: addr.port,
        remotePort: meta.port,
        token: meta.token,
      };
      this.tunnels.set(profile.id, tunnel);

      targetClient.on('close', () => {
        if (this.tunnels.get(profile.id) === tunnel) {
          this.disconnect(profile.id);
        }
      });

      return {
        serverId: profile.id,
        connected: true,
        localUrl: `http://127.0.0.1:${addr.port}`,
        wsBaseUrl: `ws://127.0.0.1:${addr.port}`,
        token: meta.token,
        remotePort: meta.port,
      };
    } catch (err) {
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
    const safeHome = opts.remoteHome.replace(/["`$;|&<>]/g, '');
    const probeCmd = [
      `H="${safeHome}"`,
      `if [ ! -f "$H/daemon.json" ] && ${opts.autoStartDaemon ? 'true' : 'false'}; then`,
      '  (command -v agentsec >/dev/null 2>&1 && agentsec daemon start >/dev/null 2>&1) || true',
      'fi',
      'PORT=""; TOKEN=""',
      'if [ -f "$H/daemon.json" ]; then PORT=$(python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(d.get(\'port\',\'\'))" "$H/daemon.json" 2>/dev/null || true); fi',
      'if [ -f "$H/daemon.token" ]; then TOKEN=$(tr -d "\\r\\n" < "$H/daemon.token" 2>/dev/null || true); fi',
      'printf "%s\\n%s\\n" "$PORT" "$TOKEN"',
    ].join('\n');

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

  private createLoopbackForwarder(
    client: Client,
    remotePort: number,
    remoteUdsPath?: string,
  ): Promise<net.Server> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        const onForward = (err: Error | undefined, stream: Duplex) => {
          if (err) {
            socket.destroy();
            return;
          }
          socket.pipe(stream);
          stream.pipe(socket);
          socket.on('error', () => stream.destroy());
          stream.on('error', () => socket.destroy());
        };

        if (remoteUdsPath) {
          client.openssh_forwardOutStreamLocal(remoteUdsPath, onForward);
        } else {
          client.forwardOut('127.0.0.1', 0, '127.0.0.1', remotePort, onForward);
        }
      });

      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server);
      });
    });
  }

  disconnect(serverId: string): void {
    const tunnel = this.tunnels.get(serverId);
    if (!tunnel) return;
    this.tunnels.delete(serverId);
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
  }

  disconnectAll(): void {
    for (const id of this.listActiveServerIds()) {
      this.disconnect(id);
    }
  }

  static listImportedSshHosts() {
    return loadUserSshConfig();
  }
}
