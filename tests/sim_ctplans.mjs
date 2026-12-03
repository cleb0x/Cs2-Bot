// The measured CT plan layer and throw choices (docs/SIM.md "CT plan layer (measured)"): node tests/sim_ctplans.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import { distField, viewOf, winProb, siteDist, makeCtPlans } from '../web/js/sim/ctplan.js';
import { reactiveTarget, teamClass } from '../web/js/sim/throws.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const D = ctx.ctplans.doc;
let n = 0, failed = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); n++; console.log(`ok   ${name} (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 3).join('\n     ')}`); }
}
const scenario = async (name) => JSON.parse(await fs.readFile(resolve(root, 'web/data/scenarios', name + '.json'), 'utf8'));

await test('fits: every hazard beats the constant on val / test, the rotation hazard beats the old score rule, win beats the old heuristic', async () => {
  for (const nm of ['val', 'test']) {
    const r = D.rotation.fit.by_split[nm];
    assert.ok(r.model > r.old_score_rule && r.old_score_rule > r.constant, `rotation ${nm}: ${JSON.stringify(r)}`);
    const l = D.leave.fit.by_split[nm];
    assert.ok(l.model > l.constant, `leave ${nm}`);
    for (const k of ['flash', 'he', 'molotov']) { const q = D.throws.kinds[k].fit.by_split[nm]; assert.ok(q.model > q.constant, `${k} ${nm}`); }
  }
  const W = D.display.win.fit.loglik_val_test, S = D.display.survive.fit.loglik_val_test;
  assert.ok(W.model > W.old_heuristic && W.old_heuristic > W.constant, JSON.stringify(W));
  assert.ok(S.model > S.constant);
  // the set-up library predicts held-out set-ups better than the old hand-set table
  for (const nm of ['val', 'test']) assert.ok(D.setups.check_val_test[nm].pooled > D.setups.check_val_test[nm].old_table);
  // the library is drawn by the CTs' buy class: it predicts held-out set-ups and planned throws better than the pooled one
  for (const nm of ['val', 'test']) {
    const c = D.setups.check_val_test[nm];
    assert.ok(c.by_class > c.pooled && c.throw_plan_by_class > c.throw_plan_pooled, `${nm}: ${JSON.stringify(c)}`);
  }
  console.log(`     rotation val/test log-lik ${D.rotation.fit.loglik_val_test.model} (old rule ${D.rotation.fit.loglik_val_test.old_score_rule}, constant ${D.rotation.fit.loglik_val_test.constant})`);
});

await test('path distance fields: the sim builds the same fields as the measurement (nav area graph)', async () => {
  const A = distField(ctx.nav, D.sites.A), B = distField(ctx.nav, D.sites.B);
  assert.ok(D.field_check && D.field_check.length > 10);
  for (const [i, a, b] of D.field_check) {
    if (isFinite(a)) assert.ok(Math.abs(A[i] - a) < 1, `area ${i}: A ${A[i]} vs ${a}`);
    if (isFinite(b)) assert.ok(Math.abs(B[i] - b) < 1, `area ${i}: B ${B[i]} vs ${b}`);
  }
});

await test('set-up: every CT copies a pro of one library round (the AWPer the pro AWPer), deterministic per seed', async () => {
  const sc = await scenario('full_round_rifles');
  sc.players.find((p) => p.team === 'CT').weapon_id = 9;   // one AWP
  const sig = [];
  for (const seed of [1, 2, 1]) {
    const sim = await createSim({ ctx });
    sim.loadScenario(sc, { seed });
    sim.step(2);
    const b = sim.world.brainList.find((x) => x.team === 'CT');
    const E = b.ct.copy.round;
    const lib = ctx.ctplans.lib.find((q) => q === E);
    assert.ok(lib, 'the round is a library entry');
    assert.equal(E.cls, 'full', 'a full-buy CT team copies a full-buy pro round');
    for (const pid of b.pids) {
      const m = b.mind(pid);
      const s0 = m.ct.st[0];
      assert.ok(E.p.some((q) => q.st.some((s) => Math.hypot(s[0] - s0.x, s[1] - s0.y) < 300)), `CT ${pid} station from the round`);
    }
    const awper = sim.world.players.find((p) => p.team === 'CT' && p.primary_id === 9);
    const proAwp = E.p.findIndex((q) => q.awp);
    if (proAwp >= 0) assert.equal(b.ct.copy.byPro.get(proAwp), awper.pid);
    sig.push(b.ct.stats.library + ':' + b.pids.map((pid) => b.mind(pid).ct.st.length).join(','));
  }
  assert.equal(sig[0], sig[2]);
});

