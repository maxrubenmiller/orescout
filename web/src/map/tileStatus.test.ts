import { describe, expect, it } from 'vitest';
import { deriveTileStatus } from './tileStatus';
import type { RecoverySummary } from './tileRecovery';

const base: RecoverySummary = {
  legalityFailed: 0, legalityRetrying: 0, optionalFailed: [], optionalRetrying: 0, canRetry: false, paused: false,
};

describe('deriveTileStatus', () => {
  it('is hidden when everything loaded', () => {
    expect(deriveTileStatus(base, false)).toEqual({ kind: 'hidden' });
  });
  it('shows loading only for legality sources', () => {
    expect(deriveTileStatus(base, true)).toEqual({ kind: 'loading' });
  });
  it('legality failures outrank loading and optional failures', () => {
    const s = { ...base, legalityFailed: 2, optionalFailed: ['mrds'], canRetry: true };
    expect(deriveTileStatus(s, true)).toEqual({ kind: 'incomplete', canRetry: true });
    expect(deriveTileStatus({ ...s, legalityRetrying: 1 }, false)).toEqual({ kind: 'retrying' });
  });
  it('optional failures never claim land status is missing', () => {
    expect(deriveTileStatus({ ...base, optionalFailed: ['claims', 'mrds'], canRetry: true }, false))
      .toEqual({ kind: 'optional', sources: ['claims', 'mrds'], canRetry: true });
  });
});
