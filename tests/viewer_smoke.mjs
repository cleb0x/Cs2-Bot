// Playwright smoke test for the web viewer.
//   NODE_PATH=/opt/node22/lib/node_modules node tests/viewer_smoke.mjs [--synth] [--shots docs/img]
// Serves web/ on a free port, loads every tab, plays a replay, toggles sight lines and the heatmap.
// Exits non-zero on console errors, page errors, a blank replay canvas, or a stuck timeline.
//   --synth  temporarily writes a synthetic web/data/stats/heatmaps.json (removed afterwards)
//   --shots  also write the three final screenshots (deviceScaleFactor 2) into the given directory
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const synth = args.includes('--synth');
const shotsDir = args.includes('--shots') ? resolve(args[args.indexOf('--shots') + 1]) : null;
const heatPath = resolve(root, 'web/data/stats/heatmaps.json');
const failures = [];
const fail = (m) => { failures.push(m); console.error('FAIL:', m); };
const ok = (m) => console.log('ok  ', m);

const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

function writeSynth() {
  const nx = 64, ny = 64, values = [];
  const blob = (i, j, ci, cj, s) => Math.exp(-(((i - ci) ** 2 + (j - cj) ** 2) / (2 * s * s)));
  for (let i = 0; i < ny; i++) for (let j = 0; j < nx; j++) values.push(Math.min(1, blob(i, j, 14, 42, 4) + 0.6 * blob(i, j, 50, 28, 3)));
  mkdirSync(dirname(heatPath), { recursive: true });
  writeFileSync(heatPath, JSON.stringify({ version: 1, grid: { nx, ny, cell_px: 16 }, maps: [
    { key: 'synthetic_a', group: 'Synthetic', label: 'Gaussian blobs', values },
    { key: 'synthetic_b', group: 'Synthetic', label: 'Second blob', values: values.map((v) => 1 - v) }] }));
}

