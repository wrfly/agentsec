import React from 'react';
import { ShieldAlert } from 'lucide-react';
import { useI18n } from '../i18n';
import type { TuiPromptDialog } from '../types/protocol';

interface PermissionBannerProps {
  dialog: TuiPromptDialog;
  onAction: (keys: string[]) => void;
}

export const PermissionBanner: React.FC<PermissionBannerProps> = ({
  dialog,
  onAction,
}) => {
  const { t } = useI18n();
  return (
    <div className="permission-banner" role="alert" aria-label={t('permission.bannerAria')}>
      <div className="permission-top">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
          <ShieldAlert size={16} style={{ color: 'var(--amber)' }} />
          <span>{dialog.title}</span>
          <span className="tag warn">{dialog.kind}</span>
        </div>
      </div>

      {dialog.command_or_detail && (
        <div className="permission-cmd">{dialog.command_or_detail}</div>
      )}

      <div className="permission-actions">
        {dialog.options.map((opt, idx) => {
          const btnClass =
            opt.style === 'primary' || idx === 0
              ? 'btn btn-primary btn-sm'
              : opt.style === 'danger'
                ? 'btn btn-danger btn-sm'
                : 'btn btn-sm';
          return (
            <button
              key={opt.label}
              type="button"
              className={btnClass}
              onClick={() => onAction(opt.keys)}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
};
