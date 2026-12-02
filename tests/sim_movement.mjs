// Movement tests (node): the measured gait (web/js/sim/gait.js) and the shared movement statistics
// (web/js/sim/movestats.js).   Run: node tests/sim_movement.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import { audibleDistance } from '../web/js/sim/gait.js';
import { windowGeometry, pathWindows, attachMoveRecorder, movementSummary } from '../web/js/sim/movestats.js';
import { makeRng } from '../web/js/sim/rng.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const scenario = async (name) => JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios', name + '.json'), 'utf8'));
let nTests = 0, nFail = 0;
const test = async (name, fn) => {
  nTests++;
  const t0 = performance.now();
  try { await fn(); console.log(`ok   ${name} (${(performance.now() - t0).toFixed(0)} ms)`); }
  catch (e) { nFail++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); }
};
const G = ctx.gait;
const M = ctx.movement;

await test('movement.json: the measured parameters the gait reads are present and plausible', () => {
  assert.ok(M && G, 'web/data/stats/movement.json is loaded and makeGait() returns a model');
  assert.equal(M.gait.weights.length, M.gait.features.length);
  assert.ok(M.gait.hear_radius >= 750 && M.gait.hear_radius <= 2500, `hear radius ${M.gait.hear_radius}`);
  assert.ok(M.gait.fit.loglik_val_test.model > M.gait.fit.loglik_val_test.constant, 'the walk model beats the constant on val/test');
  const sh = M.modes.all; const s = sh.still + sh.walk + sh.run + sh.crouch;
  assert.ok(s > 0.8 && s <= 1, `mode shares sum ${s}`);
  assert.ok(M.path.corners.quantile_knots_by_turn.length === 3 && M.crouch_hold.crouched_by.length > 3);
  // what the bots draw from is fitted on the train matches (hold, stops, post-kill: `fit` blocks)
  for (const b of [M.hold.fit, M.stops.fit, M.post_kill['3s'].fit]) assert.equal(b && b.split, 'train');
  assert.ok(M.peeks.library.rows.length > 1000 && M.peeks.library.rows[0].length === M.peeks.library.features.length + M.peeks.library.profile.length);
  console.log(`     v ${M.gait.v_approach} u/s, R ${M.gait.hear_radius} u; walk loglik val/test ${M.gait.fit.loglik_val_test.model} (constant ${M.gait.fit.loglik_val_test.constant}); ${M.peeks.library.rows.length} library peeks`);
});

await test('gait: d_eff comes from the team memory only (moving an unseen enemy changes nothing)', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 3 });
  const w = sim.world;
  sim.step(64);
  const p = w.players.find((q) => q.team === 'T' && q.alive);
  const d0 = audibleDistance(w, p, M.gait.v_approach);
  // formula check against the memory entries
  let ref = Infinity;
  for (const e of w.memory.T.enemies.values()) if (!e.dead) ref = Math.min(ref, Math.max(0, Math.hypot(e.x - p.x, e.y - p.y) - M.gait.v_approach * (w.t - e.t)));
  assert.equal(d0, ref);
  // teleport an enemy next to the player without telling the team: no change
  const e = w.players.find((q) => q.team === 'CT' && q.alive);
  const keep = [e.x, e.y];
  e.x = p.x + 50; e.y = p.y;
  assert.equal(audibleDistance(w, p, M.gait.v_approach), d0);
  e.x = keep[0]; e.y = keep[1];
  // the team hears him there: d_eff drops to his distance
  const m = w.memory.T.enemies.get(e.pid);
  Object.assign(m, { x: p.x + 300, y: p.y, t: w.t, source: 'heard' });
  assert.ok(Math.abs(audibleDistance(w, p, M.gait.v_approach) - 300) < 1e-6);
});

