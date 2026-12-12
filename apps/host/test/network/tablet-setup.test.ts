import { expect, it, vi } from 'vitest';
import { adbArgs, chromeInvitationCommand, chromeNewTabUrl, connectedDevice, withChromeForward } from '../../../../scripts/tablet-setup.mjs';

it('selects exactly one ready device and constructs scoped adb and Chrome commands', () => {
  expect(connectedDevice('List of devices attached\r\nabc-123\tdevice\r\n', 'abc-123\r\n')).toBe('abc-123');
  expect(() => connectedDevice('List of devices attached\nemulator-5554\tdevice', '')).toThrow(/USB/);
  expect(() => connectedDevice('List of devices attached\n192.168.1.10:5555\tdevice', 'other')).toThrow(/USB/);
  expect(() => connectedDevice('List of devices attached\na\tdevice\nb\toffline')).toThrow();
  expect(() => connectedDevice('List of devices attached\na\tunauthorized')).toThrow();
  expect(adbArgs('abc-123', 'forward', '--no-rebind', 'tcp:9222', 'localabstract:chrome_devtools_remote')).toEqual([
    '-s', 'abc-123', 'forward', '--no-rebind', 'tcp:9222', 'localabstract:chrome_devtools_remote',
  ]);
  const origin = 'https://192.168.1.10:4317';
  const page = `${origin}/pair`;
  const secret = 'opaque_Secret-12345678';
  expect(new URL(chromeNewTabUrl(page)).search).toBe(`?${encodeURIComponent(page)}`);
  expect(() => chromeNewTabUrl(`${page}#${secret}`)).toThrow();
  expect(() => chromeNewTabUrl(page.replace('https:', 'http:'))).toThrow();
  expect(chromeInvitationCommand(origin, secret)).toMatchObject({ method: 'Runtime.evaluate',
    params: { expression: expect.stringContaining(secret) } });
});

it('removes and verifies only its own ADB forward when interrupted, even during creation', async () => {
  const controller = new AbortController();
  const adb = vi.fn(async (...args: string[]) => {
    if (args.includes('--no-rebind')) controller.abort();
    return args.includes('--list') ? 'another-device tcp:9223 localabstract:other' : '';
  });
  const action = vi.fn();
  await expect(withChromeForward(adb, 'tablet-usb', controller.signal, action)).rejects.toThrow();
  expect(action).not.toHaveBeenCalled();
  expect(adb.mock.calls).toEqual([
    ['forward', '--no-rebind', 'tcp:9222', 'localabstract:chrome_devtools_remote'],
    ['forward', '--remove', 'tcp:9222'],
    ['forward', '--list'],
  ]);
  const failed = vi.fn(async (...args: string[]) =>
    args.includes('--list') ? 'tablet-usb tcp:9222 localabstract:chrome_devtools_remote' : '');
  await expect(withChromeForward(failed, 'tablet-usb', new AbortController().signal, async () => {}))
    .rejects.toThrow('could not verify removal');
});
