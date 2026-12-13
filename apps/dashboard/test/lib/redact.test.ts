import { describe, expect, it } from 'vitest';
import { redact } from '../../src/lib/redact';

describe('redact', () => {
  it('removes a complete unquoted Authorization value', () => {
    const output = redact('Authorization: Basic dXNlcjpwYXNz\nnext line stays');
    expect(output).not.toContain('dXNlcjpwYXNz');
    expect(output).toContain('next line stays');
  });

  it('removes a multi-part Digest credential without consuming the next line', () => {
    const output = redact('authorization: Digest username="a", response="deadbeef"\nStatus: ok');
    expect(output).not.toContain('deadbeef');
    expect(output).not.toContain('username=');
    expect(output).toContain('Status: ok');
  });
});
