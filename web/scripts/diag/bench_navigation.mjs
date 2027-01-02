// Two-browser navigation benchmark (TILE_CACHING_FIX_SPEC §4 commit 6, targets T4, T5, T7).
// Deploy-time, NOT CI: real browsers, no request interception, against the live site.
//
//   node scripts/diag/bench_navigation.mjs --url https://orescout.dev --warm-verified [--visitors 2] [--runs 2]
//
// LOAD WARNING: only after warm.sh has passed (hence --warm-verified); never against a cold public
// cache. Capacity tests on production need the owner's explicit OK.
//
// Each visitor (an independent browser context) opens the site, turns on satellite, confirmed-open,
// gold, waterways and access, then drives the map with the KEYBOARD (exact, repeatable cameras):
//   zoom 6 → 8, snapshot A · → 9 (the legality handover) · → 10 · → 11 · pan right 3 screens ·
//   reverse before it settles · pan back to the start · zoom 11 → 8 · snapshot B (same camera as A)
// At each settle point it records: time from the last key (navigation start, for the opening) to coverage drawn (no tile request in
// flight for 700 ms AND no coverage indicator), tile failures and recoveries, bytes, and how many
// tile responses came from the browser cache. "Unexplained gaps": snapshots A and B are the same
// camera; after settling they must match (pixel difference), and no failure may remain.
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const URL = (arg('--url', '') || '').replace(/\/$/, '');
const VISITORS = +arg('--visitors', '2');
const RUNS = +arg('--runs', '2');
const OUT = arg('--out', `bench-navigation-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
if (!URL) { console.error('usage: bench_navigation.mjs --url <site> --warm-verified [--visitors 2] [--runs 2]'); process.exit(2); }
const local = /^http:\/\/(127\.0\.0\.1|localhost)/.test(URL);
if (!local && !process.argv.includes('--warm-verified')) {
  console.error(`✗ ${URL} is public: run warm.sh first, then pass --warm-verified (see LOAD WARNING)`); process.exit(2);
}

const PAN_PRESSES = 14;        // MapLibre's keyboard pan step is 100 px: 14 presses ≈ one 1366-px screen
const isTile = (u) => u.includes('/tiles/') && u.endsWith('.pbf');
const isLegality = (u) => /tiles\.legality_/.test(u);

async function visitor(browser, id) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  await ctx.addInitScript(() => {
    localStorage.setItem('orescout_ack_accepted', 'true');
    localStorage.setItem('orescout_ack_version', '1.0');
  });
  const page = await ctx.newPage();
  // Playwright reports MapLibre's worker tile requests on the page (CDP on the page target does not).
  const inflight = new Set();
  const anyInflight = new Set();          // every request (basemap, glyphs too): "settled" waits for all
  let lastActivity = Date.now();
  const log = [];                         // every finished tile request
  page.on('request', (r) => { anyInflight.add(r); lastActivity = Date.now(); if (isTile(r.url())) inflight.add(r); });
  for (const ev of ['requestfinished', 'requestfailed']) page.on(ev, (r) => { if (anyInflight.delete(r)) lastActivity = Date.now(); });
  page.on('requestfinished', async (r) => {
    if (!inflight.delete(r)) return;
    lastActivity = Date.now();
    const res = await r.response().catch(() => null);
    const sizes = await r.sizes().catch(() => ({ responseBodySize: 0 }));
    // Empirically (Chromium, Playwright 1.61): a response served from the browser HTTP cache reports a
    // NEGATIVE body size (no bytes crossed the network); a network response reports >= 0.
    log.push({ t: Date.now(), url: r.url(), status: res ? res.status() : 'failed',
      cache: sizes.responseBodySize < 0 ? 'browser' : 'network',
      edge: res ? (res.headers()['cf-cache-status'] || '-') : '-', bytes: Math.max(0, sizes.responseBodySize) });
  });
  page.on('requestfailed', (r) => {
    if (!inflight.delete(r)) return;
    lastActivity = Date.now();
    const cancelled = /ERR_ABORTED|cancel/i.test(r.failure()?.errorText || '');
    log.push({ t: Date.now(), url: r.url(), status: cancelled ? 'cancelled' : 'failed', cache: '-', edge: '-', bytes: 0 });
  });

  const settle = async (label, t0, from) => {
    const deadline = Date.now() + 60000;
    for (;;) {
      const quiet = anyInflight.size === 0 && Date.now() - lastActivity > 700;
      const indicator = await page.locator('.tile-status').count();
      if (quiet && indicator === 0) break;
      if (Date.now() > deadline) break;
      await page.waitForTimeout(100);
    }
    const drawnMs = Date.now() - t0 - 700;        // minus the quiet window
    const rows = log.slice(from);
    const indicator = await page.locator('.tile-status').getAttribute('data-state').catch(() => null);
    return { step: label, visitor: id, drawnMs: Math.max(0, drawnMs), timedOut: Date.now() > deadline,
      requests: rows.length, failures: rows.filter((r) => r.status !== 200 && r.status !== 'cancelled').length,
      cancelled: rows.filter((r) => r.status === 'cancelled').length,
      fromBrowserCache: rows.filter((r) => r.cache === 'browser').length,
      legalityNetwork: rows.filter((r) => isLegality(r.url) && r.cache === 'network').length,
      edgeHits: rows.filter((r) => /HIT/i.test(r.edge)).length,
      bytes: rows.reduce((a, r) => a + r.bytes, 0), indicatorLeft: indicator };
  };
  const keys = async (key, n = 1, gap = 380) => { for (let i = 0; i < n; i++) { await page.keyboard.press(key); await page.waitForTimeout(gap); } };
  const snap = () => page.locator('.maplibregl-canvas').screenshot();

  const steps = [];
  // step(): count every tile request from the first key press, then wait for coverage to be drawn.
  // drawnMs is measured from the END of the movement (last key), except for 'open', measured from
  // navigation start.
  const step = async (label, drive, fromStart = false) => {
    const from = log.length, t0 = Date.now();
    await drive();
    steps.push(await settle(label, fromStart ? t0 : Date.now(), from));
  };
  await step('open (z6)', async () => {
    await page.goto(URL);
    await page.waitForSelector('.maplibregl-canvas', { timeout: 30000 });
  }, true);
  for (const label of ['Satellite', 'Confirmed open (green)', 'Gold occurrences (MRDS)', 'Waterways', 'Access & trails']) {
    const el = page.getByLabel(label, { exact: false }).first();
    if (await el.count() && !(await el.isChecked()) && await el.isEnabled()) await el.check();
  }
  await page.focus('.maplibregl-canvas');
  await step('zoom 6→8', () => keys('Equal', 2));
  const a = await snap();
  await step('zoom 8→9 (handover)', () => keys('Equal'));
  await step('zoom 9→10', () => keys('Equal'));
  await step('zoom 10→11', () => keys('Equal'));
  await step('pan 3 screens, reverse mid-load', async () => { await keys('ArrowRight', PAN_PRESSES * 3); await keys('ArrowLeft', 7); });
  await step('pan back to start (revisit z11)', () => keys('ArrowLeft', PAN_PRESSES * 3 - 7));
  await step('zoom 11→8 (revisit)', () => keys('Minus', 3));
  const b = await snap();
  if (process.env.BENCH_SNAP_DIR) { writeFileSync(`${process.env.BENCH_SNAP_DIR}/${id}-A.png`, a); writeFileSync(`${process.env.BENCH_SNAP_DIR}/${id}-B.png`, b); }
  const diff = await page.evaluate(async ([pa, pb]) => {
    const load = (s) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = `data:image/png;base64,${s}`; });
    const [ia, ib] = await Promise.all([load(pa), load(pb)]);
    const c = document.createElement('canvas'); c.width = ia.width; c.height = ia.height;
    const g = c.getContext('2d'); g.drawImage(ia, 0, 0); const da = g.getImageData(0, 0, c.width, c.height).data;
    g.clearRect(0, 0, c.width, c.height); g.drawImage(ib, 0, 0); const db = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 0; i < da.length; i += 4) if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 60) n++;
    return n / (da.length / 4);
  }, [a.toString('base64'), b.toString('base64')]);
  const failedUrls = new Set(log.filter((r) => r.status !== 200 && r.status !== 'cancelled').map((r) => r.url));
  const recovered = [...failedUrls].filter((u) => log.some((r) => r.url === u && r.status === 200)).length;
  await ctx.close();
  return { visitor: id, steps, sameCameraPixelDiff: diff, failedTiles: failedUrls.size, recoveredTiles: recovered };
}

const browser = await chromium.launch({ args: ['--ignore-gpu-blocklist', '--use-gl=angle'] });
const results = [];
try {
  for (let run = 1; run <= RUNS; run++) {
    console.log(`-- run ${run}/${RUNS}: ${VISITORS} visitors at once`);
    results.push(...(await Promise.all(Array.from({ length: VISITORS }, (_, i) => visitor(browser, `r${run}v${i + 1}`)))));
  }
} finally { await browser.close(); }

const all = results.flatMap((r) => r.steps);
const p90 = (xs) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[Math.max(0, Math.ceil(0.9 * s.length) - 1)] : NaN; };
console.log('\nstep                              visitor  drawn(ms)  req  fail  cancel  browser-cache  legality-net  edge-HIT  KB  indicator');
for (const s of all) {
  console.log(`${s.step.padEnd(34)}${s.visitor.padEnd(9)}${String(s.drawnMs).padStart(9)}  ${String(s.requests).padStart(4)}  ${String(s.failures).padStart(4)}  ${String(s.cancelled).padStart(6)}  ${String(s.fromBrowserCache).padStart(13)}  ${String(s.legalityNetwork).padStart(12)}  ${String(s.edgeHits).padStart(8)}  ${String(Math.round(s.bytes / 1024)).padStart(4)}  ${s.indicatorLeft ?? '-'}${s.timedOut ? '  TIMEOUT' : ''}`);
}
const handover = all.filter((s) => s.step.startsWith('zoom 8→9')).map((s) => s.drawnMs);
const opening = all.filter((s) => s.step.startsWith('open')).map((s) => s.drawnMs);
const revisit = all.filter((s) => s.step.includes('revisit')).reduce((a, s) => a + s.legalityNetwork, 0);
const gaps = results.filter((r) => r.sameCameraPixelDiff > 0.01 || r.steps.some((s) => s.indicatorLeft)).length;
const unrecovered = results.reduce((a, r) => a + (r.failedTiles - r.recoveredTiles), 0);
const summary = {
  url: URL, visitors: VISITORS, runs: RUNS,
  openingMedianMs: opening.sort((x, y) => x - y)[Math.floor(opening.length / 2)],
  handoverP90Ms: p90(handover), handoverTargetMs: 1500,
  unexplainedGaps: gaps, unrecoveredFailedTiles: unrecovered,
  revisitLegalityNetworkFetches: revisit,
  sameCameraPixelDiff: results.map((r) => +r.sameCameraPixelDiff.toFixed(4)),
};
console.log('\nsummary', JSON.stringify(summary, null, 2));
writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2));
console.log(`report: ${OUT}`);
