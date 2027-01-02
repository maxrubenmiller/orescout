import { describe, expect, it } from 'vitest';
import {
  BURST, classify, createTileRecovery, MAX_IN_FLIGHT, RATE_LIMIT_COOLDOWN_MS,
  type RecoveryMap, type TileId,
} from './tileRecovery';

// A fake map + clock that models MapLibre 5.24's tile instances: each tile key has a current Tile
// instance with a state; refreshTiles reloads the SAME instance (state 'expired' while loading);
// eviction from the out-of-view cache sets 'unloaded' with no event; a fresh instance appears with
// 'sourcedataloading' (which MapLibre fires during 'move' frames, i.e. possibly before 'moveend').
type Inst = { tileID: { canonical: TileId }; state: string };
function setup(opts: { online?: boolean; enabled?: (s: string) => boolean } = {}) {
  let t = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const handlers = new Map<string, Set<(e: never) => void>>();
  const refreshed: string[] = [];
  const instances = new Map<string, Inst>();
  const key = (src: string, x: number, y: number) => `${src}/9/${x}/${y}`;
  const inst = (src: string, x: number, y = 195): Inst => {
    const k = key(src, x, y);
    if (!instances.has(k)) instances.set(k, { tileID: { canonical: { z: 9, x, y } }, state: 'loading' });
    return instances.get(k)!;
  };
  let view: TileId[] = [{ z: 9, x: 85, y: 195 }, { z: 9, x: 86, y: 195 }, { z: 9, x: 87, y: 195 },
    { z: 9, x: 85, y: 196 }, { z: 9, x: 86, y: 196 }, { z: 9, x: 87, y: 196 }];
  let online = opts.online ?? true;
  let onlineFn: (() => void) | undefined;
  const fire = (type: string, e: unknown) => { for (const fn of handlers.get(type) ?? []) (fn as (e: unknown) => void)(e); };
  const map: RecoveryMap = {
    on: (type, fn) => { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type)!.add(fn); },
    off: (type, fn) => { handlers.get(type)?.delete(fn); },
    refreshTiles: (src, ids) => {
      for (const i of ids) {
        refreshed.push(`${src}/${i.z}/${i.x}/${i.y}`);
        const it = instances.get(key(src, i.x, i.y));
        if (it && it.state !== 'loading') it.state = 'expired';   // _reloadTile(id, 'expired')
      }
    },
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
  return {
    rec, refreshed, handlers, inst,
    /** The current instance of a tile fails (native load or a retry). */
    fail: (src: string, x: number, status?: number, y = 195, instance?: Inst) => {
      const it = instance ?? inst(src, x, y); it.state = 'errored';
      fire('error', { sourceId: src, tile: it, error: status === undefined ? {} : { status } });
    },
    load: (src: string, x: number, y = 195, instance?: Inst) => {
      const it = instance ?? inst(src, x, y); it.state = 'loaded';
      fire('sourcedata', { sourceId: src, tile: it });
    },
    /** Loaded without any event (MapLibre's ETag-unmodified path), then the map goes idle. */
    silentLoad: (src: string, x: number) => { inst(src, x).state = 'loaded'; fire('idle', {}); },
    abort: (src: string, x: number) => fire('sourcedataabort', { sourceId: src, tile: inst(src, x) }),
    /** Evicted from the out-of-view cache: 'unloaded', no event. */
    evict: (src: string, x: number) => { inst(src, x).state = 'unloaded'; },
    /** MapLibre creates a FRESH instance and starts loading it (fires 'sourcedataloading'). */
    nativeLoad: (src: string, x: number, y = 195) => {
      const it: Inst = { tileID: { canonical: { z: 9, x, y } }, state: 'loading' };
      instances.set(key(src, x, y), it);
      fire('sourcedataloading', { sourceId: src, tile: it });
      return it;
    },
    moveend: () => fire('moveend', {}),
    idle: () => fire('idle', {}),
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
const HOME = [{ z: 9, x: 85, y: 195 }];
const AWAY = [{ z: 9, x: 300, y: 300 }];

describe('classify', () => {
  it('sorts HTTP outcomes', () => {
    expect([500, 502, 503, 504, 408, 520, 524].map(classify)).toEqual(Array(7).fill('transient'));
    expect(classify(429)).toBe('rate-limited');
    expect([400, 403, 410].map(classify)).toEqual(['permanent', 'permanent', 'permanent']);
    expect([undefined, 0].map(classify)).toEqual(['unknown', 'unknown']);
  });
});

describe('tile recovery: basics', () => {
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
    s.fail('legality', 85, 503);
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

  it('a failure whose tile leaves the view is hidden and its queued retry cancelled', () => {
    const s = setup();
    s.fail('legality', 85, 500);
    s.setView(AWAY); s.moveend();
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
    s.fail('legality', 85, 403);
    s.fail('mrds', 86, 403);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.retryFailed()).toBe(true);
    expect(s.rec.retryFailed()).toBe(false);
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

  it('off-screen failure records expire after 30 minutes', () => {
    const s = setup();
    s.setView(HOME);
    s.fail('legality', 85, 500);
    s.advance(2000); s.fail('legality', 85, 500);        // retry spent
    s.setView(AWAY); s.moveend();
    s.advance(31 * 60_000); s.moveend();
    s.setView(HOME); s.moveend();
    s.advance(1000);
    expect(s.refreshed).toEqual(['legality/9/85/195']);   // forgotten: nothing more from the controller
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

describe('tile recovery: re-entry (review of PR #14)', () => {
  it('preserved: a retry that failed off-screen is re-requested once back in view (cached errored instance)', () => {
    const s = setup();
    s.setView(HOME);
    s.fail('legality', 85, 500);
    s.advance(2000);
    expect(s.refreshed).toEqual(['legality/9/85/195']);
    s.setView(AWAY); s.moveend();
    s.fail('legality', 85, 500);                        // the retry fails off-screen (same instance)
    expect(s.rec.summary().legalityFailed).toBe(0);
    s.advance(5000);
    expect(s.refreshed.length).toBe(1);
    s.setView(HOME); s.moveend();                       // revived from cache: no request, no event
    s.advance(1000);
    expect(s.refreshed).toEqual(['legality/9/85/195', 'legality/9/85/195']);
    s.load('legality', 85);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 0, legalityRetrying: 0 });
  });

  it('a transient failure re-requested on return, when its layer is switched back on', () => {
    let on = true;
    const s = setup({ enabled: (src) => src !== 'claims' || on });
    s.fail('claims', 85, 500);
    on = false; s.rec.prune();
    on = true; s.rec.prune();
    s.advance(1000);
    expect(s.refreshed).toEqual(['claims/9/85/195']);
  });

  it('a permanent error (403) is never re-requested automatically on return, and stays visible', () => {
    const s = setup();
    s.setView(HOME);
    s.fail('legality', 85, 403);
    s.setView(AWAY); s.moveend();
    s.setView(HOME); s.moveend();
    s.advance(5000);
    expect(s.refreshed).toEqual([]);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 1, canRetry: true });
  });

  it('a 429 received off-screen: no request on return during the 10 s cooldown', () => {
    const s = setup();
    s.setView(HOME);
    s.fail('legality', 85, 500);
    s.advance(2000);                                    // retry in flight
    s.setView(AWAY); s.moveend();
    s.fail('legality', 85, 429);                        // the retry is rate-limited off-screen
    s.advance(1000);
    s.setView(HOME); s.moveend();                       // back ~1 s later
    s.advance(RATE_LIMIT_COOLDOWN_MS);
    expect(s.refreshed).toEqual(['legality/9/85/195']);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 1, canRetry: true });
  });

  it('native loading that starts BEFORE moveend is not duplicated by the re-entry check', () => {
    const s = setup();
    s.setView(HOME);
    s.fail('legality', 85, 500);
    s.advance(2000); s.fail('legality', 85, 500);       // retry spent
    s.setView(AWAY); s.moveend();
    s.evict('legality', 85);                            // dropped from the out-of-view cache
    s.setView(HOME);
    s.nativeLoad('legality', 85);                       // MapLibre adds a fresh tile during 'move'
    s.moveend();
    s.advance(1000);
    expect(s.refreshed).toEqual(['legality/9/85/195']); // only the original retry
  });

  it('a late answer from an obsolete instance cannot clear, fail or occupy anything', () => {
    const s = setup();
    s.setView(HOME);
    const old = s.inst('legality', 85);
    s.fail('legality', 85, 500);
    s.advance(2000);                                    // retry on the OLD instance
    s.setView(AWAY); s.moveend();
    s.evict('legality', 85);
    s.setView(HOME);
    const fresh = s.nativeLoad('legality', 85);         // MapLibre's new instance
    s.moveend();
    s.load('legality', 85, 195, fresh);                 // the new instance loads: recovered
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 0, legalityRetrying: 0 });
    s.fail('legality', 85, 500, 195, old);              // late error for the evicted instance
    s.advance(5000);
    expect(s.rec.summary()).toMatchObject({ legalityFailed: 0, legalityRetrying: 0 });
    expect(s.refreshed).toEqual(['legality/9/85/195']);
    s.setView([{ z: 9, x: 86, y: 195 }, { z: 9, x: 87, y: 195 }]); s.moveend();
    s.fail('legality', 86, 500); s.fail('legality', 87, 500);   // both slots still available
    s.advance(2000);
    expect(s.refreshed.length).toBe(3);
  });
});