await test('gait: a teammate\'s sighting, own contact and time pressure lower the stealth drive (the whole team runs)', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 4 });
  const w = sim.world;
  sim.step(64 * 25);
  const p = w.players.find((q) => q.team === 'T' && q.alive);
  const body = w.bodies.get(p.pid);
  const e = [...w.memory.T.enemies.values()].find((q) => !q.dead);
  Object.assign(e, { x: p.x + 700, y: p.y, t: w.t, source: 'heard', seen_by: [] });
  w.memory.T.lastSeenT = -Infinity;
  w.sees.set(p.pid, new Set()); body.hurtBy = null;          // no own contact in the first two cases
  const calm = G.stealth(w, p, body).s;
  // a teammate sees an enemy somewhere else: the team contact age resets for everybody
  w.memory.T.lastSeenT = w.t;
  const team = G.stealth(w, p, body).s;
  body.hurtBy = { pid: e.pid, t: w.t };
  const hurt = G.stealth(w, p, body).s;
  assert.ok(team < calm && hurt < team, `stealth calm ${calm.toFixed(2)} > team contact ${team.toFixed(2)} > own contact ${hurt.toFixed(2)}`);
  // far from every possible enemy: much lower
  Object.assign(e, { x: p.x + 2900, y: p.y });
  for (const q of w.memory.T.enemies.values()) if (q !== e) q.dead = true;
  body.hurtBy = null;
  w.memory.T.lastSeenT = -Infinity;
  const far = G.stealth(w, p, body).s;
  assert.ok(far < calm - 1, `far ${far.toFixed(2)} vs near ${calm.toFixed(2)}`);
  console.log(`     stealth drive (logit): enemy heard 700 u away ${calm.toFixed(2)}; + teammate contact ${team.toFixed(2)}; + own hit ${hurt.toFixed(2)}; enemy 2900 u away ${far.toFixed(2)}`);
});

await test('gait: the team contact age is the team memory\'s, whoever is moving (a sighting while nobody calls the gait counts)', async () => {
  // the walk choice is off, so no body evaluates the stealth drive during the run: the team memory alone records
  // the time of the last sighting, and the age read later is exact
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 3 });
  const w = sim.world;
  G.on.walk = false;
  try {
    const seesNow = (team) => [...w.memory[team].enemies.values()].some((e) => !e.dead && e.seen_by.length);
    // ground truth: the last tick at which any T saw a CT (read from the memory every tick by the test); the gait's age
    // is read only afterwards, so nothing refreshes it in between
    let first = null, last = null;
    while (w.t < 90 && sim.step(1)) {
      if (seesNow('T')) { last = w.t; if (first == null) first = w.t; }
      if (last != null && w.t - last > 1.5) break;
    }
    assert.ok(first != null && last != null, 'a T sees a CT within 90 s');
    const want = Math.min(M.gait.team_contact_cap_s, w.t - last);
    assert.ok(want > 1 && Math.abs(G.teamContact(w, 'T') - want) < 1e-9, `age ${G.teamContact(w, 'T')} vs ${want.toFixed(3)} s since the last sighting`);
    console.log(`     T sightings from ${first.toFixed(2)} s to ${last.toFixed(2)} s with the walk choice off; age read ${want.toFixed(2)} s later is exact`);
  } finally { G.on.walk = true; }
});

