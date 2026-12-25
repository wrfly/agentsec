import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  buildRemoteDaemonProbeCommand,
  buildRemoteHomeShellExpr,
  posixSingleQuote,
  SshTunnelManager,
} from '../electron/sshTunnelManager';

describe('SshTunnelManager remote daemon probe escaping & socket lifecycle', () => {
  it('quotes default $HOME/.agentsec, ~/.agentsec, absolute paths, and embedded single quotes safely', () => {
    expect(posixSingleQuote(".agentsec")).toBe("'.agentsec'");
    expect(posixSingleQuote("a'b")).toBe("'a'\\''b'");

    expect(buildRemoteHomeShellExpr(undefined)).toBe('"$HOME"/\'.agentsec\'');
    expect(buildRemoteHomeShellExpr('$HOME/.agentsec')).toBe('"$HOME"/\'.agentsec\'');
    expect(buildRemoteHomeShellExpr('~/.agentsec')).toBe('"$HOME"/\'.agentsec\'');
    expect(buildRemoteHomeShellExpr('${HOME}/.agentsec/sub')).toBe('"$HOME"/\'.agentsec/sub\'');
    expect(buildRemoteHomeShellExpr('~')).toBe('"$HOME"');
    expect(buildRemoteHomeShellExpr('$HOME')).toBe('"$HOME"');
    expect(buildRemoteHomeShellExpr('/srv/agentsec')).toBe("'/srv/agentsec'");
    expect(buildRemoteHomeShellExpr("/opt/dev's/.agentsec")).toBe("'/opt/dev'\\''s/.agentsec'");
  });

  it('rejects control characters (NUL, CR, LF) in remoteAgentSecHome', () => {
    expect(() => buildRemoteHomeShellExpr('$HOME/.agentsec\nrm -rf /')).toThrow(/control characters/i);
    expect(() => buildRemoteHomeShellExpr('/tmp/foo\rid')).toThrow(/control characters/i);
    expect(() => buildRemoteHomeShellExpr('/tmp/foo\0bar')).toThrow(/control characters/i);
  });

  it('neutralizes shell metacharacters and discovers real daemon.json & daemon.token in POSIX sh', () => {
    if (process.platform === 'win32') return;

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsec-probe-test-'));
    const homeDir = path.join(tmpRoot, 'my home');
    const secDir = path.join(homeDir, '.agentsec');
    const markerFile = path.join(tmpRoot, 'pwned');
    fs.mkdirSync(secDir, { recursive: true });
    fs.writeFileSync(path.join(secDir, 'daemon.json'), JSON.stringify({ port: 18999 }), 'utf8');
    fs.writeFileSync(path.join(secDir, 'daemon.token'), 'tok-secret-42\n', 'utf8');

    try {
      // 1. Default $HOME/.agentsec works (even when $HOME contains spaces!)
      const defaultCmd = buildRemoteDaemonProbeCommand('$HOME/.agentsec', false);
      const out1 = execFileSync('/bin/sh', ['-c', defaultCmd], {
        env: { ...process.env, HOME: homeDir },
        encoding: 'utf8',
      });
      expect(out1.split('\n').slice(0, 2)).toEqual(['18999', 'tok-secret-42']);

      // 2. ~/.agentsec works identically
      const tildeCmd = buildRemoteDaemonProbeCommand('~/.agentsec', false);
      const out2 = execFileSync('/bin/sh', ['-c', tildeCmd], {
        env: { ...process.env, HOME: homeDir },
        encoding: 'utf8',
      });
      expect(out2.split('\n').slice(0, 2)).toEqual(['18999', 'tok-secret-42']);

      // 3. Absolute path works
      const absCmd = buildRemoteDaemonProbeCommand(secDir, false);
      const out3 = execFileSync('/bin/sh', ['-c', absCmd], {
        env: { ...process.env, HOME: homeDir },
        encoding: 'utf8',
      });
      expect(out3.split('\n').slice(0, 2)).toEqual(['18999', 'tok-secret-42']);

      // 4. Malicious metacharacters do NOT execute commands
      const payloads = [
        `$HOME/$(touch '${markerFile}')`,
        `~/\`touch '${markerFile}'\`; touch '${markerFile}'`,
        `/tmp/foo'; touch '${markerFile}'; '`,
        `$HOME/foo\\;touch ${markerFile}`,
      ];
      for (const payload of payloads) {
        const maliciousCmd = buildRemoteDaemonProbeCommand(payload, false);
        execFileSync('/bin/sh', ['-c', maliciousCmd], {
          env: { ...process.env, HOME: homeDir },
          encoding: 'utf8',
        });
        expect(fs.existsSync(markerFile)).toBe(false);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tracks active sockets, closes bidirectionally, and destroys live sockets on disconnect()', async () => {
    const onTunnelClosed = vi.fn();
    const manager = new SshTunnelManager({ onTunnelClosed });
    const streams: PassThrough[] = [];

    const fakeClient = {
      forwardOut: vi.fn(
        (
          _srcIp: string,
          _srcPort: number,
          _dstIp: string,
          _dstPort: number,
          cb: (err: Error | undefined, stream: PassThrough) => void,
        ) => {
          const stream = new PassThrough();
          streams.push(stream);
          cb(undefined, stream);
        },
      ),
      openssh_forwardOutStreamLocal: vi.fn(),
      end: vi.fn(),
    };

    const { server, sockets } = await manager.createLoopbackForwarder(
      fakeClient as unknown as Parameters<SshTunnelManager['createLoopbackForwarder']>[0],
      17830,
    );
    const addr = server.address();
    expect(addr && typeof addr !== 'string').toBe(true);
    const port = (addr as net.AddressInfo).port;

    // Register into single activeTunnel slot to exercise disconnect() cleanup path
    (
      manager as unknown as {
        activeTunnel: {
          serverId: string;
          clients: Array<{ end: () => void }>;
          localServer: net.Server;
          sockets: Set<net.Socket>;
          localPort: number;
          remotePort: number;
          token: string;
        } | null;
      }
    ).activeTunnel = {
      serverId: 'srv-test',
      clients: [fakeClient],
      localServer: server,
      sockets,
      localPort: port,
      remotePort: 17830,
      token: 'tok',
    };

    expect(manager.getActiveServerId()).toBe('srv-test');
    expect(manager.listActiveServerIds()).toEqual(['srv-test']);
    expect(manager.getLocalPort('srv-test')).toBe(port);
    expect(manager.getLocalPort('other-srv')).toBeUndefined();

    // Disconnecting an unrelated serverId must NOT tear down the active tunnel
    manager.disconnect('other-srv');
    expect(manager.getActiveServerId()).toBe('srv-test');
    expect(onTunnelClosed).not.toHaveBeenCalled();

    // Connection 1: closing remote stream closes local client socket bidirectionally
    const client1 = net.createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => client1.once('connect', resolve));
    await new Promise((r) => setTimeout(r, 30));
    expect(sockets.size).toBe(1);
    expect(streams).toHaveLength(1);

    const client1Closed = new Promise<void>((resolve) => client1.once('close', () => resolve()));
    streams[0].destroy();
    await client1Closed;
    await new Promise((r) => setTimeout(r, 20));
    expect(sockets.size).toBe(0);

    // Connection 2: manager.disconnect() actively destroys live socket & closes server & invokes callback
    const client2 = net.createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => client2.once('connect', resolve));
    await new Promise((r) => setTimeout(r, 30));
    expect(sockets.size).toBe(1);

    const client2Closed = new Promise<void>((resolve) => client2.once('close', () => resolve()));
    manager.disconnect('srv-test');
    await client2Closed;

    expect(sockets.size).toBe(0);
    expect(manager.getActiveServerId()).toBeNull();
    expect(manager.listActiveServerIds()).toEqual([]);
    expect(fakeClient.end).toHaveBeenCalledTimes(1);
    expect(onTunnelClosed).toHaveBeenCalledWith('srv-test', port);
  });

  it('tears down previous active tunnel when connecting a different SSH server profile', async () => {
    const onTunnelClosed = vi.fn();
    const manager = new SshTunnelManager({ onTunnelClosed });
    const fakeClientA = {
      forwardOut: vi.fn(),
      openssh_forwardOutStreamLocal: vi.fn(),
      end: vi.fn(),
    };
    const { server: serverA, sockets: socketsA } = await manager.createLoopbackForwarder(
      fakeClientA as unknown as Parameters<SshTunnelManager['createLoopbackForwarder']>[0],
      17830,
    );
    const portA = (serverA.address() as net.AddressInfo).port;
    (
      manager as unknown as {
        activeTunnel: {
          serverId: string;
          clients: Array<{ end: () => void }>;
          localServer: net.Server;
          sockets: Set<net.Socket>;
          localPort: number;
          remotePort: number;
          token: string;
        } | null;
      }
    ).activeTunnel = {
      serverId: 'srv-a',
      clients: [fakeClientA],
      localServer: serverA,
      sockets: socketsA,
      localPort: portA,
      remotePort: 17830,
      token: 'tok-a',
    };

    // Attempting to connect srv-b (even if SSH fails fast due to missing hostName) immediately tears down srv-a
    await expect(
      manager.connect({
        id: 'srv-b',
        name: 'Server B',
        kind: 'ssh',
        ssh: { hostName: '' },
      }),
    ).rejects.toThrow(/hostName is required/i);

    expect(fakeClientA.end).toHaveBeenCalledTimes(1);
    expect(onTunnelClosed).toHaveBeenCalledWith('srv-a', portA);
    expect(manager.getActiveServerId()).toBeNull();
  });

  it('guards in-flight connectSeq against unrelated disconnect(otherId) while allowing disconnect(targetId) to cancel', () => {
    const manager = new SshTunnelManager();
    const internal = manager as unknown as {
      connectingServerId: string | null;
      connectSeq: number;
    };

    // Simulate an in-flight connection for srv-new
    internal.connectSeq = 5;
    internal.connectingServerId = 'srv-new';

    // Disconnecting an unrelated old server must NOT bump connectSeq or cancel srv-new
    manager.disconnect('srv-old');
    expect(internal.connectSeq).toBe(5);
    expect(internal.connectingServerId).toBe('srv-new');

    // Disconnecting the matching in-flight server MUST bump connectSeq and clear connectingServerId
    manager.disconnect('srv-new');
    expect(internal.connectSeq).toBe(6);
    expect(internal.connectingServerId).toBeNull();
  });
});
