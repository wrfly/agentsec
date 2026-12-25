import React, { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Download, KeyRound, Link2, Server, X } from 'lucide-react';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { ServerConnectionKind, ServerProfile, SshHostEntry } from '../types/protocol';

export const AddServerModal: React.FC = () => {
  const { t } = useI18n();
  const { addServerModalOpen, setAddServerModalOpen, addAndConnectServer } =
    useWorkbenchStore(
      useShallow((s) => ({
        addServerModalOpen: s.addServerModalOpen,
        setAddServerModalOpen: s.setAddServerModalOpen,
        addAndConnectServer: s.addAndConnectServer,
      })),
    );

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
      aria-label={t('addServer.dialogAria')}
      onClick={() => setAddServerModalOpen(false)}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="sidebar-title-row">
          <div className="sidebar-title" style={{ fontSize: 15 }}>
            <Server size={16} />
            <span>{t('addServer.title')}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={t('common.close')}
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
            {t('addServer.tabSsh')}
          </button>
          <button
            type="button"
            className={kind === 'local' ? 'active' : ''}
            onClick={() => void handleDetectLocal()}
          >
            {t('addServer.tabLocal')}
          </button>
          <button
            type="button"
            className={kind === 'direct_url' ? 'active' : ''}
            onClick={() => setKind('direct_url')}
          >
            {t('addServer.tabDirect')}
          </button>
        </div>

        {kind === 'ssh' && sshHosts.length > 0 && (
          <div className="inspector-section" style={{ gap: 6 }}>
            <div className="inspector-heading">
              <span>
                <Download size={12} style={{ verticalAlign: -2, marginRight: 5 }} />
                {t('addServer.importSshHeading')}
              </span>
              <span>{t('addServer.hostsCount', { count: sshHosts.length })}</span>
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
            <span>{t('addServer.displayName')}</span>
            <input
              className="input"
              placeholder={t('addServer.displayNamePlaceholder')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </label>

          {kind === 'ssh' ? (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 84px', gap: 8 }}>
                <label className="field-label">
                  <span>{t('addServer.hostName')}</span>
                  <input
                    className="input mono"
                    placeholder={t('addServer.hostNamePlaceholder')}
                    value={hostName}
                    onChange={(e) => setHostName(e.target.value)}
                    required
                  />
                </label>
                <label className="field-label">
                  <span>{t('addServer.user')}</span>
                  <input
                    className="input mono"
                    placeholder="dev"
                    value={user}
                    onChange={(e) => setUser(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  <span>{t('addServer.port')}</span>
                  <input
                    className="input mono"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </label>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
                <label className="field-label">
                  <span>{t('addServer.proxyJump')}</span>
                  <input
                    className="input mono"
                    placeholder={t('addServer.proxyJumpPlaceholder')}
                    value={proxyJump}
                    onChange={(e) => setProxyJump(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  <span>{t('addServer.remoteDaemonPort')}</span>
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
                {t('addServer.daemonUrl')}
              </span>
              <input
                className="input mono"
                placeholder={t('addServer.daemonUrlPlaceholder')}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
              />
            </label>
          )}

          <label className="field-label">
            <span>
              <KeyRound size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
              {t('addServer.tokenLabel')}
            </span>
            <input
              className="input mono"
              type="password"
              placeholder={t('addServer.tokenPlaceholder')}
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
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={connecting}>
              {connecting ? t('addServer.connecting') : t('addServer.saveAndConnect')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
