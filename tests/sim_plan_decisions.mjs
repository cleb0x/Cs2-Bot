// Plan-aware measured decisions (node): the plan facts the decision model reads (tplan.js facts, ctplan.js
// rotationFacts), their knowledge (own team only), the measured gate and the measured commitment (decide.js keepProb).
//   Run: node tests/sim_plan_decisions.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import { keepProb, PLAN_FIELDS, featuresFromRaw, rawFromWorld } from '../web/js/sim/decide.js';
import { onSite } from '../web/js/sim/tplan.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const doc = JSON.parse(await fs.readFile(path.join(root, 'web/data/brain/decisions.json'), 'utf8'));
const ctDoc = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/ctplans.json'), 'utf8'));
const scenario = async (name) => JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios', name + '.json'), 'utf8'));
let nTests = 0, nFail = 0;
const test = async (name, fn) => {
  nTests++;
  const t0 = performance.now();
  try { await fn(); console.log(`ok   ${name} (${(performance.now() - t0).toFixed(0)} ms)`); }
  catch (e) { nFail++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); }
};
const brainOf = (w, team) => w.brainList.find((b) => b.team === team);

await test('decisions.json: the plan inputs, the measured gate and the measured commitment are exported', () => {
  for (const k of ['plan_T_known', 'plan_T_left', 'plan_T_entered', 'plan_T_to_entry', 'plan_T_since_entry', 'plan_T_dist', 'plan_T_on_target',
    'plan_CT_rot', 'plan_CT_rot_since', 'plan_CT_rot_dist']) assert.ok(doc.feature_names.includes(k), k);
  assert.equal(doc.feature_version, 'decide-features-v2');
  assert.ok(doc.plan_caps && doc.plan_caps.to_entry_s > 0);
  assert.ok(doc.commit && doc.commit.form === 'events_tau' && doc.commit.w.length === 6 && doc.commit.step_s === 0.25);
  assert.ok(doc.gate_study && doc.gate_study.best && doc.gate_study.splits.val);
  assert.equal(ctx.decider ? ctx.decider.M.commit.form : doc.commit.form, 'events_tau');
});

await test('commitment: keepProb over 0.25 s is the fitted rho; two 0.125 s steps equal one 0.25 s step; an event acts once', () => {
  const C = doc.commit, W = C.w;
  const sig = (z) => 1 / (1 + Math.exp(-z));
  for (const tau of [0, 0.5, 1, 3, 8]) {
    const z = W[0] + W[4] * Math.log1p(tau) + W[5] * Math.min(tau, 4);
    assert.ok(Math.abs(keepProb(C, 0.25, tau, {}) - sig(z)) < 1e-12);
    assert.ok(Math.abs(keepProb(C, 0.125, tau, {}) ** 2 - sig(z)) < 1e-12);
    for (const [ev, k] of [[{ seen: true }, 1], [{ hurt: true }, 2], [{ md: true }, 3]]) {
      const two = keepProb(C, 0.125, tau, ev) * keepProb(C, 0.125, tau, {});
      assert.ok(Math.abs(two - sig(z + W[k])) < 1e-12, `${JSON.stringify(ev)} tau ${tau}`);
    }
  }
  // the measured hazard: a new enemy in sight re-opens the choice almost surely, otherwise pros keep their intent
  assert.ok(keepProb(C, 0.25, 0.5, { seen: true }) < 0.1 && keepProb(C, 0.25, 0.5, {}) > 0.6);
  console.log(`     keep over 0.25 s: ${keepProb(C, 0.25, 1, {}).toFixed(3)} (no event), ${keepProb(C, 0.25, 1, { seen: true }).toFixed(3)} (new enemy in sight), ${keepProb(C, 0.25, 1, { hurt: true }).toFixed(3)} (hit), ${keepProb(C, 0.25, 1, { md: true }).toFixed(3)} (teammate died near)`);
});

