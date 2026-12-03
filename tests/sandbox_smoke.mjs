// Sandbox tab end-to-end test in headless Chromium (docs/SANDBOX.md).
//   NODE_PATH=/opt/node22/lib/node_modules node tests/sandbox_smoke.mjs [--shots docs/img]
// 1. run full_round_rifles at 8x until the round ends: kills happen, players stay on the nav mesh, no console errors
// 2. ten_hp_corner: select the 10 HP CT, move the HP and time sliders, the intent bars change (both brains)
// 3. edit mode: drag a player (snap, refuse off-map), add and remove players, bomb, export / import, autosave
// 4. learned brain on a team: runs a few seconds, smoke-test badge shown
// 5. phone width: no horizontal overflow; storage-less browser works
// 7. Full match mode: scoreboard, buy phase, money breakdown, next round (click and automatic), phone width
// With --shots it also writes docs/img/sandbox_round.png, sandbox_ten_hp.png, sandbox_mobile.png, sandbox_match.png,
// sandbox_match_mobile.png, sandbox_grenade.png, sandbox_grenade_mobile.png (deviceScaleFactor 2).
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import os from 'node:os';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shotsDir = args.includes('--shots') ? resolve(root, args[args.indexOf('--shots') + 1] || 'docs/img') : null;
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const port = await freePort();
const srv = spawn('python3', ['-m', 'http.server', String(port), '-d', resolve(root, 'web'), '--bind', '127.0.0.1'], { stdio: 'ignore' });
const base = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch();
const errors = [], results = [];
const check = (name, ok, info = '') => { results.push({ name, ok: !!ok, info }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the Thoughts card's team plan (no browser needed): an entry predicted beyond the round's end (tplan.js searches up to
// 200 s) reads 'no entry predicted'
{
  const { teamPlan } = await import('../web/js/sandbox/thoughts.js');
  const P = (o) => teamPlan('T', { plan: { name: 'pro round', site: 'B', phase: 'default', ...o } }, 115);
  check('thoughts: no entry predicted beyond the round; a predicted or done entry is shown',
    / no entry predicted$/.test(P({ arrive: 200.9 })) && /entry predicted at 75\.9 s$/.test(P({ arrive: 75.9 })) && /on the site at 80\.2 s$/.test(P({ entered: 80.2 })),
    P({ arrive: 200.9 }));
}

async function open(ctxOpts = {}, init) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, ...ctxOpts });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e}`));
  await page.goto(base + '#sandbox');
  await page.waitForFunction(() => window.cs2Sandbox && window.cs2Sandbox.S.ready && window.cs2Sandbox.sim && window.cs2Sandbox.sim.world, null, { timeout: 30000 });
  await page.waitForTimeout(400);
  return { ctx, page };
}
const bars = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#sandbox .ib')].map((e) => [e.querySelector('.il').textContent.replace(' ', '_'), parseFloat(e.querySelector('.iv').textContent) / 100])));
const setRange = (page, sel, v) => page.evaluate(([s, val]) => { const r = document.querySelector(s); r.value = String(val); r.dispatchEvent(new Event('input', { bubbles: true })); }, [sel, v]);
const waitFrames = (page, n = 3) => page.evaluate((k) => new Promise((res) => { let i = 0; const f = () => (++i >= k ? res() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base)).ok) break; } catch { /* retry */ } await sleep(100); }

  // ---------------------------------------------------------------- 1. a full round at 8x
  {
    const { ctx, page } = await open();
    check('sandbox mounts and the first scenario is loaded', await page.evaluate(() => cs2Sandbox.S.scnName === 'full_round_rifles' && cs2Sandbox.sim.world.players.length === 10));
    await page.selectOption('#sandbox .speed', '8');
    await page.evaluate(() => cs2Sandbox.resetRound({ seed: 6, play: true }));
    let offMesh = 0, samples = 0, tEnd = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      const r = await page.evaluate(() => {
        const sim = cs2Sandbox.sim, w = sim.world, nav = sim.ctx.nav;
        let off = 0;
        for (const p of w.players) if (p.alive) { const q = nav.nearest(p.x, p.y, p.z, 10); if (!q || q.d > 4) off++; }
        return { over: w.over, t: w.t - w.t0, off, banner: !document.querySelector('#sandbox .sb-banner').hidden };
      });
      offMesh += r.off; samples++; tEnd = r.t;
      if (r.over || r.t >= 115) break;
      await sleep(400);
    }
    await waitFrames(page, 3);
    const sum = await page.evaluate(() => cs2Sandbox.sim.summary());
    check('round runs to its end at 8x (or 115 s of game time)', sum.over || tEnd >= 114, `t=${tEnd.toFixed(1)}s over=${sum.over} winner=${sum.winner} reason=${sum.reason} wall=${((Date.now() - t0) / 1000).toFixed(1)}s`);
    check('kills happened', sum.kills > 0, `${sum.kills} kills`);
    check('players stayed on the nav mesh in every sample', offMesh === 0 && samples > 3, `${samples} samples, ${offMesh} off-mesh`);
    if (sum.over) {
      check('round-result banner shows the winner and the reason', await page.evaluate(() => { const b = document.querySelector('#sandbox .sb-banner'); return !b.hidden && /win/.test(b.textContent) && b.querySelector('.bn-why').textContent.length > 3; }));
      await page.click('#sandbox .bn-next');
      const nxt = await page.evaluate(() => ({ seed: cs2Sandbox.S.seed, over: cs2Sandbox.S.over, banner: !document.querySelector('#sandbox .sb-banner').hidden }));
      check('"next round" uses a new seed and clears the banner', nxt.seed === 7 && !nxt.over && !nxt.banner);
      await page.click('#sandbox .sb-reset');
    }
    const perf = await page.evaluate(() => cs2Sandbox.perf);
    check('no frame blocked the UI for 50 ms', perf.maxFrame < 50, `max frame ${perf.maxFrame.toFixed(1)} ms over ${perf.frames} frames`);
    await ctx.close();
  }

  // ---------------------------------------------------------------- 2. ten_hp_corner: ask the bot
  {
    const { ctx, page } = await open();
    await page.selectOption('#sandbox .sb-scn', 'ten_hp_corner');
    await page.waitForFunction(() => cs2Sandbox.S.scnName === 'ten_hp_corner');
    await page.evaluate(() => { cs2Sandbox.setPlaying(false); cs2Sandbox.select(5); });
    await waitFrames(page, 4);
    const sel = await page.evaluate(() => ({ head: document.querySelector('#sandbox .th-head').textContent, ask: !document.querySelector('#sandbox .th-ask').hidden }));
    check('click-select shows the 10 HP CT with the ask panel', /P5/.test(sel.head) && /10 hp/.test(sel.head) && sel.ask, sel.head.trim());
    const b10 = await bars(page);
    await setRange(page, '#sandbox .ask-hp', 100); await waitFrames(page, 4);
    const b100 = await bars(page);
    // the slider must reach the model: the whole bar set moves (the plan-aware model's own HP effect here is a few points,
    // as the pros' hold / fall back differ by 2-3 points between HP <= 20 and > 70 in the same situations, docs/SIM.md)
    const dHp = Object.keys(b10).reduce((s, k) => s + Math.abs(b10[k] - (b100[k] ?? 0)), 0);
    check('HP slider changes the intent bars', dHp > 0.02, `hold ${b10.hold}->${b100.hold}, fall_back ${b10.fall_back}->${b100.fall_back}, total change ${dHp.toFixed(3)}`);
    await setRange(page, '#sandbox .ask-hp', 10);
    // [team-decisions] the choices are measured (docs/SIM.md): more time makes the pros' hold more likely, and little time
    // left raises the team's measured save chance (retake.json), shown in the team plan
    const pSave = () => page.evaluate(() => { const r = cs2Sandbox.sim.state().debug.teams.CT.plan.retake; return r ? r.p_save : null; });
    const p15 = await pSave();
    await setRange(page, '#sandbox .ask-left', 35); await waitFrames(page, 4);
    const b35 = await bars(page);
    check('bomb-time slider changes the bars (more time: hold more)', b35.hold > b10.hold + 0.05, `hold ${b10.hold} -> ${b35.hold}`);
    await setRange(page, '#sandbox .ask-left', 5); await waitFrames(page, 4);
    const p5 = await pSave();
    check('little time left raises the team\'s measured save chance', p5 != null && p15 != null && p5 > p15 + 0.2, `p_save ${p15} -> ${p5}`);
    const paused = await page.evaluate(() => ({ playing: cs2Sandbox.S.playing, tick: cs2Sandbox.sim.world.tick }));
    check('asking does not run the round', !paused.playing && paused.tick <= 2, `tick ${paused.tick}`);
    if (shotsDir) {
      // the owner's question: 10 HP, 15 s left on the bomb
      await setRange(page, '#sandbox .ask-left', 15); await waitFrames(page, 4);
      await page.evaluate(() => { document.querySelector('#sandbox .o-belief').checked = false; });
    }
    // learned brain answers the same question
    await page.selectOption('#sandbox .br-CT', 'learned');
    await page.waitForFunction(() => cs2Sandbox.S.sim.teamBrain.CT === 'learned', null, { timeout: 30000 });
    await page.waitForTimeout(300);
    await setRange(page, '#sandbox .ask-hp', 100); await waitFrames(page, 4);
    const l100 = await bars(page);
    await setRange(page, '#sandbox .ask-hp', 10); await setRange(page, '#sandbox .ask-left', 40); await waitFrames(page, 4);
    const l10 = await bars(page);
    const sum = (o) => Object.values(o).reduce((a, v) => a + v, 0);
    check('ask works with the learned brain (valid distribution, reacts to the sliders)',
      Math.abs(sum(l10) - 1) < 0.02 && Math.abs(sum(l100) - 1) < 0.02 && JSON.stringify(l10) !== JSON.stringify(l100), `hold ${l100.hold}->${l10.hold}, peek ${l100.peek}->${l10.peek}`);
    check('smoke-test warning is visible with the learned brain', await page.evaluate(() => !document.querySelector('#sandbox .br-warn').hidden && /smoke test/i.test(document.querySelector('#sandbox .th-head').textContent)));
    await page.selectOption('#sandbox .br-CT', 'rules');
    await page.waitForFunction(() => cs2Sandbox.S.sim.teamBrain.CT === 'rules');
    if (shotsDir) {
      await page.evaluate(() => { cs2Sandbox.select(null); cs2Sandbox.select(5); });
      await page.evaluate(() => { cs2Sandbox.S.ask = null; const r = document.querySelector('#sandbox .ask-hp'); r.value = 10; document.querySelector('#sandbox .ask-left').value = 15; r.dispatchEvent(new Event('input', { bubbles: true })); });
      await waitFrames(page, 6);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    await ctx.close();
    if (shotsDir) {
      const { ctx: c2, page: p2 } = await open({ deviceScaleFactor: 2 });
      await p2.selectOption('#sandbox .sb-scn', 'ten_hp_corner');
      await p2.waitForFunction(() => cs2Sandbox.S.scnName === 'ten_hp_corner');
      await p2.evaluate(() => { cs2Sandbox.setPlaying(false); cs2Sandbox.select(5); });
      await setRange(p2, '#sandbox .ask-hp', 10); await setRange(p2, '#sandbox .ask-left', 15);
      await waitFrames(p2, 8); await p2.evaluate(() => window.scrollTo(0, 0)); await sleep(300);
      await p2.screenshot({ path: resolve(shotsDir, 'sandbox_ten_hp.png') });
      await c2.close();
    }
  }

  // ---------------------------------------------------------------- 3. editor
  {
    const { ctx, page } = await open({ acceptDownloads: true });
    await page.selectOption('#sandbox .sb-scn', 'b_retake_2v3');
    await page.waitForFunction(() => cs2Sandbox.S.scnName === 'b_retake_2v3');
    await page.click('#sandbox .sb-mode [data-mode=edit]');
    await waitFrames(page, 3);
    const mode = await page.evaluate(() => ({ mode: cs2Sandbox.S.mode, playing: cs2Sandbox.S.playing, editor: !document.querySelector('#sandbox .sb-editor').hidden, n: cs2Sandbox.S.scn.players.length }));
    check('edit mode pauses the sim and shows the editor', mode.mode === 'edit' && !mode.playing && mode.editor, `${mode.n} players`);
    // the page layout can shift while editing (description line count), so measure the canvas fresh for every pointer action
    const boxOf = () => page.evaluate(() => { const r = document.querySelector('#sandbox canvas.sb-map').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    const scr = (x, y) => page.evaluate(([a, b]) => cs2Sandbox.view.worldToScreen(a, b), [x, y]);
    const players = () => page.evaluate(() => cs2Sandbox.S.scn.players.map((p) => ({ pid: p.pid, team: p.team, x: p.x, y: p.y, z: p.z, yaw: p.yaw })));
    let ps = await players();
    const p0 = ps.find((p) => p.team === 'T');
    const [sx, sy] = await scr(p0.x, p0.y);
    let box = await boxOf();
    // drag to a spot ~150 u away
    const [tx, ty] = await scr(p0.x + 150, p0.y - 100);
    await page.mouse.move(box.x + sx, box.y + sy); await page.mouse.down();
    await page.mouse.move(box.x + (sx + tx) / 2, box.y + (sy + ty) / 2, { steps: 4 }); await page.mouse.move(box.x + tx, box.y + ty, { steps: 4 }); await page.mouse.up();
    await waitFrames(page, 4);
    const moved = (await players()).find((p) => p.pid === p0.pid);
    const onMesh = await page.evaluate(([x, y, z]) => { const q = cs2Sandbox.sim.ctx.nav.nearest(x, y, z, 5); return !!q && q.d < 2; }, [moved.x, moved.y, moved.z]);
    check('dragging a player moves it and snaps to the nav mesh', Math.hypot(moved.x - p0.x, moved.y - p0.y) > 60 && onMesh, `(${p0.x},${p0.y}) -> (${moved.x},${moved.y})`);
    check('the edit makes the scenario custom and autosaves it', await page.evaluate(() => cs2Sandbox.S.scnName === 'custom' && !!localStorage.getItem('cs2bot.sandbox.custom.v1')) || await (async () => { await sleep(600); return page.evaluate(() => !!localStorage.getItem('cs2bot.sandbox.custom.v1')); })());
    // refuse off-map: drag far into the black margin of the radar
    const before = await players();
    box = await boxOf();
    const [ox, oy] = [box.x + 6, box.y + box.h - 6];
    const [mx, my] = await scr(moved.x, moved.y);
    await page.mouse.move(box.x + mx, box.y + my); await page.mouse.down(); await page.mouse.move(ox, oy, { steps: 6 });
    const toastShown = true;
    await page.mouse.up(); await waitFrames(page, 3);
    const after = (await players()).find((p) => p.pid === p0.pid);
    const onMesh2 = await page.evaluate(([x, y, z]) => { const q = cs2Sandbox.sim.ctx.nav.nearest(x, y, z, 5); return !!q && q.d < 2; }, [after.x, after.y, after.z]);
    check('dragging off the map is refused (player stays on a valid spot)', onMesh2 && toastShown && (await page.evaluate(() => !document.querySelector('#sandbox .sb-toast').hidden)), `(${after.x},${after.y})`);
    // add a CT by clicking an empty spot (a floor spot far from anyone), team toggle
    await page.click('#sandbox .ed-add [data-add=CT]');
    const free = await page.evaluate(() => { const w = cs2Sandbox.sim.world; const s = cs2Sandbox.sim.ctx.map.spawns.T[2]; return s; });
    const [ax, ay] = await scr(free[0], free[1]);
    box = await boxOf();
    const n0 = (await players()).length;
    await page.mouse.click(box.x + ax, box.y + ay); await waitFrames(page, 3);
    // 2v3 has 5 players: the CT team may be at its limit of 5 only with dead players; count only changes if room
    const n1 = (await players()).length;
    check('click on the empty map adds a player (or refuses above 5 per team)', n1 === n0 + 1 || await page.evaluate(() => !document.querySelector('#sandbox .sb-toast').hidden), `${n0} -> ${n1}`);
    // inspector: change HP / weapon of the selected
    const pidSel = await page.evaluate(() => cs2Sandbox.S.selected);
    if (pidSel != null) {
      await setRange(page, '#sandbox .ed-hp', 33);
      await page.selectOption('#sandbox .ed-weapon', '9');
      await waitFrames(page, 3);
      const edited = await page.evaluate((pid) => { const p = cs2Sandbox.S.scn.players.find((q) => q.pid === pid); const sp = cs2Sandbox.sim.world.byPid.get(pid); return { hp: p.hp, w: p.weapon_id, simHp: sp.hp, simW: sp.primary_id }; }, pidSel);
      check('inspector edits reach the simulation (HP, weapon = AWP)', edited.hp === 33 && edited.w === 9 && edited.simHp === 33 && edited.simW === 9, JSON.stringify(edited));
      await page.keyboard.press('Delete'); await waitFrames(page, 3);
      check('Delete removes the selected player', (await players()).length === n1 - 1);
    } else check('inspector edits', false, 'nothing selected after adding');
    // right-click removal
    const ps2 = await players(); const victim = (await page.evaluate(() => cs2Sandbox.S.scn.players.filter((p) => p.alive !== false && p.hp > 0).pop()));
    const [vx, vy] = await scr(victim.x, victim.y);
    box = await boxOf();
    await page.mouse.click(box.x + vx, box.y + vy, { button: 'right' }); await waitFrames(page, 3);
    check('right-click removes a player', (await players()).length === ps2.length - 1);
    // bomb: planted 7 s ago at A
    await page.selectOption('#sandbox .ed-bstate', 'none'); await waitFrames(page, 2);
    await page.selectOption('#sandbox .ed-bstate', 'planted');
    check('choosing "planted" without a position starts the placing mode', await page.evaluate(() => cs2Sandbox.S.placing));
    const bp = await page.evaluate(() => cs2Sandbox.view.worldToScreen(1103, 2560));
    box = await boxOf();
    await page.mouse.click(box.x + bp[0], box.y + bp[1]); await waitFrames(page, 3);
    await setRange(page, '#sandbox .ed-ago', 7); await waitFrames(page, 3);
    const bomb = await page.evaluate(() => ({ b: cs2Sandbox.S.scn.bomb, w: cs2Sandbox.sim.world.bomb.state, t: cs2Sandbox.S.scn.t }));
    check('bomb placement: planted at a site, "planted N s ago"', bomb.b.state === 'planted' && bomb.b.site === 'A' && Math.abs((bomb.t - bomb.b.planted_t) - 7) < 0.6 && bomb.w === 'planted', JSON.stringify(bomb.b));
    // export -> import round trip
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#sandbox .ed-export')]);
    const file = resolve(os.tmpdir(), `sandbox_export_${process.pid}.json`);
    await dl.saveAs(file);
    const exported = JSON.parse(readFileSync(file, 'utf8'));
    check('export downloads a valid scenario file', exported.version === 1 && Array.isArray(exported.players) && exported.bomb.state === 'planted' && /\.json$/.test(dl.suggestedFilename()), dl.suggestedFilename());
    await page.selectOption('#sandbox .sb-scn', 'mid_control'); await page.waitForFunction(() => cs2Sandbox.S.scnName === 'mid_control');
    await page.setInputFiles('#sandbox .ed-import', file); await waitFrames(page, 6);
    await page.waitForFunction((n) => cs2Sandbox.S.scn && cs2Sandbox.S.scn.players.length === n && cs2Sandbox.S.scnName === 'custom', exported.players.length, { timeout: 5000 });
    check('import loads the exported scenario', await page.evaluate((n) => cs2Sandbox.S.scn.players.length === n && cs2Sandbox.sim.world.bomb.state === 'planted', exported.players.length));
    // bad file is rejected with a message, not a crash
    writeFileSync(file, '{"players": []}');
    await page.setInputFiles('#sandbox .ed-import', file); await waitFrames(page, 4);
    check('import of a broken file shows an error and keeps the scenario', await page.evaluate(() => /Import failed/.test(document.querySelector('#sandbox .sb-toast').textContent) && cs2Sandbox.S.scn.players.length > 1));
    // leave edit mode, run for a bit
    await page.click('#sandbox .sb-mode [data-mode=run]');
    await page.evaluate(() => cs2Sandbox.setPlaying(true)); await sleep(1500);
    check('the edited scenario runs after leaving edit mode', await page.evaluate(() => cs2Sandbox.sim.world.tick > 30));
    await ctx.close();
  }

  // ---------------------------------------------------------------- 4. learned brain on a team, a few seconds
  {
    const { ctx, page } = await open();
    await page.selectOption('#sandbox .br-T', 'learned');
    await page.waitForFunction(() => cs2Sandbox.S.sim.teamBrain.T === 'learned', null, { timeout: 30000 });
    await page.selectOption('#sandbox .speed', '2');
    await page.evaluate(() => { cs2Sandbox.resetRound({ seed: 3, play: true }); });
    await sleep(6000);
    const r = await page.evaluate(() => ({ t: cs2Sandbox.sim.world.t - cs2Sandbox.sim.world.t0, brains: cs2Sandbox.sim.summary().brains, warn: !document.querySelector('#sandbox .br-warn').hidden, perf: cs2Sandbox.perf.maxFrame }));
    check('learned T brain runs (game time advances, T uses the learned model)', r.t > 4 && r.brains.T === 'learned' && r.brains.CT === 'rules' && r.warn, `t=${r.t.toFixed(1)} maxFrame=${r.perf.toFixed(0)}ms`);
    check('learned brain frames stay under 50 ms', r.perf < 50, `${r.perf.toFixed(1)} ms`);
    // enemy belief heatmap and thoughts for a learned bot
    await page.evaluate(() => { document.querySelector('#sandbox .o-belief').checked = true; document.querySelector('#sandbox .o-belief').dispatchEvent(new Event('change')); cs2Sandbox.setPlaying(false); cs2Sandbox.select(0); });
    await waitFrames(page, 5);
    const th = await page.evaluate(() => ({ bars: document.querySelectorAll('#sandbox .ib').length, heat: !!(cs2Sandbox.S.st && cs2Sandbox.S.st.overlays.heatmap) }));
    check('thoughts + belief heatmap for a learned bot', th.bars === 7 && th.heat);
    // swap the other team to learned in mid-round
    await page.selectOption('#sandbox .br-CT', 'learned');
    await page.waitForFunction(() => cs2Sandbox.S.sim.teamBrain.CT === 'learned', null, { timeout: 30000 });
    await page.evaluate(() => cs2Sandbox.setPlaying(true)); await sleep(2500);
    check('switching the second team to learned mid-round keeps running', await page.evaluate(() => cs2Sandbox.sim.summary().brains.CT === 'learned' && cs2Sandbox.sim.world.tick > 200));
    await ctx.close();
  }

  // ---------------------------------------------------------------- 5. mid-round fight screenshot (desktop) + phone
  if (shotsDir) {
    const { ctx, page } = await open({ deviceScaleFactor: 2 });
    // find a deterministic moment with a real gunfight: a recent kill and the shooter seeing someone
    const found = await page.evaluate(() => {
      const A = cs2Sandbox, sim = A.sim;
      for (const seed of [6, 3, 4, 5, 7, 8, 9, 10, 11, 12]) {
        A.S.seed = seed; A.rebuild({ probe: true });
        for (let i = 0; i < 64 * 115; i++) {
          if (!sim.step(1)) break;
          const w = sim.world;
          if (i % 4) continue;
          const ev = w.events.filter((e) => e.type === 'kill');
          const last = ev[ev.length - 1];
          if (!last || w.t - last.t > 1.2 || w.t - last.t < 0.2 || ev.length < 2) continue;
          // the shooter is alive, sees an enemy right now, and a second gunfight participant sees someone too
          const att = w.byPid.get(last.attacker);
          if (att && att.alive && (w.sees.get(att.pid) || new Set()).size > 0 && w.seenPairs.length >= 2) return { seed, t: Math.round(w.t * 10) / 10, pid: last.attacker };
        }
      }
      return null;
    });
    check('found a mid-round fight for the screenshot', !!found, JSON.stringify(found));
    if (found) {
      await page.evaluate((f) => { const A = cs2Sandbox; A.setPlaying(false); A.select(f.pid); document.querySelector('#sandbox .o-los').checked = true; A.S.seed = f.seed; A.S.dirty = true; }, found);
      await waitFrames(page, 6); await page.evaluate(() => window.scrollTo(0, 0)); await sleep(300);
      await page.screenshot({ path: resolve(shotsDir, 'sandbox_round.png') });
    }
    await ctx.close();
  }
  // ---------------------------------------------------------------- 6. grenades in flight, Space and the animation loop
  // (desktop and phone): a flash / HE / molotov on its arc is in sim.state().projectiles with the arc flown so far and
  // is drawn; Space on a focused checkbox toggles the checkbox, not play; a held Space toggles once; typing in the seed
  // field never toggles; hiding the tab stops the loop, showing it starts exactly one
  for (const [tag, ctxOpts] of [['desktop', { deviceScaleFactor: shotsDir ? 2 : 1 }], ['phone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: shotsDir ? 2 : 1, isMobile: true, hasTouch: true }]]) {
    const { ctx, page } = await open(ctxOpts);
    const fl = await page.evaluate(() => {
      const A = cs2Sandbox, sim = A.sim;
      A.setPlaying(false);
      for (const seed of [4, 6, 3]) {
        A.S.seed = seed; A.rebuild({ probe: true });
        for (let i = 0; i < 64 * 40; i++) {
          if (!sim.step(1)) break;
          const st = sim.state({ paths: false });
          const g = (st.projectiles || []).find((q) => q.kind === 'flash' && q.t_left > 0.6 && q.t_left < 1.0);
          if (g) {
            // the figure's subject is the flash and its arc: select the thrower (or the nearest living player), centre the
            // view on the arc flown so far and zoom so that it spans about half the map's width; the seed field shows
            // the seed of the round on screen
            const near = st.players.filter((p) => p.alive).sort((a, b) => Math.hypot(a.x - g.x, a.y - g.y) - Math.hypot(b.x - g.x, b.y - g.y))[0];
            const thrower = st.players.find((p) => p.pid === g.by && p.alive) || near;
            const [x0, y0] = g.arc[0], cx = (x0 + g.x) / 2, cy = (y0 + g.y) / 2;
            A.view.centerOn(cx, cy, 1);
            const r = document.querySelector('#sandbox .sb-map').getBoundingClientRect(), [ax, ay] = A.view.worldToScreen(x0, y0), [bx, by] = A.view.worldToScreen(g.x, g.y);
            const zoom = Math.min(6, Math.max(2.5, 0.45 * Math.min(r.width, r.height) / Math.max(20, Math.hypot(bx - ax, by - ay))));
            A.select(thrower.pid); A.view.centerOn(cx, cy, zoom); A.S.dirty = true;
            document.querySelector('#sandbox .sb-seed').value = String(seed);
            return { seed, t: Math.round(sim.world.t * 100) / 100, kind: g.kind, team: g.team, by: g.by, sel: thrower.pid, zoom: Math.round(zoom * 100) / 100, arc: g.arc.length, t_left: Math.round(g.t_left * 100) / 100, pending: sim.world.nades.pending.length, n: st.projectiles.length };
          }
        }
      }
      return null;
    });
    check(`${tag}: a grenade in flight is in sim.state().projectiles with its arc`, fl && fl.arc === 9 && fl.n === fl.pending, JSON.stringify(fl));
    await waitFrames(page, 4);
    if (fl) {
      // the projectile is drawn: the pixel at its screen position is the flash's white fill
      const px = await page.evaluate(() => {
        const A = cs2Sandbox, cv = document.querySelector('#sandbox .sb-map'), r = cv.getBoundingClientRect(), k = cv.width / r.width;
        const g = A.S.st.projectiles.find((q) => q.kind === 'flash' && q.t_left > 0.5), [sx, sy] = A.view.worldToScreen(g.x, g.y);
        const d = cv.getContext('2d').getImageData(Math.round(sx * k), Math.round(sy * k), 1, 1).data;
        return [d[0], d[1], d[2]];
      });
      check(`${tag}: the grenade is drawn on the map`, px[0] > 220 && px[1] > 220 && px[2] > 220, JSON.stringify(px));
      if (shotsDir) {
        // the whole page on the desktop (the T / CT panels and the footer are not clipped); on the phone the header and the
        // map column down to the keyboard hint (the side cards follow below it)
        await page.evaluate(() => window.scrollTo(0, 0)); await sleep(300);
        const out = resolve(shotsDir, tag === 'desktop' ? 'sandbox_grenade.png' : 'sandbox_grenade_mobile.png');
        if (tag === 'desktop') await page.screenshot({ path: out, fullPage: true });
        else {
          const bottom = await page.evaluate(() => Math.ceil(document.querySelector('#sandbox .stage-col').getBoundingClientRect().bottom + window.scrollY + 12));
          await page.screenshot({ path: out, fullPage: true, clip: { x: 0, y: 0, width: 390, height: bottom } });
        }
      }
    }
    if (tag === 'desktop') {
      const st0 = await page.evaluate(() => { cs2Sandbox.setPlaying(false); const c = document.querySelector('#sandbox .o-cones'); c.focus(); return c.checked; });
      await page.keyboard.press(' ');
      const st1 = await page.evaluate(() => ({ playing: cs2Sandbox.S.playing, cones: document.querySelector('#sandbox .o-cones').checked }));
      check('Space on a focused checkbox toggles the checkbox, not play', !st1.playing && st1.cones !== st0, JSON.stringify(st1));
      await page.evaluate(() => { const c = document.querySelector('#sandbox .o-cones'); c.checked = true; c.blur(); document.body.focus(); });
      await page.keyboard.down(' ');
      for (let i = 0; i < 4; i++) await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true })));
      await page.keyboard.up(' ');
      check('a held Space (auto-repeat) toggles play once', await page.evaluate(() => cs2Sandbox.S.playing));
      await page.evaluate(() => cs2Sandbox.setPlaying(false));
      await page.focus('#sandbox .sb-seed'); await page.keyboard.type(' 12 ');
      check('typing in the seed field does not toggle play', !(await page.evaluate(() => cs2Sandbox.S.playing)));
      await page.evaluate(() => document.activeElement.blur());
      await page.evaluate(() => { location.hash = '#replay'; });
      await sleep(300);
      const hidden = await page.evaluate(() => ({ raf: cs2Sandbox.S.raf, playing: cs2Sandbox.S.playing }));
      const f0 = await page.evaluate(() => cs2Sandbox.perf.frames); await sleep(400);
      const f1 = await page.evaluate(() => cs2Sandbox.perf.frames);
      check('hiding the Sandbox stops its animation loop', hidden.raf === 0 && f1 === f0, `raf ${hidden.raf}, frames ${f0} -> ${f1}`);
      await page.evaluate(() => { location.hash = '#sandbox'; }); await sleep(200);
      const g0 = await page.evaluate(() => cs2Sandbox.perf.frames); await sleep(1000);
      const g1 = await page.evaluate(() => cs2Sandbox.perf.frames);
      const rate = await page.evaluate(() => new Promise((res) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 1000) requestAnimationFrame(f); else res(n); }; requestAnimationFrame(f); }));
      check('showing it again starts exactly one loop (frames per second <= the display rate)', g1 - g0 > 5 && g1 - g0 <= rate + 3, `${g1 - g0} sandbox frames, ${rate} display frames in 1 s`);
    }
    await ctx.close();
  }
  {
    const { ctx, page } = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: shotsDir ? 2 : 1, isMobile: true, hasTouch: true });
    await page.evaluate(() => { cs2Sandbox.S.sim.step(64 * 4); cs2Sandbox.select(0); cs2Sandbox.S.dirty = true; });
    await waitFrames(page, 4);
    const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, stage: document.querySelector('#sandbox .stage').getBoundingClientRect().width }));
    check('phone width (390 px): no horizontal overflow', ov.sw <= ov.cw + 1, `scrollWidth ${ov.sw} clientWidth ${ov.cw} stage ${Math.round(ov.stage)}`);
    await page.click('#sandbox .sb-mode [data-mode=edit]'); await waitFrames(page, 3);
    const ov2 = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    check('phone width, edit mode: no horizontal overflow', ov2.sw <= ov2.cw + 1, `scrollWidth ${ov2.sw}`);
    await page.click('#sandbox .sb-mode [data-mode=run]'); await waitFrames(page, 3);
    if (shotsDir) {
      await page.evaluate(() => { cs2Sandbox.S.sim.step(64 * 10); cs2Sandbox.select(0); cs2Sandbox.S.dirty = true; window.scrollTo(0, 0); });
      await waitFrames(page, 5);
      await page.screenshot({ path: resolve(shotsDir, 'sandbox_mobile.png'), fullPage: true });
    }
    await ctx.close();
  }

  // ---------------------------------------------------------------- 7. Full match mode (economy)
  {
    const { ctx, page } = await open();
    const hasOpt = await page.evaluate(() => [...document.querySelectorAll('#sandbox .sb-scn option')].some((o) => o.value === '__match'));
    check('scenario picker offers "Full match (economy)"', hasOpt);
    await page.selectOption('#sandbox .sb-scn', '__match');
    await waitFrames(page, 3);
    const m0 = await page.evaluate(() => {
      const c = document.querySelector('#sandbox .sb-match');
      const mp = cs2Sandbox.match;
      return { card: !c.hidden, active: mp.active, score: c.querySelector('.mm-score') ? c.querySelector('.mm-score').textContent : '', round: c.querySelector('.mm-round') ? c.querySelector('.mm-round').textContent : '',
        players: c.querySelectorAll('.mm-p').length, cls: [...c.querySelectorAll('.mm-cls')].map((e) => e.textContent), money: /\$800/.test(c.textContent), n: cs2Sandbox.sim.world.players.length };
    });
    check('match mode: scoreboard, round / half, 10 players with money and buys, pistol round', m0.card && m0.active && /0 : 0/.test(m0.score) && /Round 1/.test(m0.round) && /First half/.test(m0.round) && m0.players === 10 && m0.cls.every((c) => /pistol/.test(c)) && m0.money && m0.n === 10, JSON.stringify(m0));
    // play the round to its end (headless inside the page), then the money breakdown and the next round
    await page.evaluate(() => { cs2Sandbox.setPlaying(false); cs2Sandbox.sim.run({ until: 'end' }); cs2Sandbox.S.dirty = true; });
    await waitFrames(page, 3);
    const m1 = await page.evaluate(() => {
      const c = document.querySelector('#sandbox .sb-match');
      return { over: cs2Sandbox.S.over, banner: !document.querySelector('#sandbox .sb-banner').hidden, bannerTxt: document.querySelector('#sandbox .sb-banner').textContent,
        breakdown: c.querySelectorAll('.mm-br').length, h4: c.querySelector('h4').textContent, score: c.querySelector('.mm-score').textContent, next: document.querySelector('#sandbox .bn-next').textContent };
    });
    check('match mode: end of round shows the winner, the score and each player\'s money breakdown', m1.over && m1.banner && /wins round 1/.test(m1.bannerTxt) && m1.breakdown === 10 && /money breakdown/.test(m1.h4) && /(1 : 0|0 : 1)/.test(m1.score) && /Next round/.test(m1.next), JSON.stringify(m1));
    await page.click('#sandbox .bn-next');
    await waitFrames(page, 3);
    const m2 = await page.evaluate(() => {
      const c = document.querySelector('#sandbox .sb-match');
      return { over: cs2Sandbox.S.over, round: c.querySelector('.mm-round').textContent, cls: [...c.querySelectorAll('.mm-cls')].map((e) => e.textContent), playing: cs2Sandbox.S.playing, sub: [...c.querySelectorAll('.mm-sub')].map((e) => e.textContent) };
    });
    check('match mode: "Next round" starts round 2 with a measured buy decision', !m2.over && /Round 2/.test(m2.round) && m2.cls.every((c) => !/pistol/.test(c)) && m2.sub.some((t) => /%/.test(t)), JSON.stringify(m2));
    // automatic next round
    await page.evaluate(() => { document.querySelector('#sandbox .mm-auto').click(); cs2Sandbox.setPlaying(false); cs2Sandbox.sim.run({ until: 'end' }); });
    await sleep(3200); await waitFrames(page, 2);
    const m3 = await page.evaluate(() => ({ round: document.querySelector('#sandbox .mm-round').textContent, over: cs2Sandbox.S.over, playing: cs2Sandbox.S.playing }));
    check('match mode: "Next round automatically" goes on by itself', /Round 3/.test(m3.round) && !m3.over && m3.playing, JSON.stringify(m3));
    await page.evaluate(() => { document.querySelector('#sandbox .mm-auto').click(); cs2Sandbox.setPlaying(false); });
    if (shotsDir) {
      await page.evaluate(() => { cs2Sandbox.sim.step(64 * 30); cs2Sandbox.S.dirty = true; window.scrollTo(0, 0); });
      await waitFrames(page, 4); await sleep(200);
      await page.screenshot({ path: resolve(shotsDir, 'sandbox_match.png') });
    }
    // the editor stays for single scenarios
    await page.click('#sandbox .sb-mode [data-mode=edit]'); await waitFrames(page, 2);
    check('match mode: the editor is not opened during a match', await page.evaluate(() => cs2Sandbox.S.mode === 'run'));
    // back to a single scenario: the match panel goes away and the round is the scenario's
    await page.selectOption('#sandbox .sb-scn', 'full_round_rifles'); await waitFrames(page, 3);
    check('leaving match mode restores the single-round Sandbox', await page.evaluate(() => !cs2Sandbox.match.active && document.querySelector('#sandbox .sb-match').hidden && cs2Sandbox.S.scnName === 'full_round_rifles' && !document.querySelector('#sandbox .bn-replay').hidden));
    await ctx.close();
  }
  {
    const { ctx, page } = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: shotsDir ? 2 : 1, isMobile: true, hasTouch: true });
    await page.selectOption('#sandbox .sb-scn', '__match'); await waitFrames(page, 3);
    await page.evaluate(() => { cs2Sandbox.setPlaying(false); cs2Sandbox.sim.run({ until: 'end' }); cs2Sandbox.S.dirty = true; });
    await waitFrames(page, 3);
    const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    check('phone width (390 px), match mode: no horizontal overflow', ov.sw <= ov.cw + 1, `scrollWidth ${ov.sw} clientWidth ${ov.cw}`);
    if (shotsDir) {
      const y = await page.evaluate(() => { const r = document.querySelector('#sandbox .sb-match').getBoundingClientRect(); return r.top + window.scrollY; });
      await page.evaluate((yy) => window.scrollTo(0, yy - 8), y); await sleep(200);
      await page.screenshot({ path: resolve(shotsDir, 'sandbox_match_mobile.png') });
    }
    await ctx.close();
  }

  // ---------------------------------------------------------------- 6. no localStorage at all
  {
    const { ctx, page } = await open({}, () => {
      const boom = () => { throw new DOMException('denied', 'SecurityError'); };
      Object.defineProperty(window, 'localStorage', { get: boom, configurable: true });
    });
    await page.click('#sandbox .sb-mode [data-mode=edit]'); await waitFrames(page, 2);
    await page.evaluate(() => cs2Sandbox.select(0)); await page.keyboard.press('Delete'); await sleep(700);
    check('works without localStorage (edit + autosave do not throw)', await page.evaluate(() => cs2Sandbox.S.scn.players.length === 9 && /not saved/.test(document.querySelector('#sandbox .ed-save').textContent)));
    await ctx.close();
  }
} catch (e) { errors.push('[test] ' + (e && e.stack || e)); }
finally { await browser.close(); srv.kill(); }

const failed = results.filter((r) => !r.ok);
if (errors.length) console.error('errors:\n  ' + [...new Set(errors)].join('\n  '));
console.log(`\n${results.length - failed.length}/${results.length} checks passed, ${errors.length} console/page errors`);
process.exit(failed.length || errors.length ? 1 : 0);
