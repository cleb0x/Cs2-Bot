// Aim and ballistics tests (node): hitbox geometry, CS spread statistics, recoil growth, walls stop bullets,
// replay of real pro shots, the measured aim controller, determinism of the shot path.
//   Run: node tests/sim_aim.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import { makeRng } from '../web/js/sim/rng.js';
import * as BL from '../web/js/sim/ballistics.js';
import { makeAimModel, AimController, MJ_END, MJ_ON } from '../web/js/sim/aim.js';
import { makeCombat } from '../web/js/sim/combat.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const W = ctx.weapons, AIM = ctx.aim;
let nTests = 0, nFail = 0;
const test = async (name, fn) => {
  nTests++;
  const t0 = performance.now();
  try { await fn(); console.log(`ok   ${name} (${(performance.now() - t0).toFixed(0)} ms)`); }
  catch (e) { nFail++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); }
};
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const D2R = Math.PI / 180;

// ------------------------------------------------------------------ hitboxes
await test('hitboxes: standing / crouching heights, every capsule keeps its CS2 surface area, yaw rotates the body', () => {
  const top = (p) => Math.max(...BL.hitboxes(p).map((h) => Math.max(h.az, h.bz) + h.r));
  const low = (p) => Math.min(...BL.hitboxes(p).map((h) => Math.min(h.az, h.bz) - h.r));
  const st = { x: 0, y: 0, z: 0, yaw: 0, duck: 0 }, cr = { ...st, duck: 1 };
  // CS2 hulls are 72 (standing) and 54 (crouched) units high: the top of the head capsule is within a unit of them
  assert.ok(top(st) > 68 && top(st) <= 74, `standing top ${top(st)}`);
  assert.ok(top(cr) > 50 && top(cr) <= 55.5, `crouched top ${top(cr)}`);
  assert.ok(low(st) >= -1 && low(st) < 2, `feet ${low(st)}`);
  for (const b of BL.BONES) {
    const area = 2 * Math.PI * b.r * b.len + 4 * Math.PI * b.r * b.r;
    assert.ok(Math.abs(area - b.area) < 0.01, `${b.bone} area ${area} vs ${b.area}`);
  }
  // the head capsule centre (fitted at 67.5 on the train shots) is within 2 u of the reference point HEAD_Z of the aim measurement
  // (66, shared with build_aim.py)
  const head = BL.hitboxes(st).find((h) => h.group === 'head');
  assert.ok(Math.abs((head.az + head.bz) / 2 - BL.HEAD_Z) < 2, 'head centre');
  // yaw 90: the right hand (local -y) goes to +x
  const hand = (yaw) => BL.hitboxes({ ...st, yaw }).find((h) => h.bone === 'hand_R');
  const h0 = hand(0), h90 = hand(90);
  assert.ok(Math.abs(h90.ax - (-h0.ay)) < 1e-9 && Math.abs(h90.ay - h0.ax) < 1e-9, 'rotation about z');
});

