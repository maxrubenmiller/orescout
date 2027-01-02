import type { StyleSpecification, FilterSpecification } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import { tileBaseUrl, mapboxToken } from '../api';
import { ALLOW_KEYLESS_IMAGERY, ESRI_API_KEY } from '../config';
import type { Basemap } from '../store';

// The MapLibre map is created once on mount; Fast Refresh won't recreate it, so edits to the
// map style/source-layers would otherwise leave a stale map until a hard refresh. Force a full
// reload when this module changes during dev.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());

// Out-of-scope mask filter. The authoritative supported-state list comes from the API's /meta
// (its SupportedStates config, kept in lockstep with etl/sources.json by
// scripts/test/supported_states_sync.sh) — the frontend never hardcodes it (§6.13: the UI never
// changes when a state is added). Empty list (meta not loaded yet) => grey NOTHING until we know.
export function outOfScopeMaskFilter(supportedStates: string[]): FilterSpecification {
  return supportedStates.length
    ? ['!', ['in', ['get', 'STUSAB'], ['literal', supportedStates]]]
    : ['in', ['get', 'STUSAB'], ['literal', []]];
}

// MVT vector-layer name as ENCODED IN THE TILE by pg_tileserv = the full schema-qualified
// table id (verified by decoding a .pbf). NOTE: the TileJSON `vector_layers[].id` reports it
// WITHOUT the schema, which is misleading — the tile itself uses `tiles.legality_display`.
// docs/planning/UI_CHANGES.md Changes 1+2: the MAP renders the display-only PARTITION tables (dissolved per
// verdict + most-restrictive clip) so fills are uniform (no overlap darkening) and green is absent
// under yellow. The VERDICT ENGINE still queries tiles.legality_polygons — this repoint is
// display-only and cannot change a verdict.
export const LEGALITY_SRC_LAYER = 'tiles.legality_display';
export const LEGALITY_LOWZOOM_SRC_LAYER = 'tiles.legality_display_lowzoom';
// The RED outline draws from the ORIGINAL polygons (natural boundaries), NOT the dissolved display
// partition — otherwise the line layer traces the display build's internal grid/subdivide seams as
// spurious red lines over the fill. Fill = display (uniform, no darkening); outline = original (clean).
export const LEGALITY_OUTLINE_SRC_LAYER = 'tiles.legality_polygons';
export const LEGALITY_OUTLINE_LOWZOOM_SRC_LAYER = 'tiles.legality_lowzoom';
export const CLAIMS_SRC_LAYER = 'tiles.claims_polygons';
export const WATERWAYS_SRC_LAYER = 'tiles.waterways';
export const MRDS_SRC_LAYER = 'tiles.mrds';
export const PROSPECTIVITY_SRC_LAYER = 'tiles.prospectivity';
export const ACCESS_SRC_LAYER = 'tiles.access';

// Prospecting-potential zoom gates (owner call #1): High from z7, Moderate from z10
// (mirrors how claims z9 / waterways z10 gate density).
export const PROSPECTIVITY_HIGH_MINZOOM = 7;
export const PROSPECTIVITY_MODERATE_MINZOOM = 10;

// Earliest zoom at which each optional overlay draws. Used for BOTH the source minzoom and the layer
// minzoom: after a tile error MapLibre requests the failed tile's parents down to the SOURCE minzoom,
// and with minzoom 0 that meant 1-4 MB, multi-second z8/z7 claims and waterways tiles requested exactly
// while the tile server was already failing, for layers that cannot draw at that zoom.
export const CLAIMS_MINZOOM = 9;
export const WATERWAYS_MINZOOM = 10;
export const MRDS_MINZOOM = 8;

// All prospectivity layer ids — MapView toggles/hit-tests the whole set (symbols + the
// F-5 fallback circles beneath them).
export const PROSPECTIVITY_LAYER_IDS = [
  'prospectivity-high-fallback',
  'prospectivity-moderate-fallback',
  'prospectivity-high-producer',
  'prospectivity-high-chemistry',
  'prospectivity-moderate',
];

