// Where a recorded pro's bullet goes, and what it hits (docs/PROS_VS_BOTS.md "Recorded shots"). Pure ES module, no DOM.
//
//   const sm = makeShotModel(weapons, shotModelJson)        // weapons.json + data/pvb/shot_model.json
//   const tr = sm.tracker()                                  // per shooter: trigger-pull index and accuracy penalty
//   const s = tr.shot(t, weaponId, { duck, scoped })         // -> { k, penalty } for a shot fired at round time t
//   const r = sm.resolve({ ox, oy, oz, yaw, pitch, weaponId, k, penalty, speed, duck, scoped, air, rng, targets, los })
//   r = { hit: { pid, hitgroup, dist } | null (first bullet hit), hits: [one per bullet that hit], wall, dirs }
//
// The mechanism, step by step:
// 1. View: the shooter's recorded yaw / pitch at the fire tick (64 Hz when the export has them, else the 16 Hz track).
// 2. Recoil: the recorded view excludes the aim punch, so the bullet leaves at view + the measured offset of shot k of
//    the trigger pull (shot_model.json `recoil`: median angle from the view to the hit point of 30 train matches' bullet
//    hits, relative to the first bullet). Pulls: shots <= 1.5 cycle times apart (the pull rule of docs/SIM.md).
// 3. Inaccuracy (CS rule, weapons.vdata values per mode, scoped = mode 1): stand or crouch inaccuracy + move inaccuracy x
//    a linear ramp from 34% to 95% of the weapon's max speed + jump inaccuracy when airborne + the accumulated fire
//    penalty (each shot adds `fire`, decaying x 0.1 per recovery time, the time moving from the stand to the final value
//    over the transition bullets). The bullet direction is the view + a random offset of radius U x inaccuracy plus one
//    of radius U x spread at uniform random angles (in tangent units, as in the game's FireBullets).
// 4. Lag compensation: the target is where it was `lagTicks` ticks before the shot (measured, shot_model.json lag_ticks),
//    as the game rewinds the victim to what the shooter saw (the caller passes those positions as `targets`).
// 5. Trace: a ray from the eye against the map geometry (los.intersect; no penetration, smokes do not stop bullets) and
//    the targets' hitbox capsules (hitboxLayout: heights measured from real hits, widths approximating CS2 hitboxes);
//    the first capsule before the wall is the hit and its hitgroup drives the normal damage formula.

const D2R = Math.PI / 180;
export const GUN_CATS = ['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg'];

// Hitbox capsules in the player's frame: [hitgroup, [fwd, right, up] start, [fwd, right, up] end, radius], feet at 0.
// The heights come from the data (shot_model.json `hitbox_z`: the median height above the feet at which real bullet
// hits of each hitgroup pass the victim's body axis, per stance); hitgroups meet half-way between those medians. Widths
// (shoulders 18.6 u, limb radii 2.6-4.6 u) are approximations of the CS2 player hitboxes (no game-file source here).
export const DEFAULT_HITBOX_Z = {     // fallback = the val+test medians (rifle hits), used only without shot_model.json
  stand: { head: { z: 61.2 }, chest: { z: 53.2 }, stomach: { z: 44.1 }, arm: { z: 51.8 }, leg: { z: 30.0 } },
  crouch: { head: { z: 47.6 }, chest: { z: 42.0 }, stomach: { z: 32.9 }, arm: { z: 38.8 }, leg: { z: 21.0 } },
};
const HALF_WIDTH = 9.3;               // half of the shoulder width (u)

