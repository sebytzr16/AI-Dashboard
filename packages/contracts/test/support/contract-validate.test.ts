import { describe, expect, it } from 'vitest';
import { AS_OF } from './contract-samples.js';
import { expectMeasured, expectRestResponse } from './contract-validate.js';
import type { RestResponseKind } from './contract-validate.js';

describe('contract validator helpers', () => {
  it('rejects measurements whose null value and quality disagree', () => {
    expect(() => expectMeasured({ value: null, quality: 'exact' }, 'measured')).toThrow();
    expect(() => expectMeasured({ value: 0, quality: 'unavailable' }, 'measured')).toThrow();
    expect(() => expectMeasured({ value: 0, quality: 'exact' }, 'measured')).not.toThrow();
    expect(() => expectMeasured({ value: 0, quality: 'stale', asOf: AS_OF }, 'measured')).not.toThrow();
    expect(() => expectMeasured({ value: null, quality: 'unavailable' }, 'measured')).not.toThrow();
  });

  it('throws on a response kind that has no validator', () => {
    expect(() => expectRestResponse('bogus' as RestResponseKind, {})).toThrow(/Unhandled REST response kind/);
  });
});
