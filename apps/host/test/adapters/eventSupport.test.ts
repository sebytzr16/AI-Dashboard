import { describe, expect, it } from 'vitest';
import { projectNameFor } from '../../src/adapters/shared/eventSupport.js';

describe('projectNameFor', () => {
  it('returns the final folder segment for POSIX and Windows paths', () => {
    expect(projectNameFor('/home/dev/aidash')).toBe('aidash');
    expect(projectNameFor('C:\\Users\\dev\\aidash')).toBe('aidash');
  });

  it('ignores a trailing separator and rejects empty or root paths', () => {
    expect(projectNameFor('/home/dev/aidash/')).toBe('aidash');
    expect(projectNameFor('C:\\Users\\dev\\aidash\\')).toBe('aidash');
    expect(projectNameFor('/')).toBeUndefined();
    expect(projectNameFor('')).toBeUndefined();
    expect(projectNameFor(null)).toBeUndefined();
  });
});
