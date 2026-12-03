// Ballistics: player hitboxes, CS weapon inaccuracy / spread / recoil, and shot ray tracing against hitboxes and
// the map (docs/SIM.md "Ballistics", API in docs/CONTRACTS.md "Simulator"). Pure ES module, no DOM, deterministic
// (the caller passes the seeded rng). This module is the canonical one: the simulator's shots and the
// replay of recorded pro shots (tools/aim_ballistics.mjs) both go through it.
//
//   import { hitboxes, traceShot, traceRay, GunState, weaponMode, inaccuracy, sampleSpread, shotDirection } from './ballistics.js'
//   hitboxes(player)                     -> [{ bone, group, ax, ay, az, bx, by, bz, r }] in world units (19 capsules)
//   hitgroups: 'head' | 'neck' | 'chest' | 'stomach' | 'arm' | 'leg' (GROUP_MULT gives the damage multipliers)
//   traceShot(world, { origin, yaw, pitch | dir, weaponId, weapon?, motion?, gun?, punch?, inaccuracy?, rng, shooter, players?, los? })
//                                        -> { pid, hitgroup, dist, point, dir, inaccuracy } | null (nothing hit)
//   traceRay(env, origin, dir, { shooter, maxDist }) -> { pid|null, hitgroup|null, dist, point, wall }
//   new GunState()                       per player: accuracy penalty, recoil index and aim punch per weapon (CS rules)

import { D2R, R2D } from './geom.js';

// ------------------------------------------------------------------ player geometry
// View offset above the feet: 64.06 standing, 46.04 fully crouched (CS:GO VEC_VIEW / VEC_DUCK_VIEW; CS2 keeps the
// 72 / 54 unit hulls). Proxy for CS2 (community value; the sim world uses 64 / 46).
export const EYE_STAND = 64.06, EYE_DUCK = 46.04;
export const eyeHeight = (duck) => EYE_STAND - (EYE_STAND - EYE_DUCK) * Math.max(0, Math.min(1, duck || 0));
// Reference aim points of the aim measurement (cs2bot/stats/build_aim.py uses the same numbers; tests check it):
// head capsule centre 66 above the feet, a chest reference point 48, both 18 lower when crouched.
export const HEAD_Z = 66.0, CHEST_Z = 48.0, CROUCH_DROP = 18.0;