await test('hitboxes: a ray at head height hits the head, at chest height the chest, beside the body nothing', () => {
  const tgt = { pid: 1, x: 1000, y: 0, z: 0, yaw: 180, duck: 0, alive: true };
  const shoot = (z, y = 0, players = [tgt]) => BL.traceRay({ players }, { x: 0, y, z }, [1, 0, 0], { shooter: 0 });
  assert.equal(shoot(BL.HEAD_Z).hitgroup, 'head');
  assert.equal(shoot(BL.HEAD_Z).pid, 1);
  // from the front at chest height: the chest or the arms of the rifle-holding pose in front of it; from behind the
  // torso is hit
  assert.ok(['arm', 'chest'].includes(shoot(50).hitgroup), `front at 50: ${shoot(50).hitgroup}`);
  const back = { ...tgt, yaw: 0 };
  assert.equal(shoot(52, 0, [back]).hitgroup, 'chest');
  assert.equal(shoot(37, 0, [back]).hitgroup, 'stomach');
  assert.equal(shoot(20, 0, [back]).hitgroup, 'leg');
  assert.equal(shoot(20).hitgroup, 'leg');
  assert.equal(shoot(BL.HEAD_Z, 30).pid, null, 'a ray 30 u beside the body misses');
  assert.equal(shoot(80).pid, null, 'a ray above the head misses');
  // crouched: the head moves down by CROUCH_DROP; the standing head height now misses
  const cr = { ...tgt, duck: 1 };
  assert.equal(shoot(BL.HEAD_Z - BL.CROUCH_DROP, 0, [cr]).hitgroup, 'head');
  assert.equal(shoot(BL.HEAD_Z, 0, [cr]).pid, null);
  // the first of two players on the line is hit; the shooter never hits himself
  const front = { ...tgt, pid: 2, x: 500 };
  assert.equal(shoot(50, 0, [tgt, front]).pid, 2);
  assert.equal(BL.traceRay({ players: [{ ...tgt, pid: 0, x: 0 }] }, { x: 0, y: 0, z: 64 }, [1, 0, 0], { shooter: 0 }).pid, null);
});

// ------------------------------------------------------------------ inaccuracy and spread
await test('spread: CS draw radius statistics match the weapons.vdata inaccuracy for standing, crouching and running', () => {
  const rng = makeRng(5);
  const N = 20000;
  for (const [id, name] of [[7, 'AK-47'], [16, 'M4A4'], [61, 'USP-S'], [9, 'AWP']]) {
    const w = W[String(id)];
    const mode = BL.weaponMode(w, id, false);
    for (const [label, m, expect] of [
      ['standing', { speed: 0, ducking: false }, BL.baseInaccuracy(w, mode, false)],
      ['crouching', { speed: 0, ducking: true }, BL.baseInaccuracy(w, mode, true)],
      ['running', { speed: w.max_speed, ducking: false }, BL.baseInaccuracy(w, mode, false) + (mode === 1 && w.inaccuracy_move_alt != null ? w.inaccuracy_move_alt : w.inaccuracy_move)],
    ]) {
      const inacc = BL.inaccuracy(w, mode, BL.baseInaccuracy(w, mode, m.ducking), m);
      assert.ok(Math.abs(inacc - Math.min(1, expect)) < 1e-9, `${name} ${label} inaccuracy ${inacc} vs ${expect}`);
      // radius uniform in [0, inaccuracy] (spread drawn separately and set to 0 here): mean radius = inaccuracy / 2
      const r = []; for (let i = 0; i < N; i++) { const o = BL.sampleSpread(rng, inacc, 0); r.push(Math.hypot(o[0], o[1])); }
      assert.ok(Math.abs(mean(r) / (inacc / 2) - 1) < 0.02, `${name} ${label} mean radius ${mean(r)} vs ${inacc / 2}`);
      assert.ok(Math.max(...r) <= inacc + 1e-12);
    }
  }
  // movement scales in above 34% of max speed only (CS: no movement inaccuracy at walking speed)
  const ak = W['7'];
  assert.equal(BL.inaccuracy(ak, 0, ak.inaccuracy_stand, { speed: 0.33 * ak.max_speed }), ak.inaccuracy_stand);
  assert.ok(BL.inaccuracy(ak, 0, ak.inaccuracy_stand, { speed: 0.6 * ak.max_speed }) > ak.inaccuracy_stand + 0.05);
  // a scoped AWP is far more accurate than an unscoped one (alt mode of weapons.vdata)
  const awp = W['9'];
  assert.ok(BL.baseInaccuracy(awp, 1, false) < 0.2 * BL.baseInaccuracy(awp, 0, false));
});

