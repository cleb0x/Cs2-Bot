// The measured post-plant, retake and defuse layer (docs/SIM.md "Post-plant, retake and defuse"): node tests/sim_postplant.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import { distField } from '../web/js/sim/ctplan.js';
import { reweightedComparison } from '../web/js/sim/ppmetrics.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const D = ctx.postplant.doc;
let n = 0, failed = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); n++; console.log(`ok   ${name} (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 3).join('\n     ')}`); }
}
const scenario = async (name) => JSON.parse(await fs.readFile(resolve(root, 'web/data/scenarios', name + '.json'), 'utf8'));

await test('fits on val + test: the hazards beat the constant and the former rules; the copies beat the former spots', async () => {
  for (const k of ['approach', 'defuse', 't_leave']) {
    const f = D[k].fit.by_split['val+test'];
    assert.ok(f.model > f.constant && f.model > f.old_rule, `${k}: ${JSON.stringify(f)}`);
    assert.equal(D[k].weights.length, D[k].features.length);
  }
  for (const dt of ['+5s', '+10s', '+20s', '+30s']) {
    const e = D.t_post.check.energy_score.test[dt];
    assert.ok(e.copy < e.old_rule, `T positions ${dt}: ${JSON.stringify(e)}`);
  }
  const s = D.staging_check;
  assert.ok(s.copy_error_p25_50_75[1] < s.old_rule_error_p25_50_75[1], JSON.stringify(s));
  // the CT save choice reads the same need: retake.json was refitted with this speed and time to the explosion
  assert.equal(ctx.retake.constants.speed, D.speed.v);
  assert.equal(ctx.retake.constants.explode_s, D.explode_s);
  // the defuser model is the one with the best train leave-one-match-out log-likelihood
  const L = D.defuser.train_lomo, best = Object.keys(L).sort((a, b) => L[b] - L[a])[0];
  assert.equal(D.defuser.features.join('+'), best === 'kit+closest+path' ? 'own_kit+closest+path_km' : { kit: 'own_kit', closest: 'closest', path: 'path_km', 'kit+path': 'own_kit+path_km' }[best]);
  console.log(`     approach val+test log-lik ${D.approach.fit.by_split['val+test'].model} (constant ${D.approach.fit.by_split['val+test'].constant}, former rule ${D.approach.fit.by_split['val+test'].old_rule}); defuse ${D.defuse.fit.by_split['val+test'].model} (${D.defuse.fit.by_split['val+test'].constant}, ${D.defuse.fit.by_split['val+test'].old_rule}); T leave ${D.t_leave.fit.by_split['val+test'].model} (${D.t_leave.fit.by_split['val+test'].constant}, ${D.t_leave.fit.by_split['val+test'].old_rule})`);
});

await test('the defuse need: path over the nav area graph / the measured speed + the defuse time', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('b_retake_2v3'), { seed: 1 });
  sim.step(9);
  const b = sim.world.brainList.find((x) => x.team === 'CT');
  const R = b.plan.retake;
  assert.ok(R && R.field, 'the retake has its path field');
  const F = distField(ctx.nav, [R.x, R.y, R.z]);
  const cts = sim.world.alive('CT');
  for (const p of cts) {
    const need = b.pp.need(R, [p]).time;
    const want = F[p.ai] / D.speed.v + (p.has_defuser ? sim.world.rules.defuseKit : sim.world.rules.defuseNoKit);
    assert.ok(Math.abs(need - want) < 1e-9, `${need} vs ${want}`);
  }
  // at the bomb: the defuse time alone (plus the path inside the bomb's area)
  const at = { ...cts[0], ai: ctx.nav.findArea(R.x, R.y, R.z), has_defuser: true };
  assert.ok(b.pp.need(R, [at]).time - sim.world.rules.defuseKit < 100 / D.speed.v);
  // stepping a 0.25 s hazard in two 1/8 s steps gives the same probability
  const h = 0.07, p8 = 1 - Math.pow(1 - h, 0.5);
  assert.ok(Math.abs(1 - (1 - p8) * (1 - p8) - h) < 1e-12);
});

