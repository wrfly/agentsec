import React, { useEffect, useState } from 'react';
import { Download, KeyRound, Link2, Server, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { ServerConnectionKind, ServerProfile, SshHostEntry } from '../types/protocol';

export const AddServerModal: React.FC = () => {
  const { addServerModalOpen, setAddServerModalOpen, addAndConnectServer } =
    useWorkbenchStore();

  const [kind, setKind] = useState<ServerConnectionKind>('ssh');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('http://127.0.0.1:17830');
  const [token, setToken] = useState('');
  const [hostName, setHostName] = useState('');
  const [user, setUser] = useState('');
  const [port, setPort] = useState('22');
  const [proxyJump, setProxyJump] = useState('');
  const [remoteDaemonPort, setRemoteDaemonPort] = useState('17830');
  const [sshAlias, setSshAlias] = useState('');
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!addServerModalOpen) return;
    setError(null);
    void getDesktopBridge()
      .importSshConfig()
      .then((hosts) => setSshHosts(hosts))
      .catch(() => setSshHosts([]));
  }, [addServerModalOpen]);

  if (!addServerModalOpen) return null;

  const applySshHost = (entry: SshHostEntry) => {
    setKind('ssh');
    setName(entry.alias);
    setSshAlias(entry.alias);
    setHostName(entry.hostName);
    setUser(entry.user || '');
    setPort(String(entry.port || 22));
    setProxyJump(entry.proxyJump.map((h) => h.raw).join(','));
  };

  const handleDetectLocal = async () => {
    const info = await getDesktopBridge().detectLocalDaemon();
    setKind('local');
    setName('Local Daemon');
    setUrl(info.url);
    setToken(info.token);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setConnecting(true);
    try {
      const id = `srv-${(name || hostName || 'local')
        .toLowerCase()
        .replace(/[^a-z0-9-_]/g, '-')}-${Date.now().toString(36).slice(-4)}`;
      const profile: ServerProfile = {
        id,
        name: name.trim() || hostName.trim() || 'AgentSec Server',
        kind,
        token: token.trim() || undefined,
        autoConnect: true,
        color: kind === 'ssh' ? '#3b82f6' : kind === 'local' ? '#22c55e' : '#a78bfa',
        ...(kind === 'ssh'
          ? {
              ssh: {
                alias: sshAlias || undefined,
                hostName: hostName.trim(),
                user: user.trim() || undefined,
                port: Number.parseInt(port, 10) || 22,
                proxyJump: proxyJump.trim() || undefined,
                remoteDaemonPort: Number.parseInt(remoteDaemonPort, 10) || 17830,
                autoStartDaemon: true,
              },
            }
          : {
              url: url.trim(),
            }),
      };
      await addAndConnectServer(profile);
      setAddServerModalOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="添加服务器"
      onClick={() => setAddServerModalOpen(false)}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="sidebar-title-row">
          <div className="sidebar-title" style={{ fontSize: 15 }}>
            <Server size={16} />
            <span>添加 / 导入服务器</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setAddServerModalOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div className="segmented">
          <button
            type="button"
            className={kind === 'ssh' ? 'active' : ''}
            onClick={() => setKind('ssh')}
          >
            SSH 隧道（ssh2）
          </button>
          <button
            type="button"
            className={kind === 'local' ? 'active' : ''}
            onClick={() => void handleDetectLocal()}
          >
            本机 Daemon
          </button>
          <button
            type="button"
            className={kind === 'direct_url' ? 'active' : ''}
            onClick={() => setKind('direct_url')}
          >
            Tailscale / HTTPS
          </button>
        </div>

        {kind === 'ssh' && sshHosts.length > 0 && (
          <div className="inspector-section" style={{ gap: 6 }}>
            <div className="inspector-heading">
              <span>
                <Download size={12} style={{ verticalAlign: -2, marginRight: 5 }} />
                从 ~/.ssh/config 一键导入
              </span>
              <span>{sshHosts.length} hosts</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {sshHosts.map((h) => (
                <button
                  key={h.alias}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => applySshHost(h)}
                >
                  <span>{h.alias}</span>
                  {h.proxyJump.length > 0 && (
                    <span className="tag host">ProxyJump ({h.proxyJump.length})</span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label className="field-label">
            <span>显示名称</span>
            <input
              className="input"
              placeholder="例如 syd-gpu-01"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </label>

          {kind === 'ssh' ? (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 84px', gap: 8 }}>
                <label className="field-label">
                  <span>HostName / IP</span>
                  <input
                    className="input mono"
                    placeholder="10.0.1.12 or syd.internal"
                    value={hostName}
                    onChange={(e) => setHostName(e.target.value)}
                    required
                  />
                </label>
                <label className="field-label">
                  <span>User</span>
                  <input
                    className="input mono"
                    placeholder="dev"
                    value={user}
                    onChange={(e) => setUser(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  <span>Port</span>
                  <input
                    className="input mono"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </label>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
                <label className="field-label">
                  <span>ProxyJump 跳板链路（可选，逗号分隔多跳）</span>
                  <input
                    className="input mono"
                    placeholder="bastion,ops@jump2:2222"
                    value={proxyJump}
                    onChange={(e) => setProxyJump(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  <span>远端 Daemon 端口</span>
                  <input
                    className="input mono"
                    value={remoteDaemonPort}
                    onChange={(e) => setRemoteDaemonPort(e.target.value)}
                  />
                </label>
              </div>
            </>
          ) : (
            <label className="field-label">
              <span>
                <Link2 size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                Daemon URL
              </span>
              <input
                className="input mono"
                placeholder="http://127.0.0.1:17830 或 https://syd.ts.net"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
              />
            </label>
          )}

          <label className="field-label">
            <span>
              <KeyRound size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
              Bearer Token（SSH 模式会自动读取远端 ~/.agentsec/daemon.token，可留空）
            </span>
            <input
              className="input mono"
              type="password"
              placeholder="自动探测或手动填写"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>

          {error && (
            <div style={{ color: 'var(--red)', fontSize: 12 }}>{error}</div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <button
              type="button"
              className="btn"
              onClick={() => setAddServerModalOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={connecting}>
              {connecting ? '连接中...' : '保存并连接'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