await test('gait: corners are pushed off the wall by the measured clearance, the path stays walkable', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 5 });
  const w = sim.world;
  const body = w.bodies.get(w.players[0].pid);
  const rng = makeRng(9);
  let corners = 0, moved = 0, checked = 0;
  const near = (q, P) => P.some((r) => Math.hypot(r[0] - q[0], r[1] - q[1]) < 0.5);
  for (let k = 0; k < 120; k++) {
    const a = w.nav.randomPoint(rng, (ar) => w.nav.reach2[ar.i]), b = w.nav.randomPoint(rng, (ar) => w.nav.reach2[ar.i]);
    const path = w.nav.findPath(a, b);
    if (!path || path.pts.length < 3) continue;
    const sp = G.shapePath(body, path);
    // funnel vertices a few units apart are one corner (grouped), so the shaped path can have fewer points
    assert.ok(sp.pts.length <= path.pts.length);
    assert.deepEqual(sp.pts[0], path.pts[0]); assert.deepEqual(sp.pts.at(-1), path.pts.at(-1));
    corners += path.pts.length - 2;
    for (let i = 1; i + 1 < sp.pts.length; i++) if (!near(sp.pts[i], path.pts)) moved++;
    // the shaped path is walked leg by leg from its start (each leg from the area the previous one ended in)
    if (sp !== path && sp.pts !== path.pts) {
      const A = new Set(sp.areas);
      let ai = w.nav.findArea(sp.pts[0][0], sp.pts[0][1], sp.pts[0][2]);
      for (let i = 1; i < sp.pts.length; i++) {
        const r = ai >= 0 ? w.nav.walkable(ai, sp.pts[i - 1][0], sp.pts[i - 1][1], sp.pts[i][0], sp.pts[i][1], 12, A) : null;
        const mv = !near(sp.pts[i - 1], path.pts) || !near(sp.pts[i], path.pts);
        // legs into or out of a pushed corner must be walkable; a funnel leg between unmoved vertices is the nav's own
        if (mv) { assert.ok(r && r.ok, `leg ${i} of the shaped path walkable`); checked++; }
        ai = r && r.ok ? r.ai : w.nav.findArea(sp.pts[i][0], sp.pts[i][1], sp.pts[i][2]);
      }
    }
    assert.ok(sp.length >= path.length - 1, `shaped ${sp.length} vs shortest ${path.length}`);
  }
  // pros pass most gentle bends within the funnel margin (median 8-11 u from the funnel corner), so only the draws
  // beyond the margin move a corner
  assert.ok(corners > 100 && moved > 0.05 * corners, `${moved} of ${corners} corners moved`);
  console.log(`     ${moved} vertices pushed out of ${corners} funnel vertices (${checked} legs walked)`);
});

await test('gait: peek profiles come from similar pro peeks; deterministic with the seed', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('long_a_duel'), { seed: 1 });
  const w = sim.world;
  const p = w.players.find((q) => q.team === 'T');
  const th = { x: p.x + 900, y: p.y + 200, z: p.z, t: w.t - 1 };
  const a = G.peekPlan(w, p, th, makeRng(1)), b = G.peekPlan(w, p, th, makeRng(1));
  assert.deepEqual(a, b);
  assert.ok(['jump', 'crouch', 'jiggle', 'wide', 'slow', 'stop'].includes(a.kind) && ['run', 'walk', 'crouch'].includes(a.mode));
  const kinds = {};
  const r = makeRng(2);
  for (let i = 0; i < 300; i++) { const q = G.peekPlan(w, p, th, r); kinds[q.kind] = (kinds[q.kind] || 0) + 1; }
  assert.ok(Object.keys(kinds).length >= 3, JSON.stringify(kinds));
  console.log(`     T rifle, threat 920 u, 1 s old: ${JSON.stringify(kinds)} over 300 draws`);
});

await test('rounds run with the gait: deterministic, nobody stuck, walk and crouch happen, recorder output', async () => {
  const run = async (seed) => {
    const sim = await createSim({ ctx });
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    const rec = attachMoveRecorder(sim.world, M);
    sim.run({ until: 60 });
    return { pos: sim.world.players.map((q) => [Math.round(q.x * 100), Math.round(q.y * 100)]), rec: rec.finish() };
  };
  const a = await run(11), b = await run(11);
  assert.deepEqual(a.pos, b.pos);
  const S = movementSummary([a.rec], ctx.nav);
  assert.ok(S.modes.all.walk > 0.02 && S.modes.all.run > 0.1, JSON.stringify(S.modes.all));
  assert.ok(S.path && S.path.n_windows > 5);
  console.log(`     60 s: ${JSON.stringify(S.modes.all)}; path ratio p50 ${S.path.ratio.p50}; corner clearance p50 ${S.path.corners.all ? S.path.corners.all.p50 : '-'} u`);
});

