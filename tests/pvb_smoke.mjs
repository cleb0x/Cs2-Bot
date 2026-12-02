// Pros vs bots tab, end to end in headless Chromium (docs/PROS_VS_BOTS.md).
//   NODE_PATH=/opt/node22/lib/node_modules node tests/pvb_smoke.mjs [--shots docs/img]
// 1. the tab loads, a shipped pro round plays to its end with the bots as CT and as T (8x), the result banner appears
// 2. ghosts (the real players the bots replaced) and bot markers are drawn on the overlay; the side panel lists every bot
//    with its distance to the real player and intents; start moments and brains switch without errors
// 3. phone width (390 px): no horizontal overflow; works without localStorage; no console or page errors anywhere
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shotsDir = args.includes('--shots') ? resolve(root, args[args.indexOf('--shots') + 1] || 'docs/img') : null;
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const results = [], errors = [];
const check = (name, ok, info = '') => { results.push({ name, ok: !!ok, info }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const port = await freePort();
const srv = spawn('python3', ['-m', 'http.server', String(port), '-d', resolve(root, 'web'), '--bind', '127.0.0.1'], { stdio: 'ignore' });
const base = `http://127.0.0.1:${port}/`;
await sleep(600);
const browser = await chromium.launch();

async function open(hash, ctxOpts = {}, init) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1100 }, ...ctxOpts });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e}`));
  await page.goto(base + hash);
  return page;
}
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
// ink on the overlay canvas: pixels drawn there (ghosts, bot markers, drop-outs)
const overlayInk = (page) => page.evaluate(() => { const c = document.querySelector('#pvb .pv-ov'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4 * 7) if (d[i] > 40) n++; return n; });
const ready = (page) => page.waitForFunction(() => window.cs2Pvb && window.cs2Pvb.S.pvb && document.querySelector('#pvb .pv-loading').hidden, null, { timeout: 60000 });

async function playToEnd(page, label) {
  await page.evaluate(() => { const s = document.querySelector('#pvb .speed'); s.value = '8'; s.dispatchEvent(new Event('change')); });
  const t0 = Date.now();
  await page.waitForFunction(() => window.cs2Pvb.S.over, null, { timeout: 240000 });
  const st = await page.evaluate(() => { const S = window.cs2Pvb.S; const r = S.pvb.result(); return { r, banner: !document.querySelector('#pvb .pv-banner').hidden, text: document.querySelector('#pvb .bn-win').textContent + ' | ' + document.querySelector('#pvb .bn-why').textContent, maxFrame: S.perf.maxFrame }; });
  check(`${label}: the round plays to its end and the result banner shows`, st.r.over && st.banner && st.text.length > 10, `${((Date.now() - t0) / 1000).toFixed(0)} s, "${st.text}"`);
  return st;
}

try {
  // ------------------------------------------------------------ 1. desktop: bots CT, then T
  const page = await open('#pvb', { deviceScaleFactor: shotsDir ? 2 : 1 });
  await ready(page);
  const info = await page.evaluate(() => ({ rounds: document.querySelectorAll('#pvb .pv-round option').length, round: document.querySelector('#pvb .pv-round').value,
    tabs: [...document.querySelectorAll('.tabs button')].map((b) => b.dataset.tab) }));
  check('tab registered and 24 shipped rounds listed', info.tabs.includes('pvb') && info.rounds === 24, `${info.rounds} rounds, default ${info.round}`);
  // a few seconds in: ghosts and bot markers on the overlay, one panel row per bot
  await page.evaluate(() => window.cs2Pvb.setPlaying(true));
  await page.waitForFunction(() => window.cs2Pvb.S.pvb.world.t > 6, null, { timeout: 30000 });
  const mid = await page.evaluate(() => {
    const S = window.cs2Pvb.S, st = S.st;
    return { ghosts: st ? st.pvb.ghosts.length : 0, trail: st ? Math.max(0, ...st.pvb.ghosts.map((g) => g.trail.length)) : 0,
      rows: document.querySelectorAll('#pvb .pv-row').length, dist: [...document.querySelectorAll('#pvb .pv-dist')].map((e) => e.textContent),
      bots: st ? st.players.filter((p) => p.bot).length : 0 };
  });
  const ink = await overlayInk(page);
  check('ghosts of the replaced pros are drawn with trails, bots are marked', mid.ghosts === 5 && mid.trail > 5 && ink > 200, `${mid.ghosts} ghosts, trail ${mid.trail} points, overlay ink ${ink}`);
  check('side panel: one row per bot with the distance to the real player', mid.rows === mid.bots && mid.rows >= 4 && mid.dist.every((d) => /\d+ u|-/.test(d)), mid.dist.join(', '));
  // select a bot (row click): highlighted
  await page.click('#pvb .pv-row');
  const sel = await page.evaluate(() => window.cs2Pvb.S.selected);
  check('clicking a bot row selects it', sel != null, `P${sel}`);
  if (shotsDir) {
    await page.waitForFunction(() => window.cs2Pvb.S.pvb.world.t > 13 || window.cs2Pvb.S.over, null, { timeout: 60000 });
    await page.evaluate(() => window.cs2Pvb.setPlaying(false));
    await sleep(300);
    await page.screenshot({ path: resolve(shotsDir, 'pvb_tab.png'), fullPage: false });
    await page.evaluate(() => window.cs2Pvb.setPlaying(true));
  }
  await playToEnd(page, 'bots CT, round start');
  const drops = await page.evaluate(() => document.querySelector('#pvb .pv-drops').textContent);
  check('drop-outs are listed', drops.length > 10, drops.slice(0, 90));
  // bots T
  await page.click('#pvb .pv-side button[data-side="T"]');
  await ready(page);
  await page.waitForFunction(() => window.cs2Pvb.S.pvb.botSide === 'T', null, { timeout: 30000 });
  await playToEnd(page, 'bots T, round start');
  // other start moments and brains: each starts and runs a little
  for (const key of ['t20', 't45', 'plant']) {
    const ok = await page.evaluate((k) => { const s = document.querySelector('#pvb .pv-start'); const o = s.querySelector(`option[value="${k}"]`); if (!o || o.disabled) return false; s.value = k; s.dispatchEvent(new Event('change')); return true; }, key);
    if (!ok) { check(`start ${key}`, true, 'not available for this round'); continue; }
    await page.waitForFunction((k) => window.cs2Pvb.S.pvb && window.cs2Pvb.S.startKey === k && window.cs2Pvb.S.pvb.t0 > 1 && document.querySelector('#pvb .pv-loading').hidden, key, { timeout: 60000 });
    const t0 = await page.evaluate(() => window.cs2Pvb.S.pvb.t0);
    await page.evaluate(() => window.cs2Pvb.setPlaying(true));
    await page.waitForFunction((a) => window.cs2Pvb.S.pvb.world.t > a + 1 || window.cs2Pvb.S.over, t0, { timeout: 30000 });
    check(`start ${key}: the bots take over at ${t0.toFixed(1)} s and play`, t0 > 1);
  }
  for (const brain of ['still', 'learned', 'rules']) {
    await page.selectOption('#pvb .pv-brain', brain);
    await page.waitForFunction((b) => window.cs2Pvb.S.pvb && window.cs2Pvb.S.pvb.brain === b && document.querySelector('#pvb .pv-loading').hidden, brain, { timeout: 90000 });
    await page.evaluate(() => window.cs2Pvb.setPlaying(true));
    const tA = await page.evaluate(() => window.cs2Pvb.S.pvb.world.t);
    await page.waitForFunction((a) => window.cs2Pvb.S.pvb.world.t > a + 0.5 || window.cs2Pvb.S.over, tA, { timeout: 60000 });
    const kinds = await page.evaluate(() => window.cs2Pvb.S.pvb.world.brainList.map((b) => b.team + ':' + b.kind).join(','));
    check(`brain ${brain} plays`, kinds.includes(brain === 'rules' ? 'rules' : brain), kinds);
  }
  const perf = await page.evaluate(() => window.cs2Pvb.S.perf);
  check('frames stay short (rule brain)', perf.maxFrame < 400, `max frame ${perf.maxFrame.toFixed(0)} ms over ${perf.frames} frames`);
  await page.context().close();

  // ------------------------------------------------------------ 3. phone, no localStorage
  const ph = await open('#pvb', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    () => { Object.defineProperty(window, 'localStorage', { get() { throw new Error('storage disabled'); } }); });
  await ready(ph);
  await ph.evaluate(() => window.cs2Pvb.setPlaying(true));
  await ph.waitForFunction(() => window.cs2Pvb.S.pvb.world.t > 3, null, { timeout: 30000 });
  const ov = await overflow(ph);
  const tabsOv = await ph.evaluate(() => { const r = document.querySelector('.tabs').getBoundingClientRect(); return r.right - window.innerWidth; });
  check('390 px: no horizontal overflow (page and tab bar), works without localStorage', ov <= 0 && tabsOv <= 1, `overflow ${ov}px, tab bar ${tabsOv.toFixed(0)}px`);
  if (shotsDir) await ph.screenshot({ path: resolve(shotsDir, 'pvb_mobile.png'), fullPage: false });
  await ph.context().close();
} catch (e) {
  errors.push(`[test] ${e.stack || e}`);
} finally {
  await browser.close();
  srv.kill();
}
check('no console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
const nFail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nFail}/${results.length} checks passed`);
process.exit(nFail ? 1 : 0);
