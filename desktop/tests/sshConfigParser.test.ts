import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  matchHostPatterns,
  parseProxyJump,
  parseSshConfig,
  resolveHostFromConfig,
} from '../electron/sshConfigParser';

describe('sshConfigParser', () => {
  it('parses single and multi-hop ProxyJump strings including user, port and IPv6', () => {
    expect(parseProxyJump('none')).toEqual([]);
    expect(parseProxyJump('bastion')).toEqual([
      { raw: 'bastion', user: undefined, host: 'bastion', port: undefined },
    ]);
    expect(parseProxyJump('ops@bastion.internal:2222, [2001:db8::1]:2200, jump2')).toEqual([
      { raw: 'ops@bastion.internal:2222', user: 'ops', host: 'bastion.internal', port: 2222 },
      { raw: '[2001:db8::1]:2200', user: undefined, host: '2001:db8::1', port: 2200 },
      { raw: 'jump2', user: undefined, host: 'jump2', port: undefined },
    ]);
  });

  it('matches wildcard and negated Host patterns', () => {
    expect(matchHostPatterns('gpu-01.prod', ['*.prod', '!bastion.prod'])).toBe(true);
    expect(matchHostPatterns('bastion.prod', ['*.prod', '!bastion.prod'])).toBe(false);
    expect(matchHostPatterns('syd', ['s?d'])).toBe(true);
  });

  it('parses ~/.ssh/config with first-match-wins precedence, wildcards, and ProxyJump', () => {
    const sample = `
# Global comments
Host bastion
  HostName 198.51.100.10
  User jumpuser
  Port 2200
  IdentityFile ~/.ssh/id_bastion

Host syd-gpu
  HostName 10.20.30.40 # internal GPU node
  User dev
  ProxyJump bastion,ops@relay:2222
  IdentityFile ~/.ssh/id_syd

Host *.corp
  User corp-default
  Port 2222

Host build.corp
  HostName %h.internal

Match host * exec "true"
  User should-be-ignored

Host *
  User fallback-user
  Port 22
  ForwardAgent yes
  ServerAliveInterval 30
  IdentityFile ~/.ssh/id_ed25519
`;
    const entries = parseSshConfig(sample, { homeDir: '/home/tester', baseDir: '/home/tester/.ssh' });
    expect(entries.map((e) => e.alias)).toEqual(['bastion', 'syd-gpu', 'build.corp']);

    const syd = entries.find((e) => e.alias === 'syd-gpu')!;
    expect(syd.hostName).toBe('10.20.30.40');
    expect(syd.user).toBe('dev');
    expect(syd.port).toBe(22);
    expect(syd.forwardAgent).toBe(true);
    expect(syd.serverAliveInterval).toBe(30);
    expect(syd.identityFiles).toEqual([
      '/home/tester/.ssh/id_syd',
      '/home/tester/.ssh/id_ed25519',
    ]);
    expect(syd.proxyJump).toEqual([
      { raw: 'bastion', user: undefined, host: 'bastion', port: undefined },
      { raw: 'ops@relay:2222', user: 'ops', host: 'relay', port: 2222 },
    ]);

    const buildCorp = resolveHostFromConfig('build.corp', sample, {
      homeDir: '/home/tester',
      baseDir: '/home/tester/.ssh',
    });
    expect(buildCorp.hostName).toBe('build.corp.internal');
    expect(buildCorp.user).toBe('corp-default');
    expect(buildCorp.port).toBe(2222);
  });

  it('supports Include directives safely', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsec-ssh-test-'));
    try {
      const confD = path.join(tmpDir, 'config.d');
      fs.mkdirSync(confD);
      fs.writeFileSync(
        path.join(confD, '10-extra.conf'),
        `Host tokyo-node\n  HostName 10.9.8.7\n  User ml\n  ProxyJump syd-gpu\n`,
        'utf8',
      );
      const mainConfig = `Include config.d/*.conf\n\nHost *\n  Port 22\n`;
      const parsed = parseSshConfig(mainConfig, { baseDir: tmpDir, homeDir: tmpDir });
      expect(parsed).toHaveLength(1);
      expect(parsed[0].alias).toBe('tokyo-node');
      expect(parsed[0].hostName).toBe('10.9.8.7');
      expect(parsed[0].proxyJump[0].host).toBe('syd-gpu');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
