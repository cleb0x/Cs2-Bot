// Scorecard + "Pro or bot?" end-to-end test in headless Chromium (docs/SCORECARD.md).
//   NODE_PATH=/opt/node22/lib/node_modules node tests/scorecard_smoke.mjs [--shots docs/img]
// 0. data checks: scorecard.json schema, sim replays have the same format as the pro replays
// 1. Scorecard: every run renders tables and (positions) heatmaps, no console errors
// 2. Pro or bot?: a clip of each source plays, guessing updates the score, the source is not in the DOM before the guess
// 2b. blind test without ?test=1: no global, one neutral URL scheme, answers.json only fetched after the guess; failed fetches show an error
// 3. phone width (390 px): no horizontal overflow on both tabs; works without localStorage
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, mkdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shotsDir = args.includes('--shots') ? resolve(root, args[args.indexOf('--shots') + 1] || 'docs/img') : null;
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const J = (p) => JSON.parse(readFileSync(resolve(root, p), 'utf8'));
const results = [], errors = [];
const check = (name, ok, info = '') => { results.push({ name, ok: !!ok, info }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 0. data checks
{
  const card = J('web/data/sim/scorecard.json');
  check('scorecard.json: runs with counts and metrics', card.runs.length >= 1 && card.runs.every((r) => r.counts_all.total === r.metrics.filter((m) => m.status !== 'n/a').length && r.metrics.length > 20
    && r.counts.total + r.counts_calibrated.total + r.counts_other_group.total === r.counts_all.total));
  check('scorecard.json: every row of a run has the pro group and the evidence kind; headline = independent rows', card.runs.every((r) => r.metrics.every((m) => ['independent', 'calibrated', 'other_group'].includes(m.evidence))
    && r.counts.total === r.metrics.filter((m) => m.evidence === 'independent' && m.status !== 'n/a').length));
  check('scorecard.json: every row has group, name, status', card.runs.every((r) => r.metrics.every((m) => m.group && m.name && ['close', 'off', 'far', 'n/a'].includes(m.status))));
  const proIdx = J('web/data/replays/index.json'), simIdx = J('web/data/sim_replays/index.json');
  const fields = (list, dir) => {
    const o = { top: new Set(), track: new Set(), ev: {}, weapons: new Set(), places: new Set(), flags: 0, hz: new Set(), ntracks: new Set(), yawMin: 0, yawMax: 0 };
    for (const m of list) {
      const r = J(`web/data/${dir}/${m.file}`);
      Object.keys(r).forEach((k) => o.top.add(k)); o.hz.add(r.hz); o.ntracks.add(r.tracks.length);
      r.places.forEach((p) => o.places.add(p));
      for (const t of r.tracks) {
        Object.keys(t).forEach((k) => o.track.add(k)); t.weapon.forEach((w) => o.weapons.add(w)); t.flags.forEach((f) => { o.flags |= f; });
        for (const y of t.yaw) { o.yawMin = Math.min(o.yawMin, y); o.yawMax = Math.max(o.yawMax, y); }
      }
      for (const e of r.events) (o.ev[e.type] ||= new Set()), Object.keys(e).forEach((k) => o.ev[e.type].add(k));
    }
    return o;
  };
  const P = fields(proIdx, 'replays'), S = fields(simIdx, 'sim_replays');
  const W = J('web/assets/weapons.json');
  const same = (a, b) => [...a].sort().join() === [...b].sort().join();
  check('sim replays: same top-level and track fields as pro', same(P.top, S.top) && same(P.track, S.track));
  check('sim replays: 16 Hz, 10 tracks', same(P.hz, S.hz) && [...S.hz][0] === 16 && [...S.ntracks].join() === '10');
  check('sim replays: event types are a subset of the pro vocabulary, same field sets', Object.keys(S.ev).every((k) => P.ev[k] && same(P.ev[k], S.ev[k])), Object.keys(S.ev).filter((k) => !P.ev[k] || !same(P.ev[k], S.ev[k])).join());
  check('sim replays: weapon ids known, places from the pro vocabulary, flag bits within pro bits', [...S.weapons].every((w) => w === 0 || W[w]) && [...S.places].every((p) => P.places.has(p)) && (S.flags & ~P.flags) === 0);
  check('sim replays: yaw in [-180, 180]', S.yawMin >= -180 && S.yawMax <= 180);
  check('sim replays: total size < 8 MB', simIdx.reduce((a, m) => a + readFileSync(resolve(root, 'web/data/sim_replays', m.file)).length, 0) < 8e6);
  check('sim replays: index has pro index fields', ['id', 'match_id', 'round_idx', 'winner', 'reason', 'duration', 'file', 'split'].every((k) => k in simIdx[0]));
  // blind-test folder (tools/export_blindtest.py): one neutral scheme for both sources
  const bIdx = J('web/data/blindtest/index.json'), bAns = J('web/data/blindtest/answers.json');
  check('blindtest index: only id, file, duration; opaque names', bIdx.length >= 2 && bIdx.every((m) => Object.keys(m).sort().join() === 'duration,file,id' && /^c\d{4}\.json$/.test(m.file)));
  check('blindtest: balanced sources, answers for every clip', bIdx.every((m) => bAns[m.id]) && bIdx.filter((m) => bAns[m.id].src === 'pro').length === bIdx.filter((m) => bAns[m.id].src === 'sim').length);
  const bFiles = bIdx.map((m) => ({ m, raw: readFileSync(resolve(root, 'web/data/blindtest', m.file), 'utf8') }));
  check('blindtest clips: no match id, round, tick, result or place names; sizes in 64 KB buckets', bFiles.every(({ raw }) => { const r = JSON.parse(raw); return !('match_id' in r) && !('start_tick' in r) && !('winner' in r) && !('places' in r) && !('place' in r.tracks[0]) && raw.length % 65536 === 0; }));
  check('blindtest clips: same keys for both sources', new Set(bFiles.map(({ raw }) => Object.keys(JSON.parse(raw)).join())).size === 1);
}

const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const port = await freePort();
const srv = spawn('python3', ['-m', 'http.server', String(port), '-d', resolve(root, 'web'), '--bind', '127.0.0.1'], { stdio: 'ignore' });
const base = `http://127.0.0.1:${port}/`;
await sleep(600);
const browser = await chromium.launch();

async function open(hash, ctxOpts = {}, init) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1500 }, ...ctxOpts });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e}`));
  await page.goto(base + hash);
  return page;
}
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const canvasInk = (page, sel) => page.evaluate((s) => { const c = document.querySelector(s); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4 * 17) if (d[i] > 150 && d[i] > d[i + 2] + 60) n++; return n; }, sel);

try {
  // ------------------------------------------------------------ 1. scorecard
  const page = await open('#scorecard', { deviceScaleFactor: shotsDir ? 2 : 1 });
  await page.waitForFunction(() => window.cs2Scorecard && document.querySelectorAll('#scorecard .mrow').length > 10, null, { timeout: 15000 });
  const runs = await page.evaluate(() => window.cs2Scorecard.card.runs.map((r) => r.id));
  check('scorecard: has rule and learned runs', runs.length >= 3, runs.join());
  for (const id of runs) {
    await page.selectOption('#scorecard .run', id);
    await page.waitForFunction((i) => window.cs2Scorecard.run.id === i, id);
    await sleep(500);
    const info = await page.evaluate(() => ({ rows: document.querySelectorAll('#scorecard .mrow').length, groups: document.querySelectorAll('#scorecard .grp').length,
      charts: document.querySelectorAll('#scorecard .mrow svg').length, sum: document.querySelector('#scorecard .scnt').textContent,
      heat: !document.querySelector('#scorecard .sc-heat').hidden, banner: !document.querySelector('#scorecard .sc-banner').hidden }));
    check(`scorecard[${id}]: tables, charts and summary render`, info.rows > 20 && info.groups >= 5 && info.charts >= info.rows * 0.9 && /close/.test(info.sum), JSON.stringify(info));
    check(`scorecard[${id}]: heatmaps drawn for both sources`, info.heat && (await canvasInk(page, '#scorecard .cv-pro')) > 20 && (await canvasInk(page, '#scorecard .cv-bot')) > 5);
    await page.click('#scorecard .side[data-s="CT"]'); await page.selectOption('#scorecard .win', 'pos_20_45'); await sleep(300);
    check(`scorecard[${id}]: side and window switch update the info`, /r -?\d/.test(await page.textContent('#scorecard .sc-hinfo')));
    await page.click('#scorecard .side[data-s="T"]');
    if (id.startsWith('learned')) check(`scorecard[${id}]: smoke-model banner shown`, await page.evaluate(() => !document.querySelector('#scorecard .sc-banner').hidden));
  }
  await page.selectOption('#scorecard .run', runs[0]); await sleep(500);
  if (shotsDir) { await page.screenshot({ path: resolve(shotsDir, 'scorecard_desktop.png') }); }
  check('scorecard desktop: no horizontal overflow', (await overflow(page)) <= 0);
  await page.context().close();

  // ------------------------------------------------------------ 2. blind test
  const bp = await open('?test=1#blindtest', { deviceScaleFactor: shotsDir ? 2 : 1 });
  await bp.waitForFunction(() => window.cs2Blind && window.cs2Blind.cur && window.cs2Blind.cur.src, null, { timeout: 15000 });
  for (const src of ['pro', 'sim']) {
    await bp.evaluate((s) => window.cs2Blind.next(s), src);
    await bp.waitForFunction((s) => window.cs2Blind.cur && window.cs2Blind.cur.src === s && !window.cs2Blind.answered, src);
    const len = await bp.evaluate(() => window.cs2Blind.cur.len);
    check(`blind[${src}]: clip length 25-40 s`, len >= 24.9 && len <= 40.1, len.toFixed(1));
    const leak = await bp.evaluate(() => { const h = document.getElementById('blindtest').innerHTML.toLowerCase(); const m = h.replace(/data-g="sim"/g, '').match(/\bsim\b|simulat|seed|match [0-9a-f]{10}/); if (m) console.error('LEAK', m[0], h.slice(Math.max(0, m.index - 60), m.index + 60)); return !!m; });
    check(`blind[${src}]: nothing reveals the source before the guess`, !leak);
    await bp.evaluate(() => window.cs2Blind.seek(12)); await sleep(300);
    check(`blind[${src}]: map shows players`, (await canvasInk(bp, '#blindtest canvas')) > 3);
    const before = await bp.evaluate(() => window.cs2Blind.score.n);
    await bp.click(`#blindtest .guess[data-g="${src}"]`);
    await bp.waitForFunction(() => document.querySelector('#blindtest .bt-result') && !document.querySelector('#blindtest .bt-result').hidden);
    const after = await bp.evaluate(() => ({ n: window.cs2Blind.score.n, ok: window.cs2Blind.score.ok, txt: document.querySelector('#blindtest .bt-result').textContent }));
    check(`blind[${src}]: correct guess scores and reveals the source`, after.n === before + 1 && /Correct/.test(after.txt) && (src === 'pro' ? /match [0-9a-f]{10}/ : /seed \d+/).test(after.txt), after.txt.slice(0, 80));
    await bp.click('#blindtest .next'); await bp.waitForFunction(() => !window.cs2Blind.answered);
    await sleep(100);
  }
  await bp.evaluate(() => window.cs2Blind.next('sim')); await bp.waitForFunction(() => window.cs2Blind.cur.src === 'sim' && !window.cs2Blind.answered);
  await bp.click('#blindtest .guess[data-g="pro"]');
  await bp.waitForFunction(() => /Wrong|Correct/.test(document.querySelector('#blindtest .bt-result').textContent));
  check('blind: wrong guess is reported and resets the streak', /Wrong/.test(await bp.textContent('#blindtest .bt-result')) && (await bp.evaluate(() => window.cs2Blind.score.streak)) === 0);
  // window rule is the same for both sources: sample many windows
  const wins = await bp.evaluate(async () => {
    const { pickWindow } = await import('./js/blindtest.js');
    const out = {};
    const ans = await window.cs2Blind.loadAnswers();
    for (const s of ['pro', 'sim']) {
      const dir = 'data/blindtest/';
      const idx = (await (await fetch(dir + 'index.json')).json()).filter((m) => ans[m.id].src === s); const st = []; const ln = [];
      for (const m of idx) { const r = await (await fetch(dir + m.file)).json(); for (let k = 0; k < 20; k++) { const w = pickWindow(r, m.duration); if (w) { st.push(w.start / m.duration); ln.push(w.len); } } }
      out[s] = { n: st.length, start: st.reduce((a, b) => a + b, 0) / st.length, len: ln.reduce((a, b) => a + b, 0) / ln.length, minLen: Math.min(...ln), maxLen: Math.max(...ln) };
    }
    return out;
  });
  check('blind: clip windows 25-40 s for both sources, similar mean length', wins.pro.minLen >= 24.9 && wins.sim.minLen >= 24.9 && wins.pro.maxLen <= 40.1 && wins.sim.maxLen <= 40.1 && Math.abs(wins.pro.len - wins.sim.len) < 3, JSON.stringify(wins));
  await bp.evaluate(() => window.cs2Blind.next('sim')); await bp.waitForFunction(() => window.cs2Blind.cur.src === 'sim' && !window.cs2Blind.answered);
  // Restart spam must not stack animation-frame chains: one rafId, still advancing
  for (let i = 0; i < 10; i++) await bp.click('#blindtest .restart');
  const raf = await bp.evaluate(async () => { let n = 0; const o = window.requestAnimationFrame; window.requestAnimationFrame = (f) => { n++; return o.call(window, f); }; await new Promise((r) => setTimeout(r, 1000)); window.requestAnimationFrame = o; return n; });
  check('blind: Restart spam does not multiply rAF chains', raf < 90, `${raf} rAF calls/s`);
  await bp.evaluate(() => { window.cs2Blind.seek(14); });
  await sleep(500);
  if (shotsDir) await bp.screenshot({ path: resolve(shotsDir, 'blindtest.png') });
  check('blind desktop: no horizontal overflow', (await overflow(bp)) <= 0);
  await bp.click('[data-tab=heatmaps]'); await sleep(300);
  check('blind: leaving the tab stops the animation loop', await bp.evaluate(() => !window.cs2Blind.playing && window.cs2Blind.rafId === 0));
  await bp.context().close();

  // ------------------------------------------------------------ 2b. blind test as a user sees it (no ?test=1)
  {
    const reqs = [];
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 1500 } });
    const pg = await ctx.newPage();
    pg.on('console', (m) => { if (m.type() === 'error' && !/status of 404|Failed to load resource/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    pg.on('pageerror', (e) => errors.push(`[pageerror] ${e}`));
    pg.on('request', (r) => { if (/\/data\//.test(r.url()) && /json/.test(r.url())) reqs.push(r.url().replace(base, '')); });
    await pg.goto(base + '#blindtest');
    await pg.waitForFunction(() => document.querySelector('#blindtest .time').textContent !== '0:00 / 0:00', null, { timeout: 15000 });
    check('blind (user view): no cs2Blind global', await pg.evaluate(() => typeof window.cs2Blind === 'undefined'));
    check('blind (user view): clip requests use data/blindtest/ only, opaque names, no answers yet', reqs.filter((u) => /blindtest/.test(u)).every((u) => /^data\/blindtest\/(index|c\d{4})\.json$/.test(u)) && !reqs.some((u) => /answers|sim_replays/.test(u)), reqs.join(' '));
    await pg.click('#blindtest .guess[data-g="pro"]');
    await pg.waitForFunction(() => !document.querySelector('#blindtest .bt-result').hidden);
    check('blind (user view): answers.json is fetched only after the guess', reqs.some((u) => /answers\.json/.test(u)));
    await ctx.close();
  }

  // ------------------------------------------------------------ 2c. failed fetches
  {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 1500 } });
    const pg = await ctx.newPage();
    pg.on('pageerror', (e) => errors.push(`[pageerror] ${e}`));
    pg.on('console', (m) => { if (m.type() === 'error' && !/status of 404|Failed to load resource|HTTP 404/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    let block = false;
    await pg.route(/\/data\/blindtest\/c\d{4}\.json$/, (r) => (block ? r.fulfill({ status: 404, body: 'no' }) : r.continue()));
    await pg.goto(base + '?test=1#blindtest');
    await pg.waitForFunction(() => window.cs2Blind && window.cs2Blind.cur, null, { timeout: 15000 });
    await pg.click('#blindtest .guess[data-g="pro"]');
    await pg.waitForFunction(() => window.cs2Blind.answered && !document.querySelector('#blindtest .bt-result').hidden);
    const n1 = await pg.evaluate(() => window.cs2Blind.score.n), id1 = await pg.evaluate(() => window.cs2Blind.cur.id);
    block = true;
    await pg.click('#blindtest .next'); await pg.waitForSelector('#blindtest .bt-err:not([hidden])');
    check('blind: failed clip fetch shows an error with Retry', /Could not load/.test(await pg.textContent('#blindtest .bt-err')) && (await pg.locator('#blindtest .bt-err button').count()) === 1);
    check('blind: failed fetch keeps the old clip answered (no double scoring)', await pg.evaluate((id) => window.cs2Blind.cur.id === id && window.cs2Blind.answered && [...document.querySelectorAll('#blindtest .guess')].every((b) => b.disabled) && !document.querySelector('#blindtest .next').hidden, id1));
    await pg.evaluate(() => document.querySelector('#blindtest .guess').click());
    check('blind: guessing again after the failure does not score', (await pg.evaluate(() => window.cs2Blind.score.n)) === n1);
    block = false;
    await pg.click('#blindtest .bt-err button');
    await pg.waitForFunction((id) => window.cs2Blind.cur.id !== id && !window.cs2Blind.answered, id1);
    check('blind: Retry loads a new clip and clears the error', await pg.evaluate(() => document.querySelector('#blindtest .bt-err').hidden));
    await ctx.close();
  }

  // ------------------------------------------------------------ 3. phone, no localStorage
  const noLS = () => { Object.defineProperty(window, 'localStorage', { get() { throw new Error('denied'); } }); };
  const mp = await open('?test=1#scorecard', { viewport: { width: 390, height: 844 }, deviceScaleFactor: shotsDir ? 2 : 1, isMobile: true, hasTouch: true }, noLS);
  await mp.waitForFunction(() => window.cs2Scorecard && document.querySelectorAll('#scorecard .mrow').length > 10, null, { timeout: 15000 });
  await sleep(500);
  check('scorecard 390 px: no horizontal overflow', (await overflow(mp)) <= 0, String(await overflow(mp)));
  if (shotsDir) { await mp.evaluate(() => document.querySelector('#scorecard .grp').scrollIntoView()); await sleep(200); await mp.screenshot({ path: resolve(shotsDir, 'scorecard_mobile.png') }); await mp.evaluate(() => window.scrollTo(0, 0)); }
  await mp.click('.tabs button[data-tab="blindtest"]');
  await mp.waitForFunction(() => window.cs2Blind && window.cs2Blind.cur, null, { timeout: 15000 });
  await sleep(400);
  check('blindtest 390 px: no horizontal overflow', (await overflow(mp)) <= 0, String(await overflow(mp)));
  await mp.click('#blindtest .guess[data-g="pro"]');
  await mp.waitForFunction(() => window.cs2Blind.score.n === 1);
  check('blindtest works without localStorage', (await mp.evaluate(() => window.cs2Blind.score.n)) === 1);
  await mp.context().close();
} catch (e) {
  check('test run completed', false, String(e && e.stack || e));
}
await browser.close(); srv.kill();
check('no console or page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} checks passed`);
process.exit(bad.length ? 1 : 0);