await test('plan facts follow the plan layers (T: release, first entry, target site; CT: the rotation event) and stay knowledge-only', async () => {
  const sim = await createSim({ ctx });
  const F = ctx.ctplans.fields, ROT = ctDoc.rotation.definition;
  let nT = 0, nLeft = 0, nEnt = 0, nRot = 0, nCT = 0, bad = [], leak = [];
  for (const seed of [1, 2, 3, 4]) {
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    const w = sim.world, bT = brainOf(w, 'T'), bC = brainOf(w, 'CT');
    const starts = new Map();
    while (!w.over && w.t < 200) {
      sim.step(8);
      if (w.over) break;
      for (const r of bC.ct.stats.rotations) starts.set(r.pid, r);       // the latest rotation of each CT
      const P = bT.plan;
      for (const p of w.players) {
        if (!p.alive) continue;
        const b = p.team === 'T' ? bT : bC, m = b.mind(p.pid);
        const f = b.planFacts(p, m);
        if (w.bombView(p.team).state === 'planted') { if (f) bad.push(`${p.pid} has plan facts after the plant`); continue; }
        if (p.team === 'T') {
          if (!f) { bad.push(`T ${p.pid} without plan facts before the plant`); continue; }
          nT++;
          if (P.save) { if (f.T_known !== 0) bad.push('saving team with a known target'); continue; }
          if (f.T_left !== (P.commitAt != null ? 1 : 0)) bad.push(`T_left ${f.T_left} commitAt ${P.commitAt}`);
          if (f.T_entered !== (P.entered != null ? 1 : 0)) bad.push(`T_entered ${f.T_entered} entered ${P.entered}`);
          if (!(f.T_to_entry >= 0) || (f.T_entered && f.T_to_entry !== 0)) bad.push(`T_to_entry ${f.T_to_entry}`);
          if (Math.abs(f.T_dist - F[P.site][p.ai]) > 1e-9) bad.push(`T_dist ${f.T_dist}`);
          if (f.T_on_target !== (onSite(w, p) === P.site ? 1 : 0)) bad.push('T_on_target');
          nLeft += f.T_left; nEnt += f.T_entered;
        } else {
          nCT++;
          const r = starts.get(p.pid);
          // stats.rotations rounds its times to 0.01 s
          const active = !!r && w.t - r.t <= ROT.win_s - 0.01 && F[r.site][p.ai] >= ROT.r_at && m.rot && Math.abs(m.rot.at - r.t) < 0.006;
          if (f && f.CT_rot) {
            nRot++;
            if (!r || Math.abs(f.CT_rot_since - (w.t - r.t)) > 0.006 || f.CT_rot_since > ROT.win_s + 1e-9) bad.push(`CT ${p.pid} rot_since ${f.CT_rot_since}`);
            if (Math.abs(f.CT_rot_dist - F[r.site][p.ai]) > 1e-9 || f.CT_rot_dist < ROT.r_at) bad.push(`CT ${p.pid} rot_dist ${f.CT_rot_dist}`);
          } else if (active) bad.push(`CT ${p.pid} rotating since ${r.t} without rotation facts`);
        }
        // knowledge: moving every enemy elsewhere changes none of his plan facts
        const enemies = w.players.filter((q) => q.team !== p.team);
        const keep = enemies.map((q) => [q.x, q.y, q.z, q.ai]);
        for (const q of enemies) { q.x += 517; q.y -= 333; }
        const f2 = b.planFacts(p, m);
        enemies.forEach((q, i) => { [q.x, q.y, q.z, q.ai] = keep[i]; });
        if (JSON.stringify(f) !== JSON.stringify(f2)) leak.push(`${p.pid}: ${JSON.stringify(f)} vs ${JSON.stringify(f2)}`);
      }
    }
  }
  console.log(`     ${nT} T decisions (${nLeft} after the release, ${nEnt} after the first entry), ${nCT} CT decisions (${nRot} rotating)`);
  assert.ok(!bad.length, `${bad.length} mismatches, e.g. ${bad.slice(0, 3).join(' | ')}`);
  assert.ok(!leak.length, `${leak.length} facts changed with the enemies' positions, e.g. ${leak.slice(0, 2).join(' | ')}`);
  assert.ok(nLeft > 20 && nEnt > 20 && nRot > 5, 'every phase occurs');
});

await test('the model reads the facts: the same raw inputs with and without the plan give the plan features; defaults otherwise', () => {
  const M = ctx.decider ? ctx.decider.M : null;
  assert.ok(M && M.planCaps, 'decider with plan inputs');
  const sim0 = { t: 50, players: [], bombView: () => ({ state: 'carried' }) };
  const p = { pid: 1, team: 'T', x: 0, y: 0, z: 0, yaw: 0, hp: 100, armor: 100, weapon_id: 7, utility: {} };
  const mem = { view: () => new Map(), enemiesAlive: 5 };
  const w = { ...sim0, players: [p], bombView: () => ({ state: 'carried' }) };
  const n = (k) => M.names.indexOf(k);
  const a = featuresFromRaw(rawFromWorld(w, mem, 'T', p, null, null), M).x;
  assert.equal(a[n('plan_T_known')], 0); assert.equal(a[n('plan_T_to_entry')], 1); assert.equal(a[n('plan_CT_rot')], 0);
  const b = featuresFromRaw(rawFromWorld(w, mem, 'T', p, null, { T_known: 1, T_left: 1, T_entered: 0, T_to_entry: 6, T_dist: 1500, T_on_target: 0 }), M).x;
  assert.equal(b[n('plan_T_left')], 1);
  assert.ok(Math.abs(b[n('plan_T_to_entry')] - 6 / M.planCaps.to_entry_s) < 1e-7 && Math.abs(b[n('plan_T_dist')] - 0.5) < 1e-7);
  assert.equal(PLAN_FIELDS.length, 10);
});

console.log(`\n${nTests - nFail}/${nTests} plan-decision tests passed`);
if (nFail) process.exit(1);