describe('tile recovery: request lifecycle (review of PR #14)', () => {
  it('visible retries keep their slots past 130 s: never more than 2 unresolved', () => {
    const s = setup();
    s.fail('legality', 85, 500); s.fail('legality', 86, 500); s.fail('legality', 87, 500);
    s.advance(2000);
    expect(s.refreshed.length).toBe(2);
    s.advance(140_000);                                 // slow, still loading, still in view
    expect(s.refreshed.length).toBe(2);
    expect(s.rec.retryFailed()).toBe(false);
    s.fail('legality', 85, 500);                        // late answer for the first retry
    expect(s.refreshed).toEqual(['legality/9/85/195', 'legality/9/86/195', 'legality/9/87/195']);
  });

  it('a retry that completes WITHOUT an event (unmodified / silent) is reconciled from the tile state', () => {
    const s = setup();
    s.fail('legality', 85, 500); s.fail('legality', 86, 500); s.fail('legality', 87, 500);
    s.advance(2000);
    expect(s.refreshed.length).toBe(2);
    s.silentLoad('legality', 85);                       // loaded, no 'sourcedata' event, then idle
    expect(s.rec.summary().legalityFailed + s.rec.summary().legalityRetrying).toBe(2);
    expect(s.refreshed).toEqual(['legality/9/85/195', 'legality/9/86/195', 'legality/9/87/195']);
  });

  it('a cooldown that begins while a retry is queued stops that retry from being sent', () => {
    const s = setup();
    s.fail('legality', 85, 500); s.fail('legality', 86, 500); s.fail('legality', 87, 500);
    s.advance(2000);                                    // 85, 86 in flight; 87 queued
    s.fail('legality', 85, 429);                        // cooldown starts
    s.advance(500);
    expect(s.refreshed).toEqual(['legality/9/85/195', 'legality/9/86/195']);
  });

  it('off-screen watchdog expiry, then re-entry while the old request is unresolved: no duplicate', () => {
    const s = setup();
    s.setView(HOME);
    s.fail('legality', 85, 500);
    s.advance(2000);                                    // retry in flight (instance state 'expired')
    s.setView(AWAY); s.moveend();
    s.advance(131_000);                                 // last-resort release of the slot
    s.setView(HOME); s.moveend();                       // the same instance is still loading
    s.advance(5000);
    expect(s.refreshed).toEqual(['legality/9/85/195']);
    expect(s.rec.retryFailed()).toBe(false);
    expect(s.refreshed).toEqual(['legality/9/85/195']);
  });

  it('an evicted in-flight retry frees its slot (instance unloaded, no event)', () => {
    const s = setup();
    for (const x of [85, 86, 87]) s.fail('legality', x, 500);
    s.advance(2000);                                    // 85, 86 in flight
    s.setView([{ z: 9, x: 87, y: 195 }]); s.moveend();  // 85 and 86 leave the view
    s.evict('legality', 85); s.idle();
    s.setView([{ z: 9, x: 87, y: 195 }]);
    expect(s.refreshed).toContain('legality/9/87/195');
  });
});
