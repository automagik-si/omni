/** Nobody turns several copies on without reading what is still missing. */
import { describe, expect, test } from 'bun:test';
import { OPEN_ISSUES, readMultiCopy } from '../multi-copy';

describe('OMNI_MULTI_COPY', () => {
  test('off unless asked for', () => {
    for (const value of [undefined, '', ' ', 'false', 'FALSE']) {
      expect(readMultiCopy({ OMNI_MULTI_COPY: value })).toBe(false);
    }
  });

  test('"true" stops the start and says what is missing and how to go on', () => {
    expect(OPEN_ISSUES.length).toBeGreaterThan(0);
    let message = '';
    try {
      readMultiCopy({ OMNI_MULTI_COPY: 'true' });
    } catch (error) {
      message = (error as Error).message;
    }
    for (const issue of OPEN_ISSUES) expect(message).toContain(issue);
    expect(message).toContain('OMNI_MULTI_COPY=experimental');
  });

  test('"experimental" turns it on', () => {
    expect(readMultiCopy({ OMNI_MULTI_COPY: 'experimental' })).toBe(true);
    expect(readMultiCopy({ OMNI_MULTI_COPY: ' Experimental ' })).toBe(true);
  });

  test('anything else stops the start: two processes must not disagree about it', () => {
    for (const value of ['1', 'yes', 'on', 'ture']) {
      expect(() => readMultiCopy({ OMNI_MULTI_COPY: value })).toThrow('OMNI_MULTI_COPY');
    }
  });
});
