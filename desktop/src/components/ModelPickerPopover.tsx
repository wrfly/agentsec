import React, { useMemo, useState } from 'react';
import { Check, Cpu, Loader2, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import type { ModelCatalogItem } from '../types/protocol';

interface ThinkingLevelSpec {
  key: string;
  order: number;
  label: string;
}

const THINKING_LEVELS: Record<string, ThinkingLevelSpec> = {
  none: { key: 'none', order: 0, label: 'None' },
  off: { key: 'off', order: 1, label: 'Off' },
  minimal: { key: 'minimal', order: 2, label: 'Minimal' },
  min: { key: 'minimal', order: 2, label: 'Minimal' },
  low: { key: 'low', order: 3, label: 'Low' },
  medium: { key: 'medium', order: 4, label: 'Medium' },
  med: { key: 'medium', order: 4, label: 'Medium' },
  high: { key: 'high', order: 5, label: 'High' },
  xhigh: { key: 'xhigh', order: 6, label: 'XHigh' },
  'extra high': { key: 'xhigh', order: 6, label: 'XHigh' },
  'extra-high': { key: 'xhigh', order: 6, label: 'XHigh' },
  max: { key: 'max', order: 7, label: 'Max' },
};

const THINKING_SUFFIX_RE = /^(.+?)\s*\(([^()]+)\)\s*$/;

export interface ParsedThinkingModel {
  baseName: string;
  levelKey: string;
  levelLabel: string;
  levelOrder: number;
}

export interface ModelGridVariant {
  item: ModelCatalogItem;
  levelKey: string;
  levelLabel: string;
  levelOrder: number;
}

export interface ModelGridGroup {
  baseName: string;
  variants: ModelGridVariant[];
}

export interface GroupedModelCatalog {
  groups: ModelGridGroup[];
  standalone: ModelCatalogItem[];
}

/**
 * Parse `<Model Base> (<Thinking Level>)` labels into a family + canonical thinking level.
 * Returns null for non-thinking parenthetical labels such as `Orchestrator (Neon)`,
 * `Claude Opus (Opus 5.5)`, `Auto (default)`, or `Gemini 4 Neon (1M High)`.
 */
export function parseThinkingModelLabel(rawLabel: string): ParsedThinkingModel | null {
  const trimmed = (rawLabel || '').trim();
  const match = trimmed.match(THINKING_SUFFIX_RE);
  if (!match) return null;
  const baseName = match[1].trim();
  const suffix = match[2].trim().toLowerCase();
  if (!baseName) return null;
  const spec = THINKING_LEVELS[suffix];
  if (!spec) return null;
  return {
    baseName,
    levelKey: spec.key,
    levelLabel: spec.label,
    levelOrder: spec.order,
  };
}

export function isModelItemActive(
  item: ModelCatalogItem,
  activeModel: string,
): boolean {
  const normActive = (activeModel || '').trim().toLowerCase();
  if (!normActive) {
    return item.id.toLowerCase() === 'default';
  }
  return (
    normActive === item.id.toLowerCase() ||
    normActive === item.label.toLowerCase()
  );
}

/**
 * Group engine model candidates into:
 * - `groups`: 2D Model × Thinking Level matrix rows (preserving catalog order for families,
 *   sorting thinking tiers ascending: Minimal -> Low -> Medium -> High -> XHigh -> Max)
 * - `standalone`: plain models without a recognized thinking-level suffix
 */
export function groupModelsByThinkingLevel(
  models: ModelCatalogItem[],
): GroupedModelCatalog {
  const groupOrder: string[] = [];
  const groupMap = new Map<string, ModelGridGroup>();
  const standalone: ModelCatalogItem[] = [];

  for (const item of models) {
    const parsed = parseThinkingModelLabel(item.label || item.id);
    if (!parsed) {
      standalone.push(item);
      continue;
    }
    const familyKey = parsed.baseName.toLowerCase();
    let group = groupMap.get(familyKey);
    if (!group) {
      group = {
        baseName: parsed.baseName,
        variants: [],
      };
      groupMap.set(familyKey, group);
      groupOrder.push(familyKey);
    }
    group.variants.push({
      item,
      levelKey: parsed.levelKey,
      levelLabel: parsed.levelLabel,
      levelOrder: parsed.levelOrder,
    });
  }

  const groups: ModelGridGroup[] = groupOrder.map((key) => {
    const group = groupMap.get(key)!;
    return {
      baseName: group.baseName,
      variants: [...group.variants].sort(
        (a, b) => a.levelOrder - b.levelOrder,
      ),
    };
  });

  return { groups, standalone };
}

/**
 * Resolve which variant to switch to when clicking a model family name:
 * 1. Currently active variant in this family (if any)
 * 2. Variant matching the currently active model's thinking level (if supported by this family)
 * 3. Family's `is_default` variant (if marked)
 * 4. High -> Medium -> first available variant
 */
export function pickFamilyDefaultVariant(
  group: ModelGridGroup,
  activeModel: string,
  allGroups?: ModelGridGroup[],
): ModelGridVariant {
  const currentInGroup = group.variants.find((v) =>
    isModelItemActive(v.item, activeModel),
  );
  if (currentInGroup) return currentInGroup;

  let activeLevelKey: string | null = null;
  if (allGroups) {
    for (const g of allGroups) {
      const hit = g.variants.find((v) => isModelItemActive(v.item, activeModel));
      if (hit) {
        activeLevelKey = hit.levelKey;
        break;
      }
    }
  }
  if (!activeLevelKey) {
    activeLevelKey = parseThinkingModelLabel(activeModel)?.levelKey ?? null;
  }
  if (activeLevelKey) {
    const matchedTier = group.variants.find((v) => v.levelKey === activeLevelKey);
    if (matchedTier) return matchedTier;
  }

  const defaultVariant = group.variants.find((v) => v.item.is_default);
  if (defaultVariant) return defaultVariant;

  const highVariant = group.variants.find((v) => v.levelKey === 'high');
  if (highVariant) return highVariant;

  const medVariant = group.variants.find((v) => v.levelKey === 'medium');
  if (medVariant) return medVariant;

  return group.variants[0];
}

export interface ModelPickerPopoverPosition {
  width: number;
  left: number;
  bottom: number;
  maxHeight: number;
}

export function computeModelPickerPopoverPosition(
  rect: Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left' | 'width' | 'height'>,
  viewportWidth: number,
  viewportHeight: number,
): ModelPickerPopoverPosition {
  const vw = viewportWidth > 0 ? viewportWidth : 1200;
  const vh = viewportHeight > 0 ? viewportHeight : 800;
  const edgePad = 12;
  const topSafe = 40; // Clears 36px Electron window titlebar + 4px margin
  const gap = 8;
  const width = Math.max(160, Math.min(460, vw - edgePad * 2));
  const usableHeight = Math.max(120, Math.floor(vh - topSafe - edgePad));
  const hasValidRect =
    rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.right > 0;

  if (!hasValidRect) {
    const maxHeight = Math.min(440, usableHeight, Math.max(180, Math.floor(vh - 96)));
    const maxBottom = Math.max(edgePad, vh - topSafe - maxHeight);
    return {
      width,
      left: Math.max(edgePad, vw - width - edgePad),
      bottom: Math.max(edgePad, Math.min(56, maxBottom)),
      maxHeight,
    };
  }

  const left = Math.max(edgePad, Math.min(rect.right - width, vw - width - edgePad));
  const availAbove = Math.floor(rect.top - topSafe - gap);
  const maxHeight = Math.min(440, usableHeight, Math.max(180, availAbove));
  const rawBottom = vh - rect.top + gap;
  const maxBottom = Math.max(edgePad, vh - topSafe - maxHeight);
  const bottom = Math.max(edgePad, Math.min(rawBottom, maxBottom));
  return { width, left, bottom, maxHeight };
}

export interface ModelPickerPopoverProps {
  activeEngine: string;
  activeModel: string;
  models: ModelCatalogItem[];
  loading: boolean;
  hasDynamicCatalog: boolean;
  switching: boolean;
  onRefresh: () => void;
  onSelectModel: (modelId: string) => void;
  popoverRef?: React.Ref<HTMLDivElement>;
  popoverStyle?: React.CSSProperties;
  popoverClassName?: string;
}

export const ModelPickerPopover: React.FC<ModelPickerPopoverProps> = ({
  activeEngine,
  activeModel,
  models,
  loading,
  hasDynamicCatalog,
  switching,
  onRefresh,
  onSelectModel,
  popoverRef,
  popoverStyle,
  popoverClassName,
}) => {
  const { t } = useI18n();
  const [customModelInput, setCustomModelInput] = useState('');

  const filterNeedle = customModelInput.trim().toLowerCase();

  const visibleModels = useMemo(() => {
    if (!filterNeedle) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(filterNeedle) ||
        m.label.toLowerCase().includes(filterNeedle),
    );
  }, [models, filterNeedle]);

  const fullCatalogGrouped = useMemo(
    () => groupModelsByThinkingLevel(models),
    [models],
  );

  const { groups, standalone } = useMemo(
    () => groupModelsByThinkingLevel(visibleModels),
    [visibleModels],
  );

  const hasGroups = groups.length > 0;
  const hasStandalone = standalone.length > 0;

  return (
    <div
      ref={popoverRef}
      className={`chrome-more-popover model-picker-popover${
        popoverClassName ? ` ${popoverClassName}` : ''
      }`}
      style={popoverStyle}
      role="menu"
      aria-label={t('topbar.modelMenuAria')}
    >
      <div className="model-picker-header">
        <span>{t('topbar.modelMenuTitle')}</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span className="tag mono">{activeEngine}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: '2px 4px' }}
            aria-label={t('topbar.modelRefreshAria')}
            title={t('topbar.modelRefreshTitle')}
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={11} />
          </button>
        </span>
      </div>

      {loading && !hasDynamicCatalog && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 8px',
            fontSize: 11.5,
            color: 'var(--text-muted)',
          }}
        >
          <Loader2 size={12} />
          <span>{t('topbar.modelLoading', { engine: activeEngine })}</span>
        </div>
      )}

      <div className="model-picker-list">
        {hasGroups && (
          <div className="model-grid" data-testid="model-picker-grid">
            <div className="model-grid-header" aria-hidden="true">
              <span>{t('topbar.modelGridModelCol')}</span>
              <span>{t('topbar.modelGridThinkingCol')}</span>
            </div>

            {groups.map((group) => {
              const activeVariant = group.variants.find((v) =>
                isModelItemActive(v.item, activeModel),
              );
              const isFamilyActive = Boolean(activeVariant);
              const targetVariant = pickFamilyDefaultVariant(
                group,
                activeModel,
                fullCatalogGrouped.groups,
              );

              return (
                <div
                  key={group.baseName}
                  className={`model-grid-row ${isFamilyActive ? 'active' : ''}`}
                  data-testid="model-grid-row"
                  data-model-family={group.baseName}
                >
                  <button
                    type="button"
                    className={`model-grid-name-btn ${isFamilyActive ? 'active' : ''}`}
                    disabled={switching}
                    title={t('topbar.modelSwitchFamilyTitle', {
                      model: targetVariant.item.label,
                    })}
                    onClick={() => onSelectModel(targetVariant.item.id)}
                  >
                    <Cpu size={12} className="model-grid-cpu-icon" aria-hidden="true" />
                    <span className="model-grid-name-text">{group.baseName}</span>
                  </button>

                  <div
                    className="model-grid-tiers"
                    role="group"
                    aria-label={group.baseName}
                  >
                    {group.variants.map((variant) => {
                      const isCurrent = isModelItemActive(variant.item, activeModel);
                      return (
                        <button
                          key={variant.item.id}
                          type="button"
                          role="menuitem"
                          aria-label={variant.item.label}
                          aria-current={isCurrent ? 'true' : undefined}
                          className={`model-tier-pill ${isCurrent ? 'active' : ''} ${
                            variant.item.is_default && !isCurrent ? 'is-default' : ''
                          }`}
                          disabled={switching}
                          title={variant.item.id}
                          onClick={() => onSelectModel(variant.item.id)}
                        >
                          {isCurrent && (
                            <Check
                              size={10}
                              className="model-tier-check"
                              aria-hidden="true"
                            />
                          )}
                          <span>{variant.levelLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {hasGroups && hasStandalone && <div className="chrome-menu-divider" />}

        {hasStandalone && (
          <div className="model-picker-standalone" data-testid="model-picker-standalone">
            {standalone.map((preset) => {
              const isCurrent = isModelItemActive(preset, activeModel);
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitem"
                  className={`chrome-menu-item ${isCurrent ? 'active' : ''}`}
                  disabled={switching}
                  title={preset.id}
                  onClick={() => onSelectModel(preset.id)}
                >
                  <span className="chrome-menu-left">
                    <Cpu size={12} style={{ opacity: 0.75, flexShrink: 0 }} />
                    <span className="model-picker-item-label">{preset.label}</span>
                  </span>
                  <span className="chrome-menu-right">
                    {preset.is_default && !isCurrent && (
                      <span className="tag" style={{ fontSize: 10 }}>
                        {t('common.default')}
                      </span>
                    )}
                    {isCurrent && (
                      <Check
                        size={13}
                        style={{ color: 'var(--accent)', flexShrink: 0 }}
                      />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {!hasGroups && !hasStandalone && filterNeedle && (
          <div className="model-picker-empty" data-testid="model-picker-empty">
            {t('topbar.modelFilterEmpty')}
          </div>
        )}
      </div>

      <div className="chrome-menu-divider" />

      <form
        className="model-picker-custom"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = customModelInput.trim();
          if (trimmed) {
            onSelectModel(trimmed);
          }
        }}
      >
        <input
          className="input model-picker-custom-input"
          aria-label={t('topbar.modelCustomAria')}
          placeholder={t('topbar.modelCustomPlaceholder')}
          value={customModelInput}
          disabled={switching}
          onChange={(e) => setCustomModelInput(e.target.value)}
        />
        <button
          type="submit"
          className="btn btn-sm btn-primary model-picker-submit-btn"
          disabled={switching || !customModelInput.trim()}
        >
          {t('common.switch')}
        </button>
      </form>
    </div>
  );
};
