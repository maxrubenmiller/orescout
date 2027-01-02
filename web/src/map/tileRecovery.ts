// Automatic recovery of individual failed overlay tiles (docs: TILE_CACHING_FIX_SPEC §4 commit 4, §5).
//
// Why: MapLibre marks a failed tile 'errored' and treats it as settled (areTilesLoaded() is true), and
// never requests it again while it stays in view, so a failed legality tile left land unshaded until
// the user happened to pan it out of view and back. This controller listens to MapLibre's own events
// and re-requests ONLY the failed tile with map.refreshTiles(source, [{z, x, y}]): no custom loader, no
// full-source reload, no cache-busting. Healthy tiles are never re-requested.
//
// Per failed tile the controller keeps three separate things (MapLibre 5.24 behaviour in brackets):
//   - failure history: the last HTTP status and whether this visit's automatic retry is spent;
//   - the current Tile INSTANCE, taken from MapLibre's own events [refreshTiles reloads the same
//     instance; a tile revived from the out-of-view cache keeps its instance and its 'errored' state,
//     with no request and no event; a fresh instance announces itself with 'sourcedataloading', which
//     can fire during 'move', before 'moveend']. Events from an instance that has been replaced are
//     ignored, so a late answer can never clear, fail or free anything belonging to a newer attempt;
//   - request ownership: the one retry this controller sent, bound to the instance it was sent for. It
//     ends only when that instance reports loaded / failed / aborted, or its state shows it ended
//     without an event [ETag-unmodified loads and 404s fire no event; cache eviction sets 'unloaded'].
//     While it is unresolved the tile is never requested again, by any path.
//
// Safeguards (the tile server has 2 CPUs and fails under load, so retries must not pile on), applied by
// ONE eligibility check both when a retry is scheduled and again immediately before it is sent:
//   - automatic retries only for transient HTTP errors (5xx, 408, Cloudflare 52x), once per visit,
//     after 1-2 s; a failed tile that comes back into view counts as a new visit;
//   - never while the tile is off-screen or its layer is off, during a 429 cooldown (10 s), during the
//     burst pause (5+ failures within 10 s pause automatic retries 15 s), or while offline;
//   - errors without an HTTP status (network failure OR an undecodable tile: MapLibre reports both the
//     same way) are retried automatically only when the browser comes back online;
//   - permanent errors and 429 are never retried automatically, on return either: they stay visible as
//     incomplete with the Retry button (one request per failed tile, ignored while one is running);
//   - at most 2 retries in flight; a retry for a VISIBLE tile holds its slot until it resolves. The
//     only last-resort release is for an off-screen retry after 130 s (Cloudflare's default origin
//     timeout is 125 s), and even then the tile is not requested again until that request resolves.
// HTTP 404 on a first load never reaches here: MapLibre treats it as an empty tile (ReleaseBanner
// covers the old-release case).

export const LEGALITY_SOURCES = ['legality', 'legality_lowzoom', 'legality_outline', 'legality_outline_lowzoom'] as const;
export const OPTIONAL_SOURCES = ['claims', 'mrds', 'waterways', 'access', 'prospectivity'] as const;
const FIRST_PARTY = new Set<string>([...LEGALITY_SOURCES, ...OPTIONAL_SOURCES]);
const LEGALITY = new Set<string>(LEGALITY_SOURCES);

export const RETRY_DELAY_MS = [1000, 2000] as const;
export const MAX_IN_FLIGHT = 2;
export const BURST = { failures: 5, windowMs: 10_000, pauseMs: 15_000 } as const;
/** Last-resort release of an OFF-SCREEN retry's slot: beyond Cloudflare's 125 s default origin
 *  timeout (developers.cloudflare.com, Error 524), so the origin has stopped working on it. */
export const WATCHDOG_MS = 130_000;
/** After a failed tile comes back into view, how long to let MapLibre show what it does with it. */
export const REENTRY_CHECK_MS = 400;
/** Off-screen failure records kept for re-entry: at most this many, for at most this long. */
export const DORMANT_MAX = 256;
export const DORMANT_TTL_MS = 30 * 60_000;
export const RATE_LIMIT_COOLDOWN_MS = 10_000;

export type Kind = 'transient' | 'rate-limited' | 'permanent' | 'unknown';

