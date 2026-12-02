// Feature computation for one team's perspective (mirrors cs2bot/brain/features.py exactly).
// Reads only the team's own players from `world` and the team memory snapshot for the enemies: the enemy tokens are
// the team's called knowledge; each own player's nearest known enemy comes from HIS view (own perception + calls).
//
//   computeFeatures(world, memorySnapshot, side, weapons, bounds)
//     -> { own: Float32Array(5*F_OWN), enemy: Float32Array(5*F_EN), glob: Float32Array(F_G),
//          ownMask, enemyMask, ownAlive: Uint8Array(5), ownPids, enemyPids }
// `weapons` is model.json's weapon table ({ id: { cat, damage, max_speed, cycle_time } }); `bounds` is
// model.json constants.bounds (map.json bounds).

import { snapshotView } from './knowledge.js';

export const FC = Object.freeze({
  feature_version: 'brain-features-v2',
  max_players: 5,
  round_seconds: 115,
  c4_seconds: 40,
  vel_scale: 250,
  dist_scale: 3000,
  flash_cap: 5,
  info_cap_s: 60,
  fourier_freqs: [1, 2, 4, 8, 16],
  weapon_categories: ['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg', 'knife', 'grenade', 'c4', 'other'],
  bomb_states: ['none', 'carried', 'dropped', 'planted', 'defused', 'exploded'],
  sources: ['none', 'seen', 'heard'],
  step_default_max_speed: 250,
});

const NF = 4 * FC.fourier_freqs.length;
export const F_OWN = 12 + FC.weapon_categories.length + 17 + NF;   // 59
export const F_EN = 11 + NF;                                         // 31
export const F_G = 2 + FC.bomb_states.length + 13;                   // 21
const PRIMARY = new Set(['smg', 'rifle', 'sniper', 'shotgun', 'mg'].map((c) => FC.weapon_categories.indexOf(c)));
const OTHER = FC.weapon_categories.indexOf('other');
const BS = Object.fromEntries(FC.bomb_states.map((s, i) => [s, i]));
const DEG = Math.PI / 180;

const clip = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const num = (v) => (v === undefined || v === null ? 0 : Number(v));

function normXYZ(b, x, y, z) {
  return [2.0 * (x - b.xmin) / (b.xmax - b.xmin) - 1.0, 2.0 * (y - b.ymin) / (b.ymax - b.ymin) - 1.0,
    2.0 * (z - b.zmin) / (b.zmax - b.zmin) - 1.0];
}

function writeFourier(arr, off, xn, yn) {
  let k = off;
  for (const f of FC.fourier_freqs) {
    arr[k++] = Math.sin(Math.PI * f * xn); arr[k++] = Math.cos(Math.PI * f * xn);
    arr[k++] = Math.sin(Math.PI * f * yn); arr[k++] = Math.cos(Math.PI * f * yn);
  }
}

function weaponInfo(weapons, id) {
  const w = weapons[String(id)];
  if (!w) return [OTHER, 0.0, FC.step_default_max_speed, 0.0];
  return [w.cat, w.damage, w.max_speed, w.cycle_time];
}

// What the team knows about the bomb: T always; CT only once it is planted.
export function teamBombView(stateIdx, sideT) {
  const knownAll = stateIdx === BS.planted || stateIdx === BS.defused || stateIdx === BS.exploded;
  const tOnly = stateIdx === BS.carried || stateIdx === BS.dropped;
  const known = knownAll || (tOnly && sideT);
  return [known ? stateIdx : BS.none, known];
}

