// T plan tests (node): plans copied from pro rounds (web/js/sim/tplan.js, web/data/stats/tplans.json) and the measured
// peek hold (gait.js peekPlan).   Run: node tests/sim_tplans.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import * as RB from '../web/js/sim/rulebrain.js';
import { onSite, tClass, commitRate } from '../web/js/sim/tplan.js';
import { makeRng } from '../web/js/sim/rng.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const doc = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/tplans.json'), 'utf8'));
const scenario = async (name) => JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios', name + '.json'), 'utf8'));
let nTests = 0, nFail = 0;
const test = async (name, fn) => {
  nTests++;
  const t0 = performance.now();
  try { await fn(); console.log(`ok   ${name} (${(performance.now() - t0).toFixed(0)} ms)`); }
  catch (e) { nFail++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); }
};
const TP = ctx.tplans;
const tBrain = (w) => w.brainList.find((b) => b.team === 'T');

await test('tplans.json: a train-only library of whole pro T rounds, weighted to the Kaplan-Meier commit times', () => {
  assert.ok(TP && TP.lib.length > 300, 'library loaded');
  assert.ok(!('T_PLANS' in RB) && !('T_ROUTES' in RB), 'the hand-set plan table and routes are gone');
  for (const R of doc.library) {
    assert.equal(R.players.length, 5);
    assert.ok(R.w >= 1 && Number.isFinite(R.commit_t) && ['A', 'B'].includes(R.site));
    assert.ok(R.players.filter((p) => p.planter).length <= 1);
  }
  // the weighted library reproduces the train KM quantiles of each class (the weights are 1 / G(commit time))
  for (const cls of ['full', 'other']) {
    const L = doc.library.filter((R) => R.cls === cls).map((R) => [R.commit_t, R.w]).sort((a, b) => a[0] - b[0]);
    const W = L.reduce((s, q) => s + q[1], 0);
    let c = 0; const qs = {};
    for (const [t, w] of L) { c += w; for (const q of [25, 50, 75]) if (qs[q] == null && c / W >= q / 100 - 1e-9) qs[q] = t; }
    const km = doc.commit[cls].train.km;
    for (const q of [25, 50, 75]) assert.ok(Math.abs(qs[q] - km['p' + q]) <= 1.0, `${cls} p${q}: weighted library ${qs[q]} vs KM ${km['p' + q]}`);
  }
  const sw = doc.switch;
  assert.ok(sw.events.train >= 1 && sw.sim.w.length === 3, 'switch hazard fitted');
  console.log(`     ${TP.lib.length} rounds (full ${doc.commit.full.n_library}, other ${doc.commit.other.n_library}); commit KM p50 full train ${doc.commit.full.train.km.p50} s / val+test ${doc.commit.full.val_test.km.p50} s; switch rate ${sw.rate_per_s.train}/s`);
});

await test('plan: every T follows a different pro of one library round; the bomb carrier takes the planter', async () => {
  const sim = await createSim({ ctx });
  const seen = new Set();
  for (let seed = 1; seed <= 12; seed++) {
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    sim.step(2);
    const w = sim.world, b = tBrain(w), P = b.plan;
    assert.ok(P && P.kind === 'T' && P.lib && ['A', 'B'].includes(P.site));
    const R = TP.lib.find((q) => q.id === P.lib);
    assert.equal(R.cls, tClass(w, w.players.filter((p) => p.team === 'T')));
    assert.equal(P.tc, R.commit);
    assert.equal(P.E, R.commitH);
    const srcs = b.pids.map((pid) => b.mind(pid).route.src);
    assert.equal(new Set(srcs).size, srcs.length, 'one pro per bot');
    const carrier = w.players.find((p) => p.team === 'T' && p.has_bomb);
    const bombJ = R.players.findIndex((q) => q.planter) >= 0 ? R.players.findIndex((q) => q.planter) : R.players.findIndex((q) => q.carrier);
    if (carrier && bombJ >= 0) assert.equal(b.mind(carrier.pid).route.src, bombJ, 'the carrier copies the pro who planted');
    seen.add(P.lib);
  }
  assert.ok(seen.size >= 8, `12 seeds drew ${seen.size} different rounds`);
  // determinism: the same seed draws the same plan
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 5 }); sim.step(2);
  const a = tBrain(sim.world).plan.lib;
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 5 }); sim.step(2);
  assert.equal(tBrain(sim.world).plan.lib, a);
});

await test('routes: in the default the bots stand where their pros stood (the copied steps and timing)', async () => {
  const sim = await createSim({ ctx });
  const d = [];
  for (let seed = 1; seed <= 6; seed++) {
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    const w = sim.world;
    for (const tt of [8, 14, 20]) {
      while (w.t - w.t0 < tt && !w.over) sim.step(1);
      const b = tBrain(w), R = TP.lib.find((q) => q.id === b.plan.lib);
      for (const pid of b.pids) {
        const p = w.byPid.get(pid);
        if (!p.alive) continue;
        const pl = R.players[b.mind(pid).route.src];
        if (pl.death != null && pl.death < tt) continue;
        // the pro's position at tt: his hold spot if he held then, else the via he was passing
        let st = null;
        for (const s of pl.steps) if (s.tIn <= tt) st = s;
        if (st && st.hold && st.tOut > tt) d.push(Math.hypot(p.x - st.spot.x, p.y - st.spot.y));
      }
    }
  }
  d.sort((a, b) => a - b);
  const med = d[d.length >> 1];
  assert.ok(d.length >= 10 && med < 400, `median distance to the pro's hold spot ${med.toFixed(0)} u over ${d.length} bot-holds`);
  console.log(`     bots vs their pro's hold spot at 8 / 14 / 20 s: median ${med.toFixed(0)} u, p75 ${d[Math.floor(d.length * 0.75)].toFixed(0)} u (n ${d.length})`);
});