// CS2 hitbox capsules. Surface areas (u^2) are the CS2 values datamined by Ansimist (2023, "CS2 vs CS:GO hitbox
// surface area" spreadsheet, docs/SIM.md): head_0 361.39, neck_0 185.04, spine_0..3 686.12 / 727.64 / 802.49 /
// 691.15, pelvis 693.66, leg_upper 791.94, leg_lower 626.05, ankle 232.77, arm_upper 369.07, arm_lower 301.71,
// hand 117.78 / 119.81, left/right as listed. Radii, centres and axes are PROXIES (no public CS2 dump): body
// proportions of the 72-unit player in a rifle-holding pose; each capsule's segment length is solved from its cited
// area, L = (A - 4 pi r^2) / (2 pi r), so every capsule keeps the CS2 surface area. These placements were FITTED on
// the train matches: a third of their recorded pro shots with an enemy within 10 deg of the crosshair, killing shots
// included (16,440 shots of the aim cache v3, in which the M4A1-S, USP-S, MP5-SD and R8 hits count; until v2 they were
// misses; tools/aim_ballistics.mjs --fit, greedy search on the hitgroup log-likelihood; the val + test shots are the
// held-out check, docs/SIM.md "Ballistics validation"): the head capsule centre at 67.5 (1.5 above the reference point
// HEAD_Z) with radius 4.8, the upper chest (spine_3) at 57 and spine_2 at 48, the arms 9 u further back and 4 u lower
// than the rifle-pose guess, spine_1 counted as stomach (CS:GO's hitgroup of that bone is not documented). The fit on
// the v2 records had the head at 66 with radius 5.3 and spine_2 at 46; repeated --fit passes move between the two
// placements within 0.0005 per shot (the pose is weakly identified by the hits); with the replay settings of the same
// fit these have the best log-likelihood of both kinds on all train shots and on the val + test shots.
// Local frame: x forward (yaw), y left, z up, origin at the feet. [bone, group, area, r, standCentre, standAxis, crouchCentre, crouchAxis]
const B = [
  ['head_0', 'head', 361.39, 4.8, [-0.5, 0, 67.5], [0.1, 0, 1], [-0.5, 0, 49.5], [0.1, 0, 1]],
  ['neck_0', 'neck', 185.04, 3.0, [-0.9, 0, 58.4], [0.05, 0, 1], [-0.4, 0, 40.4], [0.2, 0, 1]],
  ['spine_3', 'chest', 691.15, 5.8, [-0.8, 0, 57.0], [0, 1, 0], [1.2, 0, 39.0], [0, 1, 0]],
  ['spine_2', 'chest', 802.49, 6.3, [-0.4, 0, 48.0], [0, 1, 0], [1.6, 0, 30.0], [0, 1, 0]],
  ['spine_1', 'stomach', 727.64, 6.0, [0, 0, 43.5], [0, 1, 0], [1.5, 0, 26.5], [0, 1, 0]],
  ['spine_0', 'stomach', 686.12, 5.8, [0, 0, 39.5], [0, 1, 0], [0.8, 0, 23.5], [0, 1, 0]],
  ['pelvis', 'stomach', 693.66, 5.8, [-0.5, 0, 35.5], [0, 1, 0], [-0.5, 0, 20.5], [0, 1, 0]],
  ['arm_upper_R', 'arm', 369.07, 3.3, [-8, -8.5, 48.25], [5, -2, -9.5], [-6, -8.5, 30.25], [5, -2, -9.5]],
  ['arm_lower_R', 'arm', 301.83, 2.8, [-0.75, -6.75, 43.25], [9.5, 5.5, -0.5], [1.25, -6.75, 25.25], [9.5, 5.5, -0.5]],
  ['hand_R', 'arm', 117.78, 2.0, [6.5, -3.75, 43.25], [5, 0.5, 0.5], [8.5, -3.75, 25.25], [5, 0.5, 0.5]],
  ['arm_upper_L', 'arm', 369.07, 3.3, [-7.25, 7.5, 48.25], [6.5, 0, -9.5], [-5.25, 7.5, 30.25], [6.5, 0, -9.5]],
  ['arm_lower_L', 'arm', 301.59, 2.8, [1.5, 4.75, 45], [11, -5.5, 3], [3.5, 4.75, 27], [11, -5.5, 3]],
  ['hand_L', 'arm', 119.81, 2.0, [9.5, 1.75, 46.75], [5, -0.5, 0.5], [11.5, 1.75, 28.75], [5, -0.5, 0.5]],
  ['leg_upper_L', 'leg', 791.94, 5.0, [0.5, 4.75, 26.0], [1, 0.5, -15], [7.5, 5.0, 18.75], [15, 1, -2.5]],
  ['leg_upper_R', 'leg', 791.69, 5.0, [0.5, -4.75, 26.0], [1, -0.5, -15], [7.5, -5.0, 18.75], [15, -1, -2.5]],
  ['leg_lower_L', 'leg', 625.99, 4.3, [0, 5.25, 11.25], [-2, 0.5, -14.5], [11.0, 5.75, 11.25], [-8, 0.5, -12.5]],
  ['leg_lower_R', 'leg', 626.11, 4.3, [0, -5.25, 11.25], [-2, -0.5, -14.5], [11.0, -5.75, 11.25], [-8, -0.5, -12.5]],
  ['ankle_L', 'leg', 232.98, 3.0, [2.0, 5.75, 3.25], [6, 0.5, -1.5], [9.75, 6.25, 3.5], [5.5, 0.5, -3]],
  ['ankle_R', 'leg', 232.56, 3.0, [2.0, -5.75, 3.25], [6, -0.5, -1.5], [9.75, -6.25, 3.5], [5.5, -0.5, -3]],
];
const norm3 = (v) => { const L = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / L, v[1] / L, v[2] / L]; };
export const BONES = B.map(([bone, group, area, r, sc, sa, cc, ca]) => {
  const len = Math.max(0, (area - 4 * Math.PI * r * r) / (2 * Math.PI * r));
  return { bone, group, area, r, len, stand: { c: sc, a: norm3(sa) }, crouch: { c: cc, a: norm3(ca) } };
});
export const N_BONES = BONES.length;
// hitgroup damage multipliers (CS2: head = weapon HeadshotMultiplier; stomach 1.25; legs 0.75; chest, neck, arms 1)
export const GROUP_MULT = { chest: 1.0, neck: 1.0, arm: 1.0, stomach: 1.25, leg: 0.75 };

