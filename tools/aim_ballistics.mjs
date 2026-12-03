// Replay of recorded pro shots through the simulator's ballistics (web/js/sim/ballistics.js): for every shot the
// real players near the line of fire get their hitboxes at their recorded positions / stances / yaws, the shot is
// cast from the recorded eye along the recorded view (plus the reconstructed aim punch of the shot sequence) with
// the CS spread model (Monte Carlo), and the predicted hit / hitgroup is compared with the player_hurt events.
//
//   node tools/aim_ballistics.mjs [--shots $CS2_PROCESSED/stats/aim_v3/shots.json] --out <ballistics.json>
//        [--samples 48] [--fit]             (run by `python -m cs2bot.stats.build_aim`, merged into aim.json)
// --fit re-runs the search of the replay settings and the hitbox-geometry variants (about 2 min) and reports them;
// without it the settings below (the result of --fit) are used and only the calibration is computed.
//
// Output: calibration tables (predicted vs actual hit rate by category x distance x motion, head share, by shot
// index, by time since the previous shot), log-likelihood of the outcomes for the timing / model variants,
// the measured recoil compensation of pro sprays, and a few example shots for tests/sim_aim.mjs.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadLOS } from '../web/js/los.js';
import { makeRng } from '../web/js/sim/rng.js';
import * as BL from '../web/js/sim/ballistics.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
// default: $CS2_PROCESSED/stats/aim_v3/shots.json ($CS2BOT_DATA/processed, ~/cs2-data/processed; cs2bot/paths.py)
const processed = process.env.CS2_PROCESSED || path.join(process.env.CS2BOT_DATA || path.join(os.homedir(), 'cs2-data'), 'processed');
const shotsPath = arg('shots', path.join(processed, 'stats', 'aim_v3', 'shots.json'));
const outPath = arg('out', null);
const NS = +arg('samples', 48);

const t0 = performance.now();
const doc = JSON.parse(await fs.readFile(shotsPath, 'utf8'));
// shots.json version 2 (aim cache v3) attributes the M4A1-S, USP-S, MP5-SD and R8 hits (their hurts carry the M4A4,
// P2000, MP7 and Deagle ids; cs2bot/stats/measure.py HURT_WEAPON_ID); version 1 counts every one of them as a miss
if (!(doc.version >= 2)) throw new Error(`aim_ballistics: ${shotsPath} is shots.json version ${doc.version}; rebuild it with python -m cs2bot.stats.build_aim (aim cache v3)`);
const weapons = JSON.parse(await fs.readFile(path.join(root, 'web/assets/weapons.json'), 'utf8'));
const los = await loadLOS(null, { buffer: await fs.readFile(path.join(root, 'web/assets/de_dust2/geometry.bin')) });
const HG = doc.hitgroups;
const G = doc.geometry;
const geomOk = Math.abs(G.eye_stand - BL.EYE_STAND) < 1e-6 && Math.abs(G.eye_duck - BL.EYE_DUCK) < 1e-6 && G.head_z === BL.HEAD_Z && G.chest_z === BL.CHEST_Z && G.crouch_drop === BL.CROUCH_DROP;
if (!geomOk) throw new Error('aim_ballistics: shots.json geometry differs from ballistics.js');
const group = (code) => { const g = HG[code] || 'generic'; return g.endsWith('arm') ? 'arm' : g.endsWith('leg') ? 'leg' : g; };
const DT = 1 / 64;
const BINS = [0, 500, 1000, 1500, 2000, 3000];
const binOf = (d) => { for (let i = 0; i + 1 < BINS.length; i++) if (d < BINS[i + 1]) return i; return BINS.length - 2; };
const GUN = new Set(['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg']);

