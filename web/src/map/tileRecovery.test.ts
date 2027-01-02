import { describe, expect, it } from 'vitest';
import {
  BURST, classify, createTileRecovery, MAX_IN_FLIGHT, RATE_LIMIT_COOLDOWN_MS, WATCHDOG_MS,
  type RecoveryMap, type TileId,
} from './tileRecovery';

// A fake map + clock. Timers run when the clock is advanced.
function setup(opts: { online?: boolean; enabled?: (s: string) => boolean } = {}) {
  let t = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const handlers = new Map<string, Set<(e: never) => void>>();
  const refreshed: string[] = [];
  let view: TileId[] = [{ z: 9, x: 85, y: 195 }, { z: 9, x: 86, y: 195 }, { z: 9, x: 87, y: 195 },
    { z: 9, x: 85, y: 196 }, { z: 9, x: 86, y: 196 }, { z: 9, x: 87, y: 196 }];
  let online = opts.online ?? true;
  let onlineFn: (() => void) | undefined;
  const map: RecoveryMap = {
    on: (type, fn) => { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type)!.add(fn); },
    off: (type, fn) => { handlers.get(type)?.delete(fn); },
    refreshTiles: (src, ids) => { for (const i of ids) refreshed.push(`${src}/${i.z}/${i.x}/${i.y}`); },
    coveringTiles: () => view.map((canonical) => ({ canonical })),
    getSource: () => ({ minzoom: 9, maxzoom: 14 }),
  };
  const rec = createTileRecovery(map, {
    sourceEnabled: opts.enabled ?? (() => true),
    now: () => t,
    random: () => 0.5,                       // 1.5 s retry delay
    setTimer: (fn, ms) => { const id = nextId++; timers.push({ at: t + ms, fn, id }); return id; },
    clearTimer: (h) => { timers = timers.filter((x) => x.id !== h); },
    isOnline: () => online,
    onOnline: (fn) => { onlineFn = fn; return () => { onlineFn = undefined; }; },
  });
  const fire = (type: string, e: unknown) => { for (const fn of handlers.get(type) ?? []) (fn as (e: unknown) => void)(e); };
  const tile = (z: number, x: number, y: number, state?: string) => ({ tileID: { canonical: { z, x, y } }, state });
  return {
    rec, refreshed, handlers,
    fail: (src: string, x: number, status?: number, y = 195) => fire('error', { sourceId: src, tile: tile(9, x, y), error: status === undefined ? {} : { status } }),
    load: (src: string, x: number, y = 195) => fire('sourcedata', { sourceId: src, tile: tile(9, x, y, 'loaded') }),
    abort: (src: string, x: number) => fire('sourcedataabort', { sourceId: src, tile: tile(9, x, 195) }),
    loading: (src: string, x: number) => fire('sourcedataloading', { sourceId: src, tile: tile(9, x, 195) }),
    moveend: () => fire('moveend', {}),
    advance: (ms: number) => {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift(); t = next.at; next.fn();
      }
      t = end;
    },
    setView: (v: TileId[]) => { view = v; },
    goOnline: () => { online = true; onlineFn?.(); },
  };
}

describe('classify', () => {
  it('sorts HTTP outcomes', () => {
    expect([500, 502, 503, 504, 408, 520, 524].map(classify)).toEqual(Array(7).fill('transient'));
    expect(classify(429)).toBe('rate-limited');
    expect([400, 403, 410].map(classify)).toEqual(['permanent', 'permanent', 'permanent']);
    expect([undefined, 0].map(classify)).toEqual(['unknown', 'unknown']);
  });
});

