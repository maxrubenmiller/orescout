import { useState } from 'react';
import { useUI, type Basemap, type ExpandKey } from '../store';
import { usePins, useDeletePin, useMeta, useIsEntitled } from '../hooks';
import { FEATURES } from '../features';
import { api } from '../api';
import type { Pin } from '../types';
import { PINS_ENABLED, CLAIMS_SNAPSHOT_MODE } from '../config';
import { claimsOverlayAllowed, formatDate, parseClaimsAsOf } from '../claimsSnapshot';
import { SATELLITE_AVAILABLE } from '../map/style';

export default function LeftPanel() {
  const open = useUI((s) => s.leftPanelOpen);
  const tab = useUI((s) => s.leftTab);
  const setTab = useUI((s) => s.setLeftTab);
  if (!open) return null;

  return (
    <aside className="panel left">
      <div className="tabs">
        <button className={tab === 'layers' || !PINS_ENABLED ? 'tab active' : 'tab'} onClick={() => setTab('layers')}>Layers</button>
        {PINS_ENABLED && (
          <button className={tab === 'pins' ? 'tab active' : 'tab'} onClick={() => setTab('pins')}>My Pins</button>
        )}
      </div>
      <div className="panel-body">{tab === 'layers' || !PINS_ENABLED ? <Layers /> : <Pins />}</div>
    </aside>
  );
}