// Access & trails zoom gates (owner lock #4: roads gate HIGHER than trails so low zooms don't
// drown in forest-road spaghetti — mirrors how claims z9 / waterways z10 gate density).
// Trails from z9, roads from z10 (aligns waterways). z8 was rejected by measurement: a tile
// carries ALL rows regardless of client-side layer gating, and the worst z8 tile (Sierra
// foothills) weighed 692 KB vs the 500 KB budget; worst z9 tile measured 421 KB (2026-07-14).
export const ACCESS_TRAIL_MINZOOM = 9;
export const ACCESS_ROAD_MINZOOM = 10;

// Access layer ids per travel-mode class — MapView toggles/hit-tests these sets. Each class
// splits road/trail so the road half can gate at the higher minzoom (hike_in is trail-only by
// construction — non-motorized segments are never roads).
export const ACCESS_LAYER_IDS: Record<'drive' | 'offRoad' | 'hikeIn', string[]> = {
  drive: ['access-drive-road', 'access-drive-trail'],
  offRoad: ['access-offroad-road', 'access-offroad-trail'],
  hikeIn: ['access-hikein'],
};
export const ALL_ACCESS_LAYER_IDS = [
  ...ACCESS_LAYER_IDS.drive, ...ACCESS_LAYER_IDS.offRoad, ...ACCESS_LAYER_IDS.hikeIn,
];

// Below this zoom the legality overlay renders from the generalized `tiles.legality_lowzoom`
// layer (simplified + sub-pixel polygons dropped at ETL, scripts/etl/build_lowzoom.sql). The
// full-resolution table produced 1-3 MB tiles at z5-6 that blew pg_tileserv's 10s statement
// timeout under a normal concurrent viewport fetch -> HTTP 500 -> RED/YELLOW land silently
// rendered blank at state-wide zooms (IMP-07 / review finding F-3).
export const LOWZOOM_SPLIT = 9;

/**
 * Satellite needs a licensed source in the public build: an Esri ArcGIS Location Platform key
 * (VITE_ESRI_API_KEY) or a Mapbox token. The keyless Esri endpoint is for local development only
 * (VITE_ALLOW_KEYLESS_IMAGERY=false in the public build). Without any of them the satellite option
 * is hidden and the map opens on topo.
 */
export const SATELLITE_AVAILABLE = Boolean(ESRI_API_KEY || mapboxToken || ALLOW_KEYLESS_IMAGERY);

export function basemapTiles(b: Basemap): { tiles: string[]; attribution: string } {
  if (b === 'satellite' && !SATELLITE_AVAILABLE) b = 'topo';
  if (b === 'satellite') {
    if (ESRI_API_KEY) {
      // Esri's token-authenticated World Imagery tile service (ArcGIS Location Platform). The key is
      // public by design and restricted to this site's domain in the Esri dashboard.
      return {
        tiles: [`https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token=${encodeURIComponent(ESRI_API_KEY)}`],
        attribution: 'Powered by Esri · Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
      };
    }
    if (mapboxToken) {
      return {
        tiles: [`https://api.mapbox.com/v4/mapbox.satellite/{z}/{x}/{y}@2x.jpg?access_token=${mapboxToken}`],
        attribution: '© Mapbox © Maxar',
      };
    }
    // Keyless fallback for local dev only (Esri World Imagery). See docs/planning/PROJECT_PLAN.md §7.
    return {
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
      attribution: 'Imagery © Esri',
    };
  }
  if (b === 'topo') {
    return {
      tiles: ['https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}'],
      attribution: 'USGS The National Map',
    };
  }
  return {
    tiles: ['https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png'],
    attribution: '© OpenStreetMap © CARTO',
  };
}

