// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { useState } from 'react';
import { SCHEMA_VERSION } from '@aidash/contracts';
import type { DashboardSnapshot } from '@aidash/contracts';
import { AppShell } from '../../src/app/AppShell';
import { closeOpenDrawer, isTypingTarget } from '../../src/app/shortcuts';

// uPlot reads matchMedia at import time; jsdom has none.
vi.hoisted(() => Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }),
}));

// Only the timeline screen is exercised here; the other screens keep the shell test fast.
vi.mock('../../src/screens/overview', () => ({ Overview: () => null }));
vi.mock('../../src/screens/performance', () => ({ Performance: () => null }));
vi.mock('../../src/screens/workflow', () => ({ Workflow: () => null }));
vi.mock('../../src/screens/settings', () => ({ DashboardSettingsScreen: () => null }));
vi.mock('../../src/screens/pair', () => ({ Pair: () => null }));
vi.mock('../../src/screens/agent', () => ({ Agent: () => null }));

// Charts need uPlot; the search field and event list do not.
vi.mock('../../src/components/charts/Donut', () => ({ Donut: () => null }));
vi.mock('../../src/screens/timeline/MinuteChart', () => ({ MinuteChart: () => null }));

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('../../src/store', () => ({
  useDashboard: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector(store.state),
    { getState: () => store.state },
  ),
}));

const drawer = vi.hoisted(() => ({ initiallyOpen: false }));

/** A minimal open drawer: Escape must activate its real close control. */
function DrawerHarness() {
  const [open, setOpen] = useState(drawer.initiallyOpen);
  if (!open) return null;
  return (
    <div data-drawer role="dialog" aria-modal="true" aria-label="Session detail">
      <button type="button" data-drawer-close onClick={() => setOpen(false)}>Close drawer</button>
    </div>
  );
}

function emptySnapshot(): DashboardSnapshot {
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: 'demo',
    asOf: '2026-12-12T10:00:00.000Z',
    throughHostSequence: 0,
    workSession: null,
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents: [],
    groups: [],
    panels: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
  };
}

function storeState(): Record<string, unknown> {
  return {
    snapshot: emptySnapshot(),
    events: [],
    privacyMode: false,
    connection: 'connected',
    hasGap: false,
    setGap: () => undefined,
    projectId: null,
    selectProject: () => undefined,
    setPrivacyMode: () => undefined,
    applySettingsPanels: () => undefined,
    applyOverviewPanelCount: () => undefined,
    applyAgentRoles: () => undefined,
    applyAttentionNotifications: () => undefined,
  };
}

let container!: HTMLDivElement;
let root!: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  drawer.initiallyOpen = false;
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

async function mountApp(path: string): Promise<void> {
  window.history.replaceState(null, '', path);
  store.state = storeState();
  await act(async () => {
    root.render(
      <>
        <AppShell />
        <DrawerHarness />
      </>,
    );
  });
}

/** Dispatch a key from a real element so it bubbles to window exactly like a user's keypress. */
async function press(
  key: string,
  init: KeyboardEventInit = {},
  target: EventTarget = document.body,
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

function helpDialog(): HTMLDialogElement | null {
  return document.querySelector<HTMLDialogElement>('dialog.shortcut-help');
}

function helpOpen(): boolean {
  const dialog = helpDialog();
  return Boolean(dialog && (dialog.open || dialog.hasAttribute('open')));
}

function searchInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('#tl-search');
  if (!input) throw new Error('timeline search input is not rendered');
  return input;
}

