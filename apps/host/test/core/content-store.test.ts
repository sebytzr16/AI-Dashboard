import { describe, expect, it } from 'vitest';
import { ContentStore, redactText } from '../../src/privacy/ContentStore.js';
import type { ConversationMessage } from '@aidash/contracts';

function message(id: string, text: string): ConversationMessage {
  return { id, kind: 'response', observedAt: '2026-11-28T10:00:00.000Z', text, state: 'complete' };
}

describe('ContentStore', () => {
  it('redacts likely credentials before storing', () => {
    const secrets = [
      'sk-abcdefghijklmnop1234',
      'ghp_abcdefghijklmnopqrst',
      'AKIAABCDEFGHIJKLMNOP',
      'Bearer abcdefghijklmnop',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEsecret\n-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const result = redactText(secrets);
    expect(result.redacted).toBe(true);
    for (const secret of ['sk-abcdefghijklmnop1234', 'ghp_abcdefghijklmnopqrst',
      'AKIAABCDEFGHIJKLMNOP', 'abcdefghijklmnop', 'MIIEsecret']) {
      expect(result.text).not.toContain(secret);
    }
    expect(result.text).toContain('[redacted');
  });

  it('redacts a complete Authorization value within its own line', () => {
    const result = redactText([
      'Authorization: Basic dXNlcjpwYXNz d29yZA==',
      'Status: ok',
      'Authorization:',
      'not a header value',
    ].join('\n'));

    expect(result.text).not.toContain('dXNlcjpwYXNz');
    expect(result.text).not.toContain('d29yZA==');
    expect(result.text).toContain('Status: ok');
    expect(result.text).toContain('not a header value');
  });

  it('redacts the full inline multi-part Digest credential without consuming prose', () => {
    const result = redactText(
      'Proxy sent Authorization: Digest username="u", realm="r", nonce="abc123", uri="/x", response="deadbeef" before retrying.',
    );
    expect(result.redacted).toBe(true);
    for (const secret of ['username', 'realm', 'nonce', 'abc123', 'deadbeef', 'uri="/x"']) {
      expect(result.text).not.toContain(secret);
    }
    expect(result.text).toContain('before retrying.');
  });

  it('redacts inline Negotiate and NTLM credential tokens', () => {
    const negotiate = redactText('Proxy offered Authorization: Negotiate TlRMTVNTUAABAAAAB4IIogAAAAA= then continue');
    expect(negotiate.text).not.toContain('TlRMTVNTUAAB');
    expect(negotiate.text).toContain('then continue');

    const ntlm = redactText('Proxy offered Authorization: NTLM TlRMTVNTUAADAAAAGAAYAAAA');
    expect(ntlm.text).not.toContain('TlRMTVNTUAAD');
  });

  it('redacts an inline Authorization credential without consuming following prose', () => {
    const scheme = redactText('Send Authorization: Basic c2VjcmV0 then retry the call.');
    expect(scheme.redacted).toBe(true);
    expect(scheme.text).not.toContain('c2VjcmV0');
    expect(scheme.text).toContain('then retry the call.');

    const bare = redactText('The Authorization: abc123 header is required.');
    expect(bare.text).toBe('The Authorization: [redacted] header is required.');
  });

  it('keeps entries and bytes bounded by evicting the oldest messages', () => {
    const store = new ContentStore(400, 3, 120, () => true);
    for (let index = 1; index <= 5; index++) {
      expect(store.append('ws', 'runtime', message(`m${index}`, 'x'.repeat(100)))).toBe(true);
    }
    expect(store.count('ws')).toBe(3);
    expect(store.bytes('ws')).toBeLessThanOrEqual(400);
    const page = store.page('ws', 'runtime', null, 10);
    expect(page.messages.map((item) => item.id)).toEqual(['m3', 'm4', 'm5']);
  });

  it('truncates oversized messages and pages by opaque cursor', () => {
    const store = new ContentStore(10_000, 10, 20, () => true);
    for (let index = 1; index <= 3; index++) store.append('ws', 'runtime', message(`m${index}`, 'y'.repeat(50)));
    const first = store.page('ws', 'runtime', null, 2);
    expect(first.messages).toHaveLength(2);
    expect(first.messages[0]?.state).toBe('partial');
    expect(first.nextCursor).not.toBeNull();
    const second = store.page('ws', 'runtime', first.nextCursor, 2);
    expect(second.messages.map((item) => item.id)).toEqual(['m3']);
    expect(second.nextCursor).toBeNull();
  });

  it('refuses writes and reads when capture is disabled, and invalidation clears cursors', () => {
    let enabled = false;
    const store = new ContentStore(4096, 10, 256, () => enabled);
    expect(store.append('ws', 'runtime', message('m1', 'hello'))).toBe(false);
    expect(store.page('ws', 'runtime', null, 10).availability).toBe('capture_disabled');

    enabled = true;
    store.append('ws', 'runtime', message('m1', 'hello'));
    store.append('ws', 'runtime', message('m2', 'world'));
    const page = store.page('ws', 'runtime', null, 1);
    const cursor = page.nextCursor;
    store.purge('ws');
    expect(store.count('ws')).toBe(0);
    expect(cursor).not.toBeNull();
    if (cursor) expect(store.page('ws', 'runtime', cursor, 10).availability).toBe('unsupported');
  });
});