// World-space capsules of a player { x, y, z, yaw, duck (0..1) | ducking }. Writes into `out` (array of objects,
// reused when given) and returns it.
export function hitboxes(p, out = null) {
  const duck = p.duck != null ? Math.max(0, Math.min(1, p.duck)) : (p.ducking ? 1 : 0);
  const c = Math.cos((p.yaw || 0) * D2R), s = Math.sin((p.yaw || 0) * D2R);
  const res = out || new Array(N_BONES);
  for (let i = 0; i < N_BONES; i++) {
    const b = BONES[i];
    const sc = b.stand.c, cc = b.crouch.c, sa = b.stand.a, ca = b.crouch.a;
    const lx = sc[0] + (cc[0] - sc[0]) * duck, ly = sc[1] + (cc[1] - sc[1]) * duck, lz = sc[2] + (cc[2] - sc[2]) * duck;
    let ax = sa[0] + (ca[0] - sa[0]) * duck, ay = sa[1] + (ca[1] - sa[1]) * duck, az = sa[2] + (ca[2] - sa[2]) * duck;
    const L = Math.hypot(ax, ay, az) || 1; ax /= L; ay /= L; az /= L;
    const h = b.len / 2;
    const wx = p.x + lx * c - ly * s, wy = p.y + lx * s + ly * c, wz = p.z + lz;
    const dx = (ax * c - ay * s) * h, dy = (ax * s + ay * c) * h, dz = az * h;
    const o = res[i] || (res[i] = { bone: b.bone, group: b.group });
    o.bone = b.bone; o.group = b.group; o.r = b.r;
    o.ax = wx - dx; o.ay = wy - dy; o.az = wz - dz; o.bx = wx + dx; o.by = wy + dy; o.bz = wz + dz;
  }
  return res;
}

// Ray (origin o, unit direction d) against a capsule (segment a-b, radius r): distance t >= 0 of the first hit or
// Infinity (cylinder + end spheres, after I. Quilez's capsule intersector).
export function rayCapsule(ox, oy, oz, dx, dy, dz, ax, ay, az, bx, by, bz, r) {
  const bax = bx - ax, bay = by - ay, baz = bz - az;
  const oax = ox - ax, oay = oy - ay, oaz = oz - az;
  const baba = bax * bax + bay * bay + baz * baz;
  const bard = bax * dx + bay * dy + baz * dz;
  const baoa = bax * oax + bay * oay + baz * oaz;
  const rdoa = dx * oax + dy * oay + dz * oaz;
  const oaoa = oax * oax + oay * oay + oaz * oaz;
  const A = baba - bard * bard;
  if (A > 1e-9) {
    const Bq = baba * rdoa - baoa * bard;
    const Cq = baba * oaoa - baoa * baoa - r * r * baba;
    const h = Bq * Bq - A * Cq;
    if (h < 0) return Infinity;
    const t = (-Bq - Math.sqrt(h)) / A;
    const y = baoa + t * bard;
    if (y > 0 && y < baba) return t >= 0 ? t : Infinity;
  }
  // end spheres
  let best = Infinity;
  for (let k = 0; k < 2; k++) {
    const cx = k ? bx : ax, cy = k ? by : ay, cz = k ? bz : az;
    const ocx = ox - cx, ocy = oy - cy, ocz = oz - cz;
    const b2 = dx * ocx + dy * ocy + dz * ocz;
    const c2 = ocx * ocx + ocy * ocy + ocz * ocz - r * r;
    const h2 = b2 * b2 - c2;
    if (h2 < 0) continue;
    const t = -b2 - Math.sqrt(h2);
    if (t >= 0 && t < best) best = t;
  }
  return best;
}

const BOUND_R = 46;   // bounding sphere around a player's hitboxes (centre 36 above the feet, 27 when crouched)
const _hb = new Array(N_BONES);

