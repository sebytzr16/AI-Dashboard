// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { AppShell } from '../../src/app/AppShell';
import { IconButton, Panel, Toast } from '../../src/components/ui';

/**
 * uPlot reads matchMedia at import time, before any beforeAll stub. This stub
 * evaluates width/height/orientation and reduced-motion against the jsdom
 * viewport instead of answering `false` to every query, so a component that
 * branches on a media query is given the branch a real tablet would get.
 */
const media = vi.hoisted(() => {
  const state = { reducedMotion: false };

  function evaluate(query: string): boolean {
    let matches = true;
    for (const [, value] of query.matchAll(/min-width:\s*(\d+(?:\.\d+)?)px/g)) {
      matches = matches && window.innerWidth >= Number(value);
    }
    for (const [, value] of query.matchAll(/max-width:\s*(\d+(?:\.\d+)?)px/g)) {
      matches = matches && window.innerWidth <= Number(value);
    }
    for (const [, value] of query.matchAll(/min-height:\s*(\d+(?:\.\d+)?)px/g)) {
      matches = matches && window.innerHeight >= Number(value);
    }
    for (const [, value] of query.matchAll(/max-height:\s*(\d+(?:\.\d+)?)px/g)) {
      matches = matches && window.innerHeight <= Number(value);
    }
    if (query.includes('orientation: portrait')) matches = matches && window.innerHeight > window.innerWidth;
    if (query.includes('orientation: landscape')) matches = matches && window.innerWidth > window.innerHeight;
    if (query.includes('prefers-reduced-motion: reduce')) matches = matches && state.reducedMotion;
    if (query.includes('display-mode: fullscreen')) matches = false;
    return matches;
  }

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      get matches() { return evaluate(query); },
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() { return false; },
    }),
  });

  return state;
});

// The shell smoke test only needs the chrome; the screens have their own suites.
vi.mock('../../src/screens/overview', () => ({ Overview: () => null }));

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1920 });
  window.history.replaceState(null, '', '/overview');
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

async function render(node: Parameters<Root['render']>[0]): Promise<void> {
  await act(async () => {
    root.render(node);
  });
}

describe('icon button accessible names', () => {
  it('labels the toast dismiss control', async () => {
    await render(<Toast onDismiss={() => {}}>Saved</Toast>);
    expect(container.querySelector('button[aria-label="Dismiss message"]')).not.toBeNull();
  });

  it('labels the collapsible panel chevron and exposes its state', async () => {
    await render(
      <Panel title="Tasks" collapsible={{ storageKey: 'a11y.tasks', defaultCollapsed: false, total: 5 }}>
        rows
      </Panel>,
    );
    const toggle = container.querySelector<HTMLButtonElement>('button.panel-collapse');
    expect(toggle?.getAttribute('aria-label')).toBe('Collapse Tasks');
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  });

  it('passes the shared primitive label through to the button', async () => {
    await render(
      <IconButton label="Privacy mode off">
        <span aria-hidden="true">x</span>
      </IconButton>,
    );
    expect(container.querySelector('button[aria-label="Privacy mode off"]')).not.toBeNull();
  });
});

describe('shell landmarks', () => {
  it('renders the shell and landmarks at a portrait viewport', async () => {
    await render(<AppShell />);

    expect(container.querySelector('header.shell-top')).not.toBeNull();
    expect(container.querySelector('main#main-content')).not.toBeNull();
    expect(container.querySelector('.skip-link')?.getAttribute('href')).toBe('#main-content');
    expect(container.querySelector('nav[aria-label="Dashboard"]')).not.toBeNull();
    expect(container.querySelector('a[aria-label="Settings"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label^="Alerts"]')).not.toBeNull();
  });
});

/** Change the jsdom viewport and fire the resize the shell listens for. */
function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
}

function orientationAttr(): string | null | undefined {
  return container.querySelector('.app-shell')?.getAttribute('data-orientation');
}

describe('portrait tablet layout (1200x1920)', () => {
  it('derives the portrait shell mode from the viewport, not from the DOM alone', async () => {
    await render(<AppShell />);

    expect(orientationAttr()).toBe('portrait');
    // Same query the stylesheet uses, so the stub and the CSS agree.
    expect(window.matchMedia('(orientation: portrait)').matches).toBe(true);
    expect(window.matchMedia('(orientation: landscape)').matches).toBe(false);
  });

  it('switches to landscape for a 1920x1200 viewport', async () => {
    setViewport(1920, 1200);
    await render(<AppShell />);

    expect(orientationAttr()).toBe('landscape');
    expect(window.matchMedia('(orientation: landscape)').matches).toBe(true);
  });

  it('reacts to a resize between portrait and landscape', async () => {
    await render(<AppShell />);
    expect(orientationAttr()).toBe('portrait');

    await act(async () => {
      setViewport(1920, 1200);
      window.dispatchEvent(new Event('resize'));
    });
    expect(orientationAttr()).toBe('landscape');

    await act(async () => {
      setViewport(1200, 1920);
      window.dispatchEvent(new Event('resize'));
    });
    expect(orientationAttr()).toBe('portrait');
  });

  it('honours prefers-reduced-motion through the media stub', () => {
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(false);
    media.reducedMotion = true;
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    media.reducedMotion = false;
  });
});
