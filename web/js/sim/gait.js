// How a pro drives the CS movement physics (docs/SIM.md "Movement"): speed and stance from what the team knows,
// crouching at long holds, corner clearance of paths, peek execution copied from measured pro peeks in similar
// situations, and repositioning after a kill. Every parameter is read from web/data/stats/movement.json
// (cs2bot/stats/build_movement.py, 40 annotated pro matches, fitted on the train split).
//
//   const G = makeGait(movementJson)          // null without the file: the bodies keep the brain's modes
//   G.drive(body)                             // every tick after body._movement(): out.mode (run / walk), out.duck
//   G.shapePath(body, path)                   // after A* + funnel: push corners out by the measured clearance
//   G.peekPlan(world, p, threat)              // { kind, mode, over, back, dwell, jump } of a similar pro peek
//   G.afterKill(brain, killer, victim)        // a new hold spot for a killer who was holding
//
// Knowledge: everything reads the player's TEAM memory (web/js/brain/knowledge.js TeamMemory: what any teammate
// saw or heard), the scoreboard and his own state, never the true enemy state. A teammate's sighting changes the
// gait of the whole team (team contact age); a team that outnumbers the enemy walks less (advantage feature).

import { quantileFn } from './rng.js';

const R2D = 180 / Math.PI;
// The steering (body.js _steer: turn blended in from 70 u before a corner) cuts every corner and the offset is limited
// by walkability, so a corner offset by c is passed closer than c. Calibration (not a measurement): offset =
// CLEAR_GAIN x (drawn pro clearance - CLEAR_BASE), the values with which the bots' measured clearance (movestats.js,
// the pros' definition) came closest to the pro quantiles on 8 rounds (docs/SIM.md "Movement").
export const CLEAR_GAIN = 2;
export const CLEAR_BASE = 3;

// d_eff: the closest any living enemy could be, from the team memory (spawn centroid at the round start when
// nothing is known), minus v x the age of the information, floored at 0 (build_movement.audible_distance)
export function audibleDistance(world, p, v) {
  const mem = world.memory[p.team];
  let best = Infinity;
  for (const e of mem.enemies.values()) {
    if (e.dead) continue;
    const d = Math.max(0, Math.hypot(e.x - p.x, e.y - p.y) - v * (world.t - e.t));
    if (d < best) best = d;
  }
  return best;
}