// First player hitbox hit by a ray from `o` along unit `d` within maxDist (players: alive candidates, `skip` = the
// shooter's pid). Returns { pid, group, bone, t } or null.
export function rayPlayers(players, ox, oy, oz, dx, dy, dz, maxDist = 8192, skip = null) {
  let best = null, bt = maxDist;
  for (const p of players) {
    if (!p || p.pid === skip || p.alive === false) continue;
    const duck = p.duck != null ? p.duck : (p.ducking ? 1 : 0);
    const cx = p.x - ox, cy = p.y - oy, cz = p.z + 36 - 9 * duck - oz;
    const tc = cx * dx + cy * dy + cz * dz;
    if (tc < -BOUND_R || tc - BOUND_R > bt) continue;
    const d2 = cx * cx + cy * cy + cz * cz - tc * tc;
    if (d2 > BOUND_R * BOUND_R) continue;
    const hb = hitboxes(p, _hb);
    for (let i = 0; i < N_BONES; i++) {
      const h = hb[i];
      const t = rayCapsule(ox, oy, oz, dx, dy, dz, h.ax, h.ay, h.az, h.bx, h.by, h.bz, h.r);
      if (t < bt) { bt = t; best = { pid: p.pid, group: h.group, bone: h.bone, t }; }
    }
  }
  return best;
}

// Ray against players and the map (los.js BVH). Bullets stop at the first player or wall (penetration is out of
// scope); smokes do not stop bullets. env = { players, los } or a World (players, ctx.los).
export function traceRay(env, origin, dir, opts = {}) {
  const players = opts.players || env.players;
  const los = opts.los || env.los || (env.ctx && env.ctx.los);
  const maxDist = opts.maxDist ?? 8192;
  const [dx, dy, dz] = dir;
  const ox = origin.x, oy = origin.y, oz = origin.z;
  const hit = rayPlayers(players, ox, oy, oz, dx, dy, dz, maxDist, opts.shooter ?? null);
  const end = hit ? hit.t : maxDist;
  let wall = -1;
  if (los && (hit || opts.wantWall)) {
    const ex = ox + dx * end, ey = oy + dy * end, ez = oz + dz * end;
    if (hit) { if (!los.visible(ox, oy, oz, ex, ey, ez)) wall = los.intersect(ox, oy, oz, ex, ey, ez); }
    else wall = los.intersect(ox, oy, oz, ex, ey, ez);
  }
  if (hit && wall < 0) {
    return { pid: hit.pid, hitgroup: hit.group, bone: hit.bone, dist: hit.t, point: { x: ox + dx * hit.t, y: oy + dy * hit.t, z: oz + dz * hit.t }, wall: false };
  }
  const d = wall >= 0 ? wall : end;
  return { pid: null, hitgroup: null, bone: null, dist: d, point: { x: ox + dx * d, y: oy + dy * d, z: oz + dz * d }, wall: wall >= 0 };
}

// ------------------------------------------------------------------ weapon accuracy (CS rules, weapons.vdata values)
// Recoil / aim-punch constants: CS:GO defaults of weapon_recoil_scale 2, weapon_recoil_decay2_exp 8,
// weapon_recoil_decay2_lin 18, weapon_recoil_vel_decay 4.5, weapon_recoil_suppression_shots 4,
// weapon_recoil_suppression_factor 0.75, weapon_recoil_variance 0.55. CS2 does not list these cvars in
// convars.txt, so they are PROXIES (docs/SIM.md); the replay of pro sprays checks them (aim.json ballistics).
// pitchScale / yawScale: the reconstructed kick per axis, FITTED on 15,248 recorded pro rifle spray shots (shots 2+ of
// a pull; tools/aim_ballistics.mjs --recoil-check, hit + hitgroup log-likelihood over a 6 x 3 grid): the pros' bullets
// are best explained with 0.9 of the modelled vertical kick and half of the modelled sideways kick (the sideways
// pattern of the CS:GO generator is not what the CS2 bullets did; docs/SIM.md "Ballistics validation"). Re-checked on
// the 13,086 train spray shots of the aim cache v3 with the hitboxes above: the hit log-likelihood prefers 0.81, the
// hitgroup log-likelihood 0.9 (on the val + test shots as well), so the scales stay.
export const RECOIL = { scale: 2.0, pitchScale: 0.9, yawScale: 0.5, decayExp: 8, decayLin: 18, velDecay: 4.5, suppressionShots: 4, suppressionFactor: 0.75, smoothing: 0.55, tableSize: 64 };
// Movement inaccuracy: 0 below 34% of the max speed, full at 95% (CS:GO GetInaccuracy); above walking the
// scale is raised to MOVE_EXP (CS:GO power curve; PROXY value, checked on moving pro shots).
export const MOVE = { lo: 0.34, hi: 0.95, exp: 0.25 };
const LN10 = Math.log(10);
const SILENCED = new Set([60, 61]);   // M4A1-S, USP-S: pros keep the silencer on (alt mode of weapons.vdata)

