import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  CheckSquare,
  CornerDownLeft,
  HelpCircle,
  Loader2,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type {
  SessionDialogAnswerRequest,
  TuiDialogOption,
  TuiPromptDialog,
} from '../types/protocol';

interface AskQuestionDialogProps {
  sessionName: string;
  dialog: TuiPromptDialog;
  onAnswer: (payload: SessionDialogAnswerRequest) => Promise<void>;
}

const RECOMMENDED_RE = /(?:\(\s*Recommended\s*\)|（\s*推荐\s*）|\(\s*推荐\s*\))/i;

function isRecommendedOption(opt: TuiDialogOption): boolean {
  if (opt.is_write_in) return false;
  return Boolean(opt.recommended) || RECOMMENDED_RE.test(opt.label);
}

function formatOptionDisplayLabel(rawLabel: string, recommended: boolean): string {
  if (!recommended) return rawLabel;
  const cleaned = rawLabel
    .replace(RECOMMENDED_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || rawLabel;
}

export const AskQuestionDialog: React.FC<AskQuestionDialogProps> = ({
  sessionName,
  dialog,
  onAnswer,
}) => {
  const { t } = useI18n();
  const isMulti = Boolean(dialog.is_multi_select);

  const regularOptions = useMemo(
    () =>
      dialog.options
        .map((opt, arrayIdx) => ({
          opt,
          optionIndex: opt.index ?? arrayIdx,
          recommended: isRecommendedOption(opt),
        }))
        .filter(({ opt }) => !opt.is_write_in),
    [dialog.options],
  );

  const writeInOption = useMemo(() => {
    const idx = dialog.options.findIndex((o) => Boolean(o.is_write_in));
    if (idx >= 0) {
      return {
        option: dialog.options[idx],
        index: dialog.options[idx].index ?? idx,
      };
    }
    if (dialog.has_write_in) {
      return {
        option: null,
        index: dialog.write_in_index ?? dialog.options.length,
      };
    }
    return null;
  }, [dialog.has_write_in, dialog.options, dialog.write_in_index]);

  const questionKey = `${sessionName}::${dialog.question_index ?? 0}::${dialog.question_total ?? 0}::${dialog.title}`;

  const [submitting, setSubmitting] = useState(false);
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [writeInText, setWriteInText] = useState(dialog.write_in_draft ?? '');
  const [selectedMulti, setSelectedMulti] = useState<number[]>(() =>
    regularOptions
      .filter(({ opt }) => Boolean(opt.checked))
      .map(({ optionIndex }) => optionIndex),
  );

  const writeInInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);
  const actionGenRef = useRef(0);

  useEffect(() => {
    actionGenRef.current += 1;
    submittingRef.current = false;
    setSubmitting(false);
    setSubmittingKey(null);
    setWriteInText(dialog.write_in_draft ?? '');
    setSelectedMulti(
      regularOptions
        .filter(({ opt }) => Boolean(opt.checked))
        .map(({ optionIndex }) => optionIndex),
    );
  }, [questionKey]);

  useEffect(() => {
    if (dialog.write_in_active && writeInInputRef.current) {
      writeInInputRef.current.focus();
    }
  }, [dialog.write_in_active, questionKey]);

  const runAction = async (key: string, payload: SessionDialogAnswerRequest) => {
    if (submittingRef.current) return;
    const gen = actionGenRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmittingKey(key);
    try {
      await onAnswer(payload);
    } catch {
      // toast handled by store
    } finally {
      if (actionGenRef.current === gen) {
        submittingRef.current = false;
        setSubmitting(false);
        setSubmittingKey(null);
      }
    }
  };

  const toggleMultiOption = (optionIndex: number) => {
    if (submitting) return;
    setSelectedMulti((prev) =>
      prev.includes(optionIndex)
        ? prev.filter((i) => i !== optionIndex)
        : [...prev, optionIndex].sort((a, b) => a - b),
    );
  };

  const handleWriteInSubmit = () => {
    const trimmed = writeInText.trim();
    if (!trimmed || submitting) return;
    if (isMulti) {
      void runAction('multi-submit', {
        action: 'multi_select',
        selected_indices: selectedMulti,
        write_in_text: trimmed,
      });
    } else {
      void runAction('write-in', {
        action: 'write_in',
        text: trimmed,
        option_index: writeInOption?.index,
      });
    }
  };

  const handleMultiSubmit = () => {
    if (submitting) return;
    const trimmed = writeInText.trim();
    void runAction('multi-submit', {
      action: 'multi_select',
      selected_indices: selectedMulti,
      ...(trimmed ? { write_in_text: trimmed } : {}),
    });
  };

  const showProgress =
    typeof dialog.question_total === 'number' && dialog.question_total > 1;
  const isLastQuestion =
    !showProgress ||
    (dialog.question_index ?? 1) >= (dialog.question_total ?? 1);

  return (
    <section
      className="ask-question-dialog"
      role="region"
      aria-label={t('askDialog.ariaLabel')}
      data-session={sessionName}
    >
      <div className="ask-q-header">
        <div className="ask-q-header-left">
          <HelpCircle size={15} className="ask-q-icon" aria-hidden="true" />
          <span className="ask-q-badge">{t('askDialog.badge')}</span>
          {showProgress && (
            <span className="ask-q-progress mono" aria-label={t('askDialog.progressAria', { current: dialog.question_index ?? 1, total: dialog.question_total ?? 1 })}>
              {dialog.question_index ?? 1}/{dialog.question_total}
            </span>
          )}
          {isMulti && (
            <span className="ask-q-hint-pill">{t('askDialog.multiSelectHint')}</span>
          )}
          {submitting && (
            <span className="ask-q-submitting" role="status">
              <Loader2 size={12} className="spin" aria-hidden="true" />
              <span>{t('askDialog.submitting')}</span>
            </span>
          )}
        </div>

        <div className="ask-q-header-actions">
          {dialog.can_back && (
            <button
              type="button"
              className="btn btn-ghost btn-sm ask-q-header-btn"
              disabled={submitting}
              onClick={() => void runAction('back', { action: 'back' })}
            >
              <ArrowLeft size={12} aria-hidden="true" />
              <span>{t('askDialog.back')}</span>
            </button>
          )}
          {dialog.can_skip !== false && (
            <button
              type="button"
              className="btn btn-ghost btn-sm ask-q-header-btn ask-q-skip-btn"
              disabled={submitting}
              aria-label={t('askDialog.skipAria')}
              onClick={() => void runAction('skip', { action: 'skip' })}
            >
              <X size={12} aria-hidden="true" />
              <span>{t('askDialog.skip')}</span>
            </button>
          )}
        </div>
      </div>

      <div className="ask-q-title">{dialog.title}</div>

      {dialog.command_or_detail && (
        <div className="ask-q-detail">{dialog.command_or_detail}</div>
      )}

      <div
        className="ask-q-options"
        role={isMulti ? 'group' : 'radiogroup'}
        aria-label={dialog.title}
      >
        {regularOptions.map(({ opt, optionIndex, recommended }, pos) => {
          const isChecked = isMulti
            ? selectedMulti.includes(optionIndex)
            : Boolean(opt.checked);
          const isThisSubmitting = submittingKey === `opt-${optionIndex}`;
          const displayLabel = formatOptionDisplayLabel(opt.label, recommended);

          return (
            <button
              key={`${optionIndex}-${opt.label}`}
              type="button"
              className={`ask-q-option${recommended ? ' recommended' : ''}${isChecked ? ' checked' : ''}`}
              disabled={submitting}
              aria-pressed={isMulti ? isChecked : undefined}
              data-recommended={recommended ? 'true' : undefined}
              onClick={() => {
                if (isMulti) {
                  toggleMultiOption(optionIndex);
                } else {
                  void runAction(`opt-${optionIndex}`, {
                    action: 'select',
                    option_index: optionIndex,
                  });
                }
              }}
            >
              <span className="ask-q-option-lead" aria-hidden="true">
                {isThisSubmitting ? (
                  <Loader2 size={14} className="spin" />
                ) : isMulti ? (
                  isChecked ? (
                    <CheckSquare size={15} className="ask-q-check-icon checked" />
                  ) : (
                    <Square size={15} className="ask-q-check-icon" />
                  )
                ) : (
                  <span className="ask-q-option-num mono">{pos + 1}</span>
                )}
              </span>

              <span className="ask-q-option-body">
                <span className="ask-q-option-label-row">
                  {recommended && (
                    <span className="ask-q-rec-badge">
                      <Sparkles size={11} aria-hidden="true" />
                      <span>{t('askDialog.recommended')}</span>
                    </span>
                  )}
                  <span className="ask-q-option-label">{displayLabel}</span>
                </span>
                {opt.description && (
                  <span className="ask-q-option-desc">{opt.description}</span>
                )}
              </span>

              {!isMulti && isChecked && (
                <Check size={14} className="ask-q-selected-mark" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>

      {writeInOption && (
        <div className="ask-q-writein-row">
          <input
            ref={writeInInputRef}
            type="text"
            className="ask-q-writein-input"
            value={writeInText}
            disabled={submitting}
            placeholder={t('askDialog.writeInPlaceholder')}
            aria-label={t('askDialog.writeInAria')}
            onChange={(e) => setWriteInText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) {
                e.preventDefault();
                handleWriteInSubmit();
              } else if (e.key === 'Escape' && !writeInText) {
                e.preventDefault();
                void runAction('skip', { action: 'skip' });
              }
            }}
          />
          {!isMulti && (
            <button
              type="button"
              className="btn btn-sm ask-q-writein-send"
              disabled={submitting || !writeInText.trim()}
              aria-label={t('askDialog.writeInSubmitAria')}
              onClick={handleWriteInSubmit}
            >
              {submittingKey === 'write-in' ? (
                <Loader2 size={13} className="spin" aria-hidden="true" />
              ) : (
                <Send size={13} aria-hidden="true" />
              )}
              <span>{t('askDialog.writeInSubmit')}</span>
            </button>
          )}
        </div>
      )}

      {isMulti && (
        <div className="ask-q-multi-footer">
          <span className="ask-q-multi-count">
            {t('askDialog.selectedCount', { count: selectedMulti.length })}
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={submitting || (selectedMulti.length === 0 && !writeInText.trim())}
            onClick={handleMultiSubmit}
          >
            {submittingKey === 'multi-submit' ? (
              <Loader2 size={13} className="spin" aria-hidden="true" />
            ) : (
              <CornerDownLeft size={13} aria-hidden="true" />
            )}
            <span>
              {isLastQuestion
                ? t('askDialog.submitAll')
                : t('askDialog.submitNext')}
            </span>
          </button>
        </div>
      )}
    </section>
  );
};