function Layers() {
  const layers = useUI((s) => s.layers);
  const toggle = useUI((s) => s.toggleLayer);
  const basemap = useUI((s) => s.basemap);
  const { data: meta } = useMeta();
  const claimsAllowed = claimsOverlayAllowed(meta);
  const setBasemap = useUI((s) => s.setBasemap);
  // Paywall seam (§6.14): data overlays are gateable capabilities. Fail-open today (everything
  // granted) — a locked layer disables its toggle and shows an upgrade chip, no behavior change now.
  const isEntitled = useIsEntitled();
  const expanded = useUI((s) => s.expanded);

  return (
    <div className="layers">
      <Section k="legality" title="Legality overlay">
        <label className="chk"><input type="checkbox" checked={layers.prohibited} onChange={() => toggle('prohibited')} /> <span className="sw sw-red" /> Prohibited (red)</label>
        <p className="hint">Closed to prospecting and mineral collection — protected or restricted land such as Wilderness, national parks and monuments, wildlife refuges, and tribal land.</p>
        <label className="chk"><input type="checkbox" checked={layers.ambiguous} onChange={() => toggle('ambiguous')} /> <span className="sw sw-hatch" /> Ambiguous (grey)</label>
        <p className="hint">We can't confirm whether prospecting or mineral collection is allowed in these areas — verify the specific rules yourself before collecting.</p>
        <label className="chk"><input type="checkbox" checked={layers.open} onChange={() => toggle('open')} /> <span className="sw sw-open" /> Confirmed open (green)</label>
        <p className="hint">Public land affirmatively confirmed open to casual hand-tool collecting. This shading is conservative — an area without it isn't necessarily closed, just not <strong>confirmed</strong> open.</p>
      </Section>
      <Section k="dataLayers" title="Data layers">
        <label className={isEntitled(FEATURES.layerClaims) ? 'chk' : 'chk locked'}>
          <input type="checkbox" checked={layers.claims && claimsAllowed} disabled={!isEntitled(FEATURES.layerClaims) || !claimsAllowed} onChange={() => toggle('claims')} /> <span className="sw sw-claims" /> Active mining claims
          {!isEntitled(FEATURES.layerClaims) && <span className="lock-chip">🔒 Upgrade</span>}
        </label>
        <p className="hint">Orange = recorded BLM claims (zoom to ~9+ to see them). Also listed per-location when you click the map.</p>
        {CLAIMS_SNAPSHOT_MODE && <ClaimsSnapshotNote />}
        <ExpandableRow k="waterways" label="Waterways">
          <label className={isEntitled(FEATURES.layerWaterways) ? 'chk' : 'chk locked'}>
            <input type="checkbox" checked={layers.waterways} disabled={!isEntitled(FEATURES.layerWaterways)} onChange={() => toggle('waterways')} /> <span className="sw sw-water" /> Waterways
            {!isEntitled(FEATURES.layerWaterways) && <span className="lock-chip">🔒 Upgrade</span>}
          </label>
        </ExpandableRow>
        {expanded.waterways && (
          <SubToggles id="sub-waterways" parentOn={layers.waterways && isEntitled(FEATURES.layerWaterways)}>
            {(off) => (
              <>
                <label className={off ? 'chk sub disabled' : 'chk sub'}>
                  <input type="checkbox" checked={layers.waterwaysPerennial} disabled={off} onChange={() => toggle('waterwaysPerennial')} /> <span className="sw sw-water" /> Perennial
                </label>
                <label className={off ? 'chk sub disabled' : 'chk sub'}>
                  <input type="checkbox" checked={layers.waterwaysIntermittent} disabled={off} onChange={() => toggle('waterwaysIntermittent')} /> <span className="sw sw-water-dash" /> Intermittent
                </label>
              </>
            )}
          </SubToggles>
        )}
        <p className="hint">Blue = streams &amp; rivers (USGS NHDPlus HR; zoom ~10+). Solid = perennial, dashed = intermittent; chevrons show flow direction (zoom ~12+). Reference only — does not affect the legality verdict.</p>
        <label className={isEntitled(FEATURES.layerMrds) ? 'chk' : 'chk locked'}>
          <input type="checkbox" checked={layers.mrds} disabled={!isEntitled(FEATURES.layerMrds)} onChange={() => toggle('mrds')} /> <span className="sw sw-gold" /> Gold occurrences (MRDS)
          {!isEntitled(FEATURES.layerMrds) && <span className="lock-chip">🔒 Upgrade</span>}
        </label>
        <p className="hint">Gold dots = historic gold sites (USGS MRDS; brighter = past producers). Zoom to ~8+ and click a dot for details. A pre-2011 record — historical, not current — and reference only: it does not affect the legality verdict.</p>
        <ExpandableRow k="access" label="Access & trails">
          <label className={isEntitled(FEATURES.layerAccess) ? 'chk' : 'chk locked'}>
            <input type="checkbox" checked={layers.access} disabled={!isEntitled(FEATURES.layerAccess)} onChange={() => toggle('access')} /> <span className="sw sw-access" /> Access &amp; trails
            {!isEntitled(FEATURES.layerAccess) && <span className="lock-chip">🔒 Upgrade</span>}
          </label>
        </ExpandableRow>
        {expanded.access && (
          <SubToggles id="sub-access" parentOn={layers.access && isEntitled(FEATURES.layerAccess)}>
            {(off) => (
              <>
                <label className={off ? 'chk sub disabled' : 'chk sub'}>
                  <input type="checkbox" checked={layers.accessDrive} disabled={off} onChange={() => toggle('accessDrive')} /> <span className="sw sw-access-drive" /> Drive
                </label>
                <label className={off ? 'chk sub disabled' : 'chk sub'}>
                  <input type="checkbox" checked={layers.accessOffRoad} disabled={off} onChange={() => toggle('accessOffRoad')} /> <span className="sw sw-access-offroad" /> Off-road
                </label>
                <label className={off ? 'chk sub disabled' : 'chk sub'}>
                  <input type="checkbox" checked={layers.accessHikeIn} disabled={off} onChange={() => toggle('accessHikeIn')} /> <span className="sw sw-access-hikein" /> Hike-in
                </label>
              </>
            )}
          </SubToggles>
        )}
        <p className="hint">Roads &amp; trails colored by travel mode (USFS MVUM/NFS trails + BLM GTLF). Solid pink = passenger-vehicle roads, dashed = high-clearance/OHV, teal = non-motorized. Trails from zoom ~9, roads ~10; click a line for details. Seasonal dates are advisory — confirm against the official MVUM before you go. Reference only — does not affect the legality verdict.</p>
        <label className={isEntitled(FEATURES.layerProspectivity) ? 'chk' : 'chk locked'}>
          <input type="checkbox" checked={layers.prospectivity} disabled={!isEntitled(FEATURES.layerProspectivity)} onChange={() => toggle('prospectivity')} /> <span className="sw sw-prospect" /> Prospecting potential (gold)
          {!isEntitled(FEATURES.layerProspectivity) && <span className="lock-chip">🔒 Upgrade</span>}
        </label>
        <p className="hint prospect-legend">
          ★ High potential — producer-anchored<br />
          ☆ High potential — chemistry-earned<br />
          ◆ Moderate potential
        </p>
        <p className="hint">Computed from USGS stream-sediment geochemistry + historic producers — where it&apos;s worth checking, not &quot;gold here&quot;. Zoom to ~7+ (High) / ~10+ (Moderate) and click a marker for details. Reference only — it does not affect the legality verdict.</p>
      </Section>
      <section>
        <h4>Base map</h4>
        {((SATELLITE_AVAILABLE ? ['satellite', 'topo', 'street'] : ['topo', 'street']) as Basemap[]).map((b) => (
          <label className="chk" key={b}>
            <input type="radio" name="basemap" checked={basemap === b} onChange={() => setBasemap(b)} /> {b[0].toUpperCase() + b.slice(1)}
          </label>
        ))}
      </section>
      <DataVintage />
    </div>
  );
}

