// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ConnectionState } from '../../src/store';
import { OFFLINE_START_DELAY_MS, isOfflineConnection, useOfflineStart } from '../../src/app/useOfflineStart';

function VisibilityProbe({ connection }: { connection: ConnectionState }) {
  const visible = useOfflineStart(connection);
  return <output data-visible={String(visible)} />;
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

function mount(connection: ConnectionState): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  const mounted = createRoot(container);
  root = mounted;
  act(() => {
    mounted.render(<VisibilityProbe connection={connection} />);
  });
}

function visible(): boolean {
  return container?.querySelector('output')?.dataset.visible === 'true';
}

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  container?.remove();
  root = undefined;
  container = undefined;
  vi.useRealTimers();
});

describe('offline start visibility', () => {
  it('classifies every non-live connection as offline', () => {
    expect(isOfflineConnection('connecting')).toBe(true);
    expect(isOfflineConnection('reconnecting')).toBe(true);
    expect(isOfflineConnection('disconnected')).toBe(true);
    expect(isOfflineConnection('connected')).toBe(false);
  });

  it('waits a few seconds before replacing the shell, so a cold start does not flash', () => {
    vi.useFakeTimers();
    mount('connecting');
    expect(visible()).toBe(false);

    act(() => {
      vi.advanceTimersByTime(OFFLINE_START_DELAY_MS - 1);
    });
    expect(visible()).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(visible()).toBe(true);
  });

  it('shows the offline start page after the host dies mid-session', () => {
    vi.useFakeTimers();
    // Reconnecting with a snapshot already applied follows the same timer.
    mount('reconnecting');

    act(() => {
      vi.advanceTimersByTime(OFFLINE_START_DELAY_MS);
    });
    expect(visible()).toBe(true);
  });

  it('does not restart the delay when the connection alternates while down', () => {
    vi.useFakeTimers();
    mount('connecting');

    act(() => {
      vi.advanceTimersByTime(OFFLINE_START_DELAY_MS - 1000);
    });
    // A reconnect attempt that fails back into 'reconnecting' must not buy more time.
    act(() => {
      root?.render(<VisibilityProbe connection="reconnecting" />);
    });
    expect(visible()).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(visible()).toBe(true);
  });

  it('clears the timer when the host reconnects before the delay', () => {
    vi.useFakeTimers();
    mount('reconnecting');

    act(() => {
      root?.render(<VisibilityProbe connection="connected" />);
    });
    act(() => {
      vi.advanceTimersByTime(OFFLINE_START_DELAY_MS * 2);
    });
    expect(visible()).toBe(false);
  });
});
