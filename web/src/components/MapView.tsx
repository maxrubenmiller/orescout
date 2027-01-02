import { useEffect, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useUI } from '../store';
import { usePins, useActiveAssessment, useMeta } from '../hooks';
import { claimsOverlayAllowed } from '../claimsSnapshot';
import {
  basemapTiles, buildStyle, emptyFC, makeChevron, makeHatch, outOfScopeMaskFilter, pointFC,
  ACCESS_LAYER_IDS, ALL_ACCESS_LAYER_IDS, LOWZOOM_SPLIT, PROSPECTIVITY_IMAGES, PROSPECTIVITY_LAYER_IDS,
} from '../map/style';
import { primaryRuleSet } from '../ruleSets';
import { createTileRecovery, LEGALITY_SOURCES, type RecoveryMap, type TileRecovery } from '../map/tileRecovery';
import TileStatus from './TileStatus';
import { deriveTileStatus, type TileStatusState } from '../map/tileStatus';

export default function MapView() {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const loadedRef = useRef(false);
  const recoveryRef = useRef<TileRecovery | null>(null);
  // Fail-loud on overlay tile failures (IMP-07): a failed legality/claims tile means restricted
  // land silently renders as blank/open-looking — surface it instead of swallowing it.
  const [tileStatus, setTileStatus] = useState<TileStatusState>({ kind: 'hidden' });

  const assess = useUI((s) => s.assess);
  const flyTarget = useUI((s) => s.flyTarget);
  const layers = useUI((s) => s.layers);
  const basemap = useUI((s) => s.basemap);
  const selectedPoint = useUI((s) => s.selectedPoint);
  const viewedPinId = useUI((s) => s.viewedPinId);
  const marker = useUI((s) => s.marker);
  const { data: pins } = usePins();
  // Authoritative supported-state list for the out-of-scope grey mask (§6.13: the list lives in
  // the API's /meta, never hardcoded in the frontend). The map is created once, so we (re)apply the
  // mask filter whenever /meta resolves or changes.
  const { data: meta } = useMeta();
  // Snapshot mode: no overlay without a known snapshot date (claimsSnapshot.ts).
  const claimsAllowed = claimsOverlayAllowed(meta);
  const supportedStates = meta?.supportedStates;
  // Same resolver the panel uses (React Query dedupes by key) — drives the pin's verdict
  // color. For a viewed saved pin this is the SNAPSHOT verdict, not a fresh live one.
  const active = useActiveAssessment(selectedPoint, viewedPinId);
  const selectedVerdict = active.display ? primaryRuleSet(active.display).collectingStatus : 'LOADING';

  // Create the map once.
  useEffect(() => {
    if (!containerRef.current) return;
    const initialStyle = buildStyle(useUI.getState().basemap);
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: initialStyle,
      center: [-117, 39],
      zoom: 6,
    });
    mapRef.current = map;
    if (import.meta.env.DEV) (window as unknown as { __map: maplibregl.Map }).__map = map;
    map.addControl(new maplibregl.NavigationControl(), 'bottom-right');

    const ensureHatch = () => { if (!map.hasImage('hatch')) map.addImage('hatch', makeHatch()); };
    const ensureChevron = () => { if (!map.hasImage('waterway-chevron')) map.addImage('waterway-chevron', makeChevron(), { pixelRatio: 2 }); };
    // Prospectivity glyphs, registered on BOTH 'load' and 'styleimagemissing' (F-5): if they ever
    // fail anyway, the symbol layers draw nothing and the fallback circles beneath still show.
    const ensureProspectivityImages = () => {
      for (const [id, make] of Object.entries(PROSPECTIVITY_IMAGES)) {
        if (!map.hasImage(id)) map.addImage(id, make(), { pixelRatio: 2 });
      }
    };
    map.on('styleimagemissing', (e) => {
      if (e.id === 'hatch') ensureHatch();
      if (e.id === 'waterway-chevron') ensureChevron();
      if (e.id in PROSPECTIVITY_IMAGES) ensureProspectivityImages();
    });
    map.on('load', () => { ensureHatch(); ensureChevron(); ensureProspectivityImages(); loadedRef.current = true; });

    // Reference-marker hit-testing (gold MRDS + prospectivity). Dots are small (2–5px) and maplibre's
    // exact-point hit-test needs a near-dead-center click — so hit-test a TOLERANCE BOX around the
    // cursor. Click details render in the assessment panel (React); hover shows a highlight ring.
    const HIT = 8; // px click/hover tolerance around a dot
    const coordsOf = (f: maplibregl.MapGeoJSONFeature): [number, number] | null =>
      f.geometry.type === 'Point' ? (f.geometry.coordinates as [number, number]) : null;
    const layerVisible = (id: string) => !!map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none';
    // Tolerance-box hit-test, generic over point layers (missing layers filtered out —
    // queryRenderedFeatures throws on unknown layer ids).
    const nearestIn = (pt: maplibregl.Point, layerIds: string[]): maplibregl.MapGeoJSONFeature | null => {
      const layers = layerIds.filter((id) => map.getLayer(id));
      if (layers.length === 0) return null;
      const fs = map.queryRenderedFeatures([[pt.x - HIT, pt.y - HIT], [pt.x + HIT, pt.y + HIT]], { layers });
      let best: maplibregl.MapGeoJSONFeature | null = null, bd = Infinity;
      for (const f of fs) {
        const c = coordsOf(f); if (!c) continue;
        const p = map.project(c); const d = (p.x - pt.x) ** 2 + (p.y - pt.y) ** 2;
        if (d < bd) { bd = d; best = f; }
      }
      return best;
    };
    const nearestMrds = (pt: maplibregl.Point): maplibregl.MapGeoJSONFeature | null =>
      layerVisible('mrds') ? nearestIn(pt, ['mrds']) : null;
    // Hit-test the whole prospectivity set — symbols plus the F-5 fallback circles, so markers
    // stay clickable even if the glyph images failed to register.
    const nearestProspect = (pt: maplibregl.Point): maplibregl.MapGeoJSONFeature | null =>
      layerVisible('prospectivity-high-producer') ? nearestIn(pt, PROSPECTIVITY_LAYER_IDS) : null;
    // Access road/trail lines: tolerance-box hit-test over whichever class layers are visible;
    // the topmost rendered feature wins (lines have no meaningful center to distance-sort on).
    const accessAt = (pt: maplibregl.Point): maplibregl.MapGeoJSONFeature | null => {
      const layers = ALL_ACCESS_LAYER_IDS.filter((id) => layerVisible(id));
      if (layers.length === 0) return null;
      const fs = map.queryRenderedFeatures([[pt.x - HIT, pt.y - HIT], [pt.x + HIT, pt.y + HIT]], { layers });
      return fs[0] ?? null;
    };
    map.on('click', (e) => {
      // Find the reference markers under the click — each independently, since a gold occurrence,
      // a prospectivity site, and an access route can share a spot. Details render in the
      // assessment panel (not a popup); the clicked marker's location drives the highlight ring.
      const prospect = nearestProspect(e.point);
      const gold = nearestMrds(e.point);
      const access = accessAt(e.point);
      const pc = prospect ? coordsOf(prospect) : null;
      const gc = gold ? coordsOf(gold) : null;
      // [lng, lat] of the clicked marker (point markers win the tie; an access line anchors the
      // ring at the click itself — any point along the line is "the spot").
      const point = pc ?? gc ?? (access ? [e.lngLat.lng, e.lngLat.lat] as [number, number] : null);
      const markerSel = point
        ? {
            prospectivity: prospect ? (prospect.properties ?? {}) : null,
            mrds: gold ? (gold.properties ?? {}) : null,
            access: access ? (access.properties ?? {}) : null,
            point: { lat: point[1], lng: point[0] },
          }
        : null;
      // Every click still assesses the spot. When a marker was hit, its details show above the
      // assessment and the dropped cursor pin is suppressed (the ring is the indicator instead).
      assess({ lat: e.lngLat.lat, lng: e.lngLat.lng }, markerSel);
    });

    // Hover affordance: pointer cursor + a highlight ring when the cursor is near a marker
    // (prospectivity takes precedence, matching the click priority).
    map.on('mousemove', (e) => {
      const prospect = nearestProspect(e.point);
      const pc = prospect ? coordsOf(prospect) : null;
      const gold = pc ? null : nearestMrds(e.point);
      const c = gold ? coordsOf(gold) : null;
      map.getCanvas().style.cursor = pc || c || accessAt(e.point) ? 'pointer' : '';
      (map.getSource('mrds-hover') as maplibregl.GeoJSONSource | undefined)
        ?.setData(c ? pointFC([{ lng: c[0], lat: c[1] }]) : emptyFC());
      (map.getSource('prospectivity-hover') as maplibregl.GeoJSONSource | undefined)
        ?.setData(pc ? pointFC([{ lng: pc[0], lat: pc[1] }]) : emptyFC());
    });

    // Failed overlay tiles: retried individually (map/tileRecovery.ts). A source counts as enabled
    // while any of its layers is visible, so retries stop when the user switches a layer off.
    const layersBySource = new Map<string, string[]>();
    for (const l of initialStyle.layers) {
      if (!('source' in l) || typeof l.source !== 'string') continue;
      layersBySource.set(l.source, [...(layersBySource.get(l.source) ?? []), l.id]);
    }
    const sourceEnabled = (src: string) => (layersBySource.get(src) ?? [])
      .some((id) => !!map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none');
    const recovery = createTileRecovery(map as unknown as RecoveryMap, { sourceEnabled });
    recoveryRef.current = recovery;

    // Coverage indicator. Overlay tile failures must never be silent (RED/YELLOW land would render
    // blank); basemap errors stay out of it (third party; the map visibly greys instead). "Loading"
    // shows only after 400 ms of the current zoom's legality sources not being loaded (no flicker).
    // Legality sources in range: below the split the generalized pair, from it the detailed pair.
    let raf = 0, loadingSince = 0;
    let loadingTimer: ReturnType<typeof setTimeout> | undefined;
    const legalityLoading = () => {
      const z = map.getZoom();
      return LEGALITY_SOURCES.some((id) => {
        const src = map.getSource(id) as { minzoom?: number; maxzoom?: number } | undefined;
        if (!src) return false;
        // Generalized sources (maxzoom = split) serve below the split; detailed ones from it.
        const inRange = src.maxzoom === LOWZOOM_SPLIT ? z < LOWZOOM_SPLIT : z >= (src.minzoom ?? 0);
        if (!inRange) return false;
        return sourceEnabled(id) && !map.isSourceLoaded(id);
      });
    };
    const compute = () => {
      raf = 0;
      const loading = legalityLoading();
      const t = performance.now();
      if (loading && !loadingSince) {
        loadingSince = t;
        loadingTimer = setTimeout(schedule, 420);
      } else if (!loading) {
        loadingSince = 0;
        if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = undefined; }
      }
      const state = deriveTileStatus(recovery.summary(), loading && t - loadingSince >= 400);
      setTileStatus((prev) => (JSON.stringify(prev) === JSON.stringify(state) ? prev : state));
      if (import.meta.env.VITE_E2E === 'true') {
        (window as unknown as { __tileStatus: unknown }).__tileStatus = { state, summary: recovery.summary() };
      }
    };
    function schedule() { if (!raf) raf = requestAnimationFrame(compute); }
    const unsubscribe = recovery.subscribe(schedule);
    const events = ['sourcedata', 'sourcedataloading', 'moveend', 'idle'] as const;
    for (const ev of events) map.on(ev, schedule);
    if (import.meta.env.VITE_E2E === 'true') (window as unknown as { __map: maplibregl.Map }).__map = map;

    return () => {
      for (const ev of events) map.off(ev, schedule);
      unsubscribe();
      if (raf) cancelAnimationFrame(raf);
      if (loadingTimer) clearTimeout(loadingTimer);
      recovery.dispose(); recoveryRef.current = null;
      map.remove(); mapRef.current = null; loadedRef.current = false;
    };
  }, [assess]);

  // Fly-to requests.
  useEffect(() => {
    if (!flyTarget || !mapRef.current) return;
    mapRef.current.flyTo({ center: [flyTarget.lng, flyTarget.lat], zoom: flyTarget.zoom ?? 12 });
  }, [flyTarget]);

  // Layer visibility toggles.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => {
      const v = (id: string, on: boolean) =>
        map.getLayer(id) && map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
      // Each legality layer exists twice: detail ('') + generalized low-zoom ('-lowzoom').
      for (const sfx of ['', '-lowzoom']) {
        v(`legality-open${sfx}`, layers.open);
        v(`legality-prohibited${sfx}`, layers.prohibited);
        v(`legality-prohibited-outline${sfx}`, layers.prohibited);
        v(`legality-ambiguous-base${sfx}`, layers.ambiguous);
        v(`legality-ambiguous${sfx}`, layers.ambiguous);
      }
      v('mining-claims', layers.claims && claimsAllowed);
      // Waterways: master toggle gates the layer; each flow-class sub-toggle gates its line + arrows.
      v('waterways-perennial', layers.waterways && layers.waterwaysPerennial);
      v('waterways-perennial-arrows', layers.waterways && layers.waterwaysPerennial);
      v('waterways-intermittent', layers.waterways && layers.waterwaysIntermittent);
      v('waterways-intermittent-arrows', layers.waterways && layers.waterwaysIntermittent);
      v('mrds', layers.mrds);
      // ALL prospectivity layers — symbols + their F-5 fallback circles.
      for (const id of PROSPECTIVITY_LAYER_IDS) v(id, layers.prospectivity);
      // Access & trails: master toggle gates the layer; each travel-mode sub-toggle gates its
      // road+trail pair (waterways idiom).
      for (const id of ACCESS_LAYER_IDS.drive) v(id, layers.access && layers.accessDrive);
      for (const id of ACCESS_LAYER_IDS.offRoad) v(id, layers.access && layers.accessOffRoad);
      for (const id of ACCESS_LAYER_IDS.hikeIn) v(id, layers.access && layers.accessHikeIn);
      // A switched-off layer's failed tiles and queued retries are dropped.
      recoveryRef.current?.prune();
    };
    if (loadedRef.current) apply(); else map.once('load', apply);
  }, [layers, claimsAllowed]);

  // Basemap switch.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const src = map.getSource('basemap') as maplibregl.RasterTileSource | undefined;
    if (src) src.setTiles(basemapTiles(basemap).tiles);
  }, [basemap]);

  // Out-of-scope grey mask: the map is created before /meta resolves (mask greys nothing until
  // then), so (re)apply the filter from the authoritative supported-state list once it arrives.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => map.setFilter('out-of-scope-mask', outOfScopeMaskFilter(supportedStates ?? []));
    if (loadedRef.current) apply(); else map.once('load', apply);
  }, [supportedStates]);

  // Saved pins -> geojson source.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const data = pointFC((pins ?? []).map((p) => ({ lat: p.lat, lng: p.lng, props: { id: p.id } })));
    const set = () => (map.getSource('pins') as maplibregl.GeoJSONSource | undefined)?.setData(data);
    if (loadedRef.current) set(); else map.once('load', set);
  }, [pins]);

  // Selected point marker — the dropped verdict pin. Suppressed when the click hit a reference
  // marker (`marker` set): the persistent highlight ring is the indicator there, not a stacked pin.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const data = selectedPoint && !marker
      ? pointFC([{ ...selectedPoint, props: { verdict: selectedVerdict } }])
      : emptyFC();
    const set = () => (map.getSource('selected') as maplibregl.GeoJSONSource | undefined)?.setData(data);
    if (loadedRef.current) set(); else map.once('load', set);
  }, [selectedPoint, selectedVerdict, marker]);

  // Persistent highlight ring on the selected reference marker — stays while its details are in the
  // panel (independent of the transient hover ring), cleared when `marker` is null.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const data = marker ? pointFC([marker.point]) : emptyFC();
    const set = () => (map.getSource('selected-marker') as maplibregl.GeoJSONSource | undefined)?.setData(data);
    if (loadedRef.current) set(); else map.once('load', set);
  }, [marker]);

  return (
    <div ref={containerRef} className="map-root">
      <TileStatus state={tileStatus} onRetry={() => recoveryRef.current?.retryFailed()} />
    </div>
  );
}