export function buildStyle(basemap: Basemap, supportedStates: string[] = []): StyleSpecification {
  const bm = basemapTiles(basemap);
  return {
    version: 8,
    glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
    sources: {
      basemap: { type: 'raster', tiles: bm.tiles, tileSize: 256, attribution: bm.attribution },
      states: { type: 'geojson', data: '/assets/us-states.geojson' },
      legality: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.legality_display/{z}/{x}/{y}.pbf`],
        // Never fetched below the split (all its layers carry minzoom) — belt & braces.
        minzoom: LOWZOOM_SPLIT, maxzoom: 14,
      },
      legality_lowzoom: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.legality_display_lowzoom/{z}/{x}/{y}.pbf`],
        minzoom: 0, maxzoom: LOWZOOM_SPLIT,
      },
      // Original (undissolved) polygons — used ONLY for the RED outline so borders trace natural
      // boundaries, not the display partition's grid/subdivide seams.
      legality_outline: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.legality_polygons/{z}/{x}/{y}.pbf`],
        minzoom: LOWZOOM_SPLIT, maxzoom: 14,
      },
      legality_outline_lowzoom: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.legality_lowzoom/{z}/{x}/{y}.pbf`],
        minzoom: 0, maxzoom: LOWZOOM_SPLIT,
      },
      claims: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.claims_polygons/{z}/{x}/{y}.pbf`],
        minzoom: CLAIMS_MINZOOM, maxzoom: 14,
      },
      waterways: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.waterways/{z}/{x}/{y}.pbf`],
        minzoom: WATERWAYS_MINZOOM, maxzoom: 14,
      },
      mrds: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.mrds/{z}/{x}/{y}.pbf`],
        minzoom: MRDS_MINZOOM, maxzoom: 14,
      },
      'mrds-hover': { type: 'geojson', data: emptyFC() },
      access: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.access/{z}/{x}/{y}.pbf`],
        // Never rendered below the trail gate (all its layers carry minzoom) — belt & braces,
        // and skips fetching tiles that could never draw.
        minzoom: ACCESS_TRAIL_MINZOOM, maxzoom: 14,
      },
      prospectivity: {
        type: 'vector',
        tiles: [`${tileBaseUrl}/tiles.prospectivity/{z}/{x}/{y}.pbf`],
        // Never rendered below the High gate (all its layers carry minzoom) — belt & braces,
        // and skips fetching tiles that could never draw.
        minzoom: PROSPECTIVITY_HIGH_MINZOOM, maxzoom: 14,
      },
      'prospectivity-hover': { type: 'geojson', data: emptyFC() },
      'selected-marker': { type: 'geojson', data: emptyFC() },
      selected: { type: 'geojson', data: emptyFC() },
      pins: { type: 'geojson', data: emptyFC() },
    },
    layers: [
      { id: 'basemap', type: 'raster', source: 'basemap' },

      // Legality overlays, twice: generalized low-zoom set (z < LOWZOOM_SPLIT) + full-resolution
      // detail set (z >= LOWZOOM_SPLIT). Identical styling; only source + zoom band differ.
      ...legalityLayerSet('legality_lowzoom', LEGALITY_LOWZOOM_SRC_LAYER, '-lowzoom', { maxzoom: LOWZOOM_SPLIT }, 'legality_outline_lowzoom', LEGALITY_OUTLINE_LOWZOOM_SRC_LAYER),
      ...legalityLayerSet('legality', LEGALITY_SRC_LAYER, '', { minzoom: LOWZOOM_SPLIT }, 'legality_outline', LEGALITY_OUTLINE_SRC_LAYER),

      // Active mining claims (nightly tiles — empty until ingested; renders nothing if 404).
      {
        id: 'mining-claims', type: 'fill', source: 'claims', 'source-layer': CLAIMS_SRC_LAYER,
        minzoom: CLAIMS_MINZOOM, layout: { visibility: 'none' },
        paint: { 'fill-color': '#FF8C00', 'fill-opacity': 0.35, 'fill-outline-color': '#CC6600' },
      },

      // Waterways (reference-only — USGS NHDPlus HR, all 8 states; never feeds the verdict engine,
      // §6.13). Split by flow_class: perennial = solid, intermittent = dashed. ~6M dense polylines →
      // minzoom 10 keeps low zooms readable. Flow-direction chevrons ride on top (minzoom 12).
      {
        id: 'waterways-perennial', type: 'line', source: 'waterways', 'source-layer': WATERWAYS_SRC_LAYER,
        minzoom: WATERWAYS_MINZOOM, filter: ['==', ['get', 'flow_class'], 'perennial'],
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#2f6fb0', 'line-opacity': 0.85,
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.5, 14, 1.6, 17, 3],
        },
      },
      {
        id: 'waterways-intermittent', type: 'line', source: 'waterways', 'source-layer': WATERWAYS_SRC_LAYER,
        minzoom: WATERWAYS_MINZOOM, filter: ['==', ['get', 'flow_class'], 'intermittent'],
        layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
        paint: {
          'line-color': '#2f6fb0', 'line-opacity': 0.8,
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.5, 14, 1.4, 17, 2.6],
          // dashes (unit = line width in maplibre) → reads as intermittent vs the solid perennial line
          'line-dasharray': [2, 2],
        },
      },
      // Flow-direction chevrons — a small '›' icon placed ALONG the line, centered on it, rotated to
      // the digitized (downstream) direction; only where flow_dir=1 (direction established). One layer
      // per class so each shows/hides with its sub-toggle. minzoom 12 + symbol-spacing avoids clutter
      // on the dense network. icon-keep-upright defaults FALSE for icons → true flow direction is kept
      // (a text glyph would flip to stay upright and destroy the cue — hence a drawn icon).
      {
        id: 'waterways-perennial-arrows', type: 'symbol', source: 'waterways', 'source-layer': WATERWAYS_SRC_LAYER,
        minzoom: 12,
        filter: ['all', ['==', ['get', 'flow_class'], 'perennial'], ['==', ['get', 'flow_dir'], 1]],
        layout: {
          visibility: 'none', 'symbol-placement': 'line', 'symbol-spacing': 70,
          'icon-image': 'waterway-chevron', 'icon-rotation-alignment': 'map',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 12, 0.55, 17, 0.95],
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
        },
      },
      {
        id: 'waterways-intermittent-arrows', type: 'symbol', source: 'waterways', 'source-layer': WATERWAYS_SRC_LAYER,
        minzoom: 12,
        filter: ['all', ['==', ['get', 'flow_class'], 'intermittent'], ['==', ['get', 'flow_dir'], 1]],
        layout: {
          visibility: 'none', 'symbol-placement': 'line', 'symbol-spacing': 70,
          'icon-image': 'waterway-chevron', 'icon-rotation-alignment': 'map',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 12, 0.55, 17, 0.95],
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
        },
      },

      // Access & trails (reference-only — USFS MVUM/NFS Trails + BLM GTLF; never feeds the
      // verdict engine, §6.13/§5.4). One line layer per travel_mode × road/trail so roads can
      // gate at the higher minzoom (lock #4). Palette: motorized = fuchsia family (drive solid
      // light, off-road dashed deep), non-motorized = teal short-dash — motorized vs not reads
      // at a glance, and nothing collides with the blue waterways, gold/orange markers, or the
      // red/green legality fills.
      ...accessLayerSet(),

      // Gold occurrences (reference-only — USGS MRDS, gold-filtered; never feeds the verdict
      // engine, §6.13). Points are dense in mining districts: minzoom 8 + small radius keeps it
      // legible. Past/producers rendered brighter + larger (the stronger prospecting signal).
      {
        id: 'mrds', type: 'circle', source: 'mrds', 'source-layer': MRDS_SRC_LAYER,
        minzoom: MRDS_MINZOOM, layout: { visibility: 'none' },
        paint: {
          'circle-color': ['case', ['get', 'is_producer'], '#FFC64B', '#C79A3A'],
          'circle-radius': ['interpolate', ['linear'], ['zoom'],
            8, ['case', ['get', 'is_producer'], 3, 1.8],
            14, ['case', ['get', 'is_producer'], 7, 4.5]],
          'circle-stroke-color': '#4a3600',
          'circle-stroke-width': ['case', ['get', 'is_producer'], 1, 0.4],
          'circle-opacity': 0.9,
        },
      },

      // Hover highlight ring for gold dots (driven by a geojson source updated on mousemove).
      {
        id: 'mrds-hover', type: 'circle', source: 'mrds-hover',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 6, 14, 11],
          'circle-color': 'rgba(255,214,90,0.22)',
          'circle-stroke-color': '#FFD37A',
          'circle-stroke-width': 2,
        },
      },

      // Prospecting potential (reference-only computed composite, §5.3 / #41-#42 — never feeds
      // the verdict engine). Own glyph family, distinct from the MRDS gold dots, in a hotter
      // orange-red hue: filled star = High/producer-anchored, hollow star = High/chemistry-earned,
      // small diamond = Moderate. Zoom-gated per owner call #1 (High z7+, Moderate z10+).
      //
      // Fail-safe under-layers first (review finding F-5): a symbol layer renders NOTHING if its
      // image is missing — these subtle same-filter circles sit beneath the symbols so a sprite
      // failure degrades to visible dots instead of an invisible layer.
      {
        id: 'prospectivity-high-fallback', type: 'circle', source: 'prospectivity',
        'source-layer': PROSPECTIVITY_SRC_LAYER, minzoom: PROSPECTIVITY_HIGH_MINZOOM,
        filter: ['==', ['get', 'tier'], 'High'],
        layout: { visibility: 'none' },
        paint: {
          'circle-color': '#E8590C', 'circle-radius': 3, 'circle-opacity': 0.85,
          'circle-stroke-color': '#7A2E06', 'circle-stroke-width': 0.6,
        },
      },
      {
        id: 'prospectivity-moderate-fallback', type: 'circle', source: 'prospectivity',
        'source-layer': PROSPECTIVITY_SRC_LAYER, minzoom: PROSPECTIVITY_MODERATE_MINZOOM,
        filter: ['==', ['get', 'tier'], 'Moderate'],
        layout: { visibility: 'none' },
        paint: {
          'circle-color': '#F76707', 'circle-radius': 2.2, 'circle-opacity': 0.8,
          'circle-stroke-color': '#8A3D05', 'circle-stroke-width': 0.5,
        },
      },
      // The glyph symbols (images injected at runtime by MapView — makeProspectivityImages).
      {
        id: 'prospectivity-high-producer', type: 'symbol', source: 'prospectivity',
        'source-layer': PROSPECTIVITY_SRC_LAYER, minzoom: PROSPECTIVITY_HIGH_MINZOOM,
        filter: ['all', ['==', ['get', 'tier'], 'High'], ['==', ['get', 'tier_basis'], 'producer']],
        layout: {
          visibility: 'none', 'icon-image': 'prospect-star-filled',
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
        },
      },
      {
        id: 'prospectivity-high-chemistry', type: 'symbol', source: 'prospectivity',
        'source-layer': PROSPECTIVITY_SRC_LAYER, minzoom: PROSPECTIVITY_HIGH_MINZOOM,
        filter: ['all', ['==', ['get', 'tier'], 'High'], ['==', ['get', 'tier_basis'], 'chemistry']],
        layout: {
          visibility: 'none', 'icon-image': 'prospect-star-hollow',
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
        },
      },
      {
        id: 'prospectivity-moderate', type: 'symbol', source: 'prospectivity',
        'source-layer': PROSPECTIVITY_SRC_LAYER, minzoom: PROSPECTIVITY_MODERATE_MINZOOM,
        filter: ['==', ['get', 'tier'], 'Moderate'],
        layout: {
          visibility: 'none', 'icon-image': 'prospect-diamond',
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
        },
      },

      // Hover highlight ring for prospectivity markers (same idiom as mrds-hover).
      {
        id: 'prospectivity-hover', type: 'circle', source: 'prospectivity-hover',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 8, 14, 13],
          'circle-color': 'rgba(232,89,12,0.18)',
          'circle-stroke-color': '#FF8A50',
          'circle-stroke-width': 2,
        },
      },
      // Persistent highlight ring on the SELECTED reference marker — stays while its details are in
      // the assessment panel (driven by the 'selected-marker' source, not the transient hover ring).
      // Neutral white ring, slightly larger, so it reads as "selected" over gold or prospectivity.
      {
        id: 'selected-marker', type: 'circle', source: 'selected-marker',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 9, 14, 14],
          'circle-color': 'rgba(255,255,255,0.12)',
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 2.5,
        },
      },

      // Out-of-scope states mask (grey everything except the 8 supported).
      {
        id: 'out-of-scope-mask', type: 'fill', source: 'states',
        filter: outOfScopeMaskFilter(supportedStates),
        paint: { 'fill-color': '#444444', 'fill-opacity': 0.55 },
      },

      // Saved pins + the temporary selected point.
      {
        id: 'pins', type: 'circle', source: 'pins',
        paint: {
          'circle-radius': 6, 'circle-color': '#2563eb',
          'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2,
        },
      },
      {
        // The dropped click pin, colored by the assessment verdict (grey while loading /
        // out-of-region). White stroke keeps it visible over a same-colored overlay.
        id: 'selected', type: 'circle', source: 'selected',
        paint: {
          'circle-radius': 8,
          'circle-color': [
            'match', ['get', 'verdict'],
            'GREEN', '#2e9e4f',   // confirmed open
            'YELLOW', '#f59e0b',  // ambiguous / verify (amber)
            'RED', '#cc2200',     // prohibited
            /* loading / OUT_OF_REGION / unknown */ '#9aa0a6',
          ],
          'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2,
        },
      },
    ],
  };
}