// 0 = primary mode, 1 = alt mode (scoped sniper / scoped rifle, silencer on). Glock / FAMAS burst modes unused.
export function weaponMode(w, id, scoped) {
  if (!w) return 0;
  if (scoped && (w.zoom_levels || 0) > 0) return 1;
  if (SILENCED.has(Number(id))) return 1;
  return 0;
}
const fld = (w, k, mode) => (mode === 1 && w[k + '_alt'] != null ? w[k + '_alt'] : (w[k] ?? 0));

// Recovery time of the accuracy penalty: stand / crouch, ramping to the *_final value between the transition
// bullets of the recoil index (CS2 weapons.vdata m_flRecoveryTime*, m_nRecoveryTransition*Bullet).
export function recoveryTime(w, ducking, recoilIndex) {
  let t0 = ducking ? (w.recovery_time_crouch ?? w.recovery_time_stand) : w.recovery_time_stand;
  const tf = ducking ? w.recovery_time_crouch_final : w.recovery_time_stand_final;
  if (t0 == null) t0 = 0.35;
  if (tf != null && tf > 0) {
    const a = w.recovery_transition_start_bullet ?? 0, b = w.recovery_transition_end_bullet ?? 0;
    const f = b > a ? Math.max(0, Math.min(1, (recoilIndex - a) / (b - a))) : (recoilIndex >= b ? 1 : 0);
    t0 = t0 + (tf - t0) * f;
  }
  return Math.max(0.01, t0);
}

// Valve's uniform random stream (vstdlib CUniformRandomStream, Numerical Recipes ran1): the recoil table of a
// weapon is generated from its m_nRecoilSeed with this generator.
class ValveRandom {
  constructor(seed) { this.idum = seed < 0 ? seed : -seed; this.iy = 0; this.iv = new Array(32).fill(0); }
  next() {
    const IA = 16807, IM = 2147483647, IQ = 127773, IR = 2836, NTAB = 32, NDIV = 1 + Math.floor((IM - 1) / NTAB);
    let k, j;
    if (this.idum <= 0 || !this.iy) {
      this.idum = -this.idum < 1 ? 1 : -this.idum;
      for (j = NTAB + 7; j >= 0; j--) {
        k = Math.trunc(this.idum / IQ);
        this.idum = IA * (this.idum - k * IQ) - IR * k;
        if (this.idum < 0) this.idum += IM;
        if (j < NTAB) this.iv[j] = this.idum;
      }
      this.iy = this.iv[0];
    }
    k = Math.trunc(this.idum / IQ);
    this.idum = IA * (this.idum - k * IQ) - IR * k;
    if (this.idum < 0) this.idum += IM;
    j = Math.floor(this.iy / NDIV) & (NTAB - 1);
    this.iy = this.iv[j];
    this.iv[j] = this.idum;
    return this.iy;
  }
  float(lo, hi) { let f = this.next() / 2147483647; if (f > 1 - 1.2e-7) f = 1 - 1.2e-7; return f * (hi - lo) + lo; }
}

// Recoil table: angle (deg, 0 = straight up, positive = to the right) and magnitude (deg/s of aim-punch velocity)
// per recoil index, drawn from RecoilAngle +- AngleVariance and RecoilMagnitude +- MagnitudeVariance with the
// weapon's seed; full-auto weapons blend each new draw with the previous entry (RECOIL.smoothing). The CS2
// patterns themselves are not public, so this reconstruction of the CS:GO generator is a PROXY.
const tableCache = new Map();
export function recoilTable(w, mode) {
  const key = (w.name || '') + ':' + mode;
  let t = tableCache.get(key);
  if (t) return t;
  const R = new ValveRandom(w.recoil_seed || 0);
  const ang0 = fld(w, 'recoil_angle', mode), angV = fld(w, 'recoil_angle_variance', mode);
  const mag0 = fld(w, 'recoil_magnitude', mode), magV = fld(w, 'recoil_magnitude_variance', mode);
  const ang = new Float64Array(RECOIL.tableSize), mag = new Float64Array(RECOIL.tableSize);
  let a = 0, m = 0;
  for (let j = 0; j < RECOIL.tableSize; j++) {
    const an = ang0 + R.float(-angV, angV), mn = mag0 + R.float(-magV, magV);
    if (w.full_auto && j > 0) { a += (an - a) * RECOIL.smoothing; m += (mn - m) * RECOIL.smoothing; } else { a = an; m = mn; }
    ang[j] = a; mag[j] = m;
  }
  t = { ang, mag };
  tableCache.set(key, t);
  return t;
}

