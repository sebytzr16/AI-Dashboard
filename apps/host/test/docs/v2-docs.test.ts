import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Wording checks for the V2 release docs. These only assert the prose that the
 * docs promise the safety behavior; the behavior itself is pinned by real route
 * and stream tests in v2-docs-boundary.test.ts.
 */

function readDoc(name: string): string {
  return readFileSync(new URL(`../../../../docs/v2/${name}`, import.meta.url), 'utf8');
}

function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Section "${start}" is missing`);
  return text.slice(from, to);
}

const USER_GUIDE = readDoc('USER-GUIDE.md');
const RELEASE_NOTES = readDoc('RELEASE-NOTES.md');
const TROUBLESHOOTING = readDoc('TROUBLESHOOTING.md');

describe('V2 docs match the network boundary', () => {
  it('does not claim that LAN traffic is metadata only', () => {
    for (const [name, doc] of [['USER-GUIDE.md', USER_GUIDE], ['RELEASE-NOTES.md', RELEASE_NOTES]] as const) {
      expect(doc, name).not.toMatch(/carries metadata only/i);
    }
  });

  it('states that captured conversation content is not sent to paired devices', () => {
    expect(USER_GUIDE).toMatch(/conversation content stays on the host/i);
    expect(USER_GUIDE).toMatch(/does not receive captured chat/i);
    expect(USER_GUIDE).toMatch(/never carries message\s+text/i);
  });

  it('warns that the USB reverse rule exposes the dashboard to other tablet apps', () => {
    const usb = between(USER_GUIDE, '## Pair the tablet over USB once', '## Pair over Wi-Fi');
    expect(usb).toMatch(/any app on the tablet/i);
    expect(usb).toMatch(/keep content capture off/i);
    expect(usb).toMatch(/bypasses the\s+loopback-only content\s+rule/i);
    expect(usb).toMatch(/adb reverse --remove tcp:4317/);
  });

  it('says the USB check stores no credential and only the Wi-Fi origin needs pairing', () => {
    const upgrade = between(RELEASE_NOTES, '## Upgrade and migration', '## Known limits');
    expect(upgrade).toMatch(/the usb check stores none/i);
    expect(upgrade).toMatch(/only the Wi-Fi LAN origin requires\s+pairing/i);
  });

  it('does not send users to Settings for a port change while the listener is down', () => {
    const port = between(TROUBLESHOOTING, '### 9. Is the host running', '### 10.');
    expect(port).not.toMatch(/change the port in Settings/i);
    expect(port).toMatch(/settings\.json/);
    expect(port).toMatch(/cannot\s+open it to change the port/i);
  });

  it('gives the port-conflict remedy without the unreachable Settings screen', () => {
    const start = between(TROUBLESHOOTING, '## The host will not start', '## Still stuck');
    expect(start).not.toMatch(/change it\./i);
    expect(start).toMatch(/settings\.json/);
  });
});