await test('recoil: the accuracy penalty and the aim punch grow over a spray and recover after it', () => {
  const ak = W['7'], g = new BL.GunState();
  const DT = 1 / 64, mode = 0;
  const kick = [], pen = [];
  let next = 0;
  for (let k = 0; k < 64 * 1.2; k++) {
    g.step(DT, ak, 7, mode, false);
    if (k * DT >= next && kick.length < 12) {
      kick.push(-g.bulletPunch().pitch); pen.push(g.penalty(ak, 7, mode, false));
      g.fire(ak, 7, mode, false);
      next = k * DT + ak.cycle_time;
    }
  }
  assert.ok(Math.abs(kick[0]) < 1e-12, 'first shot: no punch');
  assert.ok(kick[3] > kick[1] && kick[9] > kick[3], `kick grows over the spray: ${kick.map((v) => v.toFixed(2)).join(' ')}`);
  assert.ok(kick[9] > 3, `AK kick after 10 bullets ${kick[9].toFixed(2)} deg`);
  // the fire penalty accumulates bullet by bullet toward its steady state (recovery time 0.368 -> 0.506 s over the
  // transition bullets): about 1.5 x inaccuracy_fire above the standing inaccuracy for the AK at 600 rpm
  assert.ok(pen.every((v, i) => i === 0 || v >= pen[i - 1]) && pen[10] > pen[0] + 1.4 * ak.inaccuracy_fire,
    `fire penalty accumulates: ${pen.map((v) => v.toFixed(4)).join(' ')}`);
  assert.ok(g.recoilIndex(7) > 5);
  // 1 s after the last bullet: punch gone, penalty and recoil index back near rest
  for (let k = 0; k < 64; k++) g.step(DT, ak, 7, mode, false);
  assert.ok(Math.abs(g.bulletPunch().pitch) < 0.05, 'punch decayed');
  assert.ok(g.penalty(ak, 7, mode, false) < ak.inaccuracy_stand * 1.1, 'penalty recovered');
  assert.ok(g.recoilIndex(7) < 1, 'recoil index recovered');
});

// ------------------------------------------------------------------ map geometry
await test('walls: a wall between shooter and target stops the bullet (BVH map), the same shot hits without the map', () => {
  const T = ctx.map.spawns.T[0], CT = ctx.map.spawns.CT[0];
  const tgt = { pid: 1, x: CT[0], y: CT[1], z: CT[2], yaw: 0, duck: 0, alive: true };
  const eye = { x: T[0], y: T[1], z: T[2] + BL.EYE_STAND };
  const dx = tgt.x - eye.x, dy = tgt.y - eye.y, dz = tgt.z + 50 - eye.z, L = Math.hypot(dx, dy, dz);
  const dir = [dx / L, dy / L, dz / L];
  const o = { origin: eye, dir, weaponId: 7, shooter: 0, players: [tgt], rng: makeRng(1) };
  assert.equal(BL.traceShot(ctx.world || { ctx }, { ...o, los: ctx.los }), null, 'blocked by the map');
  const free = BL.traceShot({ ctx: { weapons: W } }, { ...o, los: null });
  assert.ok(free && free.pid === 1, 'hits without the map');
  // on open ground (Long A) the bullet reaches the target
  const t2 = { ...tgt, x: 1290, y: 2007, z: 3 };
  const e2 = { x: 1290, y: 1233, z: 2 + BL.EYE_STAND };
  const L2 = Math.hypot(0, t2.y - e2.y, t2.z + 50 - e2.z);
  const hit = BL.traceShot({ ctx }, { origin: e2, dir: [0, (t2.y - e2.y) / L2, (t2.z + 50 - e2.z) / L2], weaponId: 7, shooter: 0, players: [t2], los: ctx.los, rng: makeRng(1) });
  assert.ok(hit && hit.pid === 1, 'Long A is open');
});

