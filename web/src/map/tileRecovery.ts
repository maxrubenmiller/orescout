// Automatic recovery of individual failed overlay tiles (docs: TILE_CACHING_FIX_SPEC §4 commit 4, §5).
//
// Why: MapLibre marks a failed tile 'errored' and treats it as settled (areTilesLoaded() is true), and
// never requests it again while it stays in view, so a failed legality tile left land unshaded until
// the user happened to pan it out of view and back. This controller listens to MapLibre's own events
// and re-requests ONLY the failed tile with map.refreshTiles(source, [{z, x, y}]): no custom loader, no
// full-source reload, no cache-busting. Healthy tiles are never re-requested.
//
// Safeguards (the tile server has 2 CPUs and fails under load, so retries must not pile on):
//   - one automatic retry per tile per failure episode, only for transient HTTP errors, after 1-2 s;
//   - at most 2 retries in flight per map, the rest queued;
//   - burst breaker: 5+ failures within 10 s pause automatic retries for 15 s and leave that batch to
//     the Retry button;
//   - a retry is sent only if its tile is still in view and its layer still on;
//   - errors without an HTTP status (network failure OR an undecodable tile: MapLibre reports both the
//     same way) are retried automatically only after the browser comes back online;
//   - 429: no automatic retry, manual Retry after 10 s; manual Retry is ignored while one is running.
// HTTP 404 never reaches here: MapLibre treats a 404 as an empty tile (see ReleaseBanner for the
// old-release case).

export const LEGALITY_SOURCES = ['legality', 'legality_lowzoom', 'legality_outline', 'legality_outline_lowzoom'] as const;
export const OPTIONAL_SOURCES = ['claims', 'mrds', 'waterways', 'access', 'prospectivity'] as const;
const FIRST_PARTY = new Set<string>([...LEGALITY_SOURCES, ...OPTIONAL_SOURCES]);
const LEGALITY = new Set<string>(LEGALITY_SOURCES);

export const RETRY_DELAY_MS = [1000, 2000] as const;
export const MAX_IN_FLIGHT = 2;
export const BURST = { failures: 5, windowMs: 10_000, pauseMs: 15_000 } as const;
export const WATCHDOG_MS = 35_000; // above the tile server's 30 s database timeout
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
  /** Failed legality tiles with no automatic retry pending. */
  legalityFailed: number;
  /** Legality tiles with an automatic or manual retry scheduled, queued or in flight. */
  legalityRetrying: number;
  /** Optional sources with failed tiles (no retry pending), e.g. ['claims', 'mrds']. */
  optionalFailed: string[];
  optionalRetrying: number;
  /** The Retry button may be pressed now. */
  canRetry: boolean;
  /** Automatic retries are paused by the burst breaker. */
  paused: boolean;
}

interface Failure {
  key: string;
  sourceId: string;
  id: TileId;
  status: number | undefined;
  kind: Kind;
  autoUsed: boolean;      // the one automatic retry has been spent (or was never allowed)
  pending: 'none' | 'scheduled' | 'offline' | 'queued' | 'inflight';
  manual: boolean;        // the pending retry came from the Retry button
  timer?: unknown;
  watchdog?: unknown;
}

type TileEvent = { sourceId?: string; tile?: { tileID: { canonical: TileId }; state?: string }; error?: { status?: number } };

