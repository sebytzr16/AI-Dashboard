// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ErrorBoundary } from '../src/components/ui/ErrorBoundary';
import {
  MAX_UNHANDLED_REJECTIONS,
  MAX_UNHANDLED_REJECTION_MESSAGE,
  clearUnhandledRejectionsForTests,
  getUnhandledRejections,
  installUnhandledRejectionHandler,
  recordUnhandledRejection,
} from '../src/lib/diagnostics';
import type { UnhandledRejectionEntry } from '../src/lib/diagnostics';

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  // React 18 only enables act() when the test environment opts in.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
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
  clearUnhandledRejectionsForTests();
});

async function render(node: ReactElement): Promise<void> {
  await act(async () => {
    root.render(node);
  });
}

function buttonByText(text: string): HTMLButtonElement | null {
  return [...container.querySelectorAll('button')].find((button) => button.textContent === text) as HTMLButtonElement | null;
}

function Boom({ explode }: { explode: boolean }) {
  if (explode) throw new Error('render exploded');
  return <p>Recovered panel</p>;
}

describe('screen error boundary', () => {
  it('shows the failed-panel card while sibling screens keep working', async () => {
    await render(
      <div>
        <ErrorBoundary>
          <Boom explode />
        </ErrorBoundary>
        <section>Healthy panel</section>
      </div>,
    );

    expect(container.textContent).toContain('This panel failed');
    expect(container.textContent).toContain('Healthy panel');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('re-renders the panel when Reload panel is clicked', async () => {
    await render(
      <ErrorBoundary>
        <Boom explode />
      </ErrorBoundary>,
    );
    expect(container.textContent).toContain('This panel failed');

    // A fresh render with recovered children must not clear the boundary by itself.
    await render(
      <ErrorBoundary>
        <Boom explode={false} />
      </ErrorBoundary>,
    );
    expect(container.textContent).toContain('This panel failed');

    await act(async () => {
      buttonByText('Reload panel')?.click();
    });
    expect(container.textContent).toContain('Recovered panel');
    expect(container.textContent).not.toContain('This panel failed');
  });

  it('copies the message and component stack without store data', async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    await render(
      <ErrorBoundary>
        <Boom explode />
      </ErrorBoundary>,
    );
    await act(async () => {
      buttonByText('Copy details')?.click();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const details = writeText.mock.calls[0]?.[0] ?? '';
    expect(details).toContain('render exploded');
    expect(details).toContain('Boom');
    expect(details).not.toContain('useDashboard');
    expect(container.textContent).toContain('Copied details');
  });

  it('redacts credential-like text on the card and in the copied details', async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    function Leaky(): ReactElement {
      throw new Error('GET http://127.0.0.1:4317/api/x?token=abc123 failed');
    }
    await render(
      <ErrorBoundary>
        <Leaky />
      </ErrorBoundary>,
    );

    expect(container.textContent).not.toContain('abc123');
    expect(container.textContent).toContain('GET http://127.0.0.1:4317/api/x?token=*** failed');

    await act(async () => {
      buttonByText('Copy details')?.click();
    });
    const details = writeText.mock.calls[0]?.[0] ?? '';
    expect(details).not.toContain('abc123');
    expect(details).toContain('token=***');
  });

  it('shows the card when a child throws a non-Error value', async () => {
    function ThrowString(): ReactElement {
      throw 'boom';
    }
    await render(
      <ErrorBoundary>
        <ThrowString />
      </ErrorBoundary>,
    );

    expect(container.textContent).toContain('This panel failed');
  });

  it('shows the card when a child throws a plain object', async () => {
    function ThrowObject(): ReactElement {
      throw { code: 1 };
    }
    await render(
      <ErrorBoundary>
        <ThrowObject />
      </ErrorBoundary>,
    );

    expect(container.textContent).toContain('This panel failed');
    expect(container.textContent).not.toContain('[object Object]');
  });

  it('reports a clipboard failure instead of throwing', async () => {
    const writeText = vi.fn((_text: string) => Promise.reject(new Error('blocked')));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    await render(
      <ErrorBoundary>
        <Boom explode />
      </ErrorBoundary>,
    );
    await act(async () => {
      buttonByText('Copy details')?.click();
    });

    expect(container.textContent).toContain('Clipboard unavailable');
  });
});

describe('unhandled rejection log', () => {
  it('records rejections from the window handler and keeps only the newest bounded entries', () => {
    const stop = installUnhandledRejectionHandler();
    for (let index = 0; index < MAX_UNHANDLED_REJECTIONS + 5; index += 1) {
      const event = new Event('unhandledrejection') as Event & { reason?: unknown };
      Object.defineProperty(event, 'reason', { value: new Error(`boom ${index}`) });
      window.dispatchEvent(event);
    }
    stop();

    const entries = getUnhandledRejections();
    expect(entries).toHaveLength(MAX_UNHANDLED_REJECTIONS);
    expect(entries[entries.length - 1]?.message).toBe(`boom ${MAX_UNHANDLED_REJECTIONS + 4}`);
  });

  it('never dumps an arbitrary rejection payload into the log', () => {
    recordUnhandledRejection({ token: 'sk-secret', snapshot: { workSessionId: 'ws1' } });

    const entries = getUnhandledRejections();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.message).toBe('Unhandled rejection');
    expect(JSON.stringify(entries)).not.toContain('sk-secret');
    expect(JSON.stringify(entries)).not.toContain('ws1');
  });

  it('redacts token-like credentials before storing', () => {
    recordUnhandledRejection(new Error('GET https://host/api?token=abc123&x=1 failed'));
    recordUnhandledRejection('Authorization: Bearer sk-live-SECRET123');
    recordUnhandledRejection(new Error('using sk-ant-api03-abcdefghijk'));

    const serialised = JSON.stringify(getUnhandledRejections());
    expect(serialised).not.toContain('abc123');
    expect(serialised).not.toContain('SECRET123');
    expect(serialised).not.toContain('sk-ant-api03-abcdefghijk');
  });

  it('redacts credential-like JSON bodies and headers before storing', () => {
    recordUnhandledRejection(new Error('{"token":"abc123","project":"p1"} rejected'));
    recordUnhandledRejection('{"api_key": "key-999", "ok": false}');
    recordUnhandledRejection('x-api-key: header-value-42 rejected');

    const serialised = JSON.stringify(getUnhandledRejections());
    expect(serialised).not.toContain('abc123');
    expect(serialised).not.toContain('key-999');
    expect(serialised).not.toContain('header-value-42');
  });

  it('bounds the stored message length', () => {
    recordUnhandledRejection(new Error('x'.repeat(MAX_UNHANDLED_REJECTION_MESSAGE + 50)));
    expect(getUnhandledRejections()[0]?.message.length).toBe(MAX_UNHANDLED_REJECTION_MESSAGE);
  });

  it('returns a copy so callers cannot mutate the internal log', () => {
    recordUnhandledRejection(new Error('one'));
    const entries = getUnhandledRejections() as unknown as UnhandledRejectionEntry[];
    entries.pop();
    expect(entries).toHaveLength(0);
    expect(getUnhandledRejections()).toHaveLength(1);
  });
});
