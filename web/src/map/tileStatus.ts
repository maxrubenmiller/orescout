import type { RecoverySummary } from './tileRecovery';

// Honest coverage state for the overlays (TILE_CACHING_FIX_SPEC §4 commit 5). Missing land status is
// always shown as incomplete, never as silently blank (blank land reads as "nothing restricted here").

export type TileStatusState =
  | { kind: 'hidden' }
  | { kind: 'loading' }
  | { kind: 'retrying' }
  | { kind: 'incomplete'; canRetry: boolean }
  | { kind: 'optional'; sources: string[]; canRetry: boolean };

export const OPTIONAL_NAMES: Record<string, string> = {
  claims: 'claims', mrds: 'gold sites', waterways: 'waterways', access: 'access', prospectivity: 'prospectivity',
};

/** Legality failures outrank everything; optional-layer failures never claim land status is missing. */
export function deriveTileStatus(s: RecoverySummary, legalityLoading: boolean): TileStatusState {
  if (s.legalityRetrying > 0) return { kind: 'retrying' };
  if (s.legalityFailed > 0) return { kind: 'incomplete', canRetry: s.canRetry };
  if (legalityLoading) return { kind: 'loading' };
  if (s.optionalFailed.length > 0) return { kind: 'optional', sources: s.optionalFailed, canRetry: s.canRetry };
  return { kind: 'hidden' };
}