await test('b_retake_2v3: CTs go in by the hazard, defuses start next to the bomb, Ts copy pro tracks and leave; deterministic', async () => {
  const sc = await scenario('b_retake_2v3');
  const sig = [];
  let goes = 0, starts = 0, dep = 0, defused = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 1]) {
    const sim = await createSim({ ctx });
    sim.loadScenario(sc, { seed });
    const w = sim.world;
    const alive0 = w.alive('T').map((p) => p.pid);
    const bad = [];
    w.hooks.push((wd) => {
      for (const p of wd.players) if (p.team === 'CT' && p.alive && p.defusing && Math.hypot(p.x - wd.bomb.x, p.y - wd.bomb.y) > 70) bad.push(`defusing ${Math.hypot(p.x - wd.bomb.x, p.y - wd.bomb.y).toFixed(0)} u away`);
    });
    sim.run();
    const ct = w.brainList.find((x) => x.team === 'CT'), tb = w.brainList.find((x) => x.team === 'T');
    assert.deepEqual(bad, []);
    for (const d of ct.pp.stats.defuse) { const p = w.byPid.get(d.pid); assert.ok(p.team === 'CT'); }
    goes += ct.pp.stats.approach.length; starts += ct.pp.stats.defuse.length; dep += tb.pp.stats.leave.length; defused += w.reason === 'bomb_defused';
    // every T that was alive at the start copied a track of the bomb's site (k nearest by his position at the plant)
    for (const pid of alive0) { const m = tb.minds.get(pid); assert.ok(m && m.pp, `T ${pid} has a post-plant copy`); }
    sig.push(JSON.stringify([w.winner, w.reason, Math.round(w.t * 64), ct.pp.stats, tb.pp.stats]));
  }
  assert.equal(sig[0], sig[6], 'same seed, same round');
  console.log(`     6 seeds: ${goes} CT approaches, ${starts} defuse starts, ${defused} defused, ${dep} T departures`);
  assert.ok(goes > 0 && dep > 0);
  // the same retake after the Ts are dead (the scoreboard says 0): the CTs go in and defuse in time
  const sc0 = JSON.parse(JSON.stringify(sc));
  for (const p of sc0.players) if (p.team === 'T') { p.alive = false; p.hp = 0; }
  let ok = 0;
  for (const seed of [1, 2, 3, 4]) {
    const sim = await createSim({ ctx });
    sim.loadScenario(sc0, { seed });
    sim.run();
    const ct = sim.world.brainList.find((x) => x.team === 'CT');
    assert.ok(ct.pp.stats.defuse.length > 0, `seed ${seed}: no defuse start`);
    ok += sim.world.reason === 'bomb_defused';
  }
  console.log(`     no T alive: ${ok} of 4 defused`);
  assert.ok(ok >= 3);
});

await test('T copy: at the plant each T copies one of the k pro Ts of the site nearest to his position (rounds that plant)', async () => {
  const sc = await scenario('full_round_rifles');
  let checked = 0, planted = 0;
  // the first full rounds that plant (which seeds plant changes with every other layer of the sim)
  for (let seed = 1; seed <= 40 && planted < 3; seed++) {
    const sim = await createSim({ ctx });
    sim.loadScenario(sc, { seed });
    const w = sim.world;
    let at = null;
    while (!w.over && w.t < 200) {
      sim.step(1);
      if (w.bomb.state === 'planted' && !at) at = new Map(w.alive('T').map((p) => [p.pid, { x: p.x, y: p.y, z: p.z }]));
      if (at && w.tick % 8 === 0) break;
    }
    if (!at) continue;
    planted++;
    sim.step(16);
    const tb = w.brainList.find((x) => x.team === 'T');
    const lib = D.t_post.library[w.bomb.site];
    for (const [pid, p0] of at) {
      const m = tb.minds.get(pid);
      if (!m || !m.pp || !m.pp.st.length) continue;
      const near = lib.map((e) => [Math.hypot(e.p0[0] - p0.x, e.p0[1] - p0.y) + Math.abs(e.p0[2] - p0.z) * 2, e]).sort((a, b) => a[0] - b[0]).slice(0, D.t_post.k + 3);
      const s0 = m.pp.st[0];
      assert.ok(near.some(([, e]) => e.st.length && Math.hypot(e.st[0][0] - s0.x, e.st[0][1] - s0.y) < 310), `T ${pid}: copied station not from a near pro`);
      checked++;
    }
  }
  console.log(`     ${checked} copies checked in ${planted} planted rounds`);
  assert.ok(checked > 0);
});

