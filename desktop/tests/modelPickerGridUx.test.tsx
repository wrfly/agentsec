import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  ModelPickerPopover,
  groupModelsByThinkingLevel,
  parseThinkingModelLabel,
  pickFamilyDefaultVariant,
} from '../src/components/ModelPickerPopover';
import { useI18nStore } from '../src/i18n';
import type { ModelCatalogItem } from '../src/types/protocol';

const SAMPLE_AGY_MODELS: ModelCatalogItem[] = [
  { id: 'Gemini Neon (High)', label: 'Gemini Neon (High)', is_default: true },
  { id: 'Gemini Neon (XHigh)', label: 'Gemini Neon (XHigh)', is_default: false },
  { id: 'Gemini Neon (Medium)', label: 'Gemini Neon (Medium)', is_default: false },
  { id: 'Gemini Neon (Low)', label: 'Gemini Neon (Low)', is_default: false },
  { id: 'Gemini Carbon (High)', label: 'Gemini Carbon (High)', is_default: false },
  { id: 'Gemini Carbon (Low)', label: 'Gemini Carbon (Low)', is_default: false },
  { id: 'Gemini Carbon (Medium)', label: 'Gemini Carbon (Medium)', is_default: false },
  { id: 'Gemini Helium (XHigh)', label: 'Gemini Helium (XHigh)', is_default: false },
  { id: 'Gemini Helium (High)', label: 'Gemini Helium (High)', is_default: false },
  { id: 'Gemini Hydrogen (Minimal)', label: 'Gemini Hydrogen (Minimal)', is_default: false },
  { id: 'Gemini Hydrogen (Max)', label: 'Gemini Hydrogen (Max)', is_default: false },
  { id: 'Orchestrator (Neon)', label: 'Orchestrator (Neon)', is_default: false },
  { id: 'Orchestrator (Carbon)', label: 'Orchestrator (Carbon)', is_default: false },
  { id: 'opus', label: 'Claude Opus (Opus 5.5)', is_default: false },
  { id: 'sonnet', label: 'Claude Sonnet', is_default: false },
  { id: 'default', label: '默认 (default)', is_default: false },
];

