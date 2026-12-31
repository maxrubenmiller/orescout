import { CLAIMS_SNAPSHOT_MODE } from './config';
import type { Meta } from './types';

/**
 * meta.claimsAsOf arrives as Postgres timestamptz text ("2026-06-18 23:18:10.139105+00"). Make it
 * ISO-parseable ("T" separator, full "+00:00" offset) before Date() sees it. Null if missing or
 * unparseable.
 */
export function parseClaimsAsOf(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const d = new Date(raw.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Whether the claims overlay may be shown. In snapshot mode the overlay is only honest when we can
 * say WHEN it is from, so it stays off until /meta has loaded with a valid claims date: a missing,
 * invalid or not-yet-loaded (or failed) /meta all disable it. An old but valid date is allowed, with
 * no age warning (the snapshot is frozen on purpose). Outside snapshot mode the existing behaviour
 * is unchanged: always allowed, and the 48h freshness warning in DataVintage still applies.
 */
export function claimsOverlayAllowed(meta: Meta | undefined, snapshotMode: boolean = CLAIMS_SNAPSHOT_MODE): boolean {
  if (!snapshotMode) return true;
  return parseClaimsAsOf(meta?.claimsAsOf) != null;
}

export const formatDate = (d: Date) =>
  d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