describe('global keyboard shortcuts in the app shell', () => {
  it('switches screens with the number keys and records history entries', async () => {
    await mountApp('/timeline');

    await press('1');
    expect(window.location.pathname).toBe('/overview');

    await press('2');
    expect(window.location.pathname).toBe('/performance');

    await press('3');
    expect(window.location.pathname).toBe('/workflow');

    await press('4');
    expect(window.location.pathname).toBe('/timeline');

    await press('5');
    expect(window.location.pathname).toBe('/settings');
  });

  it('uses the g prefix for agents and workflow', async () => {
    await mountApp('/timeline');

    await press('g');
    await press('w');
    expect(window.location.pathname).toBe('/workflow');

    await press('g');
    await press('a');
    expect(window.location.pathname).toBe('/overview');
  });

  it('focuses the real timeline search field with slash', async () => {
    await mountApp('/timeline');
    const input = searchInput();
    expect(document.activeElement).not.toBe(input);

    await press('/');

    expect(document.activeElement).toBe(input);
  });

  it('ignores shortcuts while typing in the focused search field', async () => {
    await mountApp('/timeline');
    const input = searchInput();
    input.focus();
    expect(document.activeElement).toBe(input);

    await press('2', {}, input);
    await press('?', { shiftKey: true }, input);

    expect(window.location.pathname).toBe('/timeline');
    expect(helpOpen()).toBe(false);
  });

  it('opens the shortcut help overlay with question mark and closes it once on Escape', async () => {
    await mountApp('/timeline');
    expect(helpOpen()).toBe(false);

    await press('?', { shiftKey: true });
    expect(helpOpen()).toBe(true);

    const dialog = helpDialog();
    if (!dialog) throw new Error('shortcut help dialog is not rendered');
    const close = typeof dialog.close === 'function' ? vi.spyOn(dialog, 'close') : null;

    const escape = await press('Escape');
    expect(helpOpen()).toBe(false);
    if (close) expect(close).toHaveBeenCalledTimes(1);
    expect(escape.defaultPrevented).toBe(true);
  });

  it('closes an open drawer with Escape', async () => {
    drawer.initiallyOpen = true;
    await mountApp('/timeline');
    expect(document.querySelector('[data-drawer]')).not.toBeNull();

    const escape = await press('Escape');

    expect(document.querySelector('[data-drawer]')).toBeNull();
    expect(escape.defaultPrevented).toBe(true);
  });

  it('does not intercept Escape when there is no overlay to close', async () => {
    await mountApp('/timeline');

    const escape = await press('Escape');

    expect(escape.defaultPrevented).toBe(false);
  });

  it('ignores shortcuts while another modal dialog is open', async () => {
    await mountApp('/timeline');
    const modal = document.createElement('dialog');
    modal.setAttribute('open', '');
    document.body.appendChild(modal);

    try {
      await press('2');
      await press('?', { shiftKey: true });

      expect(window.location.pathname).toBe('/timeline');
      expect(helpOpen()).toBe(false);
    } finally {
      modal.remove();
    }
  });

  it('does not intercept modified keys', async () => {
    await mountApp('/timeline');

    await press('2', { ctrlKey: true });
    await press('w', { metaKey: true });

    expect(window.location.pathname).toBe('/timeline');
  });

  it('keeps shortcuts off on the pairing path', async () => {
    await mountApp('/pair');

    await press('2');
    await press('?', { shiftKey: true });

    expect(window.location.pathname).toBe('/pair');
    expect(helpOpen()).toBe(false);
  });
});

describe('closeOpenDrawer', () => {
  it('activates the topmost drawer close control and reports the dismissal', () => {
    const first = document.createElement('div');
    first.setAttribute('data-drawer', '');
    first.innerHTML = '<button data-drawer-close>Close first</button>';
    const second = document.createElement('section');
    second.setAttribute('role', 'dialog');
    second.setAttribute('aria-modal', 'true');
    second.innerHTML = '<button data-drawer-close>Close second</button>';
    document.body.append(first, second);
    const closes = vi.fn();
    second.querySelector('button')?.addEventListener('click', closes);

    try {
      expect(closeOpenDrawer(document)).toBe(true);
      expect(closes).toHaveBeenCalledTimes(1);
    } finally {
      first.remove();
      second.remove();
    }
  });

  it('reports no dismissal when nothing is open', () => {
    expect(closeOpenDrawer(document)).toBe(false);
  });
});

describe('isTypingTarget', () => {
  it('treats text controls as typing surfaces', () => {
    const input = document.createElement('input');
    input.type = 'text';
    const search = document.createElement('input');
    search.type = 'search';
    const password = document.createElement('input');
    password.type = 'password';
    const email = document.createElement('input');
    email.type = 'email';
    const number = document.createElement('input');
    number.type = 'number';
    const url = document.createElement('input');
    url.type = 'url';
    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    editable.setAttribute('contenteditable', 'true');
    expect(isTypingTarget(input)).toBe(true);
    expect(isTypingTarget(search)).toBe(true);
    expect(isTypingTarget(password)).toBe(true);
    expect(isTypingTarget(email)).toBe(true);
    expect(isTypingTarget(number)).toBe(true);
    expect(isTypingTarget(url)).toBe(true);
    expect(isTypingTarget(editable)).toBe(true);
    expect(isTypingTarget(document.createElement('textarea'))).toBe(true);
    expect(isTypingTarget(document.createElement('select'))).toBe(true);
  });

  it('allows shortcuts on non-text targets', () => {
    expect(isTypingTarget(document.createElement('button'))).toBe(false);
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    expect(isTypingTarget(checkbox)).toBe(false);
    expect(isTypingTarget(document.body)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});