export function classify(status: number | undefined): Kind {
  if (status === undefined || status === 0) return 'unknown';
  if (status === 408 || (status >= 500 && status <= 504) || (status >= 520 && status <= 524)) return 'transient';
  if (status === 429) return 'rate-limited';
  return 'permanent';
}

export interface TileId { z: number; x: number; y: number }

/** The slice of maplibregl.Map this controller uses (a fake in tests). */
export interface RecoveryMap {
  on(type: string, fn: (e: never) => void): unknown;
  off(type: string, fn: (e: never) => void): unknown;
  refreshTiles(sourceId: string, tileIds: TileId[]): void;
  coveringTiles(options: { tileSize: number; minzoom?: number; maxzoom?: number }): { canonical: TileId }[];
  getSource(id: string): unknown;
}

export interface RecoveryOptions {
  /** Is any layer drawn from this source currently switched on? */
  sourceEnabled: (sourceId: string) => boolean;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  isOnline?: () => boolean;
  onOnline?: (fn: () => void) => () => void;
}

export interface RecoverySummary {
  /** Visible failed legality tiles with no retry pending or running. */
  legalityFailed: number;
  /** Visible legality tiles with a retry scheduled, queued or running. */
  legalityRetrying: number;
  /** Optional sources with visible failed tiles (no retry pending), e.g. ['claims', 'mrds']. */
  optionalFailed: string[];
  optionalRetrying: number;
  /** The Retry button may be pressed now. */
  canRetry: boolean;
  /** Automatic retries are paused by the burst breaker. */
  paused: boolean;
}

/** A MapLibre Tile instance, as its events carry it (only what we read). */
interface TileInstance { tileID: { canonical: TileId }; state?: string }
type Mode = 'auto' | 'online' | 'manual';

interface Rec {
  key: string;
  sourceId: string;
  id: TileId;
  // failure history
  status: number | undefined;
  kind: Kind;
  autoUsed: boolean;        // this visit's automatic retry is spent (or was never allowed)
  offlineWait: boolean;     // failed without a status while offline: one retry when back online
  // the current MapLibre instance for this tile
  tile: TileInstance;
  // request ownership: the retry this controller sent, bound to its instance
  attempt?: { tile: TileInstance; manual: boolean; watchdog?: unknown; orphan: boolean };
  // intent not yet sent
  waiting: 'none' | 'scheduled' | 'queued';
  mode: Mode;
  timer?: unknown;
  // visibility
  away: boolean;
  awaySince: number;
  reentry?: unknown;
}

type TileEvent = { sourceId?: string; tile?: TileInstance; error?: { status?: number } };

const keyOf = (sourceId: string, id: TileId) => `${sourceId}/${id.z}/${id.x}/${id.y}`;
const LOADING = new Set(['loading', 'reloading', 'expired']);