export function hitboxLayout(hz = DEFAULT_HITBOX_Z) {
  const one = (z, crouch) => {
    const g = (k, d) => (z[k] && Number.isFinite(z[k].z) ? z[k].z : d);
    const H = g('head', crouch ? 47.6 : 61.2), C = g('chest', crouch ? 42 : 53.2), S = g('stomach', crouch ? 32.9 : 44.1);
    const A = g('arm', crouch ? 38.8 : 51.8), L = g('leg', crouch ? 21 : 30);
    const b1 = (H + C) / 2, b2 = (C + S) / 2, b3 = (S + L) / 2;
    const rh = Math.max(3.5, Math.min(5.5, H - b1));
    const rc = Math.max(2.5, (b1 - b2) / 2), rs = Math.max(2.5, (b2 - b3) / 2);
    const cc = (b1 + b2) / 2, cs = (b2 + b3) / 2;
    const out = [
      ['head', [0.5, -0.8, H], [0.5, 0.8, H], rh],
      ['chest', [0, -(HALF_WIDTH - rc), cc], [0, HALF_WIDTH - rc, cc], rc],
      ['stomach', [0, -Math.max(0, HALF_WIDTH - 1 - rs), cs], [0, Math.max(0, HALF_WIDTH - 1 - rs), cs], rs],
    ];
    for (const sd of [1, -1]) {
      out.push(['arm', [1, sd * 9.5, A + 4], [6, sd * 10.5, A - 5], 3.0], ['arm', [6, sd * 10.5, A - 5], [14, sd * 4, A - 1], 2.6]);
      const knee = crouch ? [12, sd * 5, Math.max(8, b3 - 9)] : [1, sd * 5, 19];
      out.push(['leg', [0, sd * 4.5, b3 - 4.6], knee, 4.6], ['leg', knee, [crouch ? 8 : -1, sd * 5, 3.6], 3.6]);
    }
    return out;
  };
  return { stand: one(hz.stand || {}, false), crouch: one(hz.crouch || {}, true) };
}
export const HITBOXES = hitboxLayout();

// World-space capsules of a player { x, y, z, yaw, ducking }.
export function hitboxes(p, layout = HITBOXES) {
  const set = p.ducking ? layout.crouch : layout.stand;
  const c = Math.cos(p.yaw * D2R), s = Math.sin(p.yaw * D2R);
  // forward (c, s), right (s, -c)
  const W = (q) => [p.x + q[0] * c + q[1] * s, p.y + q[0] * s - q[1] * c, p.z + q[2]];
  return set.map(([g, a, b, r]) => ({ g, a: W(a), b: W(b), r }));
}

// Smallest t >= 0 at which the ray o + t d (|d| = 1) enters the capsule (segment a-b, radius r), or -1.
export function rayCapsule(o, d, a, b, r) {
  const ba = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const oa = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
  const baba = ba[0] * ba[0] + ba[1] * ba[1] + ba[2] * ba[2];
  const bard = ba[0] * d[0] + ba[1] * d[1] + ba[2] * d[2];
  const baoa = ba[0] * oa[0] + ba[1] * oa[1] + ba[2] * oa[2];
  const rdoa = d[0] * oa[0] + d[1] * oa[1] + d[2] * oa[2];
  const oaoa = oa[0] * oa[0] + oa[1] * oa[1] + oa[2] * oa[2];
  const A = baba - bard * bard, B = baba * rdoa - baoa * bard, C = baba * oaoa - baoa * baoa - r * r * baba;
  let h = B * B - A * C;
  if (h >= 0 && A > 1e-9) {
    const t = (-B - Math.sqrt(h)) / A;
    const y = baoa + t * bard;
    if (y > 0 && y < baba && t >= 0) return t;
  }
  // caps (spheres at a and b)
  let best = -1;
  for (const c of [a, b]) {
    const oc = [o[0] - c[0], o[1] - c[1], o[2] - c[2]];
    const bb = oc[0] * d[0] + oc[1] * d[1] + oc[2] * d[2];
    const cc = oc[0] * oc[0] + oc[1] * oc[1] + oc[2] * oc[2] - r * r;
    h = bb * bb - cc;
    if (h < 0) continue;
    const t = -bb - Math.sqrt(h);
    if (t >= 0 && (best < 0 || t < best)) best = t;
  }
  return best;
}