/** Right-pointing chevron that turns to point down when its part is expanded. */
function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={open ? 'chev open' : 'chev'} width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      <path d="M9 6l6 6l-6 6" />
    </svg>
  );
}

/** A Layers-tab section whose heading collapses and expands its contents. */
function Section({ k, title, children }: { k: ExpandKey; title: string; children: React.ReactNode }) {
  const open = useUI((s) => s.expanded[k]);
  const toggle = useUI((s) => s.toggleExpanded);
  const bodyId = `sec-${k}`;
  return (
    <section>
      <h4>
        <button type="button" className="sec-head" aria-expanded={open} aria-controls={bodyId} onClick={() => toggle(k)}>
          <span>{title}</span>
          <Chevron open={open} />
        </button>
      </h4>
      {open && <div id={bodyId}>{children}</div>}
    </section>
  );
}

/** A layer row with a chevron on the right that shows or hides the layer's sub-options. The
 *  chevron is separate from the checkbox, so options can be viewed without turning the layer on. */
function ExpandableRow({ k, label, children }: { k: ExpandKey; label: string; children: React.ReactNode }) {
  const open = useUI((s) => s.expanded[k]);
  const toggle = useUI((s) => s.toggleExpanded);
  return (
    <div className="chk-row">
      {children}
      <button
        type="button" className="expand-btn" aria-expanded={open} aria-controls={`sub-${k}`}
        aria-label={`${open ? 'Hide' : 'Show'} ${label} options`} onClick={() => toggle(k)}
      >
        <Chevron open={open} />
      </button>
    </div>
  );
}

/** Sub-options under a layer. They stay visible but greyed out while the layer itself is off,
 *  since they only filter what the layer draws. */
function SubToggles({ id, parentOn, children }: { id: string; parentOn: boolean; children: (off: boolean) => React.ReactNode }) {
  return <div className="sub-toggles" id={id}>{children(!parentOn)}</div>;
}

// Data vintage (IMP-10): surface how old the overlays are next to their toggles. Claims are
// refreshed nightly, so >48h means the pipeline is behind — flag it in the warning style.
// Staleness is judged against page-load time (module scope keeps render pure); a 48h
// threshold doesn't need a ticking clock.
const LOADED_AT = Date.now();