await test('the bot walks the copied pro\'s path to his station: its points in order, then the station', async () => {
  // in contact the measured decision model (decide.js) chooses the move, not the plan: a bot that was in contact in the
  // first 20 s is not checked for the arrival (with the T plans on main, Ts reach the CTs earlier: seeds 3 and 4)
  let withVia = 0, nEngaged = 0;
  for (const seed of [3, 4]) {
    const sim = await createSim({ ctx });
    await sim.loadScenarioByName('full_round_rifles', { seed });
    sim.step(2);
    const w = sim.world, b = w.brainList.find((x) => x.team === 'CT');
    const seen = new Map();
    const engaged = new Set();
    for (let k = 0; k < 64 * 20; k++) {
      sim.step(1);
      for (const pid of b.pids) {
        const m = b.mind(pid), C = m.ct;
        if (m.mode === 'measured') engaged.add(pid);
        if (!C || C.k !== 0 || m.rotate || C.arrived) continue;
        const V = C.st[0].via;
        if (!V || !V.length) continue;
        const i = V.indexOf(m.setup.spot);
        assert.ok(i >= 0 || m.setup.spot === C.st[0], `seed ${seed} CT ${pid}: the goal is a path point or the station`);
        if (i >= 0) { assert.ok(i >= (seen.get(pid) ?? 0), `seed ${seed} CT ${pid}: path points in order`); seen.set(pid, i); }
      }
    }
    nEngaged += engaged.size;
    for (const pid of b.pids) {
      const m = b.mind(pid), C = m.ct;
      if (m.rotate || !(C.st[0].via || []).length || engaged.has(pid)) continue;
      withVia++;
      assert.ok(C.arrived != null || C.k > 0 || !w.byPid.get(pid).alive, `seed ${seed} CT ${pid} reached his station`);
    }
  }
  assert.ok(withVia >= 3, `${withVia} CTs with a path out of contact (${nEngaged} in contact)`);
});

await test('fixed zones of a scenario: the copied pro holds that zone at the scenario time', async () => {
  const sim = await createSim({ ctx });
  await sim.loadScenarioByName('long_a_duel', { seed: 3 });
  sim.step(2);
  const b = sim.world.brainList.find((x) => x.team === 'CT');
  const m = b.mind(b.pids[0]);
  assert.ok(D.setups.zones.A_long.includes(m.ct.st[0].place), m.ct.st[0].place);
});

await test('knowledge only: an enemy the team does not know about changes no CT plan input', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 5 });
  sim.run({ until: 9 });
  const w = sim.world, b = w.brainList.find((x) => x.team === 'CT');
  const mem = w.memory.CT;
  const unknown = w.players.find((p) => p.team === 'T' && p.alive && (mem.enemies.get(p.pid)?.source ?? 'none') === 'none');
  assert.ok(unknown, 'a T the CTs know nothing about');
  const mates = b.pids.map((pid) => w.byPid.get(pid)).filter((p) => p.alive);
  const p = mates[0];
  const f0 = b.ct.rotFeatures(p, 'A', viewOf(mem, p.pid), mates);
  const r0 = reactiveTarget(w.ctx.throwModel, w, 'CT', p, viewOf(mem, p.pid), -1e9, []);
  const wp0 = winProb(ctx.ctplans, w, 'CT');
  const [x, y] = [unknown.x, unknown.y];
  unknown.x = p.x + 300; unknown.y = p.y;                     // teleport him next to the CT, unseen by the memory
  const f1 = b.ct.rotFeatures(p, 'A', viewOf(mem, p.pid), mates);
  const r1 = reactiveTarget(w.ctx.throwModel, w, 'CT', p, viewOf(mem, p.pid), -1e9, []);
  unknown.x = x; unknown.y = y;
  assert.deepEqual(f1, f0);
  assert.deepEqual(r1 && r1.x, r0 && r0.x);
  assert.equal(winProb(ctx.ctplans, w, 'CT'), wp0);
});

await test('rotation hazard: Ts located on the other site raise it, Ts located on his own site lower it', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 7 });
  sim.run({ until: 30 });
  const w = sim.world, b = w.brainList.find((x) => x.team === 'CT');
  const mates = b.pids.map((pid) => w.byPid.get(pid)).filter((p) => p.alive);
  const p = mates.reduce((a, q) => (b.ct.M.fields.A[q.ai] > b.ct.M.fields.A[a.ai] ? q : a));   // the CT farthest from A
  const tgt = b.ct.M.fields.A[p.ai] > b.ct.M.fields.B[p.ai] ? 'A' : 'B', own = tgt === 'A' ? 'B' : 'A';
  const W = b.ct.M.rotW;
  const h = (view) => 1 / (1 + Math.exp(-b.ct.rotFeatures(p, tgt, view, mates).reduce((s, v, i) => s + v * W[i], 0)));
  const at = (site) => { const c = D.sites[site]; return new Map([[99, { pid: 99, x: c[0], y: c[1], z: c[2], t: w.t - 1, source: 'seen', dead: false }]]); };
  const h0 = h(new Map()), hT = h(at(tgt)), hO = h(at(own));
  assert.ok(hT > h0 && h0 > hO, `none ${h0}, on the target site ${hT}, on his own site ${hO}`);
  console.log(`     hazard per 0.25 s: no information ${h0.toExponential(2)}, a T seen on site ${tgt} ${hT.toExponential(2)}, on site ${own} ${hO.toExponential(2)}`);
});