// The five access & trails line layers (3 travel-mode classes; drive/off-road split road vs
// trail so roads gate at ACCESS_ROAD_MINZOOM per lock #4; hike_in is trail-only by construction).
// All default hidden — MapView applies master ∧ sub-toggle visibility (waterways idiom).
function accessLayerSet(): StyleSpecification['layers'] {
  const line = (
    id: string,
    mode: string,
    road: boolean | null,
    paint: Record<string, unknown>,
    dash?: number[],
  ): StyleSpecification['layers'][number] => ({
    id, type: 'line', source: 'access', 'source-layer': ACCESS_SRC_LAYER,
    minzoom: road ? ACCESS_ROAD_MINZOOM : ACCESS_TRAIL_MINZOOM,
    filter: road == null
      ? ['==', ['get', 'travel_mode'], mode]
      : ['all', ['==', ['get', 'travel_mode'], mode], ['==', ['get', 'is_road'], road]],
    layout: { visibility: 'none', 'line-cap': dash ? 'butt' : 'round', 'line-join': 'round' },
    paint: {
      'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.8, 12, 1.8, 14, 2.6, 17, 4],
      'line-opacity': 0.9,
      ...(dash ? { 'line-dasharray': dash } : {}),
      ...paint,
    } as never,
  });
  return [
    // drive — open to standard passenger vehicles (solid, light fuchsia)
    line('access-drive-road', 'drive', true, { 'line-color': '#e879f9' }),
    line('access-drive-trail', 'drive', false, { 'line-color': '#e879f9' }),
    // off_road — high-clearance / 4WD / ATV / motorcycle (dashed, deep fuchsia)
    line('access-offroad-road', 'off_road', true, { 'line-color': '#c026d3' }, [2.4, 1.6]),
    line('access-offroad-trail', 'off_road', false, { 'line-color': '#c026d3' }, [2.4, 1.6]),
    // hike_in — non-motorized only (short-dash teal; thinner — it's the quiet class)
    line('access-hikein', 'hike_in', null, {
      'line-color': '#2dd4bf',
      'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.7, 12, 1.5, 14, 2.2, 17, 3.4],
    }, [1.2, 1.4]),
  ];
}

