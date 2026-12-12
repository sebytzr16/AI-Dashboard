// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { DIM_AFTER_MS, useIdleDim } from '../../src/lib/kiosk';

let container: HTMLDivElement;
let root: Root;
let visibility: DocumentVisibilityState;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

async function render(node: ReactElement): Promise<void> {
  await act(async () => {
    root.render(node);
  });
}

function DimProbe({ enabled, activityKey }: { enabled: boolean; activityKey: number }) {
  const dimmed = useIdleDim(enabled, activityKey);
  return <output data-dimmed={String(dimmed)} />;
}

function dimmed(): string | undefined {
  return container.querySelector('output')?.getAttribute('data-dimmed') ?? undefined;
}

describe('idle dim', () => {
  it('dims after the idle window and wakes on the next input', async () => {
    await render(<DimProbe enabled activityKey={1} />);
    expect(dimmed()).toBe('false');

    await act(async () => {
      vi.advanceTimersByTime(DIM_AFTER_MS - 1);
    });
    expect(dimmed()).toBe('false');

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(dimmed()).toBe('true');

    await act(async () => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(dimmed()).toBe('false');
  });

  it('does not arm a timer while the page is hidden', async () => {
    visibility = 'hidden';
    await render(<DimProbe enabled activityKey={1} />);
    expect(vi.getTimerCount()).toBe(0);

    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(DIM_AFTER_MS);
    });
    expect(dimmed()).toBe('true');
  });

  it('restarts the idle window when a new event arrives', async () => {
    await render(<DimProbe enabled activityKey={1} />);
    await act(async () => {
      vi.advanceTimersByTime(DIM_AFTER_MS - 1);
    });

    await render(<DimProbe enabled activityKey={2} />);
    await act(async () => {
      vi.advanceTimersByTime(DIM_AFTER_MS - 1);
    });
    expect(dimmed()).toBe('false');

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(dimmed()).toBe('true');
  });

  it('stays bright when dimming is disabled', async () => {
    await render(<DimProbe enabled={false} activityKey={1} />);
    await act(async () => {
      vi.advanceTimersByTime(DIM_AFTER_MS * 2);
    });
    expect(dimmed()).toBe('false');
    expect(vi.getTimerCount()).toBe(0);
  });
});
