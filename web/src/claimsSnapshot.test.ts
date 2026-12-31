import { describe, expect, it } from 'vitest';
import { claimsOverlayAllowed, parseClaimsAsOf } from './claimsSnapshot';
import type { Meta } from './types';

const meta = (claimsAsOf: string | null): Meta => ({
  padUsVersion: null, padUsDate: null, smaDate: null, claimsAsOf, supportedStates: [], dataSources: [],
});

describe('parseClaimsAsOf', () => {
  it('parses Postgres timestamptz text', () => {
    expect(parseClaimsAsOf('2026-12-16 00:14:03.5+00')?.toISOString()).toBe('2026-12-16T00:14:03.500Z');
  });
  it('rejects missing and invalid values', () => {
    expect(parseClaimsAsOf(null)).toBeNull();
    expect(parseClaimsAsOf(undefined)).toBeNull();
    expect(parseClaimsAsOf('')).toBeNull();
    expect(parseClaimsAsOf('not a date')).toBeNull();
  });
});

describe('claimsOverlayAllowed in snapshot mode', () => {
  it('allows a valid snapshot date', () => {
    expect(claimsOverlayAllowed(meta('2026-12-16 00:14:03+00'), true)).toBe(true);
  });
  it('allows an old but valid snapshot date (no age cut-off)', () => {
    expect(claimsOverlayAllowed(meta('2020-01-01 00:00:00+00'), true)).toBe(true);
  });
  it('blocks a missing date', () => {
    expect(claimsOverlayAllowed(meta(null), true)).toBe(false);
  });
  it('blocks an invalid date', () => {
    expect(claimsOverlayAllowed(meta('garbage'), true)).toBe(false);
  });
  it('blocks while /meta is loading or after it failed', () => {
    expect(claimsOverlayAllowed(undefined, true)).toBe(false);
  });
});

describe('claimsOverlayAllowed outside snapshot mode (unchanged behaviour)', () => {
  it('always allows the overlay', () => {
    expect(claimsOverlayAllowed(undefined, false)).toBe(true);
    expect(claimsOverlayAllowed(meta(null), false)).toBe(true);
    expect(claimsOverlayAllowed(meta('2020-01-01 00:00:00+00'), false)).toBe(true);
  });
});