// The five legality overlay layers for one source/zoom band. `suffix` distinguishes the ids
// (''=detail, '-lowzoom'); MapView toggles both variants of each id.
function legalityLayerSet(
  source: string,
  srcLayer: string,
  suffix: string,
  zoom: { minzoom?: number; maxzoom?: number },
  outlineSource: string,
  outlineSrcLayer: string,
): StyleSpecification['layers'] {
  return [
    // Confirmed-open overlay (opt-in, default off). A slight green shading affirmatively marking
    // land confirmed open for casual collecting ("GREEN must be earned", §6.4.1). Drawn FIRST so
    // the red/grey overlays win where they overlap (e.g. CA confirm-open YELLOW over former-GREEN).
    {
      id: `legality-open${suffix}`, type: 'fill', source, 'source-layer': srcLayer, ...zoom,
      filter: ['==', ['get', 'verdict'], 'GREEN'],
      layout: { visibility: 'none' },
      paint: { 'fill-color': '#3FAE5A', 'fill-opacity': 0.22 },
    },
    // Legality overlays (filter on the baked `verdict`).
    {
      id: `legality-prohibited${suffix}`, type: 'fill', source, 'source-layer': srcLayer, ...zoom,
      filter: ['==', ['get', 'verdict'], 'RED'],
      paint: { 'fill-color': '#CC2200', 'fill-opacity': 0.45 },
    },
    {
      // Outline from the ORIGINAL polygons (outlineSource), not the dissolved partition — traces
      // natural RED boundaries instead of the display build's internal grid/subdivide seams.
      id: `legality-prohibited-outline${suffix}`, type: 'line', source: outlineSource,
      'source-layer': outlineSrcLayer, ...zoom,
      filter: ['==', ['get', 'verdict'], 'RED'],
      paint: { 'line-color': '#991100', 'line-width': 1 },
    },
    // Fail-safe under-layer for YELLOW: a fill-pattern layer renders NOTHING if the 'hatch'
    // sprite is missing (fill-color is ignored when a pattern is set), which would silently
    // hide ambiguous land. This strengthened neutral-grey wash (docs/planning/UI_CHANGES.md Change 2 — clearer
    // sprite degrades to a visible wash instead of invisible.
    {
      id: `legality-ambiguous-base${suffix}`, type: 'fill', source, 'source-layer': srcLayer, ...zoom,
      filter: ['==', ['get', 'verdict'], 'YELLOW'],
      paint: { 'fill-color': '#6e6e6e', 'fill-opacity': 0.33 },
    },
    {
      id: `legality-ambiguous${suffix}`, type: 'fill', source, 'source-layer': srcLayer, ...zoom,
      filter: ['==', ['get', 'verdict'], 'YELLOW'],
      paint: { 'fill-pattern': 'hatch', 'fill-opacity': 0.6 },
    },
    // Fail-safe catch-all: any baked verdict outside the known enum is a data bug — paint it
    // loud magenta so it can never render as silent blank "open-looking" land.
    {
      id: `legality-unknown-verdict${suffix}`, type: 'fill', source, 'source-layer': srcLayer, ...zoom,
      filter: ['!', ['in', ['get', 'verdict'], ['literal', ['RED', 'YELLOW', 'GREEN']]]],
      paint: { 'fill-color': '#FF00CC', 'fill-opacity': 0.5 },
    },
  ];
}