function DataVintage() {
  const { data: meta } = useMeta();
  if (!meta) return null;

  const claims = parseClaimsAsOf(meta.claimsAsOf);
  // Snapshot mode (public demo): the overlay is frozen on purpose, so age is not a pipeline fault.
  const claimsStale = !CLAIMS_SNAPSHOT_MODE && claims != null
    && LOADED_AT - claims.getTime() > 48 * 60 * 60 * 1000;
  const claimsLabel = claims ? formatDate(claims) : meta.claimsAsOf ?? 'unknown';

  // Generic freshness badges from the registry (docs/DATA_REFRESH_PLAN.md). The two lines above
  // stay as-is (padus + claims have bespoke wording the diags pin); the registry renders every
  // OTHER refreshable source, so new sources get a badge with zero UI changes. Static sources
  // (maxAgeDays null) are skipped — nothing actionable to say.
  const registryBadges = (meta.dataSources ?? []).filter(
    (d) => !['padus', 'mlrs_claims'].includes(d.sourceKey) && d.maxAgeDays != null,
  );

  return (
    <section className="vintage">
      <p className="hint">Land data: {meta.padUsVersion ?? 'unknown'} ({meta.padUsDate ?? 'date unknown'})</p>
      {CLAIMS_SNAPSHOT_MODE ? (
        <p className={claims ? 'hint' : 'hint warn'}>
          {claims
            ? <>Claims overlay: snapshot from {claimsLabel} (not live)</>
            : <>Claims overlay unavailable: snapshot date unknown</>}
        </p>
      ) : (
        <p className={claimsStale ? 'hint warn' : 'hint'}>
          Claims data as of {claimsLabel}
          {claimsStale && ' — ⚠ claims overlay may be stale'}
        </p>
      )}
      {registryBadges.map((d) => (
        <p key={d.sourceKey} className={d.stale ? 'hint warn' : 'hint'}>
          {SOURCE_LABELS[d.sourceKey] ?? d.sourceKey}: {d.refreshedAt ? new Date(d.refreshedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : 'unknown'}
          {d.stale && ' — ⚠ may be outdated'}
        </p>
      ))}
    </section>
  );
}

/**
 * Snapshot mode: the claims overlay is frozen, so say so right under its toggle, with the date,
 * and point at the live per-click check (ClaimsService queries BLM on every assessment; successful
 * results are cached for up to an hour).
 */
function ClaimsSnapshotNote() {
  const { data: meta, isError } = useMeta();
  if (!meta) {
    // Snapshot mode keeps the overlay off until a valid date has loaded (claimsOverlayAllowed).
    return isError
      ? <p className="hint warn">Claims overlay unavailable: its snapshot date could not be loaded. Clicking a point still checks BLM.</p>
      : null;
  }
  const claims = parseClaimsAsOf(meta.claimsAsOf);
  if (!claims) {
    return <p className="hint warn">Claims overlay unavailable: its snapshot date is unknown. Clicking a point still checks BLM live.</p>;
  }
  return (
    <p className="hint">
      Overlay is a snapshot from {formatDate(claims)}, not live. Clicking a point checks BLM&apos;s
      claim records separately (successful checks are reused for up to an hour).
    </p>
  );
}

// Friendly names for registry keys (fallback: the key itself, so unknown sources still render).
const SOURCE_LABELS: Record<string, string> = {
  calfire_ca: 'CA ownership (CAL FIRE)',
  ugrc_ut: 'UT ownership (SGID)',
  ngdb_prospectivity: 'Prospecting geochemistry',
  wbd: 'Watersheds (WBD)',
  access: 'Access & trails (MVUM/GTLF)',
};

function Pins() {
  const { data: pins, isLoading } = usePins();
  const flyTo = useUI((s) => s.flyTo);
  const viewPin = useUI((s) => s.viewPin);
  const del = useDeletePin();
  // Per-pin action feedback (export/delete failures were previously silent — an unhandled
  // rejection and a no-op button respectively).
  const [actionErr, setActionErr] = useState<{ id: string; msg: string } | null>(null);

  if (isLoading) return <p className="muted">Loading…</p>;
  if (!pins || pins.length === 0) return <p className="muted">No saved pins yet. Click the map and “Save this location”.</p>;

  // Open the saved pin = show its stored snapshot (+ drift check), NOT a fresh assessment.
  const goTo = (p: Pin) => { flyTo(p.lat, p.lng, 13); viewPin(p.id, { lat: p.lat, lng: p.lng }); };

  const exportPin = async (p: Pin, format: 'gpx' | 'kml') => {
    setActionErr(null);
    try {
      const blob = await api.exportPin(p.id, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${p.title.replace(/[^a-z0-9]+/gi, '_')}.${format}`; a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setActionErr({ id: p.id, msg: `Export failed: ${(e as Error).message}` });
    }
  };

  const deletePin = (p: Pin) => {
    setActionErr(null);
    del.mutate(p.id, {
      onError: (e) => setActionErr({ id: p.id, msg: `Delete failed: ${(e as Error).message}` }),
    });
  };

  return (
    <ul className="pin-list">
      {pins.map((p) => (
        <li key={p.id}>
          <button className="pin-main" onClick={() => goTo(p)}>
            <span className="pin-title">{p.title}</span>
            <span className="pin-tags">{p.tags.map((t) => <span key={t} className="tag">{t}</span>)}</span>
            <span className="pin-sub">{p.status === 'visited' ? 'Visited' : 'Want to visit'} · {p.lat.toFixed(4)}, {p.lng.toFixed(4)}</span>
          </button>
          <div className="pin-actions">
            <button className="btn small" onClick={() => exportPin(p, 'gpx')}>GPX</button>
            <button className="btn small" onClick={() => exportPin(p, 'kml')}>KML</button>
            <button className="btn small danger" disabled={del.isPending} onClick={() => deletePin(p)}>
              {del.isPending && del.variables === p.id ? 'Deleting…' : 'Delete'}
            </button>
          </div>
          {actionErr?.id === p.id && <p className="error small">{actionErr.msg}</p>}
        </li>
      ))}
    </ul>
  );
}