export function createTileRecovery(map: RecoveryMap, opts: RecoveryOptions) {
  const now = opts.now ?? (() => Date.now());
  const random = opts.random ?? Math.random;
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const isOnline = opts.isOnline ?? (() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const onOnline = opts.onOnline ?? ((fn: () => void) => {
    if (typeof window === 'undefined') return () => {};
    window.addEventListener('online', fn);
    return () => window.removeEventListener('online', fn);
  });

  const recs = new Map<string, Rec>();
  const replaced = new WeakSet<TileInstance>();   // instances superseded by a fresh one
  const queue: string[] = [];
  let recent: number[] = [];
  let pausedUntil = 0;
  let cooldownUntil = 0;
  const uiTimers = new Set<unknown>();
  let disposed = false;
  const listeners = new Set<(s: RecoverySummary) => void>();
  let last = '';

  const inFlight = () => { let n = 0; for (const r of recs.values()) if (r.attempt && !r.attempt.orphan) n++; return n; };
  const uiRefreshAt = (ms: number) => { const h = setTimer(() => { uiTimers.delete(h); publish(); pump(); }, ms); uiTimers.add(h); };

  // ---- summary ----------------------------------------------------------------------------------
  function summary(): RecoverySummary {
    let legalityFailed = 0, legalityRetrying = 0, optionalRetrying = 0, manualBusy = false, anyIdle = false;
    const optional = new Set<string>();
    for (const r of recs.values()) {
      if ((r.attempt?.manual) || (r.waiting === 'queued' && r.mode === 'manual')) manualBusy = true;
      if (r.away) continue;                  // off-screen failures are never shown
      const retrying = r.waiting !== 'none' || !!r.attempt;
      if (!retrying) anyIdle = true;
      if (LEGALITY.has(r.sourceId)) {
        if (retrying) legalityRetrying++; else legalityFailed++;
      } else if (retrying) optionalRetrying++;
      else optional.add(r.sourceId);
    }
    const t = now();
    return {
      legalityFailed, legalityRetrying,
      optionalFailed: OPTIONAL_SOURCES.filter((s) => optional.has(s)),
      optionalRetrying,
      canRetry: !manualBusy && anyIdle && t >= cooldownUntil,
      paused: t < pausedUntil,
    };
  }
  function publish() {
    if (disposed) return;
    const s = summary();
    const k = JSON.stringify(s);
    if (k === last) return;
    last = k;
    for (const l of listeners) l(s);
  }

  // ---- visibility -------------------------------------------------------------------------------
  function inView(r: Rec): boolean {
    const src = map.getSource(r.sourceId) as { minzoom?: number; maxzoom?: number } | undefined;
    if (!src) return false;
    const tiles = map.coveringTiles({ tileSize: 512, minzoom: src.minzoom, maxzoom: src.maxzoom });
    return tiles.some((t) => t.canonical.z === r.id.z && t.canonical.x === r.id.x && t.canonical.y === r.id.y);
  }
  const visible = (r: Rec) => opts.sourceEnabled(r.sourceId) && inView(r);

  // ---- the ONE eligibility check (scheduling, re-entry, manual, reconnection, and before sending) --
  // `sending`: the re-check right before a scheduled or queued retry is sent. Its automatic chance was
  // already claimed when it was scheduled, so only the conditions that can CHANGE meanwhile are
  // re-checked (visibility, layer, cooldown, pause, connectivity, unresolved requests, native loading).
  function eligible(r: Rec, mode: Mode, sending = false): boolean {
    const t = now();
    if (disposed || r.attempt) return false;                 // a request of ours is unresolved
    if (LOADING.has(r.tile.state ?? '')) return false;        // MapLibre is already loading it
    if (!visible(r)) return false;
    if (t < cooldownUntil) return false;                      // 429 cooldown, for every path
    if (mode === 'manual') return true;
    if (!isOnline() || t < pausedUntil) return false;
    if (mode === 'online') return r.kind === 'unknown' && (sending || r.offlineWait);
    return r.kind === 'transient' && (sending || !r.autoUsed);
  }

  function cancelWaiting(r: Rec) {
    if (r.timer !== undefined) { clearTimer(r.timer); r.timer = undefined; }
    const qi = queue.indexOf(r.key);
    if (qi >= 0) queue.splice(qi, 1);
    r.waiting = 'none';
  }
  function endAttempt(r: Rec) {
    if (!r.attempt) return;
    if (r.attempt.watchdog !== undefined) clearTimer(r.attempt.watchdog);
    r.attempt = undefined;
  }
  function drop(r: Rec) {
    cancelWaiting(r);
    endAttempt(r);
    if (r.reentry !== undefined) clearTimer(r.reentry);
    recs.delete(r.key);
  }
  function goAway(r: Rec) {
    cancelWaiting(r);
    if (r.reentry !== undefined) { clearTimer(r.reentry); r.reentry = undefined; }
    if (!r.away) { r.away = true; r.awaySince = now(); }
  }
  /** Back in view = a new visit. If MapLibre revived the failed instance from its cache (still
   *  'errored', nothing requested), re-request it once, if eligible. If it is loading a fresh instance
   *  (seen via 'sourcedataloading', before or after moveend), let that load decide. */
  function comeBack(r: Rec) {
    r.away = false;
    r.autoUsed = false;
    if (r.reentry !== undefined) clearTimer(r.reentry);
    r.reentry = setTimer(() => {
      r.reentry = undefined;
      if (recs.get(r.key) !== r || r.away || r.tile.state !== 'errored') return;
      if (eligible(r, 'auto')) { r.autoUsed = true; enqueue(r, 'auto'); pump(); }
    }, REENTRY_CHECK_MS);
  }

  // ---- sending ----------------------------------------------------------------------------------
  function enqueue(r: Rec, mode: Mode) {
    if (r.timer !== undefined) { clearTimer(r.timer); r.timer = undefined; }
    r.waiting = 'queued';
    r.mode = mode;
    if (!queue.includes(r.key)) queue.push(r.key);
  }
  function pump() {
    while (!disposed && inFlight() < MAX_IN_FLIGHT && queue.length > 0) {
      const r = recs.get(queue.shift()!);
      if (!r || r.waiting !== 'queued') continue;
      r.waiting = 'none';
      if (!eligible(r, r.mode, true)) { if (!visible(r)) goAway(r); continue; }   // re-checked right before sending
      const attempt: NonNullable<Rec['attempt']> = { tile: r.tile, manual: r.mode === 'manual', orphan: false };
      r.attempt = attempt;
      const arm = () => {
        attempt.watchdog = setTimer(() => {
          attempt.watchdog = undefined;
          if (r.attempt !== attempt) return;
          // A visible tile's request always resolves (MapLibre fires an event or ends the instance):
          // keep its slot. Off-screen, an evicted instance can end silently: free the slot, but keep
          // the attempt, so the tile is not requested again until that request resolves.
          if (!r.away && visible(r)) { arm(); return; }
          attempt.orphan = true;
          publish(); pump();
        }, WATCHDOG_MS);
      };
      arm();
      map.refreshTiles(r.sourceId, [r.id]);
    }
    publish();
  }

  function tripBreaker() {
    pausedUntil = now() + BURST.pauseMs;
    for (const r of recs.values()) {
      if (r.waiting !== 'none' && r.mode !== 'manual') { cancelWaiting(r); r.autoUsed = true; }
    }
    uiRefreshAt(BURST.pauseMs);
  }

  /** Requests that ended without an event: read the instance state. */
  function reconcile() {
    for (const r of [...recs.values()]) {
      const a = r.attempt;
      if (a) {
        const s = a.tile.state;
        if (s === 'loaded' && a.tile === r.tile) { drop(r); continue; }        // e.g. ETag-unmodified
        if (s === 'errored' || s === 'unloaded' || s === 'loaded') endAttempt(r); // silent 404 / evicted / replaced
      } else if (r.tile.state === 'loaded') {
        drop(r);                                                               // resolved without an event
      }
    }
  }

  // ---- MapLibre events --------------------------------------------------------------------------
  const onError = (e: TileEvent) => {
    if (!e.tile || !e.sourceId || !FIRST_PARTY.has(e.sourceId)) return;
    const key = keyOf(e.sourceId, e.tile.tileID.canonical);
    let r = recs.get(key);
    if (r?.attempt && e.tile === r.attempt.tile) endAttempt(r);             // our retry's answer
    if (replaced.has(e.tile) || (r && e.tile !== r.tile)) { pump(); return; } // an obsolete instance
    const status = e.error?.status;
    const kind = classify(status);
    if (!r) {
      const id = e.tile.tileID.canonical;
      r = { key, sourceId: e.sourceId, id: { z: id.z, x: id.x, y: id.y }, status, kind, autoUsed: false,
        offlineWait: false, tile: e.tile, waiting: 'none', mode: 'auto', away: false, awaySince: 0 };
      recs.set(key, r);
      if (!visible(r)) goAway(r);             // failed while off-screen (e.g. a retry in flight)
    }
    cancelWaiting(r);
    r.status = status; r.kind = kind;

    const t = now();
    recent = recent.filter((x) => t - x < BURST.windowMs);
    recent.push(t);
    if (recent.length >= BURST.failures && t >= pausedUntil) tripBreaker();
    if (kind === 'rate-limited') { cooldownUntil = t + RATE_LIMIT_COOLDOWN_MS; uiRefreshAt(RATE_LIMIT_COOLDOWN_MS); }

    if (!r.away && kind === 'unknown' && !isOnline() && !r.autoUsed) {
      r.offlineWait = true;                   // retried by the 'online' handler
    } else if (eligible(r, 'auto')) {
      r.autoUsed = true;
      r.waiting = 'scheduled';
      r.mode = 'auto';
      const rr = r;
      const delay = RETRY_DELAY_MS[0] + random() * (RETRY_DELAY_MS[1] - RETRY_DELAY_MS[0]);
      r.timer = setTimer(() => {
        rr.timer = undefined;
        if (recs.get(rr.key) !== rr || rr.waiting !== 'scheduled') return;
        enqueue(rr, 'auto'); pump();
      }, delay);
    }
    r.autoUsed = true;                        // this visit's automatic chance is used or not allowed
    pump();
  };

  const onSourceData = (e: TileEvent) => {
    if (e.tile && e.sourceId && e.tile.state === 'loaded') {
      const r = recs.get(keyOf(e.sourceId, e.tile.tileID.canonical));
      if (r && (e.tile === r.tile || e.tile === r.attempt?.tile) && !replaced.has(e.tile)) drop(r);
      else if (r && e.tile === r.attempt?.tile) endAttempt(r);
    }
    reconcile();
    pump();
  };

  const onDataLoading = (e: TileEvent) => {
    if (!e.tile || !e.sourceId) return;
    const r = recs.get(keyOf(e.sourceId, e.tile.tileID.canonical));
    if (!r || e.tile === r.tile) return;
    // MapLibre started a FRESH instance for this tile: the old one (and any request of ours bound to
    // it) is obsolete. The fresh load decides; it is a new visit for automatic retry purposes.
    replaced.add(r.tile);
    if (r.attempt && r.attempt.tile !== e.tile) endAttempt(r);
    cancelWaiting(r);
    r.tile = e.tile;
    r.autoUsed = false;
    pump();
  };

  const onAbort = (e: TileEvent) => {
    if (!e.tile || !e.sourceId) return;
    const r = recs.get(keyOf(e.sourceId, e.tile.tileID.canonical));
    if (r?.attempt && e.tile === r.attempt.tile) { endAttempt(r); pump(); }
  };

  /** On every camera or layer change: failures whose tile left the view (or whose layer is off) go
   *  quiet; ones that came back start a new visit. Off-screen records are bounded. */
  function prune() {
    reconcile();
    const t = now();
    for (const r of [...recs.values()]) {
      const vis = visible(r);
      if (!vis && !r.away) goAway(r);
      else if (vis && r.away) comeBack(r);
      if (r.away && !r.attempt && t - r.awaySince > DORMANT_TTL_MS) drop(r);
    }
    const away = [...recs.values()].filter((r) => r.away && !r.attempt).sort((a, b) => a.awaySince - b.awaySince);
    for (const r of away.slice(0, Math.max(0, away.length - DORMANT_MAX))) drop(r);
    pump();
  }
  const onIdle = () => { reconcile(); pump(); };

  const offOnline = onOnline(() => {
    for (const r of recs.values()) {
      if (r.offlineWait && eligible(r, 'online')) { r.offlineWait = false; enqueue(r, 'online'); }
    }
    pump();
  });

  map.on('error', onError as (e: never) => void);
  map.on('sourcedata', onSourceData as (e: never) => void);
  map.on('sourcedataabort', onAbort as (e: never) => void);
  map.on('sourcedataloading', onDataLoading as (e: never) => void);
  map.on('moveend', prune as (e: never) => void);
  map.on('idle', onIdle as (e: never) => void);

  return {
    /** The Retry button: one request per currently failed, visible, eligible tile. False if ignored. */
    retryFailed(): boolean {
      if (!summary().canRetry) return false;
      for (const r of recs.values()) {
        if (r.away || r.waiting !== 'none') continue;
        if (eligible(r, 'manual')) enqueue(r, 'manual');
      }
      pump();
      return true;
    },
    prune,
    summary,
    subscribe(fn: (s: RecoverySummary) => void): () => void {
      listeners.add(fn);
      fn(summary());
      return () => listeners.delete(fn);
    },
    dispose() {
      disposed = true;
      map.off('error', onError as (e: never) => void);
      map.off('sourcedata', onSourceData as (e: never) => void);
      map.off('sourcedataabort', onAbort as (e: never) => void);
      map.off('sourcedataloading', onDataLoading as (e: never) => void);
      map.off('moveend', prune as (e: never) => void);
      map.off('idle', onIdle as (e: never) => void);
      offOnline();
      for (const r of [...recs.values()]) drop(r);
      for (const h of uiTimers) clearTimer(h);
      uiTimers.clear(); queue.length = 0; listeners.clear();
    },
  };
}

export type TileRecovery = ReturnType<typeof createTileRecovery>;
