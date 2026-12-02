// Tactical helpers shared by the brains: duel odds from measured pro duels, peek and cover spot search,
// likely enemy angles (crosshair placement), timing samplers from measured first-arrival times.
// Everything about enemies is read from the caller's team memory, never from the world's true state.

import { quantileFn } from './rng.js';
import { R2D, wrap180 } from './geom.js';

const logit = (p) => Math.log(p / (1 - p));
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const EYE = 64;

// ---------------------------------------------------------------- duels (combat.json duels)
// P(I win a duel) combining the measured HP, weapon and motion tables as independent log-odds:
// logit P = logit P_hp(my HP, enemy HP) + logit P_weapon(my cat vs enemy cat) + logit P_motion(me, enemy).
export function makeDuel(combat) {
  const d = combat.duels;
  const bucket = (hp) => (hp <= 20 ? 0 : hp <= 50 ? 1 : hp <= 80 ? 2 : 3);
  const pw = (a, b) => {
    const k = `${a}_vs_${b}`;
    return d.by_weapon[k] ? d.by_weapon[k].p_win : 0.5;
  };
  const pm = (meMoving, enMoving) => {
    const k = `me_${meMoving ? 'moving' : 'still'}__opp_${enMoving ? 'moving' : 'still'}`;
    return d.by_motion[k] ? d.by_motion[k].p_win : 0.5;
  };
  const norm = (c) => (c === 'smg' || c === 'pistol' || c === 'rifle' || c === 'sniper' ? c : c === 'shotgun' ? 'smg' : c === 'mg' ? 'rifle' : 'pistol');
  return function duel(myHp, enHp, myCat, enCat, meMoving, enMoving) {
    const php = d.by_hp.p_win[bucket(myHp)][bucket(enHp)];
    let x = logit(Math.min(0.97, Math.max(0.03, php)));
    x += logit(Math.min(0.97, Math.max(0.03, pw(norm(myCat), norm(enCat)))));
    x += logit(Math.min(0.97, Math.max(0.03, pm(meMoving, enMoving))));
    return Math.min(0.97, Math.max(0.03, sigmoid(x)));
  };
}

// ---------------------------------------------------------------- timing
// Sampler for first-arrival times (combat.json times[side][place]): linear between p25/p50/p75 with
// tails extended by the inter-quartile half-widths; u in [0, 1).
export function arrivalSampler(times) {
  return (side, place, u) => {
    const q = times[side] && times[side][place];
    if (!q) return null;
    const lo = Math.max(0, q.p25 - (q.p50 - q.p25)), hi = q.p75 + (q.p75 - q.p50);
    return quantileFn([[0, lo], [0.25, q.p25], [0.5, q.p50], [0.75, q.p75], [1, hi]])(u);
  };
}

// ---------------------------------------------------------------- spots
// Peek spot: nearest reachable point (straight walk on the nav mesh) from which the threat's head is in
// line of sight. Searches 16 directions x 6 distances. Returns { spot, cover } or null.
export function findPeekSpot(world, p, threat, opts = {}) {
  const nav = world.nav;
  const ez = EYE, tz = (threat.z ?? p.z) + EYE;
  const maxD = opts.maxDist ?? 260;
  let best = null, bd = Infinity;
  const base = Math.atan2(threat.y - p.y, threat.x - p.x);
  for (const r of [32, 64, 100, 150, 200, maxD]) {
    if (r > maxD) continue;
    for (let k = 0; k < 16; k++) {
      // directions across the line to the threat are tried first (shoulder peeks)
      const ang = base + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * Math.PI / 8;
      const x = p.x + Math.cos(ang) * r, y = p.y + Math.sin(ang) * r;
      const wk = nav.walkable(p.ai, p.x, p.y, x, y);
      if (!wk.ok) continue;
      if (!world.los(wk.x, wk.y, wk.z + ez, threat.x, threat.y, tz)) continue;
      const cost = r + Math.abs(Math.cos(ang - base)) * 40;   // prefer sideways peeks over walking at the enemy
      if (cost < bd) { bd = cost; best = { x: wk.x, y: wk.y, z: wk.z, ai: wk.ai }; }
    }
    if (best) break;
  }
  if (!best) return null;
  // wide swing: continue 40-80 u past the first point of visibility along the same direction
  if (opts.wide) {
    const dx = best.x - p.x, dy = best.y - p.y, L = Math.hypot(dx, dy) || 1;
    const ext = opts.wideExtra ?? 60;
    const wk = nav.walkable(best.ai, best.x, best.y, best.x + dx / L * ext, best.y + dy / L * ext);
    if (wk.ok) best = { x: wk.x, y: wk.y, z: wk.z, ai: wk.ai };
  }
  return { spot: best, cover: { x: p.x, y: p.y, z: p.z, ai: p.ai } };
}