describe('Model × Thinking Level 2D Matrix Picker', () => {
  beforeEach(() => {
    useI18nStore.getState().resetI18nState();
  });

  afterEach(() => {
    useI18nStore.getState().resetI18nState();
  });

  it('parses thinking-level suffixes accurately and ignores non-level parentheses', () => {
    expect(parseThinkingModelLabel('Gemini Neon (Low)')).toEqual({
      baseName: 'Gemini Neon',
      levelKey: 'low',
      levelLabel: 'Low',
      levelOrder: 3,
    });
    expect(parseThinkingModelLabel('Gemini Neon (XHigh)')).toEqual({
      baseName: 'Gemini Neon',
      levelKey: 'xhigh',
      levelLabel: 'XHigh',
      levelOrder: 6,
    });
    expect(parseThinkingModelLabel('Gemini Hydrogen (Minimal)')).toEqual({
      baseName: 'Gemini Hydrogen',
      levelKey: 'minimal',
      levelLabel: 'Minimal',
      levelOrder: 2,
    });
    expect(parseThinkingModelLabel('Gemini Hydrogen (Max)')).toEqual({
      baseName: 'Gemini Hydrogen',
      levelKey: 'max',
      levelLabel: 'Max',
      levelOrder: 7,
    });

    // Non-thinking-level parentheses must remain standalone models
    expect(parseThinkingModelLabel('Orchestrator (Neon)')).toBeNull();
    expect(parseThinkingModelLabel('Orchestrator (Carbon)')).toBeNull();
    expect(parseThinkingModelLabel('Claude Opus (Opus 5.5)')).toBeNull();
    expect(parseThinkingModelLabel('Auto (default)')).toBeNull();
    expect(parseThinkingModelLabel('Gemini 4 Neon (1M High)')).toBeNull();
    expect(parseThinkingModelLabel('Claude Sonnet')).toBeNull();
  });

  it('groups models into a 2D matrix with logical ascending thinking levels and preserves standalone models below', () => {
    const { groups, standalone } = groupModelsByThinkingLevel(SAMPLE_AGY_MODELS);

    expect(groups.map((g) => g.baseName)).toEqual([
      'Gemini Neon',
      'Gemini Carbon',
      'Gemini Helium',
      'Gemini Hydrogen',
    ]);
    expect(groups[0].variants.map((v) => v.levelLabel)).toEqual([
      'Low',
      'Medium',
      'High',
      'XHigh',
    ]);
    expect(groups[1].variants.map((v) => v.levelLabel)).toEqual([
      'Low',
      'Medium',
      'High',
    ]);
    expect(groups[2].variants.map((v) => v.levelLabel)).toEqual(['High', 'XHigh']);
    expect(groups[3].variants.map((v) => v.levelLabel)).toEqual(['Minimal', 'Max']);

    expect(standalone.map((m) => m.label)).toEqual([
      'Orchestrator (Neon)',
      'Orchestrator (Carbon)',
      'Claude Opus (Opus 5.5)',
      'Claude Sonnet',
      '默认 (default)',
    ]);

    // Picking family default matches active thinking level when supported, else is_default / High / first
    expect(
      pickFamilyDefaultVariant(groups[1], 'Gemini Neon (Medium)', groups).item.id,
    ).toBe('Gemini Carbon (Medium)');
    expect(
      pickFamilyDefaultVariant(groups[0], 'Orchestrator (Neon)', groups).item.id,
    ).toBe('Gemini Neon (High)');
    expect(
      pickFamilyDefaultVariant(groups[3], 'Orchestrator (Neon)', groups).item.id,
    ).toBe('Gemini Hydrogen (Minimal)');
  });

  it('renders 2D model x thinking grid, highlights active tier, emits full model id on pill or family click, keeps non-level models standalone, filters live, and prevents submit button wrapping', () => {
    const onSelectModel = vi.fn();
    const onRefresh = vi.fn();

    render(
      <ModelPickerPopover
        activeEngine="agy"
        activeModel="Gemini Neon (High)"
        models={SAMPLE_AGY_MODELS}
        loading={false}
        hasDynamicCatalog={true}
        switching={false}
        onRefresh={onRefresh}
        onSelectModel={onSelectModel}
      />,
    );

    const grid = screen.getByTestId('model-picker-grid');
    const rows = within(grid).getAllByTestId('model-grid-row');
    expect(rows.map((r) => r.dataset.modelFamily)).toEqual([
      'Gemini Neon',
      'Gemini Carbon',
      'Gemini Helium',
      'Gemini Hydrogen',
    ]);

    // First row renders Low -> Medium -> High -> XHigh in ascending order
    const neonRow = rows[0];
    const neonPills = within(neonRow).getAllByRole('menuitem');
    expect(neonPills.map((p) => p.textContent?.trim())).toEqual([
      'Low',
      'Medium',
      'High',
      'XHigh',
    ]);

    // Active model + level is highlighted with aria-current and active class
    const activePill = within(neonRow).getByRole('menuitem', {
      name: 'Gemini Neon (High)',
    });
    expect(activePill).toHaveClass('active');
    expect(activePill).toHaveAttribute('aria-current', 'true');

    // Clicking a thinking-level pill passes the exact full model name/ID to backend
    fireEvent.click(
      within(neonRow).getByRole('menuitem', { name: 'Gemini Neon (XHigh)' }),
    );
    expect(onSelectModel).toHaveBeenLastCalledWith('Gemini Neon (XHigh)');

    // Clicking another family's base name switches to that family's matching current/default tier (High)
    const carbonRow = rows[1];
    fireEvent.click(within(carbonRow).getByRole('button', { name: 'Gemini Carbon' }));
    expect(onSelectModel).toHaveBeenLastCalledWith('Gemini Carbon (High)');

    // Non-thinking-level models remain in standalone single-line section below the matrix
    const standaloneBox = screen.getByTestId('model-picker-standalone');
    expect(
      within(standaloneBox).getByRole('menuitem', { name: 'Orchestrator (Neon)' }),
    ).toBeInTheDocument();
    expect(
      within(standaloneBox).getByRole('menuitem', { name: 'Claude Opus (Opus 5.5)' }),
    ).toBeInTheDocument();
    expect(
      within(standaloneBox).getByRole('menuitem', { name: 'Claude Sonnet' }),
    ).toBeInTheDocument();

    fireEvent.click(
      within(standaloneBox).getByRole('menuitem', { name: 'Orchestrator (Neon)' }),
    );
    expect(onSelectModel).toHaveBeenLastCalledWith('Orchestrator (Neon)');

    // Bottom search input filters BOTH matrix and standalone list by family name or full name
    const searchInput = screen.getByLabelText('自定义模型名');
    fireEvent.change(searchInput, { target: { value: 'Neon' } });
    const filteredRows = within(screen.getByTestId('model-picker-grid')).getAllByTestId(
      'model-grid-row',
    );
    expect(filteredRows.map((r) => r.dataset.modelFamily)).toEqual(['Gemini Neon']);
    expect(
      within(screen.getByTestId('model-picker-standalone')).getByRole('menuitem', {
        name: 'Orchestrator (Neon)',
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('menuitem', { name: 'Claude Sonnet' }),
    ).not.toBeInTheDocument();

    // Filtering by full name narrows to the exact single tier pill
    fireEvent.change(searchInput, { target: { value: 'Gemini Helium (XHigh)' } });
    expect(
      within(screen.getByTestId('model-picker-grid')).getAllByRole('menuitem'),
    ).toHaveLength(1);
    expect(
      screen.getByRole('menuitem', { name: 'Gemini Helium (XHigh)' }),
    ).toBeInTheDocument();

    // Filtering to an unmatched custom model shows empty hint and still allows submitting custom model
    fireEvent.change(searchInput, { target: { value: 'my-custom-model-v2' } });
    expect(screen.getByTestId('model-picker-empty')).toBeInTheDocument();
    const submitBtn = screen.getByRole('button', { name: '切换' });
    expect(submitBtn).toHaveClass('model-picker-submit-btn');
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);
    expect(onSelectModel).toHaveBeenLastCalledWith('my-custom-model-v2');

    // Verify theme.css enforces white-space: nowrap & flex-shrink: 0 on submit button so "切换" never wraps into 2 lines,
    // widened popover width min(460px, calc(100vw - 24px)), and single-row nowrap tier container
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/theme.css'),
      'utf-8',
    );
    expect(css).toMatch(
      /\.model-picker-submit-btn\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s,
    );
    expect(css).toMatch(
      /\.chrome-more-popover\.model-picker-popover\s*\{[^}]*width:\s*min\(460px,\s*calc\(100vw - 24px\)\);[^}]*max-width:\s*calc\(100vw - 24px\);/s,
    );
    const tiersRule = css.match(/\.model-grid-tiers\s*\{[^}]*\}/s)?.[0] ?? '';
    expect(tiersRule).toMatch(/flex-wrap:\s*nowrap;/);
    expect(tiersRule).toMatch(/flex-shrink:\s*0;/);
  });
});
