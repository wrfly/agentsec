import type React from 'react';
import { getDesktopBridge } from '../api/bridge';

const INTERACTIVE_TAGS = new Set([
  'BUTTON',
  'A',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'LABEL',
  'SUMMARY',
]);

const INTERACTIVE_ROLES = new Set([
  'button',
  'tab',
  'link',
  'textbox',
  'combobox',
  'listbox',
  'menuitem',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
]);

function isInteractiveElement(el: Element): boolean {
  if (INTERACTIVE_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }
  const role = el.getAttribute('role')?.toLowerCase();
  if (role && INTERACTIVE_ROLES.has(role)) {
    return true;
  }
  if (
    el.getAttribute('data-no-window-dblclick') === 'true' ||
    el.getAttribute('data-window-interactive') === 'true'
  ) {
    return true;
  }
  const contentEditable = el.getAttribute('contenteditable');
  if (contentEditable === '' || contentEditable === 'true') {
    return true;
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return true;
  }
  return false;
}

/**
 * Returns true when a double-click inside a titlebar or topbar landed on blank
 * or non-interactive header area (and not on buttons, tabs, links, inputs, etc.).
 */
export function shouldToggleMaximizeOnDoubleClick(
  event: Pick<MouseEvent, 'button' | 'target' | 'currentTarget'>,
): boolean {
  if (event.button !== 0) {
    return false;
  }

  const boundary = event.currentTarget instanceof Element ? event.currentTarget : null;
  let current: Element | null =
    event.target instanceof Element
      ? event.target
      : event.target instanceof Node
        ? event.target.parentElement
        : null;

  while (current && current !== boundary) {
    if (isInteractiveElement(current)) {
      return false;
    }
    current = current.parentElement;
  }

  return true;
}

/**
 * Shared React `onDoubleClick` handler for window titlebar and workspace topbar.
 */
export function handleTitlebarDoubleClick(
  event: React.MouseEvent<HTMLElement>,
  onStateChange?: (maximized: boolean) => void,
): void {
  if (!shouldToggleMaximizeOnDoubleClick(event)) {
    return;
  }

  const bridge = getDesktopBridge();
  if (typeof bridge.toggleMaximizeWindow !== 'function') {
    return;
  }

  try {
    window.getSelection?.()?.removeAllRanges();
  } catch {
    // ignore selection cleanup errors
  }

  void Promise.resolve(bridge.toggleMaximizeWindow({ source: 'dblclick' }))
    .then((res) => {
      if (res && typeof res.maximized === 'boolean') {
        onStateChange?.(res.maximized);
      }
    })
    .catch(() => {
      // ignore IPC failure when window is closing or unavailable
    });
}