describe('tile recovery', () => {
  it('retries a transient failure once, after 1-2 s, and clears on success', () => {
    const s = setup();
    s.fail('legality', 85, 500);
    expect(s.rec.summary()).toMatchObject({ legalityRetrying: 1, legalityFailed: 0 });
    s.advance(1400);
    expect(s.refreshed).toEqual([]);
    s.advance(200);
    expect(s.refreshed).toEqual(['legality/9/85/195']);
    s.load('legality', 85);
    expect(s.rec.summary()).toMatchObject({ legalityRetrying: 0, legalityFailed: 0, canRetry: false });
  });

  it('never retries automatically a second time', () => {
    const s = setup();
    s.fail('legality', 85, 503);
    s.advance(2000);
    s.fail('legality', 85, 503);          // the retry failed too
    s.advance(60_000);
    expect(s.refreshed).toEqual(['legality/9/85/195']);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 1, canRetry: true });
  });

  it('does not retry status-less errors (network or undecodable) unless back online', () => {
    const s = setup();
    s.fail('legality', 85, undefined);
    s.advance(10_000);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.summary().legalityFailed).toBe(1);

    const o = setup({ online: false });
    o.fail('legality', 85, undefined);
    o.advance(10_000);
    expect(o.refreshed).toEqual([]);
    o.goOnline();
    expect(o.refreshed).toEqual(['legality/9/85/195']);
  });

  it('keeps at most 2 retries in flight', () => {
    const s = setup();
    s.fail('legality', 85, 500); s.fail('legality', 86, 500); s.fail('legality', 87, 500);
    s.advance(2000);
    expect(s.refreshed.length).toBe(MAX_IN_FLIGHT);
    s.load('legality', 85);
    expect(s.refreshed).toEqual(['legality/9/85/195', 'legality/9/86/195', 'legality/9/87/195']);
  });

  it('burst breaker: 5 failures in 10 s pause automatic retries and leave them to the Retry button', () => {
    const s = setup();
    for (const [x, y] of [[85, 195], [86, 195], [87, 195], [85, 196], [86, 196]]) s.fail('legality', x, 500, y);
    expect(s.rec.summary()).toMatchObject({ paused: true, legalityFailed: 5, legalityRetrying: 0, canRetry: true });
    s.advance(BURST.pauseMs + 5000);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.summary().paused).toBe(false);
    expect(s.rec.retryFailed()).toBe(true);
    expect(s.refreshed.length).toBe(MAX_IN_FLIGHT);
  });

  it('a watchdog frees a slot whose retry never answers, and keeps the failure visible', () => {
    const s = setup();
    s.fail('legality', 85, 500); s.fail('legality', 86, 500); s.fail('legality', 87, 500);
    s.advance(2000);
    expect(s.refreshed.length).toBe(2);
    s.advance(WATCHDOG_MS);
    expect(s.refreshed.length).toBe(3);
    expect(s.rec.summary().legalityFailed).toBeGreaterThan(0);
  });

  it('a failure whose tile leaves the view is hidden and its queued retry cancelled', () => {
    const s = setup();
    s.fail('legality', 85, 500);
    s.setView([{ z: 9, x: 200, y: 200 }]);
    s.moveend();
    s.advance(5000);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 0, legalityRetrying: 0 });
  });

  it('a switched-off layer: its failures are hidden and queued retries cancelled', () => {
    let claimsOn = true;
    const s = setup({ enabled: (src) => src !== 'claims' || claimsOn });
    s.fail('claims', 85, 500);
    claimsOn = false;
    s.rec.prune();
    s.advance(5000);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.summary().optionalFailed).toEqual([]);
  });

  it('an aborted in-flight retry (tile left view mid-request) frees its slot', () => {
    const s = setup();
    s.fail('legality', 85, 500); s.fail('legality', 86, 500); s.fail('legality', 87, 500);
    s.advance(2000);
    s.abort('legality', 85);
    expect(s.refreshed).toContain('legality/9/87/195');
  });

  it('manual Retry: one request per failed tile, ignored while running, never touches healthy tiles', () => {
    const s = setup();
    s.fail('legality', 85, 403);            // permanent: no automatic retry
    s.fail('mrds', 86, 403);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.retryFailed()).toBe(true);
    expect(s.rec.retryFailed()).toBe(false); // double click while in flight
    expect(s.refreshed.sort()).toEqual(['legality/9/85/195', 'mrds/9/86/195']);
    s.load('legality', 85); s.load('mrds', 86);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 0, optionalFailed: [], canRetry: false });
  });

  it('429: no automatic retry; Retry enabled after the cooldown', () => {
    const s = setup();
    s.fail('legality', 85, 429);
    s.advance(RATE_LIMIT_COOLDOWN_MS - 100);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.summary().canRetry).toBe(false);
    s.advance(200);
    expect(s.rec.summary().canRetry).toBe(true);
  });

  it('keeps legality and optional failures apart and ignores basemap and non-tile errors', () => {
    const s = setup();
    s.fail('mrds', 85, 403);
    s.fail('basemap', 86, 500);
    s.fail('states', 87, 500);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 0, optionalFailed: ['mrds'] });
  });

  // Codex review of PR #14, finding 1: a retry in flight when the user pans away completes with an
  // error while the tile sits in MapLibre's out-of-view cache; on return MapLibre revives the errored
  // tile from cache (no request, no 'dataloading'). The failure must be remembered and re-requested.
  it('re-requests a tile whose retry failed while it was out of view, once it is back in view', () => {
    const s = setup();
    const home = [{ z: 9, x: 85, y: 195 }];
    s.setView(home);
    s.fail('legality', 85, 500);
    s.advance(2000);                                   // retry dispatched (in flight)
    expect(s.refreshed).toEqual(['legality/9/85/195']);
    s.setView([{ z: 9, x: 300, y: 300 }]); s.moveend(); // user pans away mid-retry
    s.fail('legality', 85, 500);                        // the retry fails off-screen
    expect(s.rec.summary().legalityFailed).toBe(0);     // nothing shown for an off-screen tile
    s.advance(5000);
    expect(s.refreshed.length).toBe(1);                 // and nothing retried while away
    s.setView(home); s.moveend();                       // back: MapLibre revives it from cache, silently
    s.advance(1000);
    expect(s.refreshed).toEqual(['legality/9/85/195', 'legality/9/85/195']);
    s.load('legality', 85);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 0, legalityRetrying: 0 });
  });

  it('does not duplicate a request MapLibre makes itself when a failed tile comes back into view', () => {
    const s = setup();
    const home = [{ z: 9, x: 85, y: 195 }];
    s.setView(home);
    s.fail('legality', 85, 403);                        // permanent: no automatic retry
    s.setView([{ z: 9, x: 300, y: 300 }]); s.moveend();
    s.setView(home); s.moveend();
    s.loading('legality', 85);                          // MapLibre requests the fresh tile itself
    s.advance(1000);
    expect(s.refreshed).toEqual([]);
    s.load('legality', 85);
    expect(s.rec.summary().legalityFailed).toBe(0);
  });

  // Finding 2: the watchdog freed a slot while the request was still running (3 outstanding).
  it('never has more than 2 unresolved retries, even past the old 35 s watchdog', () => {
    const s = setup();
    s.fail('legality', 85, 500); s.fail('legality', 86, 500); s.fail('legality', 87, 500);
    s.advance(2000);
    expect(s.refreshed.length).toBe(2);
    s.advance(60_000);                                  // slow origin: no answer yet
    expect(s.refreshed.length).toBe(2);
    expect(s.rec.retryFailed()).toBe(false);            // nothing to retry: the rest are queued or running
    expect(s.refreshed.length).toBe(2);
    s.fail('legality', 85, 500);                        // late answer for the first retry
    expect(s.refreshed).toEqual(['legality/9/85/195', 'legality/9/86/195', 'legality/9/87/195']);
  });

  it('a late answer after the last-resort release never frees a second slot', () => {
    const s = setup();
    for (const x of [85, 86, 87]) s.fail('legality', x, 500);
    s.fail('legality', 85, 500, 196); s.advance(0);     // 4 failures (no breaker: <5)
    s.advance(2000);
    s.advance(115_000);                                 // last-resort release of both slots
    const n = s.refreshed.length;
    s.fail('legality', 85, 500); s.fail('legality', 86, 500);   // late answers for released requests
    expect(s.refreshed.length - n).toBeLessThanOrEqual(0);
  });

  it('a layer switched back on re-requests its failed tile once', () => {
    let on = true;
    const s = setup({ enabled: (src) => src !== 'claims' || on });
    s.fail('claims', 85, 403);
    on = false; s.rec.prune();
    on = true; s.rec.prune();
    s.advance(1000);
    expect(s.refreshed).toEqual(['claims/9/85/195']);
  });

  it('off-screen failure records expire after 30 minutes', () => {
    const s = setup();
    const home = [{ z: 9, x: 85, y: 195 }];
    s.setView(home);
    s.fail('legality', 85, 403);
    s.setView([{ z: 9, x: 300, y: 300 }]); s.moveend();
    s.advance(31 * 60_000); s.moveend();                 // expired while away
    s.setView(home); s.moveend();
    s.advance(1000);
    expect(s.refreshed).toEqual([]);                     // forgotten: MapLibre's own request decides
  });

  it('dispose removes every handler and cancels timers', () => {
    const s = setup();
    s.fail('legality', 85, 500);
    s.rec.dispose();
    s.advance(10_000);
    expect(s.refreshed).toEqual([]);
    for (const set of s.handlers.values()) expect(set.size).toBe(0);
  });
});