await test('the hold history runs from the round\'s start: at the plant it covers the last 2 s, so holding() is defined at once', async () => {
  // the pros' online hold (build_postplant.py online_hold) runs over the whole round; when the history began at the plant
  // nobody was holding for its first 2 s, and the approach and T leave hazards could not fire then
  const sc = await scenario('full_round_rifles');
  const H0 = ctx.postplant.hold.window_s;
  let planted = 0, players = 0, holding = 0;
  for (let seed = 1; seed <= 40 && planted < 3; seed++) {
    const sim = await createSim({ ctx });
    sim.loadScenario(sc, { seed });
    const w = sim.world;
    while (!w.over && w.t < 200 && w.bomb.state !== 'planted') sim.step(1);
    if (w.bomb.state !== 'planted' || w.over) continue;
    planted++;
    sim.step(9);   // past the next 8 Hz team layer of both brains
    for (const b of w.brainList) {
      for (const pid of b.pids) {
        const p = w.byPid.get(pid);
        if (!p.alive) continue;
        const H = b.pp.hist.get(pid);
        assert.ok(H && H[0] <= w.t - H0 + 1e-6, `${b.team} ${pid}: history from ${H && H[0]} at t ${w.t}`);
        players++; holding += b.pp.holding(p);
      }
    }
  }
  console.log(`     ${planted} plants: ${players} players with 2 s of history at the plant, ${holding} of them holding`);
  assert.ok(planted > 0 && players > 0);
});

await test('pros reweighted to the bots\' alive counts at the plant (thin cells pool the same CT count)', async () => {
  const z = { never: 0, save: 0, defused: 0, exploded: 0, ct_killed: 0, deaths_T: 0, deaths_CT: 0 };
  const byAlive = { '2-3': { ...z, n: 10, never: 0.5 }, '2-4': { ...z, n: 2, never: 1 }, '1-3': { ...z, n: 4, never: 0.25 } };
  const rec = (CT, T, start) => ({ plant: { CT, T }, start, reason: 'bomb_exploded', diag: { save: false }, post: { T: 0, CT: 1 } });
  const out = reweightedComparison([rec(2, 3, null), rec(2, 4, 5), rec(1, 3, null), rec(0, 3, null), { plant: null }], byAlive);
  assert.equal(out.rounds, 3);
  // 2-3: 0.5; 2-4 has 2 rounds < 3, so the 2-CT cells pool: (10 x 0.5 + 2 x 1) / 12; 1-3: 0.25
  assert.ok(Math.abs(out.pro_reweighted.never - (0.5 + 7 / 12 + 0.25) / 3) < 1e-3);
  assert.equal(out.bots.never, 0.667);
  assert.equal(out.bots.exploded, 1);
  assert.equal(out.bots.deaths_CT, 1);
});

await test('save spots: a saver goes to the last position of one of the k pro savers nearest to him', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 3 });
  sim.step(2);
  const w = sim.world;
  const near = (L, k, p) => L.map((e) => [Math.hypot(e[0] - p.x, e[1] - p.y) + Math.abs(e[2] - p.z) * 2, e]).sort((a, b) => a[0] - b[0]).slice(0, k).map(([, e]) => e);
  for (const [team, L, k, f] of [['T', D.t_save.library, D.t_save.k, (b, p) => b.pp.tSaveSpot(p)], ['CT', D.ct_save.library.A, D.ct_save.k, (b, p) => b.pp.ctSaveSpot(p, 'A')]]) {
    const b = w.brainList.find((x) => x.team === team);
    for (const p of w.alive(team)) {
      const s = f(b, p);
      assert.ok(s && near(L, k, p).some((e) => Math.hypot(s.x - e[3], s.y - e[4]) < 310), `${team} ${p.pid}: ${JSON.stringify(s)}`);
    }
  }
  assert.ok(D.t_save.energy_val_test.copy < D.t_save.energy_val_test.old_spawn_spot && D.ct_save.energy_val_test.copy < D.ct_save.energy_val_test.old_rule);
});