export function computeFeatures(world, memory, side, weapons, bounds) {
  const M = FC.max_players;
  const own = world.players.filter((p) => p.team === side).sort((a, b) => a.pid - b.pid).slice(0, M);
  const ens = [...memory.enemies].sort((a, b) => a.pid - b.pid).slice(0, M);
  const t = Number(world.t);
  const sideT = side === 'T';
  const b = world.bomb || {};
  const st = b.state && BS[b.state] !== undefined ? BS[b.state] : BS.none;
  const [bvis, bknown] = teamBombView(st, sideT);
  const bx = num(b.x), by = num(b.y), bz = num(b.z);
  const [bxn, byn] = normXYZ(bounds, bx, by, bz);
  const plantedLike = bvis === BS.planted || bvis === BS.defused || bvis === BS.exploded;
  const plantedT = plantedLike ? num(b.planted_t) : 0.0;
  const since = plantedLike ? clip((t - plantedT) / FC.c4_seconds, 0.0, 1.5) : 0.0;
  const site = b.site === 'A' ? 1 : b.site === 'B' ? 2 : 0;

  // enemy memory rows
  const eRows = ens.map((q) => ({
    x: Number(q.x), y: Number(q.y), z: Number(q.z), tInfo: Number(q.t), src: FC.sources.indexOf(q.source),
    dead: !!q.dead, seenNow: (q.seen_by || []).length > 0, seenBy: q.seen_by || [], hp: Math.max(1, 100 - num(q.dmg)),
  }));

  const ownF = new Float32Array(M * F_OWN);
  const ownMask = new Uint8Array(M), ownAlive = new Uint8Array(M);
  let aliveCount = 0, hpSum = 0, primary = 0;
  for (let s = 0; s < own.length; s++) {
    const p = own[s];
    ownMask[s] = 1;
    const alive = !!p.alive;
    ownAlive[s] = alive ? 1 : 0;
    const x = num(p.x), y = num(p.y), z = num(p.z);
    const [xn, yn, zn] = normXYZ(bounds, x, y, z);
    const yaw = num(p.yaw) * DEG;
    const [cat, dmg, spd, cyc] = weaponInfo(weapons, num(p.weapon_id));
    // nearest known-alive enemy in HIS view (own perception + the team's calls)
    const view = snapshotView(memory, p.pid);
    let best = Infinity, bdx = 0, bdy = 0, bhp = 1;
    for (const q of ens) {
      const e = view.get(q.pid);
      if (e.dead) continue;
      const dx = Number(e.x) - x, dy = Number(e.y) - y;
      const d = Math.hypot(dx, dy);
      if (d < best) { best = d; bdx = dx; bdy = dy; bhp = e.hp; }
    }
    const hasNear = Number.isFinite(best);
    const ang = Math.atan2(bdy, bdx) - yaw;
    const nSeen = eRows.filter((e) => e.seenBy.includes(p.pid)).length;
    const bdist = Math.hypot(bx - x, by - y);
    const o = s * F_OWN;
    const v = [xn, yn, zn,
      clip(num(p.vx) / FC.vel_scale, -2, 2), clip(num(p.vy) / FC.vel_scale, -2, 2), clip(num(p.vz) / FC.vel_scale, -2, 2),
      Math.sin(yaw), Math.cos(yaw), num(p.pitch) / 90.0, num(p.hp) / 100.0, num(p.armor) / 100.0, num(p.helmet)];
    for (let k = 0; k < v.length; k++) ownF[o + k] = v[k];
    ownF[o + 12 + cat] = 1;
    const r = [clip(dmg / 100.0, 0, 2), spd / FC.vel_scale, Math.min(cyc, 2.0) / 2.0,
      num(p.has_bomb), num(p.has_defuser), Math.min(Math.max(num(p.flash), 0.0), FC.flash_cap) / FC.flash_cap,
      num(p.ducking), num(p.walking), num(p.scoped), num(p.alive), nSeen / 5.0,
      hasNear ? Math.min(best / FC.dist_scale, 1.0) : 1.0, hasNear ? Math.sin(ang) : 0.0, hasNear ? Math.cos(ang) : 0.0,
      bknown ? Math.min(bdist / FC.dist_scale, 1.0) : 1.0, bknown ? 1 : 0, hasNear ? bhp / 100.0 : 1.0];
    for (let k = 0; k < r.length; k++) ownF[o + 22 + k] = r[k];
    writeFourier(ownF, o + 22 + r.length, xn, yn);
    if (alive) {
      aliveCount++; hpSum += num(p.hp);
      if (PRIMARY.has(cat)) primary++;
    }
  }

  const enF = new Float32Array(M * F_EN);
  const enemyMask = new Uint8Array(M);
  let seenCount = 0, recentCount = 0;
  for (let s = 0; s < eRows.length; s++) {
    const e = eRows[s];
    enemyMask[s] = 1;
    const [xn, yn, zn] = normXYZ(bounds, e.x, e.y, e.z);
    const dt = clip(t - e.tInfo, 0.0, FC.info_cap_s);
    const o = s * F_EN;
    enF[o] = xn; enF[o + 1] = yn; enF[o + 2] = zn;
    enF[o + 3] = dt / FC.info_cap_s;
    enF[o + 4] = Math.log1p(dt) / Math.log1p(FC.info_cap_s);
    enF[o + 5 + e.src] = 1;
    enF[o + 8] = e.dead ? 1 : 0;
    enF[o + 9] = e.seenNow ? 1 : 0;
    enF[o + 10] = e.hp / 100.0;
    writeFourier(enF, o + 11, xn, yn);
    if (!e.dead) {
      if (e.seenNow) seenCount++;
      if (dt < 5.0 && e.src > 0) recentCount++;
    }
  }

  const g = new Float32Array(F_G);
  g[0] = clip(t / FC.round_seconds, 0.0, 2.0);
  g[1] = sideT ? 1 : 0;
  g[2 + bvis] = 1;
  g[8] = plantedLike && site === 1 ? 1 : 0;
  g[9] = plantedLike && site === 2 ? 1 : 0;
  g[10] = since;
  g[11] = bknown ? bxn : 0.0;
  g[12] = bknown ? byn : 0.0;
  g[13] = bknown ? 1 : 0;
  g[14] = aliveCount / 5.0;
  g[15] = num(memory.enemies_alive) / 5.0;
  g[16] = hpSum / 500.0;
  g[17] = primary / 5.0;
  g[18] = seenCount / 5.0;
  g[19] = recentCount / 5.0;
  g[20] = plantedLike && bvis === BS.planted
    ? clip((FC.c4_seconds - (t - plantedT)) / FC.c4_seconds, 0.0, 1.0)
    : clip((FC.round_seconds - t) / FC.round_seconds, 0.0, 1.0);
  return { own: ownF, enemy: enF, glob: g, ownMask, enemyMask, ownAlive, ownPids: own.map((p) => p.pid), enemyPids: ens.map((q) => q.pid) };
}
