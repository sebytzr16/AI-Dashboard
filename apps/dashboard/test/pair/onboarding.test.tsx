// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Pair, PairOnboarding, resetPairingInFlightForTests } from '../../src/screens/pair';
import {
  INVITATION_LINK_INVALID_MESSAGE,
  INVITATION_LINK_WRONG_ORIGIN_MESSAGE,
  PAIRING_ONBOARDING_HELP,
  parseInvitationLink,
  preparePastedInvitation,
  resetPairingBootGuardForTests,
  watchPairingLinks,
} from '../../src/screens/pair/logic';
import { PAIR_UNAUTHORIZED_MESSAGE } from '../../src/app/router';

const ORIGIN = 'http://192.168.1.42:4317';
const SECRET = 'abcdefghijklmnopqrstuv';
const SECOND_SECRET = 'zyxwvutsrqponmlkjihgfe';

const noop = (): void => undefined;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function makeBrowser(hash: string) {
  return Object.assign(new EventTarget(), {
    location: { hash },
    history: { replaceState: vi.fn() },
  }) as unknown as Window;
}

/** A browser whose history entry keeps state, like a real document entry. */
function makeEntryBrowser(hash: string) {
  const browser = Object.assign(new EventTarget(), {
    location: { hash },
    history: {
      state: null as unknown,
      replaceState(data: unknown, _unused: string, url?: string | URL | null) {
        this.state = data;
        if (url === '/pair') browser.location.hash = '';
      },
    },
  });
  return browser as unknown as Window;
}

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
  resetPairingBootGuardForTests();
  resetPairingInFlightForTests();
});