// ---------------------------------------------------------------- per-shot setup
const C = doc.columns;
const col = Object.fromEntries(C.map((c, i) => [c.split('[')[0], i]));
const shots = [];
for (const r of doc.shots) {
  const wid = r[col.weapon], w = weapons[String(wid)];
  if (!w || !GUN.has(w.category)) continue;
  const hits = r[col.hits];
  const pen = hits.some((h) => h[3] > 0);
  const vel = r[col.vel];
  const speed = Math.hypot(vel[0], vel[1]);
  const sc = r[col.scoped_tm1_t];
  const scoped = Array.isArray(sc) ? !!(sc[0] || sc[1]) : !!sc;   // snipers unzoom right after the shot (m_bUnzoomsAfterShot)
  const mode = BL.weaponMode(w, wid, scoped);
  const maxSp = scoped && w.max_speed_alt ? w.max_speed_alt : w.max_speed;
  const players = r[col.players].map((q) => ({ pid: q[0], mate: q[1], x: q[2], y: q[3], z: q[4], duck: q[5], yaw: q[6], vx: q[7], vy: q[8], alive: true }));
  const enemyHits = hits.filter((h) => !players.find((q) => q.pid === h[0] && q.mate));
  shots.push({
    r, w, wid, mode, cat: w.category, speed, moving: speed > 0.34 * maxSp, scoped, duck: r[col.duck], walk: !!r[col.walk], ground: !!r[col.grounded],
    vz: vel[2], eye: { x: r[col.eye][0], y: r[col.eye][1], z: r[col.eye][2] }, yaw: r[col.yaw_tm2_tp1], pitch: r[col.pitch_tm2_tp1],
    hist: r[col.hist_ticks], players, hits, pen, hit: enemyHits.length > 0, hitGroup: enemyHits.length ? group(enemyHits[0][1]) : null,
    hitPid: enemyHits.length ? enemyHits[0][0] : null, tgt: r[col.cone_target], tdist: r[col.cone_dist], match: r[col.match], split: doc.splits[r[col.match]],
  });
}
console.log(`aim_ballistics: ${shots.length} gun shots loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

// reconstruct the weapon state (accuracy penalty, recoil index, aim punch) from the shot history
function gunAt(s) {
  const g = new BL.GunState();
  const ducking = s.duck > 0.5;
  const H = s.hist.length ? s.hist[s.hist.length - 1] : 0;
  const shotsAt = new Set(s.hist);
  for (let k = H; k >= 0; k--) {
    g.step(DT, s.w, s.wid, s.mode, ducking);
    if (k > 0 && shotsAt.has(k)) g.fire(s.w, s.wid, s.mode, ducking);
  }
  return g;
}

// Monte Carlo replay of one shot: returns { p (enemy hit), pTeam, groups: {head, ...} probabilities, inacc, punch }
function replay(s, o = {}) {
  const off = o.offset ?? 0;
  const yaw0 = s.yaw[2 + off], pitch0 = s.pitch[2 + off];
  // sub-tick: the shot leaves at a uniform moment between the previous tick's view and this tick's view
  const dyaw = ((s.yaw[2 + off] - s.yaw[1 + off] + 540) % 360) - 180, dpitch = s.pitch[2 + off] - s.pitch[1 + off];
  const g = o.noRecoil ? null : (s._gun || (s._gun = gunAt(s)));
  const ducking = s.duck > 0.5;
  const motion = { speed: s.speed, walking: s.walk, grounded: s.ground, ducking, scoped: s.scoped };
  const pen = g ? g.penalty(s.w, s.wid, s.mode, ducking) : BL.baseInaccuracy(s.w, s.mode, ducking);
  let inacc = BL.inaccuracy(s.w, s.mode, pen, motion);
  if (o.spreadScale) inacc *= o.spreadScale;
  const spread = BL.spreadOf(s.w, s.mode) * (o.spreadScale || 1);
  const punch = g ? g.bulletPunch() : { pitch: 0, yaw: 0 };
  if (o.recoilYaw != null) punch.yaw *= o.recoilYaw;
  if (o.recoilPitch != null) punch.pitch *= o.recoilPitch;
  const rng = makeRng(o.seed ?? (s.r[col.tick] * 31 + s.r[col.pid]));
  let players = s.players;
  if (o.shift) players = s.players.map((q) => ({ ...q, x: q.x - q.vx * o.shift, y: q.y - q.vy * o.shift }));
  const env = { players, los };
  // extra noise: angular (deg) and positional at the target (units -> deg at the target's distance)
  const dRef = Math.max(50, s.tdist || 1000);
  const sig = Math.hypot(o.sigma || 0, (o.sigmaPos || 0) / dRef * 180 / Math.PI), cp = Math.max(0.2, Math.cos(pitch0 * Math.PI / 180));
  const res = { p: 0, pTeam: 0, groups: {}, inacc, punch };
  const n = o.samples ?? NS;
  for (let i = 0; i < n; i++) {
    const offv = BL.sampleSpread(rng, inacc, spread);
    let yaw = yaw0, pitch = pitch0;
    // the shot moment u between the shot tick (0) and the previous tick (1): uniform (the replay default) or drawn
    // by o.uFn (the flick-shot analysis)
    if (o.uFn) { const u = o.uFn(rng, s); yaw -= dyaw * u; pitch -= dpitch * u; }
    else if (o.subtick) { const u = rng(); yaw -= dyaw * u; pitch -= dpitch * u; }
    if (sig) { yaw += rng.normal(0, sig) / cp; pitch += rng.normal(0, sig); }
    const dir = BL.shotDirection(yaw, pitch, punch, offv);
    const r = BL.traceRay(env, s.eye, dir, { maxDist: s.w.range || 8192 });
    if (r.pid == null) continue;
    const q = players.find((z) => z.pid === r.pid);
    if (q.mate) { res.pTeam += 1 / n; continue; }
    res.p += 1 / n;
    res.groups[r.hitgroup] = (res.groups[r.hitgroup] || 0) + 1 / n;
  }
  return res;
}

const clampP = (p) => Math.min(0.995, Math.max(0.005, p));
const ll = (arr) => arr.reduce((a, [p, y]) => a + Math.log(y ? clampP(p) : 1 - clampP(p)), 0) / Math.max(1, arr.length);
const r4 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1e4) / 1e4);
const r5 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1e5) / 1e5);

// Population: an alive enemy within 10 deg of the view (to his head or chest reference point), no wallbang hurt.
// Occlusion is left to the replay (map mesh), so head-only exposures count: the camera annotation of the dataset
// marks many of them not visible, and 39% of the rifle hits on enemies outside the annotated cone are headshots
// against 6% inside it. `cone_target` (the annotated-visible enemy in the cone, combat.json's hit_prob population)
// is kept as a sub-population for the comparison with combat.json.
const D2R = Math.PI / 180;
for (const s of shots) {
  let best = null, ba = 10;
  for (const q of s.players) {
    if (q.mate) continue;
    for (const hz of [BL.HEAD_Z - BL.CROUCH_DROP * q.duck, BL.CHEST_Z - BL.CROUCH_DROP * q.duck]) {
      const dx = q.x - s.eye.x, dy = q.y - s.eye.y, dz = q.z + hz - s.eye.z;
      const L = Math.hypot(dx, dy, dz) || 1;
      const y = s.yaw[2] * D2R, p = s.pitch[2] * D2R;
      const c = (Math.cos(p) * Math.cos(y) * dx + Math.cos(p) * Math.sin(y) * dy - Math.sin(p) * dz) / L;
      const a = Math.acos(Math.max(-1, Math.min(1, c))) / D2R;
      if (a <= ba) { ba = a; best = q; }
    }
  }
  s.near = best ? best.pid : -1;
  s.ndist = best ? Math.hypot(best.x - s.eye.x, best.y - s.eye.y, best.z + 64 - s.eye.z) : null;
  s.vis = s.tgt >= 0;
  if (s.vis) { s.near = s.tgt; s.ndist = s.tdist; }
}
const pop = shots.filter((s) => s.near >= 0 && !s.pen);
for (const s of pop) { s.tgt = s.near; s.tdist = s.ndist; }
const popVis = pop.filter((s) => s.vis);
console.log(`population (enemy within 10 deg of the view, no penetration): ${pop.length}; annotated-visible cone: ${popVis.length}`);

// ---------------------------------------------------------------- replay settings and model variants (log-likelihood)
// Replay settings describe how the recorded data relate to the real shot (they are not part of the bots' model):
// which tick's view angles the shot used, the sub-tick moment between two ticks, and an extra angular noise for
// what the 64 Hz record cannot show (sub-tick view, lag compensation, animation). Model variants change
// ballistics.js itself (hitbox geometry, recoil). Every variant is scored by the mean log-likelihood of the
// real outcomes on a third of the train matches' population (hit: miss / hit; group: miss / head / neck / chest /
// stomach / arm / leg); the val + test matches are the held-out check (`calibration.val_test`).
const variants = {};
const sub = pop.filter((s, i) => s.split === 'train' && i % 3 === 0);
const evalCfg = (name, cfg, set = sub) => {
  let llh = 0, llg = 0, pr = 0, ph = 0, ah = 0, nh = 0;
  for (const s of set) {
    const r = replay(s, { ...cfg, samples: 32 });
    llh += Math.log(s.hit ? clampP(r.p) : 1 - clampP(r.p));
    llg += Math.log(Math.max(0.003, s.hit ? (r.groups[s.hitGroup] || 0) : 1 - r.p));
    pr += r.p; ph += r.groups.head || 0;
    if (s.hit) { nh++; if (s.hitGroup === 'head') ah++; }
  }
  const n = set.length;
  const v = { n, ll_hit: r4(llh / n), ll_group: r4(llg / n), pred_rate: r4(pr / n), actual_rate: r4(nh / n), pred_head_share: r4(ph / Math.max(1e-9, pr)), actual_head_share: r4(ah / Math.max(1, nh)) };
  variants[name] = v;
  console.log(`variant ${name}: ${JSON.stringify(v)}`);
  return v;
};
// default replay settings (chosen by --fit on the train matches of the aim cache v3; see docs/SIM.md "Ballistics validation")
let REPLAY = { offset: 0, subtick: true, sigma: 0.3, sigmaPos: 4, shift: 4 / 64 };
const fit = argv.includes('--fit');
const bestOf = (names, key = 'll_hit') => names.reduce((a, b) => (variants[b][key] > variants[a][key] ? b : a));
if (fit) {
  // 1. timing
  const tn = [];
  for (const off of [-1, 0, 1]) for (const st of [false, true]) { const n = `timing_offset${off}_subtick${st ? 1 : 0}`; evalCfg(n, { offset: off, subtick: st, sigma: 0 }); tn.push([n, off, st]); }
  const bt = tn.find((x) => x[0] === bestOf(tn.map((x) => x[0])));
  REPLAY.offset = bt[1]; REPLAY.subtick = bt[2];
  // 2. extra noise: angular (view) x positional (victim position / animation at the target)
  const sn = [];
  for (const sg of [0, 0.3, 0.6]) for (const sp of [0, 4, 8, 12]) { const n = `noise_ang${sg}_pos${sp}`; evalCfg(n, { ...REPLAY, sigma: sg, sigmaPos: sp }); sn.push([n, sg, sp]); }
  const bs = sn.find((x) => x[0] === bestOf(sn.map((x) => x[0])));
  REPLAY.sigma = bs[1]; REPLAY.sigmaPos = bs[2];
  // 3. lag compensation (victims where the shooter saw them, one or two ticks earlier)
  const ln = [];
  for (const sh of [0, 2 / 64, 4 / 64, 6 / 64]) { const n = `victim_shift_${Math.round(sh * 64)}ticks`; evalCfg(n, { ...REPLAY, shift: sh }); ln.push([n, sh]); }
  REPLAY.shift = ln.find((x) => x[0] === bestOf(ln.map((x) => x[0])))[1];
}
// model variants (reported; the chosen ones are written into ballistics.js by hand, with this table as the record)
const sprays = sub.filter((s) => s.cat === 'rifle' && s.hist.length && s.hist[0] <= 1.5 * s.w.cycle_time * 64 + 1 && s.hist.length >= 3);
if (fit) {
  for (const ry of [1, 0, -1]) evalCfg(`recoil_yaw_x${ry}_sprays`, { ...REPLAY, recoilYaw: ry }, sprays);
  evalCfg('no_recoil_punch_sprays', { ...REPLAY, noRecoil: true }, sprays);
  for (const sc of [0.75, 1.25]) evalCfg(`spread_x${sc}`, { ...REPLAY, spreadScale: sc });
  const e0 = BL.MOVE.exp;
  BL.MOVE.exp = 1; for (const s of sub) delete s._gun; evalCfg('move_exp_1', REPLAY); BL.MOVE.exp = e0; for (const s of sub) delete s._gun;
  // hitbox geometry around the proxies: greedy coordinate search (2 passes) over the stand heights of the head,
  // neck, upper chest (spine_3) and chest (spine_2), the crouched head drop and the spine_1 group, scored by the
  // hitgroup log-likelihood; each capsule keeps its cited CS2 surface area
  const bone = (n) => BL.BONES.find((b) => b.bone === n);
  const params = [
    ['spine_1_group', ['stomach', 'chest'], (v) => { bone('spine_1').group = v; }],
    ['spine_3_z', [51, 53, 55, 57, 59, 61], (v) => { const b = bone('spine_3'); b.stand.c = [b.stand.c[0], 0, v]; b.crouch.c = [b.crouch.c[0], 0, v - 18]; }],
    ['spine_2_z', [46, 48, 50, 52], (v) => { const b = bone('spine_2'); b.stand.c = [b.stand.c[0], 0, v]; b.crouch.c = [b.crouch.c[0], 0, v - 18]; }],
    ['neck_z', [58.4, 60.4, 62.4], (v) => { const b = bone('neck_0'); b.stand.c = [b.stand.c[0], 0, v]; b.crouch.c = [b.crouch.c[0], 0, v - 18]; }],
    ['head_z', [63, 64.5, 66, 67.5, 69], (v) => { const b = bone('head_0'); b.stand.c = [b.stand.c[0], 0, v]; b.crouch.c = [b.crouch.c[0], 0, v - 18]; }],
    // the head radius (the cited area fixed: a rounder head is shorter)
    ['head_r', [4.2, 4.8, 5.3], (v) => { const b = bone('head_0'); b.r = v; b.len = Math.max(0, (b.area - 4 * Math.PI * v * v) / (2 * Math.PI * v)); }],
    ['arms_dx', [3, 0, -3, -6], (v) => { for (const b of arms) { b.stand.c = [armC[b.bone][0][0] + v, armC[b.bone][0][1], armC[b.bone][0][2] + cur.arms_dz]; b.crouch.c = [armC[b.bone][1][0] + v, armC[b.bone][1][1], armC[b.bone][1][2] + cur.arms_dz]; } }],
    ['arms_dz', [0, -4, -8], (v) => { for (const b of arms) { b.stand.c = [armC[b.bone][0][0] + cur.arms_dx, armC[b.bone][0][1], armC[b.bone][0][2] + v]; b.crouch.c = [armC[b.bone][1][0] + cur.arms_dx, armC[b.bone][1][1], armC[b.bone][1][2] + v]; } }],
  ];
  const arms = BL.BONES.filter((b) => b.group === 'arm');
  const armC = Object.fromEntries(arms.map((b) => [b.bone, [b.stand.c.slice(), b.crouch.c.slice()]]));
  const cur = { spine_1_group: 'chest', spine_3_z: 59, spine_2_z: 52, neck_z: 58.4, head_z: 66, head_r: 4.2, arms_dx: 0, arms_dz: 0 };   // the start of the search (the placements before the trigger pass; the arms relative to ballistics.js); the anatomical guess was stomach / 53 / 48
  const setAll = (c) => { const keep = { ...cur }; Object.assign(cur, c); for (const [k, , f] of params) f(c[k]); Object.assign(cur, keep); };
  const geomFit = [];
  for (let pass = 0; pass < 2; pass++) {
    for (const [k, vals] of params) {
      let bestV = cur[k], bestS = -Infinity;
      for (const v of vals) {
        const c = { ...cur, [k]: v }; setAll(c);
        const name = 'geom_' + Object.entries(c).map(([a, b]) => `${a}=${b}`).join(',');
        const r = variants[name] || evalCfg(name, REPLAY);
        if (r.ll_group > bestS) { bestS = r.ll_group; bestV = v; }
      }
      cur[k] = bestV;
      geomFit.push({ pass, param: k, value: bestV, ll_group: bestS });
    }
  }
  setAll(cur);
  console.log('geometry fit', JSON.stringify(cur));
  variants.geometry_fit = { chosen: cur, steps: geomFit };
  const crouched = sub.filter((s) => { const q = s.players.find((z) => z.pid === s.tgt); return q && q.duck > 0.5; });
  const hb = bone('head_0'), hc0 = hb.crouch.c.slice();
  for (const drop of [18, 14, 10]) { hb.crouch.c = [hc0[0], 0, hb.stand.c[2] - drop]; evalCfg(`crouch_head_drop${drop}_crouched_targets`, REPLAY, crouched); }
  hb.crouch.c = hc0;
}
// ---------------------------------------------------------------- flick shots (sub-tick moment of fast-view shots)
// Shots fired while the view turns fast (>= 4 deg between the previous and the shot tick, 256 deg/s): where in the
// tick was the bullet fired? The moment u (0 = shot tick, 1 = previous tick) is scored by the replay log-likelihood
// of the recorded hurts: uniform (no timing), the recorded tick view, the moment of closest approach of the view
// to the nearest enemy (head or chest point; u*), and u* + a timing jitter (Gaussian, ms; grid 2-32 ms). The variant
// is chosen on the train matches' shots; the val + test shots are the held-out check.
function flickShots() {
  const angTo = (s, yawDeg, pitchDeg, q, hz) => {
    const dx = q.x - s.eye.x, dy = q.y - s.eye.y, dz = q.z + hz - s.eye.z;
    const L = Math.hypot(dx, dy, dz) || 1;
    const y = yawDeg * D2R, p = pitchDeg * D2R;
    const c = (Math.cos(p) * Math.cos(y) * dx + Math.cos(p) * Math.sin(y) * dy - Math.sin(p) * dz) / L;
    return Math.acos(Math.max(-1, Math.min(1, c))) / D2R;
  };
  const viewStep = (s) => Math.hypot(((s.yaw[2] - s.yaw[1] + 540) % 360) - 180, s.pitch[2] - s.pitch[1]);
  const fast = shots.filter((s) => !s.pen && viewStep(s) >= 4);
  const all = shots.filter((s) => !s.pen);
  const N = 32;
  for (const s of fast) {
    // closest approach of the view to an enemy's head / chest point along the tick (u from 0 at t to 1 at t-1)
    const dyaw = ((s.yaw[2] - s.yaw[1] + 540) % 360) - 180, dp = s.pitch[2] - s.pitch[1];
    let best = { a: Infinity, u: 0 };
    for (const q of s.players) {
      if (q.mate) continue;
      for (const hz of [BL.HEAD_Z - BL.CROUCH_DROP * q.duck, BL.CHEST_Z - BL.CROUCH_DROP * q.duck]) {
        for (let k = 0; k <= N; k++) {
          const u = k / N, a = angTo(s, s.yaw[2] - dyaw * u, s.pitch[2] - dp * u, q, hz);
          if (a < best.a) best = { a, u, pid: q.pid };
        }
      }
    }
    s.uStar = best.u; s.aMin = best.a;
    s.aTick = Math.min(...s.players.filter((q) => !q.mate).flatMap((q) => [angTo(s, s.yaw[2], s.pitch[2], q, BL.HEAD_Z - BL.CROUCH_DROP * q.duck), angTo(s, s.yaw[2], s.pitch[2], q, BL.CHEST_Z - BL.CROUCH_DROP * q.duck)]), 180);
    s.stepDeg = viewStep(s);
  }
  const reflect = (u) => { u = Math.abs(u); u = u % 2; return u > 1 ? 2 - u : u; };
  const cfgs = [['uniform', { ...REPLAY, uFn: (rng) => rng() }], ['tick_view', { ...REPLAY, uFn: () => 0 }], ['closest_approach', { ...REPLAY, uFn: (rng, s) => s.uStar }]];
  for (const ms of [2, 4, 8, 16, 32]) cfgs.push([`closest_approach_jitter_${ms}ms`, { ...REPLAY, uFn: (rng, s) => reflect(s.uStar + rng.normal(0, ms / 1000 * 64)) }]);
  const res = {}, resCheck = {};
  const hurts = all.filter((s) => s.hit);
  const hurtsFast = fast.filter((s) => s.hit);
  const fastTrain = fast.filter((s) => s.split === 'train'), fastCheck = fast.filter((s) => s.split !== 'train');
  for (const [name, cfg] of cfgs) {
    for (const [set, dst] of [[fastTrain, res], [fastCheck, resCheck]]) {
      let llh = 0, pr = 0, ph = 0, prOut = 0;
      for (const s of set) {
        const r = replay(s, { ...cfg, samples: 32, seed: s.r[col.tick] * 31 + s.r[col.pid] + 7 });
        llh += Math.log(s.hit ? clampP(r.p) : 1 - clampP(r.p));
        pr += r.p; ph += r.groups.head || 0;
        if (s.aTick > 10) prOut += r.p;
      }
      dst[name] = { n: set.length, ll_hit: r5(llh / set.length), pred_hits: Math.round(pr), actual_hits: set.filter((s) => s.hit).length, pred_head_share: r4(ph / Math.max(1e-9, pr)), pred_hits_no_enemy_within_10deg_of_tick_view: Math.round(prOut) };
    }
    console.log(`flick shots ${name}: train ${JSON.stringify(res[name])} val+test ${JSON.stringify(resCheck[name])}`);
  }
  const q = (a) => { const x = a.slice().sort((p, r) => p - r); const at = (f) => r4(x[Math.min(x.length - 1, Math.floor(f * x.length))]); return x.length ? { p10: at(0.1), p25: at(0.25), p50: at(0.5), p75: at(0.75), p90: at(0.9), n: x.length } : null; };
  const outTick = (s) => s.aTick > 10;
  const best = Object.entries(res).reduce((a, b) => (b[1].ll_hit > a[1].ll_hit ? b : a))[0];
  return {
    note: 'gun shots (no wallbang) with the view turning >= 4 deg between the previous and the shot tick (>= 256 deg/s); u = moment of the shot between the shot tick (0) and the previous tick (1); variants scored by the replay log-likelihood of the recorded hurts (32 bullets per shot): variants = the train matches (the choice, best), variants_val_test = the held-out check',
    n_shots: fast.length, share_of_gun_shots: r4(fast.length / all.length),
    hurts: hurtsFast.length, share_of_gun_hurts: r4(hurtsFast.length / Math.max(1, hurts.length)),
    head_share_of_their_hurts: r4(hurtsFast.filter((s) => s.hitGroup === 'head').length / Math.max(1, hurtsFast.length)),
    hurts_with_no_enemy_within_10deg_of_tick_view: hurtsFast.filter(outTick).length,
    all_hurts_with_no_enemy_within_10deg_of_tick_view: hurts.filter((s) => { const a = Math.min(...s.players.filter((z) => !z.mate).flatMap((z) => [angTo(s, s.yaw[2], s.pitch[2], z, BL.HEAD_Z - BL.CROUCH_DROP * z.duck), angTo(s, s.yaw[2], s.pitch[2], z, BL.CHEST_Z - BL.CROUCH_DROP * z.duck)]), 180); return a > 10; }).length,
    view_step_deg: q(fast.map((s) => s.stepDeg)), view_step_deg_hurts: q(hurtsFast.map((s) => s.stepDeg)),
    closest_approach_deg: q(fast.map((s) => s.aMin)), closest_approach_deg_hurts: q(hurtsFast.map((s) => s.aMin)),
    u_star: q(fast.map((s) => s.uStar)), u_star_hurts: q(hurtsFast.map((s) => s.uStar)),
    view_past_target_at_tick_deg_hurts: q(hurtsFast.map((s) => s.aTick)),
    variants: res, variants_val_test: resCheck, best, best_val_test: Object.entries(resCheck).reduce((a, b) => (b[1].ll_hit > a[1].ll_hit ? b : a))[0], fitted_on: 'train',
  };
}
const flickRes = argv.includes('--flick') || !argv.includes('--no-flick') ? flickShots() : null;
if (argv.includes('--flick-only')) { console.log(JSON.stringify(flickRes, null, 1)); process.exit(0); }
if (fit || argv.includes('--recoil-check')) {
  // recoil of rifle sprays (shots 2+ of a pull): the reconstructed recoil table (a PROXY, see ballistics.js) scaled
  // per axis; x0 horizontal = the modelled sideways kick carries no information about where pro bullets went
  const sp2 = pop.filter((s, i) => s.split === 'train' && i % 2 === 0 && s.cat === 'rifle' && s.hist.length && s.hist[0] <= 1.5 * s.w.cycle_time * 64 + 1);
  // multipliers relative to ballistics.js RECOIL.pitchScale / yawScale (the chosen grid point is x1 / x1)
  for (const ry of [2, 1, 0]) for (const rp of [0.8, 0.9, 1, 1.1, 1.2]) evalCfg(`spray_recoil_pitch_x${rp}_yaw_x${ry}`, { ...REPLAY, recoilYaw: ry, recoilPitch: rp }, sp2);
}
if (argv.includes('--sniper-check')) {
  const sn = pop.filter((s) => s.cat === 'sniper');
  for (const sh of [2, 4, 6, 8, 12]) evalCfg(`sniper_shift${sh}`, { ...REPLAY, shift: sh / 64 }, sn);
  for (const sh of [4, 6, 8]) evalCfg(`all_shift${sh}`, { ...REPLAY, shift: sh / 64 });
  const rf = sub.filter((s) => s.cat === 'rifle' && s.tdist > 1500);
  for (const [sg, sp] of [[0.3, 8], [0, 8], [0, 4], [0.3, 4]]) evalCfg(`rifle_far_ang${sg}_pos${sp}`, { ...REPLAY, sigma: sg, sigmaPos: sp }, rf);
}
console.log(`replay settings: ${JSON.stringify(REPLAY)}`);
const best = REPLAY.offset;

// ---------------------------------------------------------------- calibration with the chosen variant
for (const s of pop) s.pred = replay(s, REPLAY);
const cal = { by_category: {}, by_shot_index: [], by_gap: [], hitgroups: {}, overall: {} };
const agg = (arr) => {
  const n = arr.length;
  if (!n) return { n: 0 };
  const pred = arr.reduce((a, s) => a + s.pred.p, 0) / n, act = arr.filter((s) => s.hit).length / n;
  const ph = arr.reduce((a, s) => a + (s.pred.groups.head || 0), 0), ah = arr.filter((s) => s.hit && s.hitGroup === 'head').length;
  const pHits = arr.reduce((a, s) => a + s.pred.p, 0), aHits = arr.filter((s) => s.hit).length;
  // loglik: hit / miss; loglik_group: miss / the recorded hitgroup (the criterion of the hitbox fit), per shot
  const llg = arr.reduce((a, s) => a + Math.log(Math.max(0.003, s.hit ? (s.pred.groups[s.hitGroup] || 0) : 1 - s.pred.p)), 0) / n;
  return { n, pred: r4(pred), actual: r4(act), pred_head_share_of_hits: r4(pHits ? ph / pHits : null), actual_head_share_of_hits: r4(aHits ? ah / aHits : null), loglik: r4(ll(arr.map((s) => [s.pred.p, s.hit]))), loglik_group: r4(llg) };
};
cal.overall = agg(pop);
cal.annotated_visible = agg(popVis);
cal.not_annotated_visible = agg(pop.filter((s) => !s.vis));
for (const c of ['pistol', 'smg', 'rifle', 'sniper']) {
  const pc = pop.filter((s) => s.cat === c);
  if (!pc.length) continue;
  const row = { all: agg(pc), standing: [], moving: [], bins: BINS };
  for (const mv of [false, true]) for (let b = 0; b + 1 < BINS.length; b++) {
    const z = pc.filter((s) => s.moving === mv && binOf(s.tdist) === b);
    row[mv ? 'moving' : 'standing'].push(z.length >= 20 ? agg(z) : { n: z.length });
  }
  cal.by_category[c] = row;
}
// shot index within a pull (history shots within 1.5 cycle times chain) and gap since the previous shot
const pullIndex = (s) => { let k = 1, prev = 0; for (const h of s.hist) { if (h - prev > 1.5 * s.w.cycle_time * 64 + 1) break; k++; prev = h; } return k; };
for (const [lo, hi] of [[1, 1], [2, 2], [3, 4], [5, 7], [8, 12], [13, 99]]) {
  const z = pop.filter((s) => s.cat === 'rifle' && pullIndex(s) >= lo && pullIndex(s) <= hi);
  cal.by_shot_index.push({ shots: `${lo}-${hi}`, ...agg(z) });
}
for (const [lo, hi] of [[0, 8], [9, 16], [17, 32], [33, 64], [65, 1e9]]) {
  const z = pop.filter((s) => s.cat === 'rifle' && (s.hist.length ? s.hist[0] : 1e9) >= lo && (s.hist.length ? s.hist[0] : 1e9) <= hi);
  cal.by_gap.push({ gap_ticks: `${lo}-${hi === 1e9 ? 'inf' : hi}`, ...agg(z) });
}
// hitgroup distribution of hits: predicted (expected over samples) vs actual
const hgP = {}, hgA = {};
for (const s of pop) {
  for (const [g, p] of Object.entries(s.pred.groups)) hgP[g] = (hgP[g] || 0) + p;
  if (s.hit) hgA[s.hitGroup] = (hgA[s.hitGroup] || 0) + 1;
}
const sP = Object.values(hgP).reduce((a, b) => a + b, 0), sA = Object.values(hgA).reduce((a, b) => a + b, 0);
for (const g of new Set([...Object.keys(hgP), ...Object.keys(hgA)])) cal.hitgroups[g] = { pred: r4((hgP[g] || 0) / sP), actual: r4((hgA[g] || 0) / sA) };
// crouched vs standing targets: head share
const tduck = (s) => { const q = s.players.find((z) => z.pid === s.tgt); return q ? q.duck : 0; };
cal.target_stance = { standing: agg(pop.filter((s) => tduck(s) < 0.1)), crouched: agg(pop.filter((s) => tduck(s) > 0.9)) };
// reliability diagram: shots binned by predicted P(hit)
cal.reliability = [];
for (const [lo, hi] of [[0, 0.02], [0.02, 0.1], [0.1, 0.25], [0.25, 0.5], [0.5, 0.75], [0.75, 0.9], [0.9, 1.01]]) {
  const z = pop.filter((s) => s.pred.p >= lo && s.pred.p < hi);
  cal.reliability.push({ p_lo: lo, p_hi: Math.min(1, hi), ...agg(z) });
}
// killing shots (a hurt whose victim is dead on the shot tick; hits[4], aim.json cache v2) against the others: the
// killing shots are where most pro headshots are
const killShot = (s) => s.hits.some((h) => h[4] === 1 && !s.players.find((q) => q.pid === h[0] && q.mate));
cal.by_kill = { killing_shots: agg(pop.filter(killShot)), other_shots: agg(pop.filter((s) => !killShot(s))) };
// split check: the same numbers on the val + test matches only (held out from every fit above), and on train
cal.val_test = agg(pop.filter((s) => s.split === 'val' || s.split === 'test'));
cal.train = agg(pop.filter((s) => s.split === 'train'));

// hits outside the population (no visible enemy in the cone): how many does the replay explain
const outside = shots.filter((s) => s.near < 0 && s.hit && !s.pen);
let explained = 0;
for (const s of outside) explained += replay(s, { ...REPLAY, samples: 16 }).p;
cal.hits_outside_population = { n: outside.length, pred_hits: r4(explained), note: 'hurts by shots without an enemy within 10 deg of the view (sprays dragged off the reference points, very close targets)' };
cal.wallbang_hurts = shots.filter((s) => s.pen).length;

// ---------------------------------------------------------------- pull continuation (cs2bot/stats/aim_engaged.py fits it)
// Per gun shot at an enemy within 10 deg (the population): where the bullet went without the spread (the recorded
// view + the reconstructed bullet punch) relative to the target's head centre (deg), the inaccuracy (rad), the distance
// and whether the trigger stays down for another bullet (the shooter's next shot with the same weapon within 1.5 cycle
// times); rows for the fit of the pull length in aim_engaged.pull_block.
const pullRowsPath = arg('pull-rows', null);
if (pullRowsPath) {
  const byKey = new Map();
  for (const s of shots) { const k = s.match + ':' + s.r[col.pid]; if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(s); }
  for (const arr of byKey.values()) {
    arr.sort((a, b) => a.r[col.tick] - b.r[col.tick]);
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i], nx = arr[i + 1];
      s.cont = !!nx && nx.wid === s.wid && nx.r[col.tick] - s.r[col.tick] <= 1.5 * s.w.cycle_time * 64 + 1;
    }
  }
  const rows = [];
  for (const s of pop) {
    const q = s.players.find((z) => z.pid === s.tgt);
    if (!q) continue;
    const g = s._gun || (s._gun = gunAt(s));
    const bp = g.bulletPunch();
    const ducking = s.duck > 0.5;
    const pen = g.penalty(s.w, s.wid, s.mode, ducking);
    const inacc = BL.inaccuracy(s.w, s.mode, pen, { speed: s.speed, walking: s.walk, grounded: s.ground, ducking, scoped: s.scoped });
    const hz = q.z + BL.HEAD_Z - BL.CROUCH_DROP * q.duck;
    const dx = q.x - s.eye.x, dy = q.y - s.eye.y, dz = hz - s.eye.z, hd = Math.hypot(dx, dy);
    const ty = Math.atan2(dy, dx) / D2R, tp = -Math.atan2(dz, hd) / D2R;
    const yaw = s.yaw[2] + bp.yaw, pitch = s.pitch[2] + bp.pitch;
    const eh = (((yaw - ty + 540) % 360) - 180) * Math.cos(tp * D2R), ev = pitch - tp;
    const killed = s.hits.some((h) => h[4] === 1 && h[0] === q.pid);
    // view_*: the recorded view alone (no punch); annotated_visible: the target is the annotated-visible enemy of the cone
    // (the state of the shot tick, build_aim.py's selection)
    const vh = (((s.yaw[2] - ty + 540) % 360) - 180) * Math.cos(tp * D2R), vv = s.pitch[2] - tp;
    rows.push([s.split === 'train' ? 0 : s.split === 'val' ? 1 : 2, s.cat, r4(eh), r4(ev), r4(hd), r4(inacc), q.duck > 0.5 ? 1 : 0, pullIndex(s), s.cont ? 1 : 0, killed ? 1 : 0, s.hit ? 1 : 0, r4(s.speed / (s.scoped && s.w.max_speed_alt ? s.w.max_speed_alt : s.w.max_speed)),
      r4(vh), r4(vv), s.vis ? 1 : 0, r4(Math.hypot(q.vx || 0, q.vy || 0))]);
  }
  await fs.writeFile(pullRowsPath, JSON.stringify({ columns: ['split', 'cat', 'bullet_h_err_head_deg', 'bullet_v_err_head_deg', 'hdist', 'inacc_rad', 'target_crouched', 'bullet_of_pull', 'next_bullet', 'killed_target', 'hit', 'speed_frac',
    'view_h_err_head_deg', 'view_v_err_head_deg', 'annotated_visible', 'target_speed'], rows }));
  console.log(`pull rows: ${rows.length} -> ${pullRowsPath}`);
}

// ---------------------------------------------------------------- recoil compensation of pro sprays
// eye vertical error to the target's head vs the model's bullet punch: ev = a + c * (-punch_pitch); c = 1 means the
// pro moves his crosshair down by exactly the modelled kick, so his bullets stay on the head
const comp = { rifle: [] };
for (const s of pop) {
  if (s.cat !== 'rifle') continue;
  const q = s.players.find((z) => z.pid === s.tgt);
  if (!q) continue;
  const hz = q.z + BL.HEAD_Z - BL.CROUCH_DROP * q.duck;
  const dx = q.x - s.eye.x, dy = q.y - s.eye.y, dz = hz - s.eye.z;
  const tp = -Math.atan2(dz, Math.hypot(dx, dy)) * 180 / Math.PI;
  const ty = Math.atan2(dy, dx) * 180 / Math.PI;
  const ev = s.pitch[2 + best] - tp;
  const eh = (((s.yaw[2 + best] - ty + 540) % 360) - 180);
  const g = s._gun || (s._gun = gunAt(s));
  const bp = g.bulletPunch();
  comp.rifle.push([ev, -bp.pitch, eh, -bp.yaw, pullIndex(s), s.split]);
}
const regress = (pts) => {
  const n = pts.length; if (n < 10) return null;
  const mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
  let sxy = 0, sxx = 0, syy = 0; for (const [x, y] of pts) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
  const b = sxy / sxx; return { slope: r4(b), intercept: r4(my - b * mx), r2: r4((sxy * sxy) / (sxx * syy)), n };
};
const robustClip = (v) => Math.max(-15, Math.min(15, v));
const cv = comp.rifle.filter((x) => x[4] >= 2);
const compensation = {
  note: 'rifle shots 2+ of a pull at a visible enemy: eye vertical (horizontal) error to the head regressed on the modelled bullet punch (deg); slope 1 = the pro cancels the modelled kick exactly',
  vertical: regress(cv.map((x) => [x[1], robustClip(x[0])])), horizontal: regress(cv.map((x) => [x[3], robustClip(x[2])])),
  by_shot: [],
};
// The modelled kick is a reconstruction (the CS2 spray patterns are not public), so its error toward the real kick
// attenuates the least-squares slope (r2 0.65). The bullet of the pull moves the real kick and is independent of that
// reconstruction error: as an instrument it gives the compensation without the attenuation (Wald / IV estimate over
// all bullets of the pulls, the eye error clipped as above); the simulator uses it (aim.js compV).
const ivFit = (z) => {
  const n = z.length, mz = z.reduce((a, x) => a + x[4], 0) / n, mk = z.reduce((a, x) => a + x[1], 0) / n, me = z.reduce((a, x) => a + robustClip(x[0]), 0) / n;
  let cez = 0, ckz = 0;
  for (const x of z) { cez += (robustClip(x[0]) - me) * (x[4] - mz); ckz += (x[1] - mk) * (x[4] - mz); }
  const b = cez / ckz;
  return { slope: r4(b), intercept: r4(me - b * mk), n };
};
// The same instrument with medians: per bullet of the pull (1..30), the median eye error against the median modelled
// kick, weighted least squares over the bullets (robust to the skewed tails that the clipped means keep)
const ivMedFit = (z) => {
  const pts = [];
  const med = (a) => { const s = a.slice().sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
  for (let k = 1; k <= 30; k++) { const g = z.filter((x) => x[4] === k); if (g.length >= 30) pts.push([med(g.map((x) => x[1])), med(g.map((x) => x[0])), g.length]); }
  const W = pts.reduce((a, p) => a + p[2], 0), mx = pts.reduce((a, p) => a + p[2] * p[0], 0) / W, my = pts.reduce((a, p) => a + p[2] * p[1], 0) / W;
  let sxy = 0, sxx = 0; for (const [x, y, w] of pts) { sxy += w * (x - mx) * (y - my); sxx += w * (x - mx) ** 2; }
  return { slope: r4(sxy / sxx), intercept: r4(my - (sxy / sxx) * mx), bullets: pts.length, n: W };
};
{
  const z = comp.rifle.filter((x) => x[4] >= 1 && x[4] <= 30);
  compensation.vertical_iv_median = { ...ivMedFit(z.filter((x) => x[5] === 'train')), fitted_on: 'train', val_test: ivMedFit(z.filter((x) => x[5] !== 'train')),
    note: 'per bullet of the pull: median eye error against the median modelled kick, weighted least squares over the bullets' };
  compensation.vertical_iv = { ...ivFit(z.filter((x) => x[5] === 'train')), fitted_on: 'train', val_test: ivFit(z.filter((x) => x[5] !== 'train')), all: ivFit(z),
    instrument: 'bullet of the pull (1-30)',
    note: 'eye vertical error to the head = intercept + slope x modelled kick, the slope estimated with the bullet of the pull as the instrument (no attenuation by the error of the reconstructed kick)' };
}
for (const [lo, hi] of [[1, 1], [2, 2], [3, 4], [5, 7], [8, 12], [13, 30]]) {
  const z = comp.rifle.filter((x) => x[4] >= lo && x[4] <= hi);
  if (z.length < 20) continue;
  const med = (a) => { const s = a.slice().sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
  compensation.by_shot.push({ shots: `${lo}-${hi}`, n: z.length, eye_below_head_p50_deg: r4(med(z.map((x) => x[0]))), model_kick_up_p50_deg: r4(med(z.map((x) => x[1]))) });
}

// ---------------------------------------------------------------- examples for tests/sim_aim.mjs
const examples = [];
const pick = (cond, k) => { for (const s of pop) { if (examples.length >= 40 || k <= 0) break; if (cond(s)) { examples.push(s); k--; } } };
// recorded hits whose hitgroup the replay predicts with >= 60%, and clear misses (a regression check of the replay
// pipeline for tests/sim_aim.mjs; the calibration tables above are the validation)
const top = (s) => Object.entries(s.pred.groups).sort((a, b) => b[1] - a[1])[0];
const topIs = (s, g, p) => { const t = top(s); return !!t && t[0] === g && t[1] >= p; };
// the rifle headshots the replay finds most likely to be headshots
for (const s of pop.filter((z) => z.hit && z.hitGroup === 'head' && z.cat === 'rifle' && topIs(z, 'head', 0.25)).sort((a, b) => (b.pred.groups.head || 0) - (a.pred.groups.head || 0)).slice(0, 3)) examples.push(s);
pick((s) => s.hit && s.hitGroup === 'chest' && s.cat === 'rifle' && topIs(s, 'chest', 0.6), 2);
pick((s) => s.hit && s.cat === 'pistol' && topIs(s, s.hitGroup, 0.5), 2);
pick((s) => s.hit && s.cat === 'sniper' && topIs(s, s.hitGroup, 0.5), 1);
pick((s) => !s.hit && s.pred.p <= 0.01 && s.tdist > 800, 3);
const exOut = examples.map((s) => ({
  weapon: s.wid, eye: s.eye, yaw: s.yaw[2 + best], pitch: s.pitch[2 + best], duck: s.duck, speed: s.speed, walk: s.walk, grounded: s.ground, scoped: s.scoped,
  // the players where the replay put them (lag compensation: REPLAY.shift back along their velocity)
  hist: s.hist, players: s.players.map((q) => ({ pid: q.pid, mate: q.mate, x: r4(q.x - q.vx * (REPLAY.shift || 0)), y: r4(q.y - q.vy * (REPLAY.shift || 0)), z: q.z, duck: q.duck, yaw: q.yaw })),
  actual: { hit: s.hit, pid: s.hitPid, hitgroup: s.hitGroup }, pred_p: r4(s.pred.p), dist: s.tdist,
}));

const out = {
  version: 1, created: new Date().toISOString().slice(0, 10), samples_per_shot: NS, n_shots: shots.length, n_population: pop.length, n_population_annotated_visible: popVis.length,
  replay: REPLAY, variants, calibration: cal, recoil_compensation: compensation, examples: exOut, flick_shots: flickRes,
  model: { recoil: BL.RECOIL, move: BL.MOVE, eye: [BL.EYE_STAND, BL.EYE_DUCK], bones: BL.BONES.map((b) => ({ bone: b.bone, group: b.group, area: b.area, r: b.r, len: Math.round(b.len * 100) / 100 })) },
  runtime_s: Math.round((performance.now() - t0) / 100) / 10,
};
console.log(JSON.stringify({ overall: cal.overall, hitgroups: cal.hitgroups, compensation: { v: compensation.vertical, h: compensation.horizontal } }, null, 1));
for (const c of Object.keys(cal.by_category)) {
  const row = cal.by_category[c];
  console.log(c, 'standing', row.standing.map((x) => x.n >= 20 ? `${x.pred}/${x.actual}` : '-').join(' '), '| moving', row.moving.map((x) => x.n >= 20 ? `${x.pred}/${x.actual}` : '-').join(' '));
}
console.log('by shot index', cal.by_shot_index.map((x) => `${x.shots}: ${x.pred}/${x.actual} (${x.n})`).join(', '));
console.log('by gap', cal.by_gap.map((x) => `${x.gap_ticks}: ${x.pred}/${x.actual} (${x.n})`).join(', '));
console.log('reliability', cal.reliability.map((x) => `${x.p_lo}-${x.p_hi}: ${x.pred}/${x.actual} (${x.n})`).join(', '));
console.log('stance', JSON.stringify(cal.target_stance));
console.log('killing shots', JSON.stringify(cal.by_kill));
console.log('compensation by shot', JSON.stringify(compensation.by_shot));
if (outPath) { await fs.writeFile(outPath, JSON.stringify(out)); console.log(`wrote ${outPath} in ${out.runtime_s} s`); }
