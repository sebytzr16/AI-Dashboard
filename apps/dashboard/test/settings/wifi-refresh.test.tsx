// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { useState } from 'react';
import type { ListenerStatus, SettingsResponse } from '@aidash/contracts';
import { WifiCard } from '../../src/screens/settings/cards/WifiCard';
import { LAN_STATUS_REFRESH_MS } from '../../src/screens/settings/logic';
import { settingsFixture } from './fixtures';

const { loadSettingsMock } = vi.hoisted(() => ({ loadSettingsMock: vi.fn() }));

vi.mock('../../src/screens/settings/api', () => ({
  loadSettings: loadSettingsMock,
  loadPairedDevices: vi.fn(async () => ({ devices: [] })),
  beginPairing: vi.fn(),
  revokePairedDevice: vi.fn(),
}));

const loopback: ListenerStatus = {
  kind: 'loopback', address: '127.0.0.1', port: 4317, protocol: 'http', state: 'listening',
  error: null, savedInterface: null, appliedInterface: '127.0.0.1', appliedAddress: '127.0.0.1',
  lastAddressChange: null,
};

const lanState = (state: ListenerStatus['state'], address: string | null): ListenerStatus => ({
  kind: 'lan', address, port: 4317, protocol: 'http', state,
  error: state === 'failed' ? 'EADDRNOTAVAIL' : null,
  savedInterface: 'Wi-Fi',
  appliedInterface: state === 'listening' ? 'Wi-Fi' : null,
  appliedAddress: state === 'listening' ? address : null,
  lastAddressChange: null,
});

const lan = (address: string): ListenerStatus => lanState('listening', address);

function lanSettings(address: string): SettingsResponse {
  return {
    ...settingsFixture,
    lanEnabled: true,
    lanInterface: 'Wi-Fi',
    lanInterfaces: [{ name: 'Wi-Fi', address, family: 'IPv4' }],
    listeners: [loopback, lan(address)],
  };
}

function Harness({ initial }: { initial: SettingsResponse }) {
  const [settings, setSettings] = useState(initial);
  return <WifiCard settings={settings} hostname="127.0.0.1" onSaved={setSettings} />;
}

let container!: HTMLDivElement;
let root!: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  loadSettingsMock.mockReset();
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
});

describe('LAN listener refresh', () => {
  it('updates the tablet URL when the host rebinds without a save or reload', async () => {
    vi.useFakeTimers();

    await act(async () => {
      root.render(<Harness initial={lanSettings('192.168.1.42')} />);
    });
    expect(container.textContent).toContain('http://192.168.1.42:4317');

    loadSettingsMock.mockResolvedValueOnce(lanSettings('192.168.1.43'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAN_STATUS_REFRESH_MS);
    });

    expect(loadSettingsMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('http://192.168.1.43:4317');
    expect(container.textContent).not.toContain('http://192.168.1.42:4317');
  });

  it('keeps following a still-serving listener after LAN is saved off', async () => {
    vi.useFakeTimers();
    // LAN is off in settings, but the old listener remains bound until a restart.
    const offButServing = (address: string): SettingsResponse => ({
      ...lanSettings(address),
      lanEnabled: false,
      restartRequired: true,
    });

    await act(async () => {
      root.render(<Harness initial={offButServing('192.168.1.42')} />);
    });
    expect(container.textContent).toContain('http://192.168.1.42:4317');

    loadSettingsMock.mockResolvedValueOnce(offButServing('192.168.1.43'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAN_STATUS_REFRESH_MS);
    });

    expect(loadSettingsMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('http://192.168.1.43:4317');
  });

  it('keeps polling after LAN is saved off while the listener survives a failed rebind', async () => {
    vi.useFakeTimers();
    const snapshot = (state: ListenerStatus['state'], address: string | null): SettingsResponse => ({
      ...lanSettings(address ?? '192.168.1.42'),
      lanEnabled: false,
      listeners: [loopback, lanState(state, address)],
    });

    await act(async () => {
      root.render(<Harness initial={snapshot('listening', '192.168.1.42')} />);
    });

    // The host's watcher lost the address after LAN was saved off: failed, not off.
    loadSettingsMock.mockResolvedValueOnce(snapshot('failed', '192.168.1.42'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAN_STATUS_REFRESH_MS);
    });

    // A later tick recovers and rebinds: polling must not have stopped on the failure.
    loadSettingsMock.mockResolvedValueOnce(snapshot('listening', '192.168.1.43'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAN_STATUS_REFRESH_MS);
    });

    expect(loadSettingsMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('http://192.168.1.43:4317');
  });

  it('does not start a second poll while the first is still pending', async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(<Harness initial={lanSettings('192.168.1.42')} />);
    });

    let resolvePoll: ((value: SettingsResponse) => void) | undefined;
    loadSettingsMock.mockImplementationOnce(() => new Promise<SettingsResponse>((resolve) => {
      resolvePoll = resolve;
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAN_STATUS_REFRESH_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAN_STATUS_REFRESH_MS);
    });
    expect(loadSettingsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePoll?.(lanSettings('192.168.1.43'));
      await Promise.resolve();
    });
  });
});