export function makeShotModel(weapons, model) {
  const W = (id) => weapons[String(id)] || null;
  const acc = (model && model.accuracy) || {};
  const rec = (model && model.recoil) || { bins: [1], by_weapon: {}, by_category: {} };
  const bins = rec.bins || [1];
  const binIdx = (k) => { for (let i = 0; i < bins.length; i++) if (k <= bins[i]) return i; return bins.length - 1; };

  // accuracy values of a gun (vdata per mode); fallback: weapons.json (mode 0 only)
  function accuracy(id) {
    const a = acc[String(id)];
    if (a) return a;
    const w = W(id);
    if (!w) return null;
    const two = (v) => [v ?? 0, v ?? 0];
    return { spread: two(w.spread), stand: two(w.inaccuracy_stand), crouch: two(w.inaccuracy_crouch), move: two(w.inaccuracy_move),
      fire: two(w.inaccuracy_fire), jump: two(w.inaccuracy_move), rec_stand: w.recovery_time_stand || 0.35, bullets: w.num_bullets || 1 };
  }

  // measured bullet offset from the view for shot k of a pull: [d_pitch, d_yaw] degrees (pitch > 0 = down)
  function recoil(id, k) {
    if (k <= 1) return [0, 0];
    const i = binIdx(k);
    const pick = (t) => (t && t.rows && t.rows[i] && t.rows[i][2] != null ? [t.rows[i][2], t.rows[i][3]] : null);
    const w = W(id);
    let v = pick(rec.by_weapon[String(id)]);
    if (!v && w) v = pick(rec.by_category[w.category]);
    if (!v && w) {   // beyond the measured bins: the last measured bin of the weapon / category
      for (const t of [rec.by_weapon[String(id)], rec.by_category[w.category]]) {
        if (!t || !t.rows) continue;
        for (let j = Math.min(i, t.rows.length - 1); j >= 0; j--) if (t.rows[j][2] != null) { v = [t.rows[j][2], t.rows[j][3]]; break; }
        if (v) break;
      }
    }
    return v || [0, 0];
  }

  function recoveryTime(a, k, duck) {
    const r0 = duck ? (a.rec_crouch ?? a.rec_stand) : a.rec_stand;
    const r1 = duck ? (a.rec_crouch_final ?? a.rec_stand_final ?? r0) : (a.rec_stand_final ?? r0);
    if (r0 == null) return 0.35;
    const s = a.rec_start ?? 0, e = a.rec_end ?? 0;
    const f = e > s ? Math.max(0, Math.min(1, (k - s) / (e - s))) : 0;
    return r0 + (r1 - r0) * f;
  }

  // Per-shooter state: trigger-pull index and the accumulated fire penalty (call once per fired bullet, in time order).
  function tracker() {
    let last = -1e9, lastW = null, k = 0, pen = 0;
    return {
      shot(t, id, { duck = false, scoped = false } = {}) {
        const w = W(id), a = accuracy(id);
        const cyc = w ? w.cycle_time : 0.1;
        if (id !== lastW || t - last > 1.5 * cyc + 1e-6) k = 0;
        k++;
        if (id !== lastW) pen = 0;
        const mode = scoped ? 1 : 0;
        if (a && last > -1e8 && id === lastW) pen *= Math.pow(0.1, Math.max(0, t - last) / recoveryTime(a, k, duck));
        const out = { k, penalty: pen };
        if (a) pen += a.fire[mode] || 0;
        last = t; lastW = id;
        return out;
      },
    };
  }

  function inaccuracy(id, { speed = 0, duck = false, scoped = false, air = false, penalty = 0 } = {}) {
    const a = accuracy(id), w = W(id);
    if (!a || !w) return 0;
    const m = scoped && a.stand[1] != null ? 1 : 0;
    const maxSp = scoped && w.max_speed_alt ? w.max_speed_alt : w.max_speed || 250;
    const ms = Math.max(0, Math.min(1, (speed - 0.34 * maxSp) / (0.95 * maxSp - 0.34 * maxSp)));
    return (duck ? a.crouch[m] : a.stand[m]) + ms * a.move[m] + (air ? a.jump[m] : 0) + penalty;
  }

  // Trace one fired shot. targets: players that can be hit ({ pid, x, y, z, yaw, ducking }). Returns the first hit.
  function resolve(o) {
    const { ox, oy, oz, weaponId, rng, targets = [], los } = o;
    const w = W(weaponId), a = accuracy(weaponId);
    if (!w || !a) return { hit: null, hits: [], wall: 0, dirs: [] };
    const [dp, dy] = o.noRecoil ? [0, 0] : recoil(weaponId, o.k || 1);
    const yaw = (o.yaw + dy) * D2R, pit = (o.pitch + dp) * D2R;
    const f = [Math.cos(pit) * Math.cos(yaw), Math.cos(pit) * Math.sin(yaw), -Math.sin(pit)];
    const rt = [Math.sin(yaw), -Math.cos(yaw), 0];
    const up = [Math.sin(pit) * Math.cos(yaw), Math.sin(pit) * Math.sin(yaw), Math.cos(pit)];
    const inacc = inaccuracy(weaponId, o);
    const m = o.scoped && a.spread[1] != null ? 1 : 0;
    const spread = a.spread[m] || 0;
    const range = w.range || 8192;
    const nb = Math.max(1, a.bullets || w.num_bullets || 1);
    const hits = [];
    const dirs = [];
    let wallMin = range;
    for (let b = 0; b < nb; b++) {
      const t0 = rng() * 2 * Math.PI, r0 = rng() * inacc, t1 = rng() * 2 * Math.PI, r1 = rng() * spread;
      const sx = Math.cos(t0) * r0 + Math.cos(t1) * r1, sy = Math.sin(t0) * r0 + Math.sin(t1) * r1;
      let d = [f[0] + sx * rt[0] + sy * up[0], f[1] + sx * rt[1] + sy * up[1], f[2] + sx * rt[2] + sy * up[2]];
      const L = Math.hypot(d[0], d[1], d[2]);
      d = [d[0] / L, d[1] / L, d[2] / L];
      dirs.push(d);
      let wall = los ? los.intersect(ox, oy, oz, ox + d[0] * range, oy + d[1] * range, oz + d[2] * range) : -1;
      if (wall < 0) wall = range;
      wallMin = Math.min(wallMin, wall);
      let best = null;
      for (const tg of targets) {
        // quick reject: the ray passes farther than 60 u from the body centre, or the target is behind the wall
        const cx = tg.x - ox, cy = tg.y - oy, cz = tg.z + 36 - oz;
        const along = cx * d[0] + cy * d[1] + cz * d[2];
        if (along < -60 || along > wall + 60) continue;
        const px = cx - along * d[0], py = cy - along * d[1], pz = cz - along * d[2];
        if (px * px + py * py + pz * pz > 3600) continue;
        for (const c of hitboxes(tg, layout)) {
          const t = rayCapsule([ox, oy, oz], d, c.a, c.b, c.r);
          if (t >= 0 && t < wall && (!best || t < best.dist)) best = { pid: tg.pid, hitgroup: c.g, dist: t, bullet: b };
        }
      }
      if (best) hits.push(best);
    }
    return { hit: hits[0] || null, hits, wall: wallMin, dirs };
  }

  // measured view delay (lag compensation): targets are taken where they were lagTicks 64 Hz ticks before the shot
  const lagTicks = model && Number.isInteger(model.lag_ticks) ? model.lag_ticks : 0;
  const layout = hitboxLayout((model && model.hitbox_z) || DEFAULT_HITBOX_Z);
  return { accuracy, recoil, inaccuracy, tracker, resolve, lagTicks, layout, hitboxes: (p) => hitboxes(p, layout), isGun: (id) => { const w = W(id); return !!w && GUN_CATS.includes(w.category); } };
}