export function emptyFC(): FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

export function pointFC(points: { lat: number; lng: number; props?: Record<string, unknown> }[]): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: points.map((p) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      properties: p.props ?? {},
    })),
  };
}

// Prospectivity glyphs (owner call #2/#6): canvas-drawn at 2x, registered with pixelRatio 2 by
// MapView on 'load' + 'styleimagemissing' (the makeHatch/ensureHatch idiom). Rendered sizes:
// ~18px stars (filled = producer-anchored High, hollow = chemistry-earned High), ~12px diamond
// (Moderate). Hue family around #E8590C — hotter than the MRDS gold dots by design.
export const PROSPECTIVITY_IMAGES: Record<string, () => { width: number; height: number; data: Uint8Array }> = {
  'prospect-star-filled': () => makeStar(true),
  'prospect-star-hollow': () => makeStar(false),
  'prospect-diamond': makeDiamond,
};

function makeStar(filled: boolean): { width: number; height: number; data: Uint8Array } {
  const size = 36; // 2x → renders ~18px
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const cx = size / 2, cy = size / 2, outer = size / 2 - 4, inner = outer * 0.45;
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = cx + r * Math.cos(a), y = cy + r * Math.sin(a);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.lineJoin = 'round';
  if (filled) {
    ctx.fillStyle = '#E8590C';
    ctx.fill();
    ctx.strokeStyle = '#7A2E06'; ctx.lineWidth = 2; ctx.stroke();
  } else {
    // Hollow/outlined variant — same size + hue family as the filled star.
    ctx.strokeStyle = '#E8590C'; ctx.lineWidth = 3.5; ctx.stroke();
  }
  const img = ctx.getImageData(0, 0, size, size);
  return { width: size, height: size, data: new Uint8Array(img.data) };
}