await test('rotation population: a CT holding an area off his copied station is at risk as pros are; a moving CT is not', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 7 });
  sim.run({ until: 30 });
  const w = sim.world, b = w.brainList.find((x) => x.team === 'CT');
  const p = b.pids.map((pid) => w.byPid.get(pid)).find((q) => q.alive);
  const m = b.mind(p.pid);
  // his station far away (he is not at it) and a certain hazard: only his hold of the last 2 s decides
  m.ct.st = [{ ...m.ct.st[m.ct.k], x: p.x + 3000, y: p.y }]; m.ct.k = 0; m.ct.next = null; m.rotate = null;
  const W = b.ct.M.rotW, saved = W[0];
  W[0] = 50;
  try {
    // held here for 2 s (the tick adds the current position)
    m.ctHold = []; for (let k = 16; k >= 1; k--) m.ctHold.push(w.t - k * 0.125, p.x + 20, p.y);
    b.ct.tick(0.125);
    assert.ok(m.rotate, 'a CT holding an area for 2 s off his station did not get the rotation hazard');
    m.rotate = null; m.ct.st = [{ ...m.ct.st[0], x: p.x + 3000, y: p.y }];
    // moving: 600 u in the last 2 s
    m.ctHold = []; for (let k = 16; k >= 1; k--) m.ctHold.push(w.t - k * 0.125, p.x - 37.5 * k, p.y);
    b.ct.tick(0.125);
    assert.ok(!m.rotate, 'a moving CT got the rotation hazard');
  } finally { W[0] = saved; }
});

await test('planned CT throws are the copied pro round\'s, by the bot who copies the thrower', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 11 });
  sim.step(2);
  const b = sim.world.brainList.find((x) => x.team === 'CT');
  const th = b.ct.copy.round.th;
  const planned = b.util.planned.filter((q) => q.why === 'default');
  assert.equal(planned.length, th.length);
  for (const q of planned) assert.ok(th.some((t) => t[1] === q.kind && t[2] === q.t && b.ct.copy.byPro.get(t[0]) === q.pid));
});

await test('retake staging: each CT copies the nearest pro retaker; a CT whose pro went straight in pushes the bomb at once', async () => {
  const sim = await createSim({ ctx });
  await sim.loadScenarioByName('b_retake_2v3', { seed: 1 });
  const w = sim.world, b = w.brainList.find((x) => x.team === 'CT');
  // the positions at the tick the retake starts (the staging is chosen then)
  let at = null;
  for (let k = 0; k < 64 && !(b.plan && b.plan.retake); k++) { at = new Map(w.players.map((p) => [p.pid, { x: p.x, y: p.y, z: p.z }])); sim.step(1); }
  const R = b.plan.retake;
  const alive = b.pids.filter((pid) => w.byPid.get(pid).alive);
  assert.ok(R && R.staging.size === alive.length && alive.length === 2);
  const L = D.postplant.staging[R.site];
  for (const pid of alive) {
    const p = w.byPid.get(pid), st = R.staging.get(pid), q = at.get(pid);
    // the nearest pro retaker of the bomb's site by the position at the plant
    let best = null, bd = Infinity;
    for (const r of L) { const d = Math.hypot(r[0] - q.x, r[1] - q.y) + Math.abs(r[2] - q.z) * 2; if (d < bd) { bd = d; best = r; } }
    if (best.length < 7) {
      assert.equal(st, null, `CT ${pid}: straight in`);
      R.save = false; R.go = false; b.mind(pid).save = null;   // before the go, retaking
      const plan = b._planCT(p, b.mind(pid), b._situation(p));
      assert.equal(plan.intent, 'push');
      assert.ok(Math.hypot(plan.goal.x - R.x, plan.goal.y - R.y) < 1);
    } else {
      assert.ok(st && Math.hypot(st.x - best[3], st.y - best[4]) < 300, `CT ${pid}: staging of the pro`);
    }
  }
});

await test('display: win estimate rises with the alive count, both teams sum to 1', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 2 });
  sim.step(2);
  const w = sim.world;
  const a = winProb(ctx.ctplans, w, 'CT'), t = winProb(ctx.ctplans, w, 'T');
  assert.ok(Math.abs(a + t - 1) < 0.002, `${a} + ${t}`);
  w.players.find((p) => p.team === 'T').alive = false;
  w.memory.CT.enemiesAlive = 4;
  assert.ok(winProb(ctx.ctplans, w, 'CT') > a);
});