function setInput(elementId: string, value: string): void {
  const input = container?.querySelector<HTMLInputElement>(`#${elementId}`);
  if (!input) throw new Error(`Missing input #${elementId}`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submitForm(): Promise<void> {
  const form = container?.querySelector('form');
  if (!form) throw new Error('Missing pairing form');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

describe('pasted invitation link', () => {
  it('reads the secret from a same-origin link fragment', () => {
    expect(parseInvitationLink(`${ORIGIN}/pair#${SECRET}`, ORIGIN)).toEqual({ ok: true, secret: SECRET });
  });

  it('rejects a link that belongs to another address', () => {
    expect(parseInvitationLink(`http://192.168.1.99:4317/pair#${SECRET}`, ORIGIN)).toEqual({
      ok: false,
      error: INVITATION_LINK_WRONG_ORIGIN_MESSAGE,
    });
  });

  it('rejects a same-origin link that is not the pairing route', () => {
    expect(parseInvitationLink(`${ORIGIN}/overview#${SECRET}`, ORIGIN)).toEqual({
      ok: false,
      error: INVITATION_LINK_INVALID_MESSAGE,
    });
  });

  it('rejects a link without a fragment and any garbage text', () => {
    for (const raw of [
      `${ORIGIN}/pair`,
      '',
      'not a link',
      `${ORIGIN}/pair#short`,
      `${ORIGIN}/pair#${'a'.repeat(23)}`,
      `${ORIGIN}/pair#bad secret`,
    ]) {
      expect(parseInvitationLink(raw, ORIGIN)).toEqual({ ok: false, error: INVITATION_LINK_INVALID_MESSAGE });
    }
  });

  it('strips the address bar fragment before the pasted secret leaves memory', () => {
    const replaceState = vi.fn();
    const prepared = preparePastedInvitation(`${ORIGIN}/pair#${SECRET}`, ORIGIN, { replaceState });

    expect(prepared).toEqual({ ok: true, secret: SECRET });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/pair');

    replaceState.mockClear();
    expect(preparePastedInvitation(`${ORIGIN}/pair`, ORIGIN, { replaceState })).toMatchObject({ ok: false });
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('StrictMode fragment consumption', () => {
  it('consumes a fragment once and keeps the confirmation form usable after effect replay', async () => {
    window.history.replaceState(null, '', `/pair#${SECRET}`);
    const replaceState = vi.spyOn(window.history, 'replaceState');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<StrictMode><Pair /></StrictMode>);
    });

    expect(window.location.hash).toBe('');
    expect(container.querySelector('#pair-confirmation-code')).not.toBeNull();
    expect(container.textContent).toContain('Confirmation code');
    expect(replaceState.mock.calls.filter(([, , url]) => url === '/pair')).toHaveLength(1);
  });

  it('does not spend the boot guard on an empty hash', () => {
    resetPairingBootGuardForTests();
    const browser = makeBrowser('');
    watchPairingLinks(browser, vi.fn())();

    browser.location.hash = `#${SECRET}`;
    const onInvitation = vi.fn();
    watchPairingLinks(browser, onInvitation)();

    expect(onInvitation).toHaveBeenCalledWith(SECRET);
    expect(browser.history.replaceState).toHaveBeenCalledWith(null, '', '/pair');
  });

  it('consumes a fresh invitation on a later mount', () => {
    resetPairingBootGuardForTests();
    const browser = makeBrowser(`#${SECRET}`);
    const first = vi.fn();
    watchPairingLinks(browser, first)();
    expect(first).toHaveBeenCalledWith(SECRET);

    browser.location.hash = `#${SECOND_SECRET}`;
    const second = vi.fn();
    watchPairingLinks(browser, second)();
    expect(second).toHaveBeenCalledWith(SECOND_SECRET);
    expect(browser.history.replaceState).toHaveBeenCalledWith(null, '', '/pair');
  });

  it('scrubs a replayed fragment even when the entry already consumed it', () => {
    const browser = makeEntryBrowser(`#${SECRET}`);
    const first = vi.fn();
    watchPairingLinks(browser, first)();
    expect(first).toHaveBeenCalledWith(SECRET);
    expect(browser.location.hash).toBe('');

    // The same document entry still carries the fragment; the replay must not
    // trigger a second redemption, but the secret must still leave the address bar.
    browser.location.hash = `#${SECRET}`;
    const replay = vi.fn();
    watchPairingLinks(browser, replay)();
    expect(replay).not.toHaveBeenCalled();
    // The fake clears the hash when replaceState is given '/pair'.
    expect(browser.location.hash).toBe('');
  });

  it('accepts the same link again when it arrives on a later document entry', () => {
    const browser = makeEntryBrowser(`#${SECRET}`);
    watchPairingLinks(browser, vi.fn())();
    expect(browser.location.hash).toBe('');

    // A later reopening is a fresh entry with no consumed marker.
    (browser.history as { state: unknown }).state = null;
    browser.location.hash = `#${SECRET}`;
    const reopened = vi.fn();
    watchPairingLinks(browser, reopened)();
    expect(reopened).toHaveBeenCalledWith(SECRET);
    expect(browser.location.hash).toBe('');
  });
});

describe('pairing onboarding screen', () => {
  it('offers the invitation link and confirmation code fields with host instructions', () => {
    const html = renderToStaticMarkup(
      <PairOnboarding origin={ORIGIN} onPaired={noop} />,
    );

    expect(html).toContain('Pair this tablet with AI Dashboard');
    expect(html).toContain('On the PC open Settings -&gt; Connect a tablet');
    expect(PAIRING_ONBOARDING_HELP).toBe('On the PC open Settings -> Connect a tablet');
    expect(html).toContain('Invitation link');
    expect(html).toContain('Confirmation code');
    expect(html).toContain('value="Tablet"');
    expect(html).not.toContain(SECRET);
  });

  it('shows the unauthorized notice after a revoked tablet is routed here', () => {
    const html = renderToStaticMarkup(
      <PairOnboarding origin={ORIGIN} notice={PAIR_UNAUTHORIZED_MESSAGE} onPaired={noop} />,
    );
    expect(html).toContain(PAIR_UNAUTHORIZED_MESSAGE);
  });

  it('blocks a second redemption while a pasted invitation is still pending', async () => {
    window.history.replaceState(null, '', '/pair');
    resetPairingBootGuardForTests();
    const gate: { promise: Promise<Response>; resolve: (value: Response) => void } = (() => {
      let resolve!: (value: Response) => void;
      const promise = new Promise<Response>((settle) => { resolve = settle; });
      return { promise, resolve };
    })();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetchMock);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<Pair />);
    });

    setInput('pair-invitation-link', `${window.location.origin}/pair#${SECRET}`);
    setInput('pair-confirmation-code', '123456');
    await submitForm();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.history.replaceState(null, '', `/pair#${SECOND_SECRET}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit?.disabled).toBe(true);
    await submitForm();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      gate.resolve(new Response(
        JSON.stringify({ deviceId: 'dev_1', deviceToken: 'device-token' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Paired');
  });

  it('sends one redemption when two submits arrive before React commits', async () => {
    window.history.replaceState(null, '', '/pair');
    resetPairingBootGuardForTests();
    const gate: { promise: Promise<Response>; resolve: (value: Response) => void } = (() => {
      let resolve!: (value: Response) => void;
      const promise = new Promise<Response>((settle) => { resolve = settle; });
      return { promise, resolve };
    })();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', fetchMock);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<Pair />);
    });

    setInput('pair-invitation-link', `${window.location.origin}/pair#${SECRET}`);
    setInput('pair-confirmation-code', '123456');

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing pairing form');
    await act(async () => {
      // Both events land before React can commit the disabled state.
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      gate.resolve(new Response(
        JSON.stringify({ deviceId: 'dev_1', deviceToken: 'device-token' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
      await Promise.resolve();
    });
  });
});