const keyOf = (sourceId: string, id: TileId) => `${sourceId}/${id.z}/${id.x}/${id.y}`;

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

  const failures = new Map<string, Failure>();
  const queue: string[] = [];
  let inFlight = 0;
  let recent: number[] = [];
  let pausedUntil = 0;
  let pauseTimer: unknown;
  let cooldownUntil = 0;
  let cooldownTimer: unknown;
  let disposed = false;
  const listeners = new Set<(s: RecoverySummary) => void>();
  let last = '';

  // ---- summary ----------------------------------------------------------------------------------
  function summary(): RecoverySummary {
    let legalityFailed = 0, legalityRetrying = 0, optionalRetrying = 0, manualBusy = false;
    const optional = new Set<string>();
    for (const f of failures.values()) {
      const retrying = f.pending !== 'none';
      if (retrying && f.manual) manualBusy = true;
      if (LEGALITY.has(f.sourceId)) {
        if (retrying) legalityRetrying++; else legalityFailed++;
      } else if (retrying) optionalRetrying++;
      else optional.add(f.sourceId);
    }
    const t = now();
    return {
      legalityFailed, legalityRetrying,
      optionalFailed: OPTIONAL_SOURCES.filter((s) => optional.has(s)),
      optionalRetrying,
      canRetry: !manualBusy && t >= cooldownUntil && (legalityFailed > 0 || optional.size > 0),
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

  // ---- relevance --------------------------------------------------------------------------------
  function inView(f: Failure): boolean {
    const src = map.getSource(f.sourceId) as { minzoom?: number; maxzoom?: number } | undefined;
    if (!src) return false;
    const tiles = map.coveringTiles({ tileSize: 512, minzoom: src.minzoom, maxzoom: src.maxzoom });
    return tiles.some((t) => t.canonical.z === f.id.z && t.canonical.x === f.id.x && t.canonical.y === f.id.y);
  }
  const relevant = (f: Failure) => opts.sourceEnabled(f.sourceId) && inView(f);

  function drop(f: Failure) {
    if (f.timer !== undefined) clearTimer(f.timer);
    if (f.watchdog !== undefined) clearTimer(f.watchdog);
    if (f.pending === 'inflight') inFlight--;
    const qi = queue.indexOf(f.key);
    if (qi >= 0) queue.splice(qi, 1);
    failures.delete(f.key);
  }

  // ---- dispatch ---------------------------------------------------------------------------------
  function enqueue(f: Failure, manual: boolean) {
    if (f.timer !== undefined) { clearTimer(f.timer); f.timer = undefined; }
    f.pending = 'queued';
    f.manual = manual;
    if (!queue.includes(f.key)) queue.push(f.key);
    pump();
  }
  function pump() {
    while (!disposed && inFlight < MAX_IN_FLIGHT && queue.length > 0) {
      const f = failures.get(queue.shift()!);
      if (!f || f.pending !== 'queued') continue;
      if (!relevant(f)) { drop(f); continue; }
      if (!f.manual && now() < pausedUntil) { f.pending = 'none'; continue; }   // breaker: leave to Retry
      f.pending = 'inflight';
      inFlight++;
      f.watchdog = setTimer(() => {
        // A retry that never answered: free the slot, keep the failure visible.
        f.watchdog = undefined;
        if (f.pending === 'inflight') { f.pending = 'none'; f.manual = false; inFlight--; publish(); pump(); }
      }, WATCHDOG_MS);
      map.refreshTiles(f.sourceId, [f.id]);
    }
    publish();
  }
  function settleInFlight(f: Failure) {
    if (f.watchdog !== undefined) { clearTimer(f.watchdog); f.watchdog = undefined; }
    if (f.pending === 'inflight') inFlight--;
  }

  function tripBreaker() {
    pausedUntil = now() + BURST.pauseMs;
    // Cancel every pending AUTOMATIC retry; this batch goes to the Retry button.
    for (const f of failures.values()) {
      if (f.manual || (f.pending !== 'scheduled' && f.pending !== 'queued' && f.pending !== 'offline')) continue;
      if (f.timer !== undefined) { clearTimer(f.timer); f.timer = undefined; }
      const qi = queue.indexOf(f.key);
      if (qi >= 0) queue.splice(qi, 1);
      f.pending = 'none';
      f.autoUsed = true;
    }
    if (pauseTimer !== undefined) clearTimer(pauseTimer);
    pauseTimer = setTimer(() => { pauseTimer = undefined; publish(); }, BURST.pauseMs);
  }

  // ---- MapLibre events --------------------------------------------------------------------------
  const onError = (e: TileEvent) => {
    if (!e.tile || !e.sourceId || !FIRST_PARTY.has(e.sourceId)) return;
    const id = e.tile.tileID.canonical;
    const key = keyOf(e.sourceId, id);
    const status = e.error?.status;
    const kind = classify(status);
    let f = failures.get(key);
    if (f) {
      settleInFlight(f);            // a retry of this tile failed again: no further automatic retry
      if (f.timer !== undefined) { clearTimer(f.timer); f.timer = undefined; }
      const qi = queue.indexOf(f.key);
      if (qi >= 0) queue.splice(qi, 1);
      f.autoUsed = true;
    } else {
      f = { key, sourceId: e.sourceId, id: { z: id.z, x: id.x, y: id.y }, status, kind, autoUsed: false, pending: 'none', manual: false };
      failures.set(key, f);
    }
    f.status = status; f.kind = kind; f.pending = 'none'; f.manual = false;

    const t = now();
    recent = recent.filter((r) => t - r < BURST.windowMs);
    recent.push(t);
    if (recent.length >= BURST.failures && t >= pausedUntil) tripBreaker();

    if (kind === 'rate-limited') {
      cooldownUntil = t + RATE_LIMIT_COOLDOWN_MS;
      if (cooldownTimer !== undefined) clearTimer(cooldownTimer);
      cooldownTimer = setTimer(() => { cooldownTimer = undefined; publish(); }, RATE_LIMIT_COOLDOWN_MS);
    }
    const auto = !f.autoUsed && t >= pausedUntil;
    if (auto && kind === 'transient') {
      f.autoUsed = true;
      f.pending = 'scheduled';
      const delay = RETRY_DELAY_MS[0] + random() * (RETRY_DELAY_MS[1] - RETRY_DELAY_MS[0]);
      const ff = f;
      f.timer = setTimer(() => { ff.timer = undefined; if (failures.get(ff.key) === ff) enqueue(ff, false); }, delay);
    } else if (auto && kind === 'unknown' && !isOnline()) {
      f.autoUsed = true;
      f.pending = 'offline';   // retried by the 'online' handler
    } else {
      f.autoUsed = true;
    }
    pump();
  };

  const onSourceData = (e: TileEvent) => {
    if (!e.tile || !e.sourceId || e.tile.state !== 'loaded') return;
    const f = failures.get(keyOf(e.sourceId, e.tile.tileID.canonical));
    if (!f) return;
    settleInFlight(f);
    f.pending = 'none';
    drop(f);
    pump();
  };

  const onAbort = (e: TileEvent) => {
    if (!e.tile || !e.sourceId) return;
    const f = failures.get(keyOf(e.sourceId, e.tile.tileID.canonical));
    if (f && f.pending === 'inflight') { drop(f); pump(); }   // the retried tile left the view
  };

  /** Drop failures (and queued retries) whose tile left the view or whose layer was switched off. */
  function prune() {
    for (const f of [...failures.values()]) if (!relevant(f)) drop(f);
    pump();
  }

  const offOnline = onOnline(() => {
    for (const f of failures.values()) if (f.pending === 'offline') enqueue(f, false);
  });

  map.on('error', onError as (e: never) => void);
  map.on('sourcedata', onSourceData as (e: never) => void);
  map.on('sourcedataabort', onAbort as (e: never) => void);
  map.on('moveend', prune as (e: never) => void);

  return {
    /** The Retry button: one request per currently failed, still-visible tile. False if ignored. */
    retryFailed(): boolean {
      const s = summary();
      if (!s.canRetry) return false;
      for (const f of [...failures.values()]) {
        if (f.pending !== 'none') continue;
        if (!relevant(f)) { drop(f); continue; }
        f.pending = 'queued'; f.manual = true; queue.push(f.key);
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
      map.off('moveend', prune as (e: never) => void);
      offOnline();
      for (const f of failures.values()) {
        if (f.timer !== undefined) clearTimer(f.timer);
        if (f.watchdog !== undefined) clearTimer(f.watchdog);
      }
      if (pauseTimer !== undefined) clearTimer(pauseTimer);
      if (cooldownTimer !== undefined) clearTimer(cooldownTimer);
      failures.clear(); queue.length = 0; listeners.clear();
    },
  };
}

export type TileRecovery = ReturnType<typeof createTileRecovery>;