function makeDiamond(): { width: number; height: number; data: Uint8Array } {
  const size = 24; // 2x → renders ~12px
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const cx = size / 2, cy = size / 2, m = 3;
  ctx.beginPath();
  ctx.moveTo(cx, m); ctx.lineTo(size - m, cy); ctx.lineTo(cx, size - m); ctx.lineTo(m, cy);
  ctx.closePath();
  ctx.fillStyle = '#F76707';
  ctx.fill();
  ctx.strokeStyle = '#8A3D05'; ctx.lineWidth = 1.5; ctx.stroke();
  const img = ctx.getImageData(0, 0, size, size);
  return { width: size, height: size, data: new Uint8Array(img.data) };
}

// Small chevron for the waterway flow-direction arrows. Drawn pointing +x (right); MapLibre's line
// symbol placement rotates it to the line's digitized direction (= downstream), so it always points
// the way the water flows. Dark navy reads on the blue line. Registered by MapView (ensureChevron),
// same idiom as makeHatch / PROSPECTIVITY_IMAGES.
export function makeChevron(): { width: number; height: number; data: Uint8Array } {
  const size = 18; // small — rendered ~10–16px via icon-size
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const m = 5;
  // Two passes: a dark halo then a white chevron on top → reads on the blue line AND the satellite
  // imagery. Apex at right-middle → points +x, which line placement rotates to the flow direction.
  const stroke = (color: string, w: number) => {
    ctx.strokeStyle = color; ctx.lineWidth = w; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(m, m); ctx.lineTo(size - m, size / 2); ctx.lineTo(m, size - m);
    ctx.stroke();
  };
  stroke('rgba(8,26,44,0.85)', 5);
  stroke('#ffffff', 2.6);
  const img = ctx.getImageData(0, 0, size, size);
  return { width: size, height: size, data: new Uint8Array(img.data) };
}

// 12px diagonal cross-hatch sprite for the "ambiguous" fill (MapLibre has no native hatch).
export function makeHatch(): { width: number; height: number; data: Uint8Array } {
  const size = 12;
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.strokeStyle = 'rgba(120,120,120,0.85)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, size); ctx.lineTo(size, 0);
  ctx.moveTo(-size / 2, size / 2); ctx.lineTo(size / 2, -size / 2);
  ctx.moveTo(size / 2, size * 1.5); ctx.lineTo(size * 1.5, size / 2);
  ctx.stroke();
  const img = ctx.getImageData(0, 0, size, size);
  return { width: size, height: size, data: new Uint8Array(img.data) };
}
