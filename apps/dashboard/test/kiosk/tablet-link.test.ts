// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { DEVICE_ID_STORAGE_KEY, TOKEN_ISSUED_AT_STORAGE_KEY, TOKEN_STORAGE_KEY } from '../../src/net/api';
import { findTabletHost } from '../../src/net/tabletDiscovery';
import { rememberTabletHost, tabletRecovery } from '../../src/net/tabletLink';

vi.mock('../../src/net/tabletDiscovery', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/net/tabletDiscovery')>(),
  findTabletHost: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('posts the transfer in a navigation body and follows the original bookmark after two moves', async () => {
  const [a, b, c] = [10, 11, 12].map((ip) => `https://192.168.1.${ip}:4317`);
  const byOrigin = new Map<string, Map<string, string>>();
  const replace = vi.fn();
  const subtle = { importKey: vi.fn().mockResolvedValue({}) };
  const pin = { installId: 'a'.repeat(43), discoveryKey: 'b'.repeat(122) };
  const code = 'c'.repeat(43);
  const submittedOrigins: string[] = [];
  const expectedOrigins = [b, c];
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) {
    expect(this.method).toBe('post');
    const action = new URL(this.action);
    expect(action.origin).toBe(expectedOrigins[submittedOrigins.length]);
    submittedOrigins.push(action.origin);
    expect(action.pathname).toBe('/api/v1/pair/handoff/redeem');
    expect(this.action).not.toContain(code);
    expect(new FormData(this).get('code')).toBe(code);
  });
  function open(origin: string, token?: string) {
    const data = byOrigin.get(origin) ?? new Map<string, string>();
    byOrigin.set(origin, data);
    vi.stubGlobal('window', {
      location: { origin, replace },
      crypto: { subtle },
      localStorage: {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => data.set(key, value),
        removeItem: (key: string) => data.delete(key),
      },
    });
    vi.stubGlobal('crypto', { subtle });
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
      rememberTabletHost(pin);
    }
  }
  const recover = () => tabletRecovery()!(new AbortController().signal);
  const offer = vi.fn().mockImplementation(() => new Response(JSON.stringify({ code })));
  vi.stubGlobal('fetch', offer);
  open(a!, 'x'.repeat(43));
  vi.mocked(findTabletHost).mockResolvedValue(b!);
  expect(await recover()).toBe('navigating');
  open(b!, 'y'.repeat(43));
  vi.mocked(findTabletHost).mockResolvedValue(c!);
  expect(await recover()).toBe('navigating');
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submittedOrigins).toEqual([b, c]);
  open(c!, 'z'.repeat(43));
  offer.mockImplementation(() => new Response(null, { status: 401 }));
  open(a!);
  expect(await recover()).toBe('navigating');
  expect(replace).toHaveBeenLastCalledWith(b);
  open(b!);
  expect(await recover()).toBe('navigating');
  expect(replace).toHaveBeenLastCalledWith(c);
  open(c!);
  expect(await recover()).toBe('reachable');
});

it('resumes confirmation from the staged credential after a lost response and reload', async () => {
  const origin = 'https://192.168.1.12:4317';
  const pendingKey = 'aidash.tabletHandoff';
  const token = 'a'.repeat(43);
  const data = new Map([[pendingKey, JSON.stringify({
    deviceId: 'dev_handoff',
    deviceToken: token,
    discovery: { installId: 'b'.repeat(43), discoveryKey: 'c'.repeat(122) },
    source: 'https://192.168.1.11:4317',
  })]]);
  const subtle = { importKey: vi.fn().mockResolvedValue({}) };
  vi.stubGlobal('window', {
    location: { origin, replace: vi.fn() },
    crypto: { subtle },
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    },
  });
  vi.stubGlobal('crypto', { subtle });
  vi.mocked(findTabletHost).mockResolvedValue(origin);
  const confirm = vi.fn().mockRejectedValueOnce(new Error('Lost confirmation response'))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', confirm);
  const recover = () => tabletRecovery()!(new AbortController().signal);
  expect(await recover()).toBe('unreachable');
  expect(data.has(pendingKey)).toBe(true);
  expect(data.has(TOKEN_STORAGE_KEY)).toBe(false);
  expect(await recover()).toBe('reachable');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenLastCalledWith('/api/v1/pair/handoff/confirm',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ deviceToken: token }) }));
  expect(data.get(TOKEN_STORAGE_KEY)).toBe(token);
  expect(data.get(DEVICE_ID_STORAGE_KEY)).toBe('dev_handoff');
  expect(Number(data.get(TOKEN_ISSUED_AT_STORAGE_KEY))).toBeGreaterThan(0);
  expect(data.has(pendingKey)).toBe(false);

  const stage = (deviceToken: string) => data.set(pendingKey, JSON.stringify({
    deviceId: 'dev_handoff',
    deviceToken,
    discovery: { installId: 'b'.repeat(43), discoveryKey: 'c'.repeat(122) },
    source: 'https://192.168.1.11:4317',
  }));
  stage('d'.repeat(43));
  confirm.mockImplementationOnce(async () => {
    stage('e'.repeat(43));
    return new Response(null, { status: 401 });
  });
  expect(await recover()).toBe('unreachable');
  expect(JSON.parse(data.get(pendingKey)!).deviceToken).toBe('e'.repeat(43));
});
