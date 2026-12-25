import React from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Link2,
  Loader2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { BootstrapPhase } from '../types/protocol';

type StepVisualState = 'pending' | 'active' | 'done' | 'error';

function resolveStepStates(
  phase: BootstrapPhase,
  daemonRunning: boolean,
  secretaryRunning: boolean,
): [StepVisualState, StepVisualState, StepVisualState] {
  if (phase === 'checking') {
    return ['active', 'pending', 'pending'];
  }
  if (phase === 'starting_daemon') {
    return ['done', 'active', 'pending'];
  }
  if (phase === 'starting_secretary') {
    return ['done', 'done', 'active'];
  }
  if (phase === 'ready') {
    return ['done', 'done', 'done'];
  }
  if (phase === 'error') {
    if (!daemonRunning) {
      return ['done', 'error', 'pending'];
    }
    if (!secretaryRunning) {
      return ['done', 'done', 'error'];
    }
    return ['done', 'done', 'error'];
  }
  return ['pending', 'pending', 'pending'];
}

export const BootstrapStatusOverlay: React.FC = () => {
  const { t } = useI18n();
  const {
    localBootstrap,
    hasConnectedLiveServer,
    retryLocalBootstrap,
    openSettingsModal,
    enterDemoMode,
  } = useWorkbenchStore(
    useShallow((s) => ({
      localBootstrap: s.localBootstrap,
      hasConnectedLiveServer: Object.values(s.servers).some(
        (entry) =>
          entry.profile.kind !== 'demo' && entry.connectionStatus === 'connected',
      ),
      retryLocalBootstrap: s.retryLocalBootstrap,
      openSettingsModal: s.openSettingsModal,
      enterDemoMode: s.enterDemoMode,
    })),
  );

  if (
    !localBootstrap ||
    localBootstrap.phase === 'idle' ||
    localBootstrap.phase === 'ready' ||
    hasConnectedLiveServer
  ) {
    return null;
  }

  const isError = localBootstrap.phase === 'error';
  const [stepCheck, stepDaemon, stepSecretary] = resolveStepStates(
    localBootstrap.phase,
    localBootstrap.daemonRunning,
    localBootstrap.secretaryRunning,
  );

  const headline = (() => {
    switch (localBootstrap.phase) {
      case 'checking':
        return t('bootstrap.phaseChecking');
      case 'starting_daemon':
        return t('bootstrap.phaseStartingDaemon');
      case 'starting_secretary':
        return t('bootstrap.phaseStartingSecretary');
      case 'error':
        return t('bootstrap.phaseError');
      default:
        return t('bootstrap.title');
    }
  })();

  const steps: Array<{ key: string; label: string; state: StepVisualState }> = [
    { key: 'check', label: t('bootstrap.stepCheck'), state: stepCheck },
    { key: 'daemon', label: t('bootstrap.stepDaemon'), state: stepDaemon },
    { key: 'secretary', label: t('bootstrap.stepSecretary'), state: stepSecretary },
  ];

  const renderStepIcon = (state: StepVisualState) => {
    if (state === 'done') {
      return <CheckCircle2 size={15} className="bootstrap-step-icon done" />;
    }
    if (state === 'active') {
      return <Loader2 size={15} className="bootstrap-step-icon active spin" />;
    }
    if (state === 'error') {
      return <AlertTriangle size={15} className="bootstrap-step-icon error" />;
    }
    return <Circle size={15} className="bootstrap-step-icon pending" />;
  };

  return (
    <section
      className="bootstrap-overlay"
      role={isError ? 'alert' : 'status'}
      aria-live="polite"
      aria-label={t('bootstrap.ariaLabel')}
    >
      <div className={`bootstrap-card ${isError ? 'is-error' : ''}`}>
        <div className="bootstrap-header">
          <div className={`bootstrap-badge ${isError ? 'error' : 'loading'}`}>
            {isError ? (
              <AlertTriangle size={18} />
            ) : (
              <Loader2 size={18} className="spin" />
            )}
          </div>
          <div className="bootstrap-heading-copy">
            <h2 className="bootstrap-title">{headline}</h2>
            <p className="bootstrap-subtitle">
              {isError
                ? localBootstrap.error || t('bootstrap.errorFallback')
                : t('bootstrap.subtitle')}
            </p>
          </div>
        </div>

        <ol className="bootstrap-steps">
          {steps.map((step) => (
            <li key={step.key} className={`bootstrap-step ${step.state}`}>
              {renderStepIcon(step.state)}
              <span>{step.label}</span>
            </li>
          ))}
        </ol>

        {isError && localBootstrap.detail && (
          <pre className="bootstrap-detail mono">{localBootstrap.detail}</pre>
        )}

        {isError && (
          <div className="bootstrap-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void retryLocalBootstrap()}
            >
              <RefreshCw size={14} />
              <span>{t('bootstrap.retry')}</span>
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => openSettingsModal('servers')}
            >
              <Link2 size={14} />
              <span>{t('bootstrap.connectRemote')}</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => void enterDemoMode()}
            >
              <Sparkles size={14} />
              <span>{t('bootstrap.openDemo')}</span>
            </button>
          </div>
        )}
      </div>
    </section>
  );
};
