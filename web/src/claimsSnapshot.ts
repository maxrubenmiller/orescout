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
 * say WHEN it is from, so a missing or invalid date disables it (meta not loaded yet → allowed;
 * the toggle is off by default). Outside snapshot mode the existing behaviour is unchanged.
 */
export function claimsOverlayAllowed(meta: Meta | undefined): boolean {
  if (!CLAIMS_SNAPSHOT_MODE || !meta) return true;
  return parseClaimsAsOf(meta.claimsAsOf) != null;
}

export const formatDate = (d: Date) =>
  d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
