// Tile recovery and coverage-status regression test (TILE_CACHING_FIX_SPEC §6.2). Runs in CI.
//
// Drives the REAL app (a production build made with VITE_E2E=true, served by `vite preview`) in
// Chromium. Tile and API requests go to unroutable hosts that Playwright intercepts, so each scenario
// decides exactly what every tile returns. Nothing reaches the network.
//
//   npm run build:e2e && node scripts/diag/diag_tile_recovery.mjs     (from web/)
//
// Env: E2E_URL (default http://127.0.0.1:4319, the build:e2e preview), E2E_ONLY=3,5 (run some).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(join(HERE, 'fixtures/legality_display_9_86_195.pbf'));
const TILE_HOST = 'https://tiles.e2e.invalid/tiles/re2e/';
const API_HOST = 'https://api.e2e.invalid/api/v1/';
const URL = process.env.E2E_URL || 'http://127.0.0.1:4319';
const ONLY = (process.env.E2E_ONLY || '').split(',').filter(Boolean).map(Number);
// Centre of tile 9/86/195 (the fixture: real legality_display polygons near Lake Tahoe).
const T = { z: 9, x: 86, y: 195 };
const lon = (x, z) => (x / 2 ** z) * 360 - 180;
const lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
const CENTRE = [lon(T.x + 0.5, T.z), lat(T.y + 0.5, T.z)];
const FAR = [lon(T.x + 40.5, T.z), lat(T.y + 20.5, T.z)];
// Just out of view (a 1400-px viewport spans ~2.7 z9 tiles): the tile stays in MapLibre's out-of-view cache.
const NEAR = [lon(T.x + 4.5, T.z), lat(T.y + 0.5, T.z)];
const KEY = (layer, z, x, y) => `${layer}/${z}/${x}/${y}`;
const TARGET = KEY('legality_display', T.z, T.x, T.y);

const META = { padUsVersion: 'e2e', padUsDate: null, smaDate: null, claimsAsOf: '2026-12-31 21:07:20+00',
  supportedStates: ['CA', 'NV'], dataSources: [], releaseId: 're2e' };

