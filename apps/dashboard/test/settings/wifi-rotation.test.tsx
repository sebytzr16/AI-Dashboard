// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { PairedDeviceSummary } from '@aidash/contracts';
import { WifiCard } from '../../src/screens/settings/cards/WifiCard';
import { settingsFixture } from './fixtures';

const {
  beginPairingMock, loadPairedDevicesMock, loadSettingsMock, revokeMock, rotateMock, updateSettingsMock,
} = vi.hoisted(() => ({
  beginPairingMock: vi.fn(),
  loadPairedDevicesMock: vi.fn(),
  loadSettingsMock: vi.fn(),
  revokeMock: vi.fn(),
  rotateMock: vi.fn(),
  updateSettingsMock: vi.fn(),
}));

vi.mock('../../src/screens/settings/api', () => ({
  beginPairing: beginPairingMock,
  loadPairedDevices: loadPairedDevicesMock,
  loadSettings: loadSettingsMock,
  revokePairedDevice: revokeMock,
  rotatePairedDevice: rotateMock,
  updateSettings: updateSettingsMock,
}));

const DAY = 24 * 60 * 60 * 1000;
const NEW_TOKEN = 'new-device-token-shown-once';

function dueDevice(): PairedDeviceSummary {
  const now = Date.now();
  return {
    deviceId: 'device-due',
    name: 'Galaxy Tab S5e',
    createdAt: new Date(now - 40 * DAY).toISOString(),
    tokenIssuedAt: new Date(now - 31 * DAY).toISOString(),
    lastSeen: null,
  };
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label);
  if (!found) throw new Error(`missing button: ${label}`);
  return found;
}

let container!: HTMLDivElement;
let root!: Root;

async function renderCard(devices: readonly PairedDeviceSummary[]): Promise<void> {
  loadPairedDevicesMock.mockResolvedValue({ devices });
  await act(async () => {
    root.render(<WifiCard settings={settingsFixture} hostname="127.0.0.1" onSaved={() => undefined} />);
  });
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.clearAllMocks();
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

describe('device token rotation safety', () => {
  it('surfaces a due remote device for operator action on the host list', async () => {
    await renderCard([dueDevice()]);

    // The device rotates its own credential automatically at boot (see token-rotation
    // test). The host cannot deliver that one-time token to another device, so this
    // list only surfaces a due remote device for an explicit operator action.
    expect(container.textContent).toContain('Rotation due');
  });

  it('requires confirmation and shows the new token once after rotation', async () => {
    rotateMock.mockResolvedValue({ deviceId: 'device-due', deviceToken: NEW_TOKEN });
    await renderCard([dueDevice()]);

    await act(async () => {
      button(container, 'Rotate now').click();
    });
    expect(rotateMock).not.toHaveBeenCalled();

    await act(async () => {
      button(container, 'Rotate token').click();
    });
    expect(rotateMock).toHaveBeenCalledWith('device-due');
    const tokenInput = container.querySelector<HTMLInputElement>('input[aria-label="New device token"]');
    expect(tokenInput?.value).toBe(NEW_TOKEN);
  });
});