const hadHeat = existsSync(heatPath);
if (synth && !hadHeat) writeSynth();
const port = await freePort();
const srv = spawn('python3', ['-m', 'http.server', String(port), '-d', resolve(root, 'web'), '--bind', '127.0.0.1'], { stdio: 'ignore' });
const base = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch();
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base)).ok) break; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 100)); }
  const hasHeat = existsSync(heatPath);

  const mk = async (opts) => {
    const page = await (await browser.newContext(opts)).newPage();
    page.on('console', (m) => { if (m.type() === 'error') { const loc = m.location().url || ''; if (/heatmaps\.json/.test(loc) && !hasHeat) return; fail(`console error: ${m.text()} ${loc}`); } });
    page.on('pageerror', (e) => fail(`page error: ${e}`));
    return page;
  };
  // pixel stats of the replay canvas: share of team-coloured (T orange) pixels + number of distinct colours
  const canvasStats = (page, sel) => page.evaluate((sel) => {
    const c = document.querySelector(sel); const x = c.getContext('2d'); const d = x.getImageData(0, 0, c.width, c.height).data;
    let orange = 0, blue = 0; const seen = new Set();
    for (let i = 0; i < d.length; i += 4 * 7) {
      const r = d[i], g = d[i + 1], b = d[i + 2]; seen.add((r >> 4) << 8 | (g >> 4) << 4 | (b >> 4));
      if (r > 215 && g > 140 && g < 185 && b < 90) orange++; if (r > 70 && r < 110 && g > 140 && g < 180 && b > 215) blue++;
    }
    return { colours: seen.size, orange, blue, w: c.width, h: c.height };
  }, sel);

  // ---- desktop ----
  const page = await mk({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: shotsDir ? 2 : 1 });
  await page.goto(base);
  await page.waitForSelector('#replay .pc', { timeout: 10000 });
  ok('replay loaded');
  if (!(await page.title()).includes('CS2 Bot')) fail('title');
  await page.waitForTimeout(1500);
  let st = await canvasStats(page, '#replay canvas');
  if (st.colours < 40 || st.orange < 5 || st.blue < 5) fail(`replay canvas looks blank: ${JSON.stringify(st)}`); else ok(`replay canvas drawn ${JSON.stringify(st)}`);
  const t0 = await page.evaluate(() => cs2Replay.t); await page.waitForTimeout(1200);
  const t1 = await page.evaluate(() => cs2Replay.t);
  if (!(t1 > t0 + 0.5)) fail(`timeline not advancing (${t0} -> ${t1})`); else ok(`playback advances ${t0.toFixed(2)} -> ${t1.toFixed(2)}`);
  await page.keyboard.press('Space'); const tp = await page.evaluate(() => cs2Replay.t); await page.waitForTimeout(400);
  if ((await page.evaluate(() => cs2Replay.t)) !== tp) fail('space did not pause'); else ok('space pauses');
  await page.keyboard.press('ArrowRight'); if (!((await page.evaluate(() => cs2Replay.t)) > tp + 4)) fail('arrow right did not seek'); else ok('arrow seeks');
  await page.selectOption('.speed', '4'); ok('speed select');
  // select a player by clicking its list card
  await page.click('#replay .pc >> nth=0'); if (!(await page.textContent('#replay .detail')).includes('Place')) fail('player details missing'); else ok('player details');
  // sight lines: find a moment with lines
  await page.evaluate(() => { cs2Replay.setPlaying(false); cs2Replay.select(null); });
  await page.check('.t-los'); await page.waitForTimeout(700);
  let found = null, bestN = 0;
  for (let t = 10; t < 100; t += 1.5) {
    const n = await page.evaluate(async (t) => { cs2Replay.seek(t); await new Promise((r) => setTimeout(r, 90)); cs2Replay.seek(t); return cs2Replay.lines.length; }, t);
    if (n > bestN) { bestN = n; found = t; }
  }
  if (found == null) fail('sight lines never produced a line'); else ok(`sight lines at t=${found}`);
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    if (found != null) { await page.evaluate((t) => cs2Replay.seek(t), found); await page.waitForTimeout(120); await page.evaluate((t) => cs2Replay.seek(t), found); }
    await page.waitForTimeout(100);
    await page.screenshot({ path: resolve(shotsDir, 'viewer_sightlines.png') });
    await page.uncheck('.t-los'); await page.evaluate(() => { cs2Replay.seek(24); cs2Replay.select(null); }); await page.waitForTimeout(150);
    await page.screenshot({ path: resolve(shotsDir, 'viewer_replay.png') });
  }
  await page.uncheck('.t-los');

  // ---- heatmaps ----
  await page.click('[data-tab=heatmaps]'); await page.waitForTimeout(700);
  if (hasHeat) {
    const s2 = await canvasStats(page, '#heatmaps canvas'); if (s2.colours < 40) fail('heatmap canvas blank'); else ok('heatmap drawn');
    await page.fill('.op', '1').catch(() => {}); await page.selectOption('.cm', 'viridis');
    if (shotsDir) await page.screenshot({ path: resolve(shotsDir, '_heatmap_check.png') });
  } else {
    if (!(await page.isVisible('#heatmaps .empty'))) fail('heatmap empty state missing'); else ok('heatmap empty state shown');
  }
  await page.click('[data-tab=sandbox]'); if (!(await page.textContent('#sandbox')).toLowerCase().includes('coming soon')) fail('sandbox note'); else ok('sandbox mount point');
  await page.click('[data-tab=replay]'); await page.waitForTimeout(300);

  // ---- phone ----
  const ph = await mk({ viewport: { width: 390, height: 844 }, deviceScaleFactor: shotsDir ? 2 : 1, isMobile: true, hasTouch: true });
  await ph.goto(base); await ph.waitForSelector('#replay .pc'); await ph.waitForTimeout(1800);
  const ov = await ph.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (ov > 1) fail(`horizontal overflow on phone: ${ov}px`); else ok('no horizontal overflow at 390px');
  const s3 = await canvasStats(ph, '#replay canvas'); if (s3.colours < 40) fail('phone canvas blank'); else ok('phone canvas drawn');
  if (shotsDir) { await ph.evaluate(() => { cs2Replay.setPlaying(false); cs2Replay.seek(24); }); await ph.screenshot({ path: resolve(shotsDir, 'viewer_mobile.png') }); }
} catch (e) { fail(String(e && e.stack || e)); }
finally {
  await browser.close(); srv.kill();
  if (synth && !hadHeat) rmSync(heatPath, { force: true });
}
if (failures.length) { console.error(`\n${failures.length} failure(s)`); process.exit(1); }
console.log('\nviewer smoke test passed');