// ------------------------------------------------------------------ real pro shots
await test('pro shots: the ballistic replay of recorded pro shots reproduces the recorded hit / miss and hitgroup', () => {
  const ex = AIM.ballistics.examples;
  assert.ok(ex.length >= 5, 'aim.json carries example shots');
  let agree = 0;
  for (const s of ex) {
    const w = W[String(s.weapon)];
    const mode = BL.weaponMode(w, s.weapon, s.scoped);
    // weapon state from the shot history (ticks since the previous shots of this pull)
    const g = new BL.GunState(), ducking = s.duck > 0.5, H = s.hist.length ? s.hist[s.hist.length - 1] : 0, at = new Set(s.hist);
    for (let k = H; k >= 0; k--) { g.step(1 / 64, w, s.weapon, mode, ducking); if (k > 0 && at.has(k)) g.fire(w, s.weapon, mode, ducking); }
    const players = s.players.map((q) => ({ ...q, alive: true }));
    const rng = makeRng(11);
    let hits = 0; const groups = {};
    const N = 64;
    for (let i = 0; i < N; i++) {
      const r = BL.traceShot({ ctx }, { origin: s.eye, yaw: s.yaw, pitch: s.pitch, weaponId: s.weapon, weapon: w, gun: g, rng, shooter: -1, players, los: ctx.los,
        motion: { speed: s.speed, walking: s.walk, grounded: s.grounded, ducking, scoped: s.scoped } });
      if (r && !players.find((q) => q.pid === r.pid).mate) { hits++; groups[r.hitgroup] = (groups[r.hitgroup] || 0) + 1; }
    }
    const p = hits / N;
    const top = Object.entries(groups).sort((a, b) => b[1] - a[1])[0];
    const ok = s.actual.hit ? p >= 0.8 && top && top[0] === s.actual.hitgroup : p <= 0.2;
    if (ok) agree++;
    console.log(`     weapon ${s.weapon} at ${Math.round(s.dist)} u: actual ${s.actual.hit ? s.actual.hitgroup : 'miss'}, replay P(hit) ${p.toFixed(2)}${top ? ' ' + top[0] : ''}`);
  }
  assert.equal(agree, ex.length, `${agree} of ${ex.length} pro shots reproduced`);
  // the calibration over all replayed pro shots is in aim.json: predicted vs actual hit rate within 15% relative
  const c = AIM.ballistics.calibration.annotated_visible;
  assert.ok(Math.abs(c.pred / c.actual - 1) < 0.15, `annotated-visible pro shots: predicted ${c.pred} vs actual ${c.actual}`);
});

// ------------------------------------------------------------------ the aim controller
// ------------------------------------------------------------------ the trigger and the pull
await test('trigger and pull: the hazard, continuation, release and stop follow aim.json (no outcome probability)', () => {
  const m = makeAimModel(AIM);
  const T = AIM.trigger, k = T.knots, c = T.coef, ri = T.categories.indexOf('rifle');
  // the hazard at the knots equals exp(b + terms) of aim.json; it falls with the crosshair error
  const lam = m.triggerRate('rifle', k.e[2], k.v[1], 0, k.d[2]);
  assert.ok(Math.abs(lam - Math.exp(c.b[ri] + c.e[2] + c.v[1] + c.d[2])) < 1e-9, `hazard ${lam}`);
  assert.ok(m.triggerRate('rifle', 4, 10, 0, 800) > 3 * m.triggerRate('rifle', 128, 10, 0, 800), 'on target the trigger is pulled far sooner');
  // readiness: the lognormal medians of aim.json
  const rng = makeRng(5), med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
  const ra = med(Array.from({ length: 4000 }, () => m.readiness(true, rng, 'rifle')));
  assert.ok(Math.abs(ra / T.readiness_lognormal.aimed.median_s - 1) < 0.08, `readiness median ${ra}`);
  // continuation: a probability of the bullet's state, higher close than far
  const pc = m.continueProb('rifle', 8, 8, 300, 3), pf = m.continueProb('rifle', 8, 8, 2400, 3);
  assert.ok(pc > 0 && pc < 1 && pf > 0 && pf < 1 && pc > pf, `continuation ${pc} close, ${pf} far`);
  // release after a kill and the stop before a moving shot: the measured quantiles and share
  const P = AIM.pulls;
  assert.ok(Math.abs(m.releaseDelay('rifle', 'kill', 0.5) - P.release_after_kill_s.rifle.train.p50) < 1e-9, 'release median');
  const plans = Array.from({ length: 4000 }, () => m.stopPlan('rifle', rng));
  const ns = plans.filter((x) => !x.stop).length / plans.length;
  assert.ok(Math.abs(ns - P.stop_to_shot.by_category.rifle.train.share_no_stop) < 0.03, `no-stop share ${ns}`);
  // no hand-set pull table is left in combat.js
  assert.ok(!makeCombat(W, ctx.combat || { hit_prob: {}, hs_rate: {} }).samplePull, 'samplePull is gone');
});