// Cover spot: a reachable point 120-600 u away, out of line of sight of every given threat, preferring
// directions away from the threats and toward `toward` (e.g. own spawn). Returns {x,y,z,ai} or null.
export function findCoverSpot(world, p, threats, toward, rng) {
  const nav = world.nav;
  let best = null, bs = -Infinity;
  const ax = threats.reduce((s, t) => s + t.x, 0) / threats.length, ay = threats.reduce((s, t) => s + t.y, 0) / threats.length;
  const away = Math.atan2(p.y - ay, p.x - ax);
  for (const r of [140, 260, 420, 600]) {
    for (let k = 0; k < 12; k++) {
      const ang = away + (k - 5.5) * Math.PI / 9 + (rng ? (rng() - 0.5) * 0.2 : 0);
      const x = p.x + Math.cos(ang) * r, y = p.y + Math.sin(ang) * r;
      const q = nav.nearest(x, y, p.z, 60);
      if (!q) continue;
      let hidden = true;
      for (const t of threats) if (world.los(q.x, q.y, q.z + EYE, t.x, t.y, (t.z ?? q.z) + EYE)) { hidden = false; break; }
      if (!hidden) continue;
      let s = -r * 0.002 + Math.cos(ang - away);
      if (toward) s += 0.6 * Math.cos(ang - Math.atan2(toward.y - p.y, toward.x - p.x));
      if (s > bs) { bs = s; best = q; }
    }
    if (best) break;
  }
  return best;
}

// Likely enemy angle for crosshair placement: among the enemy side's measured hold spots (heatmap) and the
// team's remembered enemy positions, the most probable one that is in line of sight, in front of the player
// (within 100 deg of `facingDeg`) and within 2200 u. Returns {x, y, z, w} or null.
// At most `maxLos` (default 10) line-of-sight tests: candidates are ranked first, then tested in order.
export function likelyAngle(world, p, facingDeg, memory, holdSpots, opts = {}) {
  const ex = p.x, ey = p.y, ez = p.z + EYE;
  const cand = [];
  const consider = (x, y, z, w, kind) => {
    const d = Math.hypot(x - ex, y - ey);
    if (d < 150 || d > (opts.maxDist ?? 2200)) return;
    const yaw = Math.atan2(y - ey, x - ex) * R2D;
    if (Math.abs(wrap180(yaw - facingDeg)) > (opts.cone ?? 100)) return;
    cand.push({ x, y, z, w, s: w * (1.2 - d / 2600), kind });
  };
  if (memory) {
    for (const e of memory.enemies.values()) {
      if (e.dead || e.source === 'none') continue;
      const age = world.t - e.t;
      if (age > 12) continue;
      consider(e.x, e.y, e.z, 3 * Math.exp(-age / 6), 'memory');
    }
  }
  for (const s of holdSpots || []) {
    if (Math.abs(s.x - ex) > 2200 || Math.abs(s.y - ey) > 2200) continue;
    consider(s.x, s.y, s.z, s.w, 'spot');
  }
  cand.sort((a, b) => b.s - a.s);
  const maxLos = opts.maxLos ?? 10;
  // opts.hidden: the best candidate that is NOT in line of sight (an angle still to clear)
  for (let i = 0; i < cand.length && i < maxLos; i++) {
    const c = cand[i];
    if (world.los(ex, ey, ez, c.x, c.y, c.z + EYE) !== !!opts.hidden) return c;
  }
  return null;
}

export { sigmoid, logit };

// Appearance point (crosshair placement): where an enemy coming from `src` toward `dst` (the holder's position)
// first becomes visible from the eye at `eye` (head height, static geometry and smokes): the nav path from src
// to dst is walked in 32 u steps from src. Returns { x, y, z, along } (z = floor height) or null (never visible
// within maxAlong). Results depend only on geometry and the active smokes' count, so they are cached by the cells
// of src and dst (64 u) when no smoke is active.
export function appearancePoint(world, src, dst, eye, opts = {}) {
  const cache = opts.cache;
  const g = opts.grid ?? 32;
  const key = cache && !world.smokes.length ? `${Math.round(src.x / 64)},${Math.round(src.y / 64)},${Math.round(src.z / 48)}>${Math.round(dst.x / g)},${Math.round(dst.y / g)},${Math.round(eye.z / 24)}` : null;
  if (key && cache.has(key)) return cache.get(key);
  const res = _appear(world, src, dst, eye, opts.maxAlong ?? 2600);
  if (key) { if (cache.size > 60000) cache.clear(); cache.set(key, res); }
  return res;
}

function _appear(world, src, dst, eye, maxAlong) {
  const path = world.nav.findPath(src, dst, { maxNodes: 4000 });
  if (!path) return null;
  const pts = path.pts;
  let along = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay, az] = pts[i], [bx, by, bz] = pts[i + 1];
    const L = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(L / 32));
    for (let k = 0; k < n; k++) {
      const f = k / n, x = ax + (bx - ax) * f, y = ay + (by - ay) * f, z = az + (bz - az) * f;
      if (along + f * L > maxAlong) return null;
      if (Math.hypot(x - eye.x, y - eye.y) < 120) return null;
      if (world.los(eye.x, eye.y, eye.z, x, y, z + EYE)) return { x, y, z, along: along + f * L };
    }
    along += L;
  }
  return null;
}
