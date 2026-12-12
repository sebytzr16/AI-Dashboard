import { describe, expect, it } from 'vitest';
import { projectIdFor } from '../../src/adapters/shared/eventSupport.js';

describe('projectIdFor', () => {
  it('derives an adapter-agnostic id from the working directory', () => {
    const cwd = process.platform === 'win32' ? 'C:\\work\\OnDeviceLLM' : '/work/OnDeviceLLM';
    expect(projectIdFor(cwd)).toMatch(/^project:[0-9a-f]{16}$/);
  });

  it('returns one id for the same folder seen by different adapters', () => {
    const cwd = process.platform === 'win32' ? 'C:\\work\\OnDeviceLLM' : '/work/OnDeviceLLM';
    const separators = process.platform === 'win32' ? '\\' : '/';
    expect(projectIdFor(cwd)).toBe(projectIdFor(`${cwd}${separators}`));
  });

  it.skipIf(process.platform !== 'win32')('folds case and separator variants of one folder together', () => {
    expect(projectIdFor('C:\\Users\\Dev\\OnDeviceLLM')).toBe(projectIdFor('c:/users/dev/OnDeviceLLM/'));
  });

  it('returns undefined without a working directory', () => {
    expect(projectIdFor(null)).toBeUndefined();
    expect(projectIdFor('')).toBeUndefined();
  });
});