const failures = [];
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` :: ${detail}` : ''}`);
  if (!cond) failures.push(name);
};

// ---- preview server (unless E2E_URL points at one) -------------------------------------------------
let server;
async function startServer() {
  if (process.env.E2E_URL) return;
  server = spawn('npx', ['vite', 'preview', '--outDir', 'dist-e2e', '--port', '4319', '--strictPort', '--host', '127.0.0.1'],
    { cwd: join(HERE, '../..'), stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(URL)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('vite preview did not start (did you run npm run build:e2e?)');
}

// ---- one scenario = one fresh page with its own tile behaviour --------------------------------------
// behave(key, n) -> { status, body?, delayMs? } for the n-th (1-based) request of that tile, or null
// for the default (HTTP 200, empty tile: a valid tile with no features).
async function openScenario(browser, behave) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const requests = [];
  const counts = new Map();
  page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith(TILE_HOST)) {
      const m = url.slice(TILE_HOST.length).match(/^tiles\.(\w+)\/(\d+)\/(\d+)\/(\d+)\.pbf$/);
      if (!m) return route.fulfill({ status: 404, body: '' });
      const key = KEY(m[1], +m[2], +m[3], +m[4]);
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      requests.push({ key, layer: m[1], z: +m[2], t: Date.now() });
      const b = behave(key, n) || { status: 200 };
      if (b.delayMs) await new Promise((r) => setTimeout(r, b.delayMs));
      b.done?.();
      if (b.status !== 200) return route.fulfill({ status: b.status, body: 'e2e', headers: { 'Cache-Control': 'no-store' } }).catch(() => {});
      return route.fulfill({ status: 200, body: b.body || Buffer.alloc(0),
        headers: { 'Content-Type': 'application/vnd.mapbox-vector-tile', 'Cache-Control': 'no-store' } });
    }
    if (url.startsWith(API_HOST)) {
      const path = url.slice(API_HOST.length).split('?')[0];
      if (path === 'meta') return route.fulfill({ json: META });
      if (path === 'entitlements') return route.fulfill({ json: { features: [] } });
      return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'e2e' } } });
    }
    if (url.startsWith(URL)) return route.continue();
    return route.abort();          // basemap, glyphs: third party, not under test
  });
  await page.addInitScript(() => {
    localStorage.setItem('orescout_ack_accepted', 'true');
    localStorage.setItem('orescout_ack_version', '1.0');
  });
  await page.goto(URL);
  await page.waitForFunction(() => window.__map && window.__map.loaded() && window.__tileStatus, null, { timeout: 30000 });
  const count = (key) => counts.get(key) || 0;
  const state = () => page.evaluate(() => window.__tileStatus.state.kind);
  const waitState = (kind, timeout = 15000) =>
    page.waitForFunction((k) => window.__tileStatus?.state.kind === k, kind, { timeout }).then(() => true, () => false);
  const waitFor = async (fn, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await fn()) return true; await page.waitForTimeout(100); }
    return false;
  };
  const jump = (center, zoom = 9.5) => page.evaluate(([c, z]) => window.__map.jumpTo({ center: c, zoom: z }), [center, zoom]);
  const shaded = () => page.evaluate(() => {
    const m = window.__map;
    const ids = ['legality-prohibited', 'legality-ambiguous-base'].filter((id) => m.getLayer(id));
    return m.queryRenderedFeatures({ layers: ids }).length;
  });
  const show = (layerId) => page.evaluate((id) => window.__map.setLayoutProperty(id, 'visibility', 'visible'), layerId);
  const hide = (layerId) => page.evaluate((id) => window.__map.setLayoutProperty(id, 'visibility', 'none'), layerId);
  return { page, requests, count, state, waitState, waitFor, jump, shaded, show, hide };
}

const scenarios = {
  // 1. One transient failure: restored without any camera change, exactly 2 GETs, status clears.
  async 1(b) {
    const s = await openScenario(b, (k, n) => (k === TARGET ? (n === 1 ? { status: 500 } : { status: 200, body: FIXTURE }) : null));
    await s.jump(CENTRE);
    const restored = await s.waitFor(async () => (await s.shaded()) > 0 && (await s.state()) === 'hidden');
    check('1 transient 500 → restored without movement', restored, `state=${await s.state()}`);
    check('1 exactly 2 GETs for the failed tile', s.count(TARGET) === 2, `got ${s.count(TARGET)}`);
    await s.page.close();
  },
  // 2. Persistent failure: 2 GETs then incomplete + Retry; Retry restores with exactly 1 more GET.
  async 2(b) {
    let healthy = false;
    const s = await openScenario(b, (k) => (k === TARGET ? (healthy ? { status: 200, body: FIXTURE } : { status: 503 }) : null));
    await s.jump(CENTRE);
    check('2 persistent 503 → "incomplete"', await s.waitState('incomplete'));
    await s.page.waitForTimeout(3000);
    check('2 only one automatic retry (2 GETs)', s.count(TARGET) === 2, `got ${s.count(TARGET)}`);
    check('2 incomplete message names missing restrictions',
      (await s.page.locator('.tile-status').innerText()).includes('Unshaded areas may be missing restrictions'));
    healthy = true;
    await s.page.locator('.tile-status button').click();
    const restored = await s.waitFor(async () => (await s.shaded()) > 0 && (await s.state()) === 'hidden');
    check('2 Retry restores the tile', restored, `state=${await s.state()}`);
    check('2 Retry sent exactly 1 more GET', s.count(TARGET) === 3, `got ${s.count(TARGET)}`);
    await s.page.close();
  },
  // 3. A slow tile: "Loading land status…" is visible, no retry, clears on arrival.
  async 3(b) {
    const s = await openScenario(b, (k) => (k === TARGET ? { status: 200, body: FIXTURE, delayMs: 3000 } : null));
    await s.jump(CENTRE);
    check('3 slow tile → "Loading land status…"', await s.waitState('loading', 2500));
    check('3 loading text', (await s.page.locator('.tile-status').innerText()).includes('Loading land status'));
    check('3 clears when the tile arrives', await s.waitState('hidden', 8000));
    check('3 a slow tile is never retried (1 GET)', s.count(TARGET) === 1, `got ${s.count(TARGET)}`);
    await s.page.close();
  },
  // 4. 429: no automatic retry; Retry disabled during the 10 s cooldown, then enabled.
  async 4(b) {
    const s = await openScenario(b, (k, n) => (k === TARGET ? (n === 1 ? { status: 429 } : { status: 200, body: FIXTURE }) : null));
    await s.jump(CENTRE);
    check('4 429 → "incomplete"', await s.waitState('incomplete'));
    check('4 Retry disabled during cooldown', await s.page.locator('.tile-status button').isDisabled());
    await s.page.waitForTimeout(4000);
    check('4 no automatic retry after 429', s.count(TARGET) === 1, `got ${s.count(TARGET)}`);
    const enabled = await s.waitFor(async () => !(await s.page.locator('.tile-status button').isDisabled()), 9000);
    check('4 Retry enabled after the cooldown', enabled);
    await s.page.close();
  },
  // 5. Claims on at z9 with a failing claims tile: no requests below z9 for claims (none below z10
  //    for waterways, z8 for MRDS): no expensive hidden parent fetches.
  async 5(b) {
    const claims = KEY('claims_polygons', T.z, T.x, T.y);
    const s = await openScenario(b, (k) => (k === claims ? { status: 500 } : null));
    await s.show('mining-claims'); await s.show('mrds'); await s.show('waterways-perennial');
    await s.jump(CENTRE, 9.5);
    await s.waitFor(async () => s.count(claims) >= 2, 10000);
    await s.page.waitForTimeout(2500);
    const low = s.requests.filter((r) => (r.layer === 'claims_polygons' && r.z < 9) || (r.layer === 'waterways' && r.z < 10) || (r.layer === 'mrds' && r.z < 8));
    check('5 no parent requests below the layer zoom', low.length === 0, low.map((r) => r.key).slice(0, 5).join(' '));
    check('5 failed claims tile retried once', s.count(claims) === 2, `got ${s.count(claims)}`);
    await s.page.close();
  },
  // 6. Pan away while a retry is queued: no retry is sent, no stale message.
  async 6(b) {
    const s = await openScenario(b, (k, n) => (k === TARGET ? (n === 1 ? { status: 500 } : { status: 200, body: FIXTURE }) : null));
    await s.jump(CENTRE);
    await s.waitState('retrying', 5000);
    await s.jump(FAR);
    await s.page.waitForTimeout(3500);
    check('6 no retry after the tile left the view', s.count(TARGET) === 1, `got ${s.count(TARGET)}`);
    const st = await s.state();
    check('6 no stale failure message', st === 'hidden' || st === 'loading', `state=${st}`);
    await s.page.close();
  },
  // 10. Codex review of PR #14, finding 1: the automatic retry is in flight when the user pans away,
  //     fails off-screen, the server recovers, the user pans back. The tile must come back (MapLibre
  //     revives the errored tile from its cache without a request, so the app must re-request it),
  //     never a silent blank with every tile reported loaded.
  async 10(b) {
    let healthy = false;
    const s = await openScenario(b, (k, n) => {
      if (k !== TARGET) return null;
      if (n === 1) return { status: 500 };
      if (n === 2) return { status: 500, delayMs: 2500 };   // the retry: slow, then fails off-screen
      return healthy ? { status: 200, body: FIXTURE } : { status: 500 };
    });
    await s.jump(CENTRE);
    const dispatched = await s.waitFor(async () => s.count(TARGET) >= 2, 6000);
    check('10 automatic retry dispatched', dispatched, `GETs=${s.count(TARGET)}`);
    await s.jump(NEAR);
    await s.page.waitForTimeout(7000);                        // the retry fails while off-screen (and any
                                                              // retry scheduled off-screen comes due)
    check('10 no warning for an off-screen tile', ['hidden', 'loading'].includes(await s.state()), await s.state());
    healthy = true;
    await s.jump(CENTRE);
    const restored = await s.waitFor(async () => (await s.shaded()) > 0 && (await s.state()) === 'hidden', 10000);
    check('10 tile restored after returning (no silent gap)', restored, `state=${await s.state()} shaded=${await s.shaded()}`);
    check('10 exactly one re-request on return', s.count(TARGET) === 3, `GETs=${s.count(TARGET)}`);
    await s.page.close();
  },
  // 11. Codex review of PR #14, finding 2: retries slower than the old 35 s watchdog must never exceed
  //     2 unresolved requests, and Retry must not duplicate a request that has not ended.
  async 11(b) {
    const three = [T.x, T.x + 1, T.x - 1].map((x) => KEY('legality_display', T.z, x, T.y));
    let outstanding = 0, maxOutstanding = 0;
    const s = await openScenario(b, (k, n) => {
      if (!three.includes(k)) return null;
      if (n === 1) return { status: 500 };
      outstanding++; maxOutstanding = Math.max(maxOutstanding, outstanding);
      return { status: 500, delayMs: 38000, done: () => { outstanding--; } };
    });
    await s.jump(CENTRE);
    await s.waitFor(async () => three.filter((k) => s.count(k) >= 2).length >= 2, 8000);
    await s.page.waitForTimeout(36000);                      // past the old 35 s watchdog
    const retried = three.filter((k) => s.count(k) >= 2).length;
    check('11 at most 2 unresolved retries after 35 s', maxOutstanding <= 2 && retried === 2, `max outstanding=${maxOutstanding}, retried=${retried}`);
    const btn = s.page.locator('.tile-status button');
    if (await btn.count() && await btn.isEnabled()) await btn.click();
    await s.page.waitForTimeout(500);
    check('11 Retry never duplicates an unresolved request', maxOutstanding <= 2, `max outstanding=${maxOutstanding}`);
    await s.page.close();
  },
  // 12. Second review of PR #14: returning to a tile must respect the retry rules. 500, the automatic
  //     retry is in flight, the user pans away, the retry gets 429 off-screen, the user returns ~1 s
  //     later: no request during the 10 s cooldown; the tile shows as incomplete, Retry after it.
  async 12(b) {
    const s = await openScenario(b, (k, n) => {
      if (k !== TARGET) return null;
      if (n === 1) return { status: 500 };
      if (n === 2) return { status: 429, delayMs: 1500 };
      return { status: 200, body: FIXTURE };
    });
    await s.jump(CENTRE);
    await s.waitFor(async () => s.count(TARGET) >= 2, 6000);
    await s.jump(NEAR);
    await s.page.waitForTimeout(2000);                        // the retry answers 429 off-screen
    await s.jump(CENTRE);
    await s.page.waitForTimeout(4000);                        // well inside the 10 s cooldown
    check('12 no request on return during the 429 cooldown', s.count(TARGET) === 2, `GETs=${s.count(TARGET)}`);
    check('12 the tile shows as incomplete', await s.waitState('incomplete', 3000), await s.state());
    const enabled = await s.waitFor(async () => !(await s.page.locator('.tile-status button').isDisabled()), 9000);
    check('12 Retry enabled after the cooldown', enabled);
    await s.page.locator('.tile-status button').click();
    const restored = await s.waitFor(async () => (await s.shaded()) > 0 && (await s.state()) === 'hidden', 8000);
    check('12 Retry restores the tile', restored && s.count(TARGET) === 3, `GETs=${s.count(TARGET)}`);
    await s.page.close();
  },
  // 7. Only an optional layer fails: named optional message, never the land-status warning.
  async 7(b) {
    const mrds = KEY('mrds', T.z, T.x, T.y);
    const s = await openScenario(b, (k) => (k === mrds ? { status: 403 } : k === TARGET ? { status: 200, body: FIXTURE } : null));
    await s.show('mrds');
    await s.jump(CENTRE);
    check('7 optional failure → optional message', await s.waitState('optional'));
    const text = await s.page.locator('.tile-status').innerText();
    check('7 names gold sites, not land status', text.includes('gold sites') && !text.includes('Land status'), text);
    await s.page.close();
  },
  // 8. Many tiles fail together: burst breaker, no automatic retries for 15 s, Retry offered.
  async 8(b) {
    const s = await openScenario(b, (k, n) => (k.startsWith('legality_display/9/') && n === 1 ? { status: 500 } : null));
    await s.jump(CENTRE);
    check('8 burst of failures → "incomplete"', await s.waitState('incomplete'));
    const failed = await s.page.evaluate(() => window.__tileStatus.summary);
    check('8 burst breaker engaged', failed.paused === true && failed.legalityFailed >= 5, JSON.stringify(failed));
    const before = s.requests.filter((r) => r.key.startsWith('legality_display/9/')).length;
    await s.page.waitForTimeout(16000);
    const after = s.requests.filter((r) => r.key.startsWith('legality_display/9/')).length;
    check('8 no automatic retries during the pause', after === before, `${before} → ${after}`);
    check('8 Retry offered', await s.page.locator('.tile-status button').isEnabled());
    await s.page.close();
  },
  // 9. Switching a layer off cancels its queued retry; a Retry double-click sends one request per
  //    failed tile and none for healthy tiles.
  async 9(b) {
    const claims = KEY('claims_polygons', T.z, T.x, T.y);
    let healthy = false;
    const s = await openScenario(b, (k, n) => {
      if (k === claims && n === 1) return { status: 500 };
      if (k === TARGET) return healthy ? { status: 200, body: FIXTURE } : { status: 403 };
      return null;
    });
    await s.show('mining-claims');
    await s.jump(CENTRE);
    await s.waitFor(async () => s.count(claims) >= 1, 8000);
    await s.hide('mining-claims');
    await s.page.waitForTimeout(3500);
    check('9 switched-off layer: queued retry dropped', s.count(claims) === 1, `got ${s.count(claims)}`);
    check('9 403 → "incomplete"', await s.waitState('incomplete'));
    healthy = true;
    const others = s.requests.filter((r) => r.key !== TARGET).length;
    await s.page.locator('.tile-status button').dblclick();
    await s.waitState('hidden', 8000);
    await s.page.waitForTimeout(800);
    check('9 double-click Retry sent exactly one request', s.count(TARGET) === 2, `got ${s.count(TARGET)}`);
    const othersAfter = s.requests.filter((r) => r.key !== TARGET).length;
    check('9 no requests for healthy tiles during Retry', othersAfter === others, `${others} → ${othersAfter}`);
    await s.page.close();
  },
};

await startServer();
const browser = await chromium.launch({
  args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'],
});
try {
  for (const [n, run] of Object.entries(scenarios)) {
    if (ONLY.length && !ONLY.includes(+n)) continue;
    console.log(`-- scenario ${n}`);
    try { await run(browser); } catch (e) { check(`${n} ran without error`, false, e.message.split('\n')[0]); }
  }
} finally {
  await browser.close();
  server?.kill();
}
console.log(failures.length ? `\n${failures.length} FAILED: ${failures.join('; ')}` : '\nALL PASS');
process.exit(failures.length ? 1 : 0);