await test('no wallhack after the plant: the post-plant layer reads enemies only through the team memory', async () => {
  const SENSITIVE = new Set(['x', 'y', 'z', 'vx', 'vy', 'vz', 'yaw', 'pitch', 'hp', 'armor', 'weapon_id', 'ai', 'has_bomb', 'has_defuser', 'defusing']);
  let reads = 0, ticks = 0;
  const violations = [];
  const runs = [['b_retake_2v3', 1], ['b_retake_2v3', 2], ['full_round_rifles', 2], ['full_round_rifles', 7]];   // full rounds that plant
  for (const [name, seed] of runs) {
    const sim = await createSim({ ctx });
    sim.loadScenario(await scenario(name), { seed });
    const w = sim.world;
    for (const b of w.brainList) {
      const orig = b.tick.bind(b);
      b.tick = (wd, team) => {
        const mem = wd.memory[b.team];
        const realPlayers = wd.players, realById = wd.byPid;
        const wrap = (p) => (p.team === b.team ? p : new Proxy(p, { get(o, k) {
          if (SENSITIVE.has(k) && wd.bomb.state === 'planted') {
            reads++;
            const e = mem.enemies.get(o.pid);
            if (!e || !e.seen_by.length) violations.push(`${name} ${seed} t ${wd.t.toFixed(2)}: ${b.team} brain read ${String(k)} of unseen enemy ${o.pid}`);
          }
          return o[k];
        } }));
        const proxied = realPlayers.map(wrap);
        wd.players = proxied; wd.byPid = new Map(proxied.map((p) => [p.pid, p]));
        if (wd.bomb.state === 'planted') ticks++;
        try { orig(wd, team); } finally { wd.players = realPlayers; wd.byPid = realById; }
      };
    }
    sim.run();
  }
  console.log(`     ${ticks} brain ticks after the plant, ${reads} enemy-state reads (all while seen)`);
  assert.ok(ticks > 1000);
  assert.deepEqual(violations.slice(0, 5), []);
});

await test('post-plant throws land at a pro landing point, thrown from near the pro release point', async () => {
  let thrown = 0;
  const bad = [];
  // the hazards made certain (bias +10) so that every bot with a grenade near a pro release point throws after the plant
  const K = D.throws.kinds, saved = Object.fromEntries(Object.keys(K).map((k) => [k, K[k].weights.slice()]));
  for (const k in K) K[k].weights[0] = 10;
  // two retake scenarios and the first four full rounds (seeds 2, 7, 10, 13, then 1, 3, 4, ...) that have a plant: which
  // seeds plant depends on every measured input, so fixed seeds can all end before a plant
  const runs = [['b_retake_2v3', 1], ['b_retake_2v3', 2], ...[2, 7, 10, 13, 1, 3, 4, 5, 6, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20].map((sd) => ['full_round_rifles', sd])];
  let planted = 0;
  for (const [name, seed] of runs) {
    if (name === 'full_round_rifles' && planted >= 4) break;
    const sim = await createSim({ ctx });
    sim.loadScenario(await scenario(name), { seed });
    const w = sim.world;
    for (const b of w.brainList) {
      const u = b.util, orig = u._throw.bind(u);
      u._throw = (p, kind, L, why) => {
        if (why === 'post') {
          const lib = D.throws.library[kind][p.team][w.bomb.site];
          const e = lib.find((q) => q[3] === L.x && q[4] === L.y && q[5] === L.z);
          if (!e) bad.push(`${kind} at ${L.x},${L.y} is not a library landing`);
          else if (Math.hypot(e[0] - p.x, e[1] - p.y) > 700) bad.push(`${kind} released ${Math.hypot(e[0] - p.x, e[1] - p.y).toFixed(0)} u from the pro release`);
          thrown++;
        }
        return orig(p, kind, L, why);
      };
    }
    sim.run();
    if (name === 'full_round_rifles' && w.bomb.planted_t != null) planted++;
  }
  for (const k in K) K[k].weights = saved[k];
  console.log(`     ${thrown} post-plant throws checked (${planted} full rounds with a plant)`);
  assert.ok(thrown > 0);
  assert.deepEqual(bad, []);
});

await test('performance: rule-brain cost after the plant < 0.5 ms per tick', async () => {
  const sim = await createSim({ ctx });
  let brainMs = 0, ticks = 0;
  for (const seed of [1, 2, 3]) {
    sim.loadScenario(await scenario('b_retake_2v3'), { seed });
    for (const b of sim.world.brainList) {
      const orig = b.tick.bind(b);
      b.tick = (wd, team) => { const t0 = performance.now(); orig(wd, team); brainMs += performance.now() - t0; };
    }
    while (!sim.world.over) { sim.step(1); ticks++; }
  }
  const per = brainMs / ticks;
  console.log(`     ${ticks} ticks, rule brains ${per.toFixed(3)} ms per tick`);
  assert.ok(per < 0.5, `${per} ms`);
});

console.log(`\n${n} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
