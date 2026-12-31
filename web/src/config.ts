// Build-time switches for the public demo deployment (deploy/vm). Every one defaults to the
// local-development behaviour, so `npm run dev` with no .env changes nothing.
// Vite inlines import.meta.env at build time: these are fixed per build, never secrets.

const flag = (v: string | undefined, dflt: boolean): boolean =>
  v == null || v.trim() === '' ? dflt : v.trim().toLowerCase() === 'true';

/** Saved pins (API + UI). The public demo builds with false: no pin UI, no /pins requests. */
export const PINS_ENABLED = flag(import.meta.env.VITE_FEATURE_PINS, true);

/**
 * The claims overlay is a frozen snapshot, not refreshed nightly (public demo v1). Replaces the
 * ">48h = pipeline behind" warning with a steady snapshot label; the overlay is disabled when the
 * snapshot date is missing or invalid. Turn off once the hosted nightly claims job exists.
 */
export const CLAIMS_SNAPSHOT_MODE = flag(import.meta.env.VITE_CLAIMS_SNAPSHOT, false);

/** Data release this build was made for; compared with /meta releaseId to prompt a reload. */
export const RELEASE_ID = (import.meta.env.VITE_RELEASE_ID ?? '').trim();

/** Esri ArcGIS Location Platform key (basemap privilege only, referrer-restricted). Public by design. */
export const ESRI_API_KEY = (import.meta.env.VITE_ESRI_API_KEY ?? '').trim();

/**
 * Allow the keyless Esri World Imagery endpoint when no imagery key is set. Local development
 * only: the public build sets false, so satellite appears only with a licensed key.
 */
export const ALLOW_KEYLESS_IMAGERY = flag(import.meta.env.VITE_ALLOW_KEYLESS_IMAGERY, true);

/** Glyph (map label font) URL template. The public build serves them from its own origin. */
export const GLYPHS_URL = (import.meta.env.VITE_GLYPHS_URL ?? '').trim()
  || 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf';

/** Source repository linked from the About panel. */
export const REPO_URL = 'https://github.com/maxrubenmiller/orescout';