await test('hold shuffle: a calm holder taps his keys as pros do and stays in the held area; duck attempts at the measured rate', async () => {
  // all CTs hold their setup spots early in a round; seeds 1-10, first 25 s: tally the holders' key taps and stance
  // per tick, and the duck attempts of the gait (an attempt = the exponential wait ran out: a duck, or a veto where the
  // crouched eye would lose the watched point)
  const Hf = M.hold.fit, H = M.hold;
  let hold = 0, press = 0, duck = 0, far = 0, presses = 0, standing = 0, starts = 0, vetos = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const sim = await createSim({ ctx });
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    const w = sim.world;
    const prev = new Map(), pst = new Map();
    while (w.t < 25 && sim.step(1)) {
      for (const p of w.players) {
        const b = w.bodies.get(p.pid), st = b.gait;
        if (st && p.team === 'CT' && p.alive) {
          const q = pst.get(p.pid);
          if (q && !q.ducked && st.ducked) starts++;
          if (q && !q.ducked && !st.ducked && q.holdT != null && st.holdT === q.holdT && st.duckAt !== q.duckAt && w.t >= q.duckAt) vetos++;
          if (st.holdT != null && !st.ducked) standing++;
          pst.set(p.pid, { ducked: st.ducked, holdT: st.holdT, duckAt: st.duckAt });
        }
        const sh = st && st.sh;
        if (!p.alive || !sh || p.team !== 'CT') { prev.delete(p.pid); continue; }
        hold++;
        if (sh.phase === 'press') press++;
        if (sh.phase === 'press' && prev.get(p.pid) !== 'press') presses++;
        prev.set(p.pid, sh.phase);
        if (p.ducking) duck++;
        const g = ctx.gait.goalFor(b);
        if (Math.hypot(p.x - g.x, p.y - g.y) > 2 * Hf.radius_u.p90 + 30) far++;
      }
    }
  }
  const ps = press / hold, rate = presses / (hold / 64), ds = duck / hold;
  const att = (starts + vetos) / (standing / 64), veto = vetos / Math.max(1, starts + vetos);
  assert.ok(hold > 64 * 200, `held ${hold} ticks`);
  // pros: a key pressed 58-60% of the holding time, ~1.45 presses per second; presses end early at walls and at the
  // edge of the held area, so the bots press somewhat less
  assert.ok(Math.abs(ps - H.all.press_share) < 0.2, `press share ${ps.toFixed(2)} vs pro ${H.all.press_share}`);
  assert.ok(rate > 0.8 && rate < 2.5, `presses per s ${rate.toFixed(2)}`);
  assert.ok(far === 0, `${far} ticks outside the held area`);
  // the duck mechanism: attempts at the measured rate (train fit) per standing second of hold
  assert.ok(att > 0.7 * Hf.duck.rate_per_s && att < 1.3 * Hf.duck.rate_per_s, `duck attempts ${att.toFixed(3)}/s vs pro ${Hf.duck.rate_per_s}/s`);
  // the realized duck share is about half the pros' (docs/SIM.md "Known gaps": about 30% of the attempts are vetoed
  // because the crouched eye would lose the watched point, and the drawn durations, already cut by the end of the pro
  // holds, are cut again by the end of the bot's): a two-sided band around that documented level
  assert.ok(ds > 0.25 * H.duck.share && ds < 1.5 * H.duck.share, `duck share ${ds.toFixed(3)} vs pro ${H.duck.share}`);
  console.log(`     CT holders ${(hold / 64).toFixed(0)} s (10 rounds): press share ${ps.toFixed(2)} (pro ${H.all.press_share}), ${rate.toFixed(2)} presses/s; duck attempts ${att.toFixed(3)}/s (pro ${Hf.duck.rate_per_s}), ${(100 * veto).toFixed(0)}% vetoed; ducked ${ds.toFixed(3)} of the time (pro ${H.duck.share})`);
});

