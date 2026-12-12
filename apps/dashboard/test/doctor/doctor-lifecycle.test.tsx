// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ReactElement } from 'react';
import type {
  CapabilitiesResponse, HealthResponse, IntegrationsResponse, SettingsResponse,
} from '@aidash/contracts';
import { Doctor, DoctorView } from '../../src/screens/doctor';
import type { DoctorDiagnostics } from '../../src/screens/doctor';
import { ROUTES } from '../../src/app/router';
import { claudeTool, settingsFixture } from '../settings/fixtures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const health: HealthResponse = { status: 'ok', version: '2.4.1', schemaVersion: 1 };
const capabilities: CapabilitiesResponse = {
  mode: 'live', lan: true, secureChat: false, resourceSampling: true, aggregateHistory: false,
};
const settings: SettingsResponse = { ...settingsFixture };
const diagnostics: DoctorDiagnostics = { ingestion: { coalesced: 2 } };
const integrations: IntegrationsResponse = {
  integrations: [claudeTool],
  connections: [],
  detected: [],
  health: {},
  discovery: 'ok',
};
const NOW = Date.parse('2026-12-12T12:00:00.000Z');

const RESPONSES: Readonly<Record<string, unknown>> = {
  '/api/v1/health': health,
  '/api/v1/capabilities': capabilities,
  '/api/v1/diagnostics': diagnostics,
  '/api/v1/settings': settings,
  '/api/v1/integrations': integrations,
};

function respond(data: unknown): Promise<Response> {
  return Promise.resolve({ ok: true, status: 200, json: async () => data } as unknown as Response);
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let hidden = false;

async function mount(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(element); });
  return container;
}

beforeEach(() => {
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  if (container) container.remove();
  container = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Doctor lifecycle', () => {
  it('is reachable from the dashboard routes', () => {
    expect(ROUTES).toContain('/doctor');
  });

  it('polls every five seconds and pauses while the page is hidden', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((input: RequestInfo | URL) => respond(RESPONSES[String(input)]));
    vi.stubGlobal('fetch', fetchMock);

    await mount(<Doctor />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fetchMock).toHaveBeenCalledTimes(10);

    hidden = true;
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(fetchMock).toHaveBeenCalledTimes(10);

    hidden = false;
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(15);
  });

  it('abandons a wedged batch and keeps polling instead of deadlocking', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);

    await mount(<Doctor />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    // The batch deadline releases the in-flight gate, so the next 5 s tick starts a new batch
    // even though the first five requests never settle.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(5);
  });

  it('renders fulfilled results even when the deadline aborts a slow request', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/v1/diagnostics') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return respond(RESPONSES[String(input)]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const view = await mount(<Doctor />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(view.textContent).not.toContain(health.version);

    // The 4 s deadline aborts the wedged diagnostics request; the responses that already
    // fulfilled must still render instead of being discarded along with the aborted one.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(view.textContent).toContain(health.version);
  });

  it('drops a superseded slow batch instead of overwriting fresher data', async () => {
    vi.useFakeTimers();
    const staleHealth: HealthResponse = { ...health, version: '0.0.1' };
    const pending: Array<() => void> = [];
    let call = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      call += 1;
      const key = String(input);
      if (call <= 5) {
        // First batch never settles on its own and ignores the abort signal.
        const data = key === '/api/v1/health' ? staleHealth : RESPONSES[key];
        return new Promise<Response>((resolve) => {
          pending.push(() => resolve({ ok: true, status: 200, json: async () => data } as unknown as Response));
        });
      }
      return respond(RESPONSES[key]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const view = await mount(<Doctor />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    // The 4 s deadline aborts the wedged batch, and the next 5 s tick starts a fresh one.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(view.textContent).toContain(health.version);

    // The stale batch settles last; its old response must not replace the fresh data.
    await act(async () => { for (const resolve of pending) resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(view.textContent).toContain(health.version);
    expect(view.textContent).not.toContain(staleHealth.version);
  });

  it('labels reconnects as observed since this tab opened', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => respond(RESPONSES[String(input)])));
    const view = await mount(
      <DoctorView
        health={health}
        capabilities={capabilities}
        diagnostics={diagnostics}
        settings={settings}
        integrations={integrations}
        connection="connected"
        reconnectCount={0}
        now={NOW}
      />,
    );
    expect(view.textContent).toContain('since this tab opened');
  });

  it('copies a token-free report from the Copy report button', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const token = 'device_token_abcdefghijklmnopqrstuvwxyz0123456789';
    // Seed the credential into a field the report actually serializes; a token sitting only
    // in localStorage is never read by buildDoctorReport and would not prove redaction ran.
    const secretHealth: HealthResponse = { ...health, version: token };

    const view = await mount(
      <DoctorView
        health={secretHealth}
        capabilities={capabilities}
        diagnostics={diagnostics}
        settings={settings}
        integrations={integrations}
        connection="connected"
        reconnectCount={0}
        now={NOW}
      />,
    );
    const button = [...view.querySelectorAll('button')].find((entry) => entry.textContent?.includes('Copy report'));
    expect(button).toBeTruthy();

    await act(async () => { button!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(writeText).toHaveBeenCalledTimes(1);
    const text = writeText.mock.calls[0]?.[0] as string;
    expect(text).toContain('AI Dashboard - Doctor report');
    // The token-bearing field is present in the report and its value was redacted.
    expect(text).toContain('Version:');
    expect(text).toContain('[redacted]');
    expect(text).not.toContain(token);
    expect(text).not.toContain('Bearer');
  });
});