await test('area lookups are exact: a seed gives the same rotation features alone and after other rounds in the same context', async () => {
  // points just inside the corners of nav areas, each looked up after a neighbour 4 u away (the old 8 u cell cache
  // gave the second point the first one's area): every distance is the field of the area under the exact point
  const nav = ctx.nav, M = ctx.ctplans;
  let checked = 0;
  for (let i = 0; i < nav.n; i += 3) {
    const a = nav.areas[i];
    const x = a.x0 + 1, y = a.y0 + 1, z = a.cz;
    siteDist(M, nav, 'A', x - 4, y - 4, z);
    let ai = nav.findArea(x, y, z);
    if (ai < 0) { const q = nav.nearest(x, y, z, 300); ai = q ? q.ai : -1; }
    assert.equal(siteDist(M, nav, 'A', x, y, z), ai >= 0 ? M.fields.A[ai] : Infinity, `area ${i}`);
    checked++;
  }
  assert.ok(checked > 100);
  // seed 7 to 40 s in a fresh context and in this one (after the rounds of the tests above): the same feature rows
  const rows = async (c) => {
    const sim = await createSim({ ctx: c });
    sim.loadScenario(await scenario('full_round_rifles'), { seed: 7 });
    sim.step(1);
    const b = sim.world.brainList.find((x) => x.team === 'CT');
    const f = b.ct.rotFeatures.bind(b.ct), out = [];
    b.ct.rotFeatures = (...a) => { const r = f(...a); out.push(r.map((v) => Math.round(v * 1e6))); return r; };
    sim.run({ until: 40 });
    return out;
  };
  const fresh = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
  const r0 = await rows(fresh), r1 = await rows(ctx);
  assert.ok(r0.length > 50, `${r0.length} feature rows`);
  assert.deepEqual(r1, r0);
});

await test('a CT saver copies the pro saver nearest to his position at the plant, not where he decides to save', async () => {
  const sim = await createSim({ ctx });
  await sim.loadScenarioByName('b_retake_2v3', { seed: 1 });
  const w = sim.world, b = w.brainList.find((x) => x.team === 'CT');
  let at = null;
  for (let k = 0; k < 64 && !(b.plan && b.plan.retake); k++) { at = new Map(w.players.map((p) => [p.pid, { x: p.x, y: p.y, z: p.z }])); sim.step(1); }
  const R = b.plan.retake;
  const pid = b.pids.find((q) => w.byPid.get(q).alive);
  const p = w.byPid.get(pid), q = at.get(pid);
  assert.ok(R.atPlant.get(pid) && Math.hypot(R.atPlant.get(pid).x - q.x, R.atPlant.get(pid).y - q.y) < 30, 'position at the plant recorded');
  const L = D.postplant.saves[R.site];
  let best = null, bd = Infinity;
  for (const r of L) { const d = Math.hypot(r[0] - q.x, r[1] - q.y) + Math.abs(r[2] - q.z) * 2; if (d < bd) { bd = d; best = r; } }
  // move him 1,500 u away before he decides: the copy stays keyed on the plant position
  const [x0, y0] = [p.x, p.y];
  p.x += 1500;
  const s = b._saveSpot(p, b._situation(p));
  p.x = x0; p.y = y0;
  assert.ok(s && Math.hypot(s.x - best[3], s.y - best[4]) < 300, `save spot ${JSON.stringify(s)} vs pro end ${best.slice(3, 6)}`);
});

await test('buy class: the first round of a match half is pistol (round index), single scenarios by their equipment', async () => {
  const sim = await createSim({ ctx });
  const sc = await scenario('full_round_rifles');
  sim.loadScenario(sc, { seed: 1 });
  assert.equal(teamClass({ classes: D.classes }, sim.world, 'CT'), 'full');
  sim.loadScenario({ ...sc, economy: { cls: { CT: 'pistol', T: 'pistol' } } }, { seed: 1 });
  assert.equal(teamClass({ classes: D.classes }, sim.world, 'CT'), 'pistol');
  sim.step(1);
  const b = sim.world.brainList.find((x) => x.team === 'CT');
  assert.equal(b.ct.stats.cls, 'pistol');
  assert.equal(ctx.ctplans.lib.find((R) => R.m + ':' + R.r === b.ct.stats.library).cls, 'pistol');
  // the Ts' kit estimate is the measured share, required
  assert.throws(() => makeCtPlans({ ...D, display: { ...D.display, win: { ...D.display.win, kit_share_at_plant: undefined } } }, ctx.nav));
});

console.log(`\n${n}/${n + failed} tests passed`);
process.exit(failed ? 1 : 0);
