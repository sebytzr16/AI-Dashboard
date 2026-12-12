// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ReactElement } from 'react';
import { resetStoredFlagOverridesForTests } from '../../src/lib/kiosk';
import { GLANCE_PATH, writeIdleGlanceSettings } from '../../src/screens/glance/glance';
import { useAutoGlance } from '../../src/screens/glance/useIdleGlance';

function Probe({ path }: { path: string }) {
  useAutoGlance(path);
  return <output data-path={path} />;
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
  window.history.replaceState(null, '', '/overview');
  window.scrollTo = vi.fn();
  window.localStorage.clear();
  resetStoredFlagOverridesForTests();
  writeIdleGlanceSettings({ enabled: false, minutes: 10 });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
  resetStoredFlagOverridesForTests();
});

async function render(node: ReactElement): Promise<void> {
  await act(async () => {
    root.render(node);
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

describe('idle glance auto-selection', () => {
  it('opens the glance screen after the configured idle minutes', async () => {
    writeIdleGlanceSettings({ enabled: true, minutes: 1 });
    await render(<Probe path="/overview" />);

    await advance(55_000);
    expect(window.location.pathname).toBe('/overview');

    await advance(10_000);
    expect(window.location.pathname).toBe(GLANCE_PATH);
  });

  it('does nothing while the device-local setting is off', async () => {
    writeIdleGlanceSettings({ enabled: false, minutes: 1 });
    await render(<Probe path="/overview" />);

    await advance(10 * 60_000);
    expect(window.location.pathname).toBe('/overview');
  });

  it('resets the idle timer on activity', async () => {
    writeIdleGlanceSettings({ enabled: true, minutes: 1 });
    await render(<Probe path="/overview" />);

    await advance(45_000);
    await act(async () => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    await advance(45_000);
    expect(window.location.pathname).toBe('/overview');

    await advance(20_000);
    expect(window.location.pathname).toBe(GLANCE_PATH);
  });

  it('never auto-navigates away from the glance screen itself', async () => {
    writeIdleGlanceSettings({ enabled: true, minutes: 1 });
    window.history.replaceState(null, '', GLANCE_PATH);
    await render(<Probe path={GLANCE_PATH} />);

    await advance(10 * 60_000);
    expect(window.location.pathname).toBe(GLANCE_PATH);
  });
});
