import type { KeyboardEvent } from 'react';

// The input and the native result buttons stay in the tab order. Only deliberate
// focus movement is handled here. Enter on a branch always uses its own button.
export function pickerKey(
  event: KeyboardEvent<HTMLElement>, input: HTMLInputElement | null, selector: string,
  clear: () => void, openUnique?: () => void,
) {
  if (!input || input.disabled || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const target = event.target as HTMLElement;
  const searching = target === input;
  if (!searching && !target.matches(selector)) return;
  if (event.key === 'Escape' && input.value) {
    event.preventDefault();
    event.stopPropagation();
    clear();
    input.focus();
  } else if (searching && event.key === 'Enter' && input.value.trim() && openUnique) {
    event.preventDefault();
    openUnique();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector));
    if (!buttons.length) return;
    const down = event.key === 'ArrowDown';
    const index = buttons.indexOf(target as HTMLButtonElement);
    const next = searching ? buttons[down ? 0 : buttons.length - 1] : buttons[index + (down ? 1 : -1)];
    event.preventDefault();
    (next ?? input).focus();
  }
}