// Total inaccuracy (tangent units, the radius of the uniform spread draw) of a shot:
// accuracy penalty (stance base + decaying fire penalty) + movement + air (CS GetInaccuracy). Capped at 1.
export function inaccuracy(w, mode, penalty, m = {}) {
  let acc = penalty;
  const maxSp = m.scoped && w.max_speed_alt ? w.max_speed_alt : (w.max_speed || 250);
  const sp = m.speed || 0;
  let k = (sp - MOVE.lo * maxSp) / ((MOVE.hi - MOVE.lo) * maxSp);
  if (k > 0) {
    k = Math.min(1, k);
    if (!m.walking) k = Math.pow(k, MOVE.exp);
    acc += k * fld(w, 'inaccuracy_move', mode);
  }
  if (m.grounded === false) acc += fld(w, 'inaccuracy_jump', mode);
  return Math.min(1, acc);
}
export const baseInaccuracy = (w, mode, ducking) => fld(w, ducking ? 'inaccuracy_crouch' : 'inaccuracy_stand', mode);
export const spreadOf = (w, mode) => fld(w, 'spread', mode);

// Per-player weapon state: accuracy penalty and recoil index per weapon id, aim punch of the player (deg; pitch
// positive = down). step(dt) once per tick; fire(...) right after a bullet left; bulletPunch() = punch x scale.
export class GunState {
  constructor() { this.w = new Map(); this.pp = 0; this.py = 0; this.vp = 0; this.vy = 0; this.t = 0; }
  _st(id) { let s = this.w.get(id); if (!s) { s = { pen: null, idx: 0, last: -1e9 }; this.w.set(id, s); } return s; }
  penalty(w, id, mode, ducking) { const s = this._st(id); const b = baseInaccuracy(w, mode, ducking); return s.pen == null || s.pen < b ? b : s.pen; }
  recoilIndex(id) { return this._st(id).idx; }
  // advance by dt seconds with the active weapon (w, id, mode) and stance
  step(dt, w, id, mode, ducking) {
    this.t += dt;
    if (w) {
      const s = this._st(id);
      const base = baseInaccuracy(w, mode, ducking);
      const T = recoveryTime(w, ducking, s.idx);
      const f = Math.exp(-dt * LN10 / T);
      if (s.pen == null || base > s.pen) s.pen = base; else s.pen = base + (s.pen - base) * f;
      // the recoil index relaxes like the accuracy penalty once the weapon is ready again (PROXY rule)
      if (this.t - s.last > (w.cycle_time || 0.1) + 1e-9) s.idx *= f;
      if (s.idx < 1e-3) s.idx = 0;
    }
    // aim punch decay (CS:GO DecayAimPunchAngle): exponential + linear decay of the angle, velocity integration
    let p = this.pp * Math.exp(-RECOIL.decayExp * dt), y = this.py * Math.exp(-RECOIL.decayExp * dt);
    const mag = Math.hypot(p, y), lin = RECOIL.decayLin * dt;
    if (mag > lin) { const k = 1 - lin / mag; p *= k; y *= k; } else { p = 0; y = 0; }
    p += this.vp * dt * 0.5; y += this.vy * dt * 0.5;
    const vd = Math.exp(-RECOIL.velDecay * dt);
    this.vp *= vd; this.vy *= vd;
    p += this.vp * dt * 0.5; y += this.vy * dt * 0.5;
    this.pp = p; this.py = y;
  }
  // a bullet was fired: add the fire penalty and the recoil impulse of the current recoil index, advance the index
  fire(w, id, mode, ducking) {
    const s = this._st(id);
    const base = baseInaccuracy(w, mode, ducking);
    if (s.pen == null || s.pen < base) s.pen = base;
    s.pen += fld(w, 'inaccuracy_fire', mode);
    const tab = recoilTable(w, mode);
    const i = Math.min(RECOIL.tableSize - 1, Math.floor(s.idx));
    let m = tab.mag[i];
    if (s.idx < RECOIL.suppressionShots) m *= RECOIL.suppressionFactor + (1 - RECOIL.suppressionFactor) * (s.idx / RECOIL.suppressionShots);
    const a = tab.ang[i] * D2R;
    this.vp += -Math.cos(a) * m;
    this.vy += -Math.sin(a) * m;
    s.idx += 1;
    s.last = this.t;
  }
  // offset of the bullet from the eye angles (deg): aim punch x weapon_recoil_scale x the fitted axis scales
  bulletPunch() { return { pitch: this.pp * RECOIL.scale * RECOIL.pitchScale, yaw: this.py * RECOIL.scale * RECOIL.yawScale }; }
  reset() { this.w.clear(); this.pp = this.py = this.vp = this.vy = 0; }
}