export function makeGait(M) {
  if (!M || !M.gait || !M.gait.weights) return null;
  const g = M.gait;
  const W = g.weights, v = g.v_approach, R = g.hear_radius;
  const knots = (arr) => quantileFn(arr.map(([q, val]) => [q / 100, val]));
  const C = M.path && M.path.corners;
  // corner clearance by the turn of the corner (pros cut gentle bends tight and swing wider round sharp ones;
  // the danger / safe split of the same data is nearly flat, docs/SIM.md "Movement")
  const turnEdges = C && C.turn_edges ? C.turn_edges : null;
  const clearByTurn = C && C.quantile_knots_by_turn ? C.quantile_knots_by_turn.map(knots) : null;
  // crouch onset at a calm hold: inverse of the measured share of holds crouched by t (beyond the last knot: never)
  const cb = M.crouch_hold && M.crouch_hold.crouched_by;
  const crouchAt = (u) => {
    if (!cb || !cb.length) return Infinity;
    if (u <= cb[0][1]) return cb[0][0];
    for (let i = 1; i < cb.length; i++) {
      if (u <= cb[i][1]) { const [t0, p0] = cb[i - 1], [t1, p1] = cb[i]; return t0 + (t1 - t0) * (u - p0) / Math.max(1e-9, p1 - p0); }
    }
    return Infinity;
  };
  const pk = M.post_kill && M.post_kill['3s'] && M.post_kill['3s'].disp;
  const killDisp = pk ? quantileFn([[0, 0.6 * pk.p10], [0.1, pk.p10], [0.25, pk.p25], [0.5, pk.p50], [0.75, pk.p75], [0.9, pk.p90], [1, pk.p90 * 1.3]]) : null;
  // peek library: standardise each situation feature by its spread in the library (no hand weights)
  const L = M.peeks && M.peeks.library;
  let lib = null;
  if (L && L.rows && L.rows.length) {
    const nf = L.features.length;
    const rows = L.rows;
    const mean = new Array(nf).fill(0), sd = new Array(nf).fill(0);
    const tf = (k, x) => (L.features[k] === 'dist_known' ? Math.log(50 + x) : L.features[k] === 'info_age' ? Math.log(0.25 + Math.min(x, 30)) : x);
    for (const r of rows) for (let k = 0; k < nf; k++) mean[k] += tf(k, r[k]) / rows.length;
    for (const r of rows) for (let k = 0; k < nf; k++) sd[k] += (tf(k, r[k]) - mean[k]) ** 2 / rows.length;
    for (let k = 0; k < nf; k++) sd[k] = Math.sqrt(sd[k]) || 1;
    const X = rows.map((r) => r.slice(0, nf).map((x, k) => tf(k, x) / sd[k]));
    lib = { nf, rows, X, tf, sd, col: Object.fromEntries(L.profile.map((c, i) => [c, nf + i])), types: L.types };
  }
  const K_NEAR = 16;

  // team contact age (s since any teammate saw an enemy), cached per tick and team
  const teamContact = (world, team) => {
    const tc = world._gaitTC || (world._gaitTC = { T: { tick: -1, last: -1e9 }, CT: { tick: -1, last: -1e9 } });
    const c = tc[team];
    if (c.tick !== world.tick) {
      c.tick = world.tick;
      for (const e of world.memory[team].enemies.values()) if (!e.dead && e.seen_by && e.seen_by.length) { c.last = world.t; break; }
    }
    return Math.min(g.team_contact_cap_s ?? 20, world.t - c.last);
  };

  // stealth drive s = w . x (GAIT_FEATURES of build_movement.py, same order)
  function stealth(world, p, body) {
    const de = Math.min(3000, audibleDistance(world, p, v)) / 1000;
    const sees = (world.sees.get(p.pid) || new Set()).size > 0;
    const own = sees || (body.hurtBy && world.t - body.hurtBy.t < (g.contact_hurt_s ?? 3)) ? 1 : 0;
    const late = Math.max(0, (g.late_s ?? 20) - world.timeLeft()) / (g.late_s ?? 20);
    const sniper = world.cb.category(p.weapon_id) === 'sniper' ? 1 : 0;
    const mates = world.players.reduce((a, q) => a + (q.alive && q.team === p.team ? 1 : 0), 0);
    const adv = Math.max(-2, Math.min(2, mates - world.memory[p.team].enemiesAlive)) / 2;
    const x = [1, de, Math.max(0, de - R / 1000), teamContact(world, p.team) / 10, own, late, sniper, adv];
    let s = 0;
    for (let i = 0; i < W.length; i++) s += W[i] * x[i];
    return { s, de: de * 1000, own };
  }

  function state(body) {
    return body.gait || (body.gait = { legKey: null, h: 0, holdT: null, crouchAt: Infinity, walk: false, s: null });
  }

  function drive(body) {
    const w = body.w, p = body.p, out = body.out, cmd = body.cmd;
    if (p.brain !== 'rules' || cmd.dir) return;
    const st = state(body);
    const rng = body.rng;
    const moving = !!(out.wx || out.wy);
    // a new leg (new path goal): a new habit threshold, logistic like the fitted model's residual
    const key = body.pathGoal ? `${Math.round(body.pathGoal.x)},${Math.round(body.pathGoal.y)}` : null;
    if (key !== st.legKey) {
      st.legKey = key;
      const u = Math.min(1 - 1e-6, Math.max(1e-6, rng()));
      st.h = Math.log(u / (1 - u));
    }
    // speed: only for plain path following out of a fight (peeks, dodges, fire exits, counter-strafes keep theirs)
    const plain = moving && body.target == null && !(cmd.peek && !cmd.peek.done) && !body.dodge && !body.waitingFire &&
      !p.planting && !p.defusing && !(body.pull && body.target != null);
    if (plain && out.mode !== 'crouch' && G.on.walk) {
      if (cmd.urgent) { out.mode = 'run'; st.walk = false; }
      else {
        const S = stealth(w, p, body);
        st.s = S.s; st.de = S.de;
        st.walk = S.s > st.h;
        out.mode = st.walk ? 'walk' : 'run';
      }
    }
    // crouch at a calm hold: onset drawn per hold from the measured share of holds crouched by t
    const speed = Math.hypot(p.vx, p.vy);
    const calm = !moving && speed < 10 && body.target == null && !(w.sees.get(p.pid) || new Set()).size &&
      !(body.hurtBy && w.t - body.hurtBy.t < 3) && !p.firing && !p.throwing && !p.planting && !p.defusing;
    if (calm && G.on.crouch) {
      if (st.holdT == null) { st.holdT = w.t; st.crouchAt = crouchAt(rng()); }
      if (w.t - st.holdT >= st.crouchAt) out.duck = true;
    } else if (moving || body.target != null || speed >= 10) { st.holdT = null; }
  }

  // corners pushed out of the wall they wrap around by a clearance drawn per corner from the measured pro
  // clearance of corners with the same turn
  function shapePath(body, path) {
    if (!path || !clearByTurn || !G.on.corners || body.p.brain !== 'rules' || path.pts.length < 3) return path;
    const w = body.w, nav = w.nav;
    const pts = path.pts, out = [pts[0]];
    const extra = new Set(), allow = new Set(path.areas);
    // funnel vertices a few units apart (stairs, door frames, area seams) are one geometric corner: group them
    let k = 1;
    while (k + 1 < pts.length) {
      let e = k;
      while (e + 2 < pts.length && Math.hypot(pts[e + 1][0] - pts[e][0], pts[e + 1][1] - pts[e][1]) < 24) e++;
      const P = out[out.length - 1], N = pts[e + 1];
      const grp = pts.slice(k, e + 1);
      const Cn = grp[Math.floor((grp.length - 1) / 2)];
      k = e + 1;
      const ux = Cn[0] - P[0], uy = Cn[1] - P[1], vx = N[0] - Cn[0], vy = N[1] - Cn[1];
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      const keep = () => { for (const q of grp) out.push(q); };
      if (lu < 1 || lv < 1) { keep(); continue; }
      const cosT = (ux * vx + uy * vy) / (lu * lv);
      if (cosT > Math.cos(15 / R2D)) { keep(); continue; }
      let ox = ux / lu - vx / lv, oy = uy / lu - vy / lv;
      const ol = Math.hypot(ox, oy) || 1; ox /= ol; oy /= ol;
      const turn = Math.acos(Math.max(-1, Math.min(1, cosT))) * R2D;
      let ti = 0;
      while (ti + 1 < clearByTurn.length && turn >= turnEdges[ti + 1]) ti++;
      const c = G.clearGain * (clearByTurn[ti](body.rng()) - G.clearBase);
      let placed = null;
      if (c > 2) {
        const aP = P[3] ?? nav.findArea(P[0], P[1], P[2]);
        for (const f of [1, 0.6, 0.3]) {
          const nx = Cn[0] + ox * c * f, ny = Cn[1] + oy * c * f;
          if (aP == null || aP < 0) break;
          const a = nav.walkable(aP, P[0], P[1], nx, ny, 12, allow);
          if (!a.ok || Math.abs(a.z - Cn[2]) > 30) continue;
          const b = nav.walkable(a.ai, nx, ny, N[0], N[1], 12, allow);
          if (!b.ok || Math.hypot(b.x - N[0], b.y - N[1]) > 2) continue;
          placed = [nx, ny, a.z, a.ai];
          extra.add(a.ai);
          break;
        }
      }
      if (placed) out.push(placed); else keep();
    }
    out.push(pts[pts.length - 1]);
    let length = 0;
    for (let i = 1; i < out.length; i++) length += Math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1]);
    return { ...path, pts: out, length, areas: extra.size ? [...path.areas, ...extra] : path.areas };
  }

  // the profile of a pro peek in the most similar situation: the K_NEAR nearest library rows (standardised
  // features), one of them picked with the body's seeded RNG
  function peekPlan(world, p, threat, rng) {
    if (!lib || !G.on.peek) return null;
    const mem = world.memory[p.team];
    const mates = world.players.reduce((a, q) => a + (q.alive && q.team === p.team ? 1 : 0), 0);
    const f = {
      dist_known: Math.hypot(threat.x - p.x, threat.y - p.y), info_age: threat.t != null ? world.t - threat.t : 0,
      sniper: world.cb.category(p.weapon_id) === 'sniper' ? 1 : 0, hp: p.hp, advantage: mates - mem.enemiesAlive,
      side_T: p.team === 'T' ? 1 : 0, planted: world.bomb.state === 'planted' ? 1 : 0,
    };
    const q = M.peeks.library.features.map((nm, k) => lib.tf(k, f[nm] ?? 0) / lib.sd[k]);
    const best = [];
    for (let i = 0; i < lib.X.length; i++) {
      const x = lib.X[i];
      let d = 0;
      for (let k = 0; k < lib.nf; k++) d += (x[k] - q[k]) ** 2;
      if (best.length < K_NEAR) { best.push([d, i]); if (best.length === K_NEAR) best.sort((a, b) => a[0] - b[0]); }
      else if (d < best[K_NEAR - 1][0]) { best[K_NEAR - 1] = [d, i]; best.sort((a, b) => a[0] - b[0]); }
    }
    const r = lib.rows[best[Math.floor(rng() * best.length)][1]];
    const c = lib.col;
    const kind = lib.types[r[c.type]];
    const mode = r[c.crouch] ? 'crouch' : r[c.walk] || r[c.speed_frac] < 0.6 ? 'walk' : 'run';
    return { kind, mode, over: Math.max(0, r[c.overshoot_u]), back: !!r[c.back], dwell: r[c.dwell_s], jump: !!r[c.jump], speedFrac: r[c.speed_frac] };
  }

  // after a kill while holding (moving < 60 u/s, enemies left), the killer moves away from where his shot was heard:
  // a spot at the measured post-kill displacement (3 s quantiles), out of the line of sight from the death spot
  // when one exists (a new angle), walkable in a straight line
  function afterKill(world, killer, victim, rng) {
    if (!killDisp || !G.on.afterKill || Math.hypot(killer.vx, killer.vy) >= 60 || world.memory[killer.team].enemiesAlive <= 0) return null;
    const d = killDisp(rng());
    if (d < 40) return null;
    const nav = world.nav;
    let best = null, bs = -Infinity;
    const away = Math.atan2(killer.y - victim.y, killer.x - victim.x);
    for (let k = 0; k < 16; k++) {
      const a = away + (k - 7.5) * Math.PI / 8;
      const wk = nav.walkable(killer.ai, killer.x, killer.y, killer.x + Math.cos(a) * d, killer.y + Math.sin(a) * d);
      const L = Math.hypot(wk.x - killer.x, wk.y - killer.y);
      if (L < 0.5 * d) continue;
      const hidden = !world.los(wk.x, wk.y, wk.z + 64, victim.x, victim.y, victim.z + 64);
      const s = (hidden ? 2 : 0) + Math.cos(a - away) * 0.5 + L / d;
      if (s > bs) { bs = s; best = { x: wk.x, y: wk.y, z: wk.z, ai: wk.ai }; }
    }
    return best;
  }

  // G.on: switches for ablation runs (all on by default)
  const G = { v, R, W, clearGain: CLEAR_GAIN, clearBase: CLEAR_BASE, on: { walk: true, crouch: true, corners: true, peek: true, afterKill: true }, stealth, drive, shapePath, peekPlan, afterKill, crouchAt, audible: (world, p) => audibleDistance(world, p, v) };
  return G;
}