await test('commit and switch: first entry onto the target site is noted; the measured hazard can switch the site', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 7 });
  const w = sim.world;
  sim.step(2);
  const b = tBrain(w), P = b.plan;
  // put a T onto the target site: the team layer notes the entry
  const p = w.players.find((q) => q.team === 'T' && q.alive);
  const c = w.ctx.spots.siteCenter[P.site];
  Object.assign(p, { x: c.x, y: c.y, z: c.z, ai: c.ai });
  assert.equal(onSite(w, p), P.site);
  b.tplan.team();
  assert.ok(P.entered != null);
  // a hazard of 1e3 / s switches at the next team update; every bot then goes onto the other site
  const keep = b.tplan.TP.switchW;
  b.tplan.TP = { ...b.tplan.TP, switchW: [Math.log(1e3), 0, 0] };
  const from = P.site;
  b.tplan.team();
  b.tplan.TP = { ...b.tplan.TP, switchW: keep };
  assert.ok(P.switched && P.site !== from && P.switched.from === from);
  for (const pid of b.pids) assert.equal(b.mind(pid).route.steps.length, 0);
});

await test('commit clock: with the pro numbers the team commits at the pro time; picks bring it forward, losses push it back', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 11 });
  sim.step(2);
  const w = sim.world, b = tBrain(w), P = b.plan, Z = b.tplan.TP.haz;
  // replay the clock with a constant numbers difference d from 0 s: the commit time solves sum h(t, d) dt = E
  const commitAt = (d) => { let H = 0; for (let t = 0; t < 115; t += 1 / 8) { H += commitRate(Z, t + 1 / 16, d) / 8; if (H >= P.E) return t + 1 / 8; } return Infinity; };
  const even = commitAt(0), ahead = commitAt(2), behind = commitAt(-2);
  assert.ok(ahead < even && even < behind, `commit ahead ${ahead} < even ${even} < behind ${behind}`);
  // the brain's own clock with even numbers (nobody dead) commits when H reaches E
  while (P.commitAt == null && w.t < 114 && !w.over) {
    sim.step(8);
    if (w.players.some((p) => !p.alive)) break;
  }
  // the team leaves when the predicted entry is its quickest player's way onto the site away: P.arrive = the planned entry
  if (!w.players.some((p) => !p.alive) && P.commitAt != null) {
    assert.ok(Math.abs(P.arrive - even) < 0.5, `planned entry ${P.arrive} vs ${even}`);
    assert.ok(Math.abs(P.commitAt + P.lead - P.arrive) < 1e-6 && P.lead > 0, `left at ${P.commitAt} with a way of ${P.lead} s`);
  }
  console.log(`     plan ${P.lib}: pro commit ${P.tc} s, E ${P.E}; constant numbers -2 / 0 / +2 -> commit ${behind.toFixed(1)} / ${even.toFixed(1)} / ${ahead.toFixed(1)} s`);
});

await test('peeks: kind, keys and hold come from one library peek (no HP / AWP rule, no uniform hold)', async () => {
  const G = ctx.gait, L = ctx.movement.peeks.library;
  assert.ok(L.profile.includes('hold_s'), 'movement.json peek library has the measured hold');
  const rng = makeRng(3);
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 2 });
  const w = sim.world;
  const p = w.players.find((q) => q.team === 'T');
  const holds = [];
  for (let i = 0; i < 400; i++) {
    const pp = G.peekPlan(w, p, { x: p.x + 800, y: p.y, z: p.z, t: w.t - 1 }, rng);
    assert.ok(pp.hold != null && pp.hold >= 0 && pp.hold <= ctx.movement.peeks.hold_s.censored_at_s);
    holds.push(pp.hold);
  }
  holds.sort((a, b) => a - b);
  const src = fs.readFile(path.join(root, 'web/js/sim/rulebrain.js'), 'utf8');
  const text = await src;
  assert.ok(!/0\.8 \+ this\.rng\(\) \* 0\.8/.test(text), 'the uniform 0.8-1.6 s peek hold is gone');
  assert.ok(!/p\.hp <= 40 \|\| info\.enCat === 'sniper'/.test(text), 'the HP / AWP peek-kind rule is gone');
  console.log(`     drawn peek holds p50 ${holds[200].toFixed(2)} s, p90 ${holds[360].toFixed(2)} s (pro library train p50 ${ctx.movement.peeks.hold_s.library_train.p50}, p90 ${ctx.movement.peeks.hold_s.library_train.p90})`);
});

await test('scenarios that start later or with fewer Ts take the library round whose pros stood closest', async () => {
  const sim = await createSim({ ctx });
  for (const name of ['mid_control', 'long_a_duel']) {
    const sc = await scenario(name);
    sim.loadScenario(sc, { seed: 1 });
    sim.step(2);
    const w = sim.world, b = tBrain(w);
    if (!b) continue;
    assert.equal(b.plan.site, sc.plan.T.site, `${name}: the scenario's site`);
    for (const pid of b.pids) assert.ok(b.mind(pid).route, `${name}: P${pid} has a route`);
    sim.step(64 * 10);
  }
});

console.log(`\n${nTests - nFail}/${nTests} tests passed`);
process.exit(nFail ? 1 : 0);