// CS spread draw (FX_FireBullets): radius uniform in [0, inaccuracy] at a uniform angle, plus a second draw
// uniform in [0, spread]; returns the offset [right, up] in tangent units.
export function sampleSpread(rng, inacc, spread) {
  const t0 = rng() * 2 * Math.PI, r0 = rng() * inacc;
  const t1 = rng() * 2 * Math.PI, r1 = rng() * spread;
  return [r0 * Math.cos(t0) + r1 * Math.cos(t1), r0 * Math.sin(t0) + r1 * Math.sin(t1)];
}

// Unit direction of a bullet: eye angles (+ punch, deg) then the spread offset along the view's right / up axes.
export function shotDirection(yaw, pitch, punch = null, off = null) {
  const y = (yaw + (punch ? punch.yaw : 0)) * D2R, p = (pitch + (punch ? punch.pitch : 0)) * D2R;
  const cp = Math.cos(p), sp = Math.sin(p), cy = Math.cos(y), sy = Math.sin(y);
  let fx = cp * cy, fy = cp * sy, fz = -sp;
  if (off) {
    // right = (sin y, -cos y, 0); up = (sp cy, sp sy, cp) (pitch positive looks down)
    const rx = sy, ry = -cy, ux = sp * cy, uy = sp * sy, uz = cp;
    fx += off[0] * rx + off[1] * ux; fy += off[0] * ry + off[1] * uy; fz += off[1] * uz;
    const L = Math.hypot(fx, fy, fz); fx /= L; fy /= L; fz /= L;
  }
  return [fx, fy, fz];
}

// Angle (deg) of a spread offset (tangent units) from the aim direction.
export const offsetAngleDeg = (off) => Math.atan(Math.hypot(off[0], off[1])) * R2D;

// One shot. o = { origin {x,y,z} (eye), yaw, pitch (eye angles, deg) | dir, weaponId, weapon (weapons.json entry,
// else world.ctx.weapons), rng, shooter (pid), motion: { speed, walking, grounded, ducking, scoped },
// gun: GunState (accuracy penalty and aim punch; else rested), punch (deg, overrides gun), inaccuracy (overrides),
// players, los, maxDist }. Returns { pid, hitgroup, dist, point, dir, inaccuracy } or null when no player is hit.
export function traceShot(world, o) {
  const id = o.weaponId;
  const w = o.weapon || (world && world.ctx ? world.ctx.weapons[String(id)] : null);
  const m = o.motion || {};
  const mode = weaponMode(w, id, m.scoped);
  let inacc = o.inaccuracy, punch = o.punch || null;
  if (inacc == null) {
    const pen = o.gun ? o.gun.penalty(w, id, mode, !!m.ducking) : baseInaccuracy(w, mode, !!m.ducking);
    inacc = inaccuracy(w, mode, pen, m);
  }
  if (!punch && o.gun) punch = o.gun.bulletPunch();
  let dir = o.dir;
  if (!dir) {
    const off = sampleSpread(o.rng, inacc, spreadOf(w, mode));
    dir = shotDirection(o.yaw, o.pitch, punch, off);
  }
  const r = traceRay(world || {}, o.origin, dir, { players: o.players, los: o.los, shooter: o.shooter, maxDist: o.maxDist ?? (w && w.range) ?? 8192, wantWall: o.wantWall });
  o.result = r; o.usedInaccuracy = inacc;
  if (r.pid == null) return null;
  return { pid: r.pid, hitgroup: r.hitgroup, bone: r.bone, dist: r.dist, point: r.point, dir, inaccuracy: inacc };
}