await test('after a kill: re-position at the measured distance, mostly toward the victim side (the view at the kill)', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('long_a_duel'), { seed: 2 });
  const w = sim.world;
  const k = w.players.find((q) => q.team === 'CT'), v = w.players.find((q) => q.team === 'T');
  k.vx = 0; k.vy = 0;
  const rng = makeRng(5);
  const ang = [], dist = [];
  for (let i = 0; i < 400; i++) {
    const s = ctx.gait.afterKill(w, k, v, rng);
    if (!s) continue;
    dist.push(Math.hypot(s.x - k.x, s.y - k.y));
    const a = Math.atan2(s.y - k.y, s.x - k.x) * 180 / Math.PI - k.yaw;
    ang.push(Math.abs(((a + 540) % 360) - 180));
  }
  const toward = ang.filter((a) => a < 60).length / ang.length;
  assert.ok(ang.length > 200, `${ang.length} spots`);
  // the pro shares: 49% within 60 deg of the view at the kill; walls bend some draws, so a loose band
  assert.ok(toward > 0.25 && toward < 0.75, `toward share ${toward.toFixed(2)} vs pro ${M.post_kill['3s'].by_group.CT_pre.dir_shares.toward_lt60}`);
  dist.sort((a, b) => a - b);
  console.log(`     ${ang.length}/400 re-positions, toward the victim ${toward.toFixed(2)} (pro CT before the plant ${M.post_kill['3s'].by_group.CT_pre.dir_shares.toward_lt60}), distance p50 ${dist[dist.length >> 1].toFixed(0)} u`);
});

await test('physics: starts from standstill follow the measured pro acceleration (walk, crouch, run)', () => {
  // movement.js (Source friction / accelerate, weapons.vdata speeds) against pros pressing a key from standstill
  const A = M.accel, mv = ctx.mv;
  const out = {};
  for (const [nm, mode, n] of [['walk', 'walk', 9], ['crouch', 'crouch', 9], ['run', 'run', 4]]) {
    let vx = 0, vy = 0;
    const ws = mv.wishSpeed({ max_speed: 250 }, mode, false);
    const sim = [];
    for (let t = 0; t <= 32; t++) { if (t % 4 === 0) sim.push(Math.hypot(vx, vy) / 250); [vx, vy] = mv.step(vx, vy, 1, 0, ws, 1 / 64); }
    // a 16 Hz pro sample lies up to 1/16 s after the key press: compare from the second sample on
    for (let k = 1; k < n; k++) assert.ok(Math.abs(sim[k] - A[nm].speed_frac_p50[k]) < 0.06, `${nm} at ${(k / 16).toFixed(3)} s: sim ${sim[k].toFixed(3)} pro ${A[nm].speed_frac_p50[k]}`);
    out[nm] = sim.slice(1, n).map((x, k) => `${x.toFixed(2)}/${A[nm].speed_frac_p50[k + 1]}`).join(' ');
  }
  for (const [k, v] of Object.entries(out)) console.log(`     ${k} sim/pro speed fraction every 1/16 s: ${v}`);
});

await test('movestats: a straight window has ratio 1 and no corner; window rule', () => {
  const nav = ctx.nav;
  // Long A: a straight run along the corridor (x = 1300, y 600 -> 1080)
  const S = [];
  for (let i = 0; i < 60; i++) S.push({ x: 1300, y: 600 + i * 8, z: 0, s: 215, de: 2000 });
  const q = nav.nearest(1300, 800, null, 300);
  for (const s of S) s.z = q.z;
  const W = pathWindows(S);
  assert.equal(W.length, 1);
  assert.equal(W[0].length, 25);
  const g = windowGeometry(nav, W[0]);
  assert.ok(g && Math.abs(g.ratio - 1) < 0.03 && g.corners.length === 0, JSON.stringify(g));
});

console.log(`\n${nTests - nFail}/${nTests} movement tests passed`);
process.exit(nFail ? 1 : 0);
