import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { useI18nStore } from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import { useWorkbenchStore } from '../src/store/workbenchStore';

describe('Desktop 4-language i18n & Settings Language Management UX', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().resetI18nState();
    useReviewStore.getState().resetAll();
  });

  afterEach(() => {
    useI18nStore.getState().resetI18nState();
    vi.restoreAllMocks();
  });

  it('switches UI live across zh-CN, en, fr, and ru from Settings -> Appearance -> Language', async () => {
    render(<App />);

    await screen.findByRole('heading', { name: '并行战线总览' });
    expect(document.documentElement.lang).toBe('zh-CN');

    // Open Settings modal via BottomStatusBar button
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const dialog = await screen.findByRole('dialog', { name: '设置中心' });
    const langSelect = within(dialog).getByLabelText('界面语言选择') as HTMLSelectElement;
    expect(langSelect.value).toBe('zh-CN');

    // Switch to English
    fireEvent.change(langSelect, { target: { value: 'en' } });
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('en');
    });
    expect(screen.getByRole('dialog', { name: 'Settings Center' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Chat' })).toBeInTheDocument();
    expect(screen.getByText('Decision Queue')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();

    // Switch to French
    const langSelectEn = screen.getByLabelText('Interface language') as HTMLSelectElement;
    fireEvent.change(langSelectEn, { target: { value: 'fr' } });
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('fr');
    });
    expect(screen.getByRole('dialog', { name: 'Centre de paramètres' })).toBeInTheDocument();
    expect(screen.getByText('File de décisions')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Envoyer' })).toBeInTheDocument();

    // Switch to Russian
    const langSelectFr = screen.getByLabelText("Langue de l'interface") as HTMLSelectElement;
    fireEvent.change(langSelectFr, { target: { value: 'ru' } });
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('ru');
    });
    expect(screen.getByRole('dialog', { name: 'Центр настроек' })).toBeInTheDocument();
    expect(screen.getByText('Очередь решений')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отправить' })).toBeInTheDocument();
  });

  it('exports JSON template, imports custom language pack with fallback, and supports built-in partial override + delete', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-locale-url');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    render(<App />);
    await screen.findByRole('heading', { name: '并行战线总览' });

    useWorkbenchStore.getState().openSettingsModal('appearance');
    const dialog = await screen.findByRole('dialog', { name: '设置中心' });

    // 1. Export JSON template
    fireEvent.click(within(dialog).getByRole('button', { name: '导出 JSON 模板' }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('agentsec-locale-zh-CN.json');

    // 2. Open Import panel & test invalid JSON validation error
    fireEvent.click(within(dialog).getByRole('button', { name: '导入 / 自定义映射' }));
    const form = within(dialog).getByTestId('language-import-form');
    fireEvent.change(within(form).getByPlaceholderText('如 ja、zh-CN-ops 或 en'), {
      target: { value: 'ja' },
    });
    fireEvent.change(within(form).getByPlaceholderText(/topbar\.tabStream/), {
      target: { value: '{broken json' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存语言包' }));
    expect(within(form).getByRole('alert')).toHaveTextContent(/JSON 格式无效/);

    // 3. Import valid partial custom pack `ja` based on `en`
    fireEvent.change(within(form).getByPlaceholderText('如 日本語 或 简体中文（自定义）'), {
      target: { value: '日本語' },
    });
    fireEvent.change(within(form).getByPlaceholderText(/topbar\.tabStream/), {
      target: {
        value: JSON.stringify({
          'composer.send': '送信する',
          'inspector.decisionsTitle': '決定キュー',
        }),
      },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存语言包' }));

    await waitFor(() => {
      expect(useI18nStore.getState().locale).toBe('ja');
    });
    // Custom keys rendered in Japanese
    expect(screen.getByRole('button', { name: '送信する' })).toBeInTheDocument();
    expect(screen.getByText('決定キュー')).toBeInTheDocument();
    // Unmapped keys automatically fall back to baseLocale ('en')
    expect(screen.getByRole('tab', { name: 'Chat' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Settings Center' })).toBeInTheDocument();

    // 4. Apply partial override directly onto built-in `en`
    fireEvent.click(screen.getByRole('button', { name: 'Import / Custom Mapping' }));
    const form2 = screen.getByTestId('language-import-form');
    fireEvent.change(within(form2).getByPlaceholderText('e.g. ja, en-custom, or en'), {
      target: { value: 'en' },
    });
    fireEvent.change(within(form2).getByPlaceholderText(/topbar\.tabStream/), {
      target: {
        value: JSON.stringify({
          'composer.send': 'Dispatch Now',
        }),
      },
    });
    fireEvent.click(within(form2).getByRole('button', { name: 'Save Language Pack' }));

    await waitFor(() => {
      expect(useI18nStore.getState().locale).toBe('en');
    });
    expect(screen.getByRole('button', { name: 'Dispatch Now' })).toBeInTheDocument();
    // Other English strings stay untouched
    expect(screen.getByText('Decision Queue')).toBeInTheDocument();

    // 5. Delete built-in `en` override -> cleanly restores original `Send`
    fireEvent.click(screen.getByRole('button', { name: 'Delete custom language pack en' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    });

    // 6. Sync button in demo/offline mode degrades gracefully without error
    fireEvent.click(screen.getByRole('button', { name: 'Sync ~/.agentsec/locales/' }));
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/local packs/i);
    });
  });
});
