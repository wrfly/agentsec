import React, { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FlaskConical, Play, X } from 'lucide-react';
import { DaemonHttpError } from '../api/client';
import { useI18n } from '../i18n';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { SimEngine, SimScenario } from '../types/protocol';

const SIM_ENGINES: Array<{ id: SimEngine; label: string; desc: string }> = [
  { id: 'agy', label: 'agy', desc: 'Antigravity CLI' },
  { id: 'claude', label: 'claude', desc: 'Claude Code' },
  { id: 'codex', label: 'codex', desc: 'OpenAI Codex' },
  { id: 'cursor', label: 'cursor', desc: 'Cursor Agent' },
];

const SIM_SCENARIO_KEYS: Array<{
  id: SimScenario;
  titleKey: string;
  descKey: string;
  badgeKey: string;
}> = [
  {
    id: 'claude_permission_gui_approve',
    titleKey: 'sim.scPermTitle',
    descKey: 'sim.scPermDesc',
    badgeKey: 'sim.scPermBadge',
  },
  {
    id: 'agy_trust_dialog',
    titleKey: 'sim.scTrustTitle',
    descKey: 'sim.scTrustDesc',
    badgeKey: 'sim.scTrustBadge',
  },
  {
    id: 'inline_batch_review_roundtrip',
    titleKey: 'sim.scReviewTitle',
    descKey: 'sim.scReviewDesc',
    badgeKey: 'sim.scReviewBadge',
  },
  {
    id: 'normal_lifecycle',
    titleKey: 'sim.scLifecycleTitle',
    descKey: 'sim.scLifecycleDesc',
    badgeKey: 'sim.scLifecycleBadge',
  },
  {
    id: 'api_retry_recovery',
    titleKey: 'sim.scRetryTitle',
    descKey: 'sim.scRetryDesc',
    badgeKey: 'sim.scRetryBadge',
  },
];

export const SimSandboxModal: React.FC = () => {
  const { t } = useI18n();
  const {
    simModalOpen,
    setSimModalOpen,
    targetServerId,
    serverName,
    runSimulation,
  } = useWorkbenchStore(
    useShallow((s) => {
      if (!s.simModalOpen) {
        return {
          simModalOpen: false,
          setSimModalOpen: s.setSimModalOpen,
          targetServerId: '',
          serverName: '',
          runSimulation: s.runSimulation,
        };
      }
      const tid = s.selectedServerId || s.serverOrder[0] || '';
      return {
        simModalOpen: true,
        setSimModalOpen: s.setSimModalOpen,
        targetServerId: tid,
        serverName: s.servers[tid]?.profile.name || tid,
        runSimulation: s.runSimulation,
      };
    }),
  );

  const [engine, setEngine] = useState<SimEngine>('claude');
  const [scenario, setScenario] = useState<SimScenario>('claude_permission_gui_approve');
  const [customName, setCustomName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!simModalOpen) return;
    setErrorMsg('');
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setSimModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [simModalOpen, setSimModalOpen]);

  if (!simModalOpen) return null;

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetServerId) {
      setErrorMsg(t('sim.noServerError'));
      return;
    }
    setSubmitting(true);
    setErrorMsg('');
    try {
      await runSimulation(targetServerId, {
        engine,
        scenario,
        name: customName.trim() || undefined,
      });
      setCustomName('');
      setSimModalOpen(false);
    } catch (err) {
      if (err instanceof DaemonHttpError && (err.status === 404 || err.status === 501)) {
        setErrorMsg(t('sim.unsupportedError'));
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('sim.dialogAria')}
      onClick={() => setSimModalOpen(false)}
    >
      <div className="modal-card" style={{ width: 600 }} onClick={(e) => e.stopPropagation()}>
        <div className="sidebar-title-row">
          <div className="sidebar-title" style={{ fontSize: 15 }}>
            <FlaskConical size={16} style={{ color: 'var(--green)' }} />
            <span>{t('sim.title')}</span>
            <span className="tag ok">{t('sim.badgeZeroCost')}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={t('sim.closeAria')}
            onClick={() => setSimModalOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
          {t('sim.intro', { server: serverName })}
        </div>

        <form onSubmit={(e) => void handleRun(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field-label">
            <span>{t('sim.engineLabel')}</span>
            <div className="sim-engine-grid" role="group" aria-label={t('sim.engineGroupAria')}>
              {SIM_ENGINES.map((eng) => (
                <button
                  key={eng.id}
                  type="button"
                  className={`sim-engine-btn ${engine === eng.id ? 'active' : ''}`}
                  aria-pressed={engine === eng.id}
                  onClick={() => setEngine(eng.id)}
                >
                  <strong className="mono">{eng.label}</strong>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{eng.desc}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="field-label">
            <span>{t('sim.scenarioLabel')}</span>
            <div className="sim-scenario-list" role="radiogroup" aria-label={t('sim.scenarioGroupAria')}>
              {SIM_SCENARIO_KEYS.map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  role="radio"
                  aria-checked={scenario === sc.id}
                  className={`sim-scenario-card ${scenario === sc.id ? 'active' : ''}`}
                  onClick={() => setScenario(sc.id)}
                >
                  <div className="sidebar-title-row">
                    <span style={{ fontWeight: 600, fontSize: 12.8 }}>{t(sc.titleKey)}</span>
                    <div style={{ display: 'inline-flex', gap: 5 }}>
                      <span className="tag">{t(sc.badgeKey)}</span>
                      <span className="tag mono">{sc.id}</span>
                    </div>
                  </div>
                  <div style={{ fontSize: 11.8, color: 'var(--text-secondary)', textAlign: 'left' }}>
                    {t(sc.descKey)}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <label className="field-label">
            <span>{t('sim.customNameLabel')}</span>
            <input
              className="input mono"
              placeholder="sim-perm-check"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
            />
          </label>

          {errorMsg && (
            <div style={{ fontSize: 12, color: 'var(--red)' }} role="alert">
              {errorMsg}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={() => setSimModalOpen(false)}
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              <Play size={13} />
              <span>{submitting ? t('sim.running') : t('sim.start')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