// ------------------------------------------------------------------ the tracking noise
await test('tracking noise: smooth second-order process with the measured sd, speed autocorrelation and reversal rate', () => {
  const m = makeAimModel(AIM);
  const TN = AIM.tracking_noise;
  for (const band of TN.by_distance.filter((b) => b.check && b.n_runs_train > 500)) {
    const ac = new AimController(m, makeRng(11));
    const hs = [];
    for (let i = 0; i < 64 * 400; i++) hs.push(ac.update(i / 64, 1 / 64, 0, band.d_mean).h);
    const x = hs.slice(256);
    const sd = Math.sqrt(mean(x.map((v) => v * v)));
    assert.ok(Math.abs(sd / band.sd_h_deg - 1) < 0.15, `stationary sd at ${band.d_mean} u: ${sd.toFixed(3)} vs ${band.sd_h_deg}`);
    const v = x.slice(1).map((y, i) => (y - x[i]) * 64);
    const mv = mean(v);
    const r1 = mean(v.slice(1).map((y, i) => (y - mv) * (v[i] - mv))) / mean(v.map((y) => (y - mv) ** 2));
    assert.ok(r1 > 0.6, `speed autocorrelation at lag 1 ${r1.toFixed(3)} (pros ${TN.check.pro.acf_speed[0]}; white increments give < 0)`);
    // reversals of the horizontal offset: not more than the pros' in their tracking runs (the simulator's stationary
    // sd is the within-run level, so its micro-motion is calmer than the pros': docs/SIM.md "Aim")
    let n = 0, last = -1e9, sg = 0;
    for (let i = 0; i < v.length; i++) if (Math.abs(v[i]) >= 20) { const s = Math.sign(v[i]); if (i - last <= 16 && s !== sg) n++; last = i; sg = s; }
    const rate = n / (v.length / 64), pro = band.check.h_reversals_per_s.pro;
    assert.ok(rate <= 1.25 * pro + 0.2, `reversals at ${band.d_mean} u: ${rate.toFixed(2)}/s vs pro ${pro}`);
    console.log(`     ${band.lo}-${band.hi} u: sd ${sd.toFixed(2)} (fit ${band.sd_h_deg}), speed lag-1 autocorr ${r1.toFixed(2)}, h reversals ${rate.toFixed(2)}/s (pro tracking runs ${pro})`);
  }
});

