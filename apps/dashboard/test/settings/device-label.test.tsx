// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PairedDeviceSummary } from '@aidash/contracts';
import { PairedDeviceRow, WifiCard } from '../../src/screens/settings/cards/WifiCard';
import { DEVICE_LABEL_MESSAGE, validateDeviceLabel } from '../../src/screens/settings/logic';
import { renamePairedDevice } from '../../src/screens/settings/api';
import { TOKEN_STORAGE_KEY } from '../../src/net/api';
import { settingsFixture } from './fixtures';

const DEVICE: PairedDeviceSummary = {
  deviceId: 'device-1',
  name: 'Galaxy Tab (Chrome)',
  createdAt: '2026-11-28T08:00:00.000Z',
  lastSeen: null,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(node: React.ReactElement): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
    await Promise.resolve();
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function button(text: string): HTMLButtonElement {
  const match = [...(container?.querySelectorAll('button') ?? [])].find((element) => element.textContent?.trim() === text);
  if (!match) throw new Error(`Missing button ${text}`);
  return match;
}

describe('paired device label validation', () => {
  it('accepts 1-40 trimmed characters without control characters', () => {
    expect(validateDeviceLabel('  Living room  ')).toBeNull();
    expect(validateDeviceLabel('x'.repeat(40))).toBeNull();
  });

  it('rejects blank, overlong and control-character labels', () => {
    expect(validateDeviceLabel('   ')).toBe(DEVICE_LABEL_MESSAGE);
    expect(validateDeviceLabel('x'.repeat(41))).toBe(DEVICE_LABEL_MESSAGE);
    expect(validateDeviceLabel('line\nbreak')).toBe(DEVICE_LABEL_MESSAGE);
  });
});

describe('inline device rename', () => {
  it('shows a Rename action next to Revoke without changing the row identity', () => {
    const html = renderToStaticMarkup(
      <PairedDeviceRow device={DEVICE} onRevoke={() => undefined} onRename={async () => undefined} />,
    );
    expect(html).toContain('Galaxy Tab (Chrome)');
    expect(html).toContain('Rename');
    expect(html).toContain('Revoke');
  });

  it('saves the trimmed label through the host callback', async () => {
    const onRename = vi.fn(async (_device: PairedDeviceSummary, _label: string): Promise<void> => undefined);
    await render(<PairedDeviceRow device={DEVICE} onRevoke={() => undefined} onRename={onRename} />);

    await act(async () => {
      button('Rename').click();
      await Promise.resolve();
    });
    const input = container?.querySelector<HTMLInputElement>('input[aria-label="Device label"]');
    if (!input) throw new Error('Missing label input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, '  Drawing room  ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      button('Save').click();
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith(DEVICE, 'Drawing room');
    expect(container?.querySelector('input[aria-label="Device label"]')).toBeNull();
  });

  it('keeps the editor open with an error when the host rejects the label', async () => {
    const onRename = vi.fn(async (): Promise<void> => {
      throw new Error('The label could not be saved');
    });
    await render(<PairedDeviceRow device={DEVICE} onRevoke={() => undefined} onRename={onRename} />);

    await act(async () => {
      button('Rename').click();
      await Promise.resolve();
    });
    await act(async () => {
      button('Save').click();
      await Promise.resolve();
    });

    expect(container?.querySelector('input[aria-label="Device label"]')).not.toBeNull();
    expect(container?.textContent).toContain('The label could not be saved');
  });
});

describe('paired devices list', () => {
  it('shows the renamed label in the list after the host confirms it', async () => {
    const updated = { ...DEVICE, name: 'Kitchen' };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/pair/devices' && (init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ devices: [DEVICE] });
      }
      if (url === '/api/v1/pair/devices/device-1' && init?.method === 'PATCH') {
        return jsonResponse({ device: updated });
      }
      throw new Error(`Unexpected request ${init?.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await render(<WifiCard settings={settingsFixture} hostname="127.0.0.1" onSaved={() => undefined} />);
    await flush();
    expect(container?.textContent).toContain(DEVICE.name);

    await act(async () => {
      button('Rename').click();
      await Promise.resolve();
    });
    const input = container?.querySelector<HTMLInputElement>('input[aria-label="Device label"]');
    if (!input) throw new Error('Missing label input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'Kitchen');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      button('Save').click();
      await Promise.resolve();
    });
    await flush();

    expect(container?.textContent).toContain('Kitchen');
    expect(container?.textContent).not.toContain(DEVICE.name);
    expect(container?.querySelector('input[aria-label="Device label"]')).toBeNull();
  });
});

describe('rename binding', () => {
  it('sends an authenticated JSON PATCH with the label and returns the updated device', async () => {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, 'test-device-token');
    const updated = { ...DEVICE, name: 'Kitchen' };
    const fetchMock = vi.fn(async () => jsonResponse({ device: updated }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await renamePairedDevice(DEVICE.deviceId, 'Kitchen');

    expect(result.device.name).toBe('Kitchen');
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/pair/devices/device-1', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ label: 'Kitchen' }),
      credentials: 'same-origin',
      headers: expect.objectContaining({
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-device-token',
      }),
    }));
  });

  it('surfaces the host status, code and message on a 409 rename conflict', async () => {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, 'test-device-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ code: 'device_label_conflict', message: 'That label is already in use' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    )));

    await expect(renamePairedDevice(DEVICE.deviceId, 'Kitchen')).rejects.toMatchObject({
      status: 409,
      code: 'device_label_conflict',
      message: 'That label is already in use',
    });
  });

  it('surfaces a 403 rename refusal the row can display', async () => {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, 'test-device-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ code: 'loopback_only', message: 'Pairing may only be started from the host' }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    )));

    await expect(renamePairedDevice(DEVICE.deviceId, 'Kitchen')).rejects.toMatchObject({
      status: 403,
      code: 'loopback_only',
      message: 'Pairing may only be started from the host',
    });
  });

  it('falls back to the HTTP status when the error body is not JSON', async () => {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, 'test-device-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));

    await expect(renamePairedDevice(DEVICE.deviceId, 'Kitchen')).rejects.toMatchObject({
      status: 500,
      code: 'request_failed',
      message: 'Request failed with status 500',
    });
  });
});
