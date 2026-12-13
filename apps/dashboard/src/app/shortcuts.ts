export interface ShortcutDestination {
  key: string;
  path: string;
  label: string;
}

/** Number keys map to the top-level screens. */
export const SCREEN_SHORTCUTS: readonly ShortcutDestination[] = [
  { key: '1', path: '/overview', label: 'Overview' },
  { key: '2', path: '/performance', label: 'Performance' },
  { key: '3', path: '/workflow', label: 'Workflow' },
  { key: '4', path: '/timeline', label: 'Timeline' },
  { key: '5', path: '/settings', label: 'Settings' },
];

/** Second key after `g`. The overview screen renders the agent panels, so it is the agents screen. */
export const GO_SHORTCUTS: readonly ShortcutDestination[] = [
  { key: 'a', path: '/overview', label: 'Agents' },
  { key: 'w', path: '/workflow', label: 'Workflow' },
];

/** First visible search/filter field on the current screen. */
export const SEARCH_INPUT_SELECTOR = '[data-search-input], input[type="search"]';

/** Non-modal overlays (drawers) that Escape dismisses through their own close control. */
export const DRAWER_SELECTOR = '[data-drawer], [role="dialog"][aria-modal="true"]';
export const DRAWER_CLOSE_SELECTOR = '[data-drawer-close]';

const TEXT_INPUT_TYPES = new Set([
  '', 'text', 'search', 'email', 'url', 'tel', 'password', 'number',
  'date', 'datetime-local', 'month', 'week', 'time',
]);

/** True when a key press belongs to a field the user is typing in. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  // `isContentEditable` is missing in some environments (e.g. jsdom); the attribute is authoritative.
  const editable = target.getAttribute('contenteditable');
  if (target.isContentEditable || (editable !== null && editable.toLowerCase() !== 'false')) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  return TEXT_INPUT_TYPES.has((target as HTMLInputElement).type.toLowerCase());
}

/** Focus the current screen's search field and place the caret at its end. */
export function focusSearchInput(doc: Document): boolean {
  const input = doc.querySelector<HTMLElement>(SEARCH_INPUT_SELECTOR);
  if (!input) return false;
  input.focus();
  if (input instanceof HTMLInputElement && typeof input.setSelectionRange === 'function') {
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }
  return true;
}

/**
 * Dismiss the topmost open drawer by activating its close control. Native <dialog>
 * elements handle Escape themselves and are skipped so the browser's own cancel
 * path stays in charge of modal dialogs.
 */
export function closeOpenDrawer(doc: Document): boolean {
  const drawers = Array.from(doc.querySelectorAll<HTMLElement>(DRAWER_SELECTOR))
    .filter((element) => !(typeof HTMLDialogElement !== 'undefined' && element instanceof HTMLDialogElement))
    .filter((element) => !element.hasAttribute('hidden'));
  const drawer = drawers[drawers.length - 1];
  if (!drawer) return false;
  const close = drawer.matches(DRAWER_CLOSE_SELECTOR)
    ? drawer
    : drawer.querySelector<HTMLElement>(DRAWER_CLOSE_SELECTOR);
  if (!close) return false;
  close.click();
  return true;
}