await test('aim controller: flick endpoints, durations and the pre-aimed adjustment follow aim.json', () => {
  const m = makeAimModel(AIM);
  const rng = makeRng(3);
  // flicks of 20 deg: the controller's gain (1 - end error along / amplitude) and duration match the measured law
  const ends = [], durs = [];
  for (let i = 0; i < 3000; i++) {
    const ac = new AimController(m, rng);
    const end = ac.engage(0, 20, 0, 900);
    durs.push(ac.mv.D);
    const o = ac.mv;
    ends.push(1 - o.h1 / 20);
    assert.ok(end > 0 && end < 1);
  }
  // the endpoint is one of the measured pro flicks nearest in amplitude (aim.json flick.endpoint_samples, train), its
  // tracking noise removed per sample: the median gain is the samples' (the noise removal only pulls toward 1)
  const ES = AIM.flick.endpoint_samples;
  const near = ES.rows.slice().sort((a, b) => Math.abs(a[0] - 20) - Math.abs(b[0] - 20)).slice(0, 200).map((r) => r[1]).sort((a, b) => a - b);
  const gMed = ends.slice().sort((a, b) => a - b)[ends.length >> 1];
  assert.ok(Math.abs(gMed - near[100]) < 0.05, `median gain ${gMed} vs the samples near 20 deg ${near[100]}`);
  // the controller's error at the flick end (its noise included) against the val + test pros' (held-out check)
  const rel = [];
  for (let i = 0; i < 3000; i++) {
    const ac = new AimController(m, rng);
    for (let k = 0; k < 64; k++) ac.update(k / 64 - 2, 1 / 64, 0, 900);
    const tE = ac.engage(0, 15, 0, 900);
    let o = null;
    for (let t = 1 / 64; t <= tE + 1e-9; t += 1 / 64) o = ac.update(t, 1 / 64, 0, 900);
    rel.push(Math.hypot(o.h, o.v) / 15);
  }
  rel.sort((a, b) => a - b);
  const ck = ES.check.find((c) => c.A_lo === 10).val_test;
  assert.ok(Math.abs(rel[rel.length >> 1] - ck.p50) < 0.06, `end error / A p50 ${rel[rel.length >> 1].toFixed(3)} vs val + test pros ${ck.p50}`);
  assert.ok(rel[Math.floor(0.25 * rel.length)] < 1.5 * ck.p25 + 0.03, `end error / A p25 ${rel[Math.floor(0.25 * rel.length)].toFixed(3)} vs ${ck.p25}`);
  const law = AIM.flick.min_jerk_duration_law;
  const dMed = durs.slice().sort((a, b) => a - b)[durs.length >> 1];
  const want = law.a + law.b * Math.log2(21);
  assert.ok(Math.abs(dMed / want - 1) < 0.08, `median flick duration ${dMed} vs law ${want}`);
  // crosshair path: starts at the offset, ends near the planned endpoint after the movement time
  const ac = new AimController(m, makeRng(9));
  const tEnd = ac.engage(0, 30, 0, 900);
  const D30 = ac.mv.D, h1 = ac.mv.h1;
  const traj = [];
  for (let t = 0; t <= tEnd + 0.2; t += 1 / 64) traj.push(ac.update(t, 1 / 64, 0, 900).h);
  // (a measured endpoint can be far off: pros' flicks have a heavy tail of short ones; the path ends at the planned
  // endpoint plus the tracking noise that builds up after it)
  assert.ok(Math.abs(traj[0] - 30) < 3 && Math.abs(traj[traj.length - 1] - h1) < 4, `path ${traj[0].toFixed(1)} -> ${traj[traj.length - 1].toFixed(1)} (planned ${h1.toFixed(1)})`);
  // the flick ends (speed below 20% of its peak, the measured definition) at (MJ_END - MJ_ON) x D after its onset
  assert.ok(Math.abs(tEnd - (MJ_END - MJ_ON) * D30) < 1e-9, `flick end ${tEnd} vs ${(MJ_END - MJ_ON) * D30}`);
  // already aimed: a small adjustment, the error at the end is mostly below the start offset (measured gain ~0.85)
  const e1 = [];
  for (let i = 0; i < 3000; i++) { const a = new AimController(m, rng); a.engage(0, 3, 0, 1000); e1.push(a.mv.h1); }
  const adj = AIM.aimed_adjust.by_amplitude.find((r) => r.A_lo === 2);
  const gAdj = 1 - mean(e1) / 3;
  assert.ok(Math.abs(gAdj - adj.gain_p50) < 0.08, `pre-aimed gain ${gAdj} vs ${adj.gain_p50}`);
});

await test('recoil compensation: the eye follows the instrumented slope of the pros (bullet of the pull as the instrument)', () => {
  const m = makeAimModel(AIM);
  const rc = AIM.ballistics.recoil_compensation;
  const iv = rc.vertical_iv_median;
  assert.ok(iv && Math.abs(m.compV - iv.slope) < 1e-12, `compV ${m.compV}`);
  // the least-squares slope is attenuated by the error of the reconstructed kick; the instrumented ones are not (means
  // and medians per bullet), and the held-out matches put the slope at or above the train value
  assert.ok(iv.slope > rc.vertical.slope && rc.vertical_iv.slope > rc.vertical.slope, 'IV slopes above the attenuated OLS slope');
  assert.ok(Math.abs(iv.val_test.slope - iv.slope) < 0.1 && Math.abs(rc.vertical_iv.val_test.slope - rc.vertical_iv.slope) < 0.06, `val + test ${iv.val_test.slope} / ${rc.vertical_iv.val_test.slope}`);
});

await test('body: an enemy in the crosshair is noticed after the measured readiness, and the crosshair waits for it', async () => {
  const sim = await createSim({ ctx });
  sim.loadScenario(JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios/long_a_duel.json'), 'utf8')), { seed: 5 });
  const w = sim.world, b = w.bodies.get(w.players[0].pid), e = w.players.find((q) => q.team !== w.players[0].team);
  // pretend the free crosshair was looking 40 deg to the side when e appears in it: until the notice the view target is held
  b.lastFreeAng = [w.players[0].yaw + 40, 0];
  const p = w.players[0];
  p.yaw = Math.atan2(e.y - p.y, e.x - p.x) * 180 / Math.PI;
  b.onAppear(e.pid);
  const r = b.react.get(e.pid);
  assert.ok(r.aimed && r.notice === r.ready && r.notice > w.t, 'aimed: noticed at the readiness draw');
  assert.ok(b.lookHold && b.lookHold.until === r.notice, 'the view target is held until the notice');
  const R = AIM.trigger.readiness_lognormal.aimed;
  const rs = [];
  for (let i = 0; i < 2000; i++) rs.push(b.am.readiness(true, b.rng, 'rifle'));
  rs.sort((a, c) => a - c);
  assert.ok(Math.abs(rs[1000] / R.median_s - 1) < 0.1, `readiness median ${rs[1000]} vs ${R.median_s}`);
});

// ------------------------------------------------------------------ determinism and the shot path in the sim
await test('sim: shots are traced (no hit table), same seed gives the same shots and hits', async () => {
  assert.equal(typeof ctx.cb.hitChance, 'undefined', 'the hit-probability table is gone from the shot path');
  assert.equal(typeof ctx.cb.sampleHitgroup, 'undefined', 'hitgroups are not drawn');
  const run = async (seed) => {
    const sim = await createSim({ ctx });
    sim.loadScenario(JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios/long_a_duel.json'), 'utf8')), { seed });
    const shots = [];
    const hk = () => {}; hk.onShot = (w, s) => shots.push([s.shooter, s.target, s.hit ? 1 : 0, s.hitgroup, Math.round(w.t * 64)]);
    sim.world.hooks.push(hk);
    sim.run();
    const hurts = sim.world.events.filter((e) => e.type === 'hurt').map((e) => [e.pid, e.attacker, e.hitgroup, e.dmg_health ?? e.health ?? e.hp]);
    return { shots, hurts, json: JSON.stringify({ shots, hurts }) };
  };
  const a = await run(3), b = await run(3), c = await run(4);
  assert.ok(a.shots.length > 0, 'shots fired');
  assert.equal(a.json, b.json);
  assert.notEqual(a.json, c.json);
  // every bullet hurt carries a hitgroup of the hitboxes
  const groups = new Set(['head', 'neck', 'chest', 'stomach', 'arm', 'leg']);
  for (const h of a.hurts.concat(c.hurts)) if (h[2] != null && h[2] !== 'generic') assert.ok(groups.has(h[2]), `hitgroup ${h[2]}`);
});

console.log(`\n${nTests - nFail}/${nTests} tests passed`);
process.exit(nFail ? 1 : 0);
