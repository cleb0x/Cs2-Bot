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
const NONE = new Set();
const PUSH_MAX = 400;    // u: no corner is pushed further than this (pro clearance p95 at sharp corners: 273 u)

// standard normal CDF (Abramowitz & Stegun 7.1.26 erf, |error| < 1.5e-7)
function normCdf(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2);
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

function segDist(px, py, ax, ay, bx, by) {
  const ex = bx - ax, ey = by - ay, L2 = ex * ex + ey * ey;
  let t = L2 > 1e-9 ? ((px - ax) * ex + (py - ay) * ey) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(ax + t * ex - px, ay + t * ey - py);
}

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
  // one line through consecutive corners: the measured correlation of their clearance quantiles (build_movement.corner_line)
  const line = C && C.line ? { s: C.line.s, a: C.line.a, L: C.line.L_u } : { s: 1, a: 0, L: 1 };
  // ducking while holding (M.hold.duck, build_movement.hold_shuffle): a standing holder starts to duck at the measured
  // rate (exponential waiting time) and stays down for a duration drawn from the measured duck episodes
  const DK = M.hold && M.hold.duck && M.hold.duck.duck_knots ? M.hold.duck : null;
  const duckDur = DK ? quantileFn(DK.duck_knots.map(([q, val]) => [q / 100, val])) : null;
  const duckWait = (u) => (DK && DK.rate_per_s > 0 ? -Math.log(1 - Math.min(u, 1 - 1e-9)) / DK.rate_per_s : Infinity);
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
    return body.gait || (body.gait = { legKey: null, h: 0, holdT: null, duckAt: Infinity, duckUntil: 0, ducked: false, walk: false, s: null, sh: null });
  }

  // hold re-positioning (M.hold, build_movement.hold_shuffle): per weapon group, inverse CDFs of the press and gap
  // durations of the movement keys and the cumulative shares of the key directions relative to the view
  const Hm = M.hold && M.hold.other && M.hold.other.press_knots ? M.hold : null;
  const holdGroup = (grp) => {
    const knots = (arr) => quantileFn(arr.map(([q, val]) => [q / 100, val]));
    const d = grp.dir_shares, tot = d.strafe + d.diagonal + d.forward + d.back;
    return { press: knots(grp.press_knots), gap: knots(grp.gap_knots), rev: grp.lateral_reverse_share,
      cum: [d.strafe / tot, (d.strafe + d.diagonal) / tot, (d.strafe + d.diagonal + d.forward) / tot],
      fwdShare: d.forward / Math.max(1e-9, d.forward + d.back) };
  };
  const HG = Hm ? { sniper: holdGroup(Hm.sniper || Hm.other), other: holdGroup(Hm.other) } : null;
  // radius of the held area: p90 distance of a holding pro from his 4 s mean position
  const holdR = Hm && Hm.radius_u ? Hm.radius_u.p90 : 35;

  // one press of the movement keys while holding: duration and key direction drawn from the measured presses; the
  // lateral key reverses the previous one with the measured share; a press that points out of the held area (beyond
  // holdR from the brain's hold spot along that axis) is turned back toward the spot
  function newPress(body, sh, grp, goal) {
    const rng = body.rng, p = body.p;
    const u = rng();
    let f = 0, r = 0;
    const lat = () => { const s0 = sh.lat || (rng() < 0.5 ? 1 : -1); return sh.lat ? (rng() < grp.rev ? -s0 : s0) : s0; };
    if (u < grp.cum[0]) r = lat();
    else if (u < grp.cum[1]) { r = lat(); f = rng() < grp.fwdShare ? 1 : -1; }
    else f = u < grp.cum[2] ? 1 : -1;
    const y = p.yaw * Math.PI / 180, fx = Math.cos(y), fy = Math.sin(y), rx = Math.sin(y), ry = -Math.cos(y);
    const ox = p.x - goal.x, oy = p.y - goal.y;
    if (r && (ox * rx + oy * ry) * r > holdR) r = -r;
    if (f && (ox * fx + oy * fy) * f > holdR) f = -f;
    if (r) sh.lat = r;
    sh.dir = [f * fx + r * rx, f * fy + r * ry];
  }

  function shuffle(body, st, goal) {
    const w = body.w, p = body.p, out = body.out;
    const grp = w.cb.category(p.weapon_id) === 'sniper' ? HG.sniper : HG.other;
    const key = `${Math.round(goal.x)},${Math.round(goal.y)}`;
    let sh = st.sh;
    if (!sh || sh.key !== key) sh = st.sh = { key, phase: 'gap', until: w.t + grp.gap(body.rng()), lat: 0, dir: null };
    // out of the held area (arriving, or pushed): the path steering brings him back to the spot
    if (Math.hypot(p.x - goal.x, p.y - goal.y) > holdR) { sh.phase = 'gap'; sh.until = w.t; return; }
    if (w.t >= sh.until) {
      if (sh.phase === 'gap') { sh.phase = 'press'; sh.until = w.t + grp.press(body.rng()); newPress(body, sh, grp, goal); }
      else { sh.phase = 'gap'; sh.until = w.t + grp.gap(body.rng()); }
    }
    if (sh.phase === 'press') {
      // nobody keeps walking into a wall: a press that is blocked within 24 u turns around, or ends if that is blocked too
      const nav = w.nav;
      const free = (dx, dy) => nav.walkable(p.ai, p.x, p.y, p.x + dx * 24, p.y + dy * 24);
      let wk = free(sh.dir[0], sh.dir[1]);
      if (!wk.ok) {
        sh.dir = [-sh.dir[0], -sh.dir[1]]; sh.lat = -sh.lat;
        wk = free(sh.dir[0], sh.dir[1]);
        if (!wk.ok) { sh.phase = 'gap'; sh.until = w.t + grp.gap(body.rng()); out.wx = 0; out.wy = 0; return; }
      }
      out.wx = sh.dir[0]; out.wy = sh.dir[1];
      // the step may leave the areas of the path to the spot: allow the area it leads into
      if (body.pathAreas) body.pathAreas.add(wk.ai);
    } else { out.wx = 0; out.wy = 0; }
  }

  // crouching keeps the view the player holds: the crouched eye still sees the head of a standing enemy at his look
  // point (no crouching behind a box that hides the angle)
  function crouchKeepsView(w, p, cmd) {
    const at = cmd.look && cmd.look.at;
    if (!at) return true;
    return w.los(p.x, p.y, p.z + 46, at.x, at.y, (at.z ?? p.z) + 64);
  }

  function drive(body) {
    const w = body.w, p = body.p, out = body.out, cmd = body.cmd;
    if (p.brain !== 'rules' || cmd.dir) return;
    const st = state(body);
    const rng = body.rng;
    // a new leg (new path goal): a new habit threshold, logistic like the fitted model's residual
    const key = body.pathGoal ? `${Math.round(body.pathGoal.x)},${Math.round(body.pathGoal.y)}` : null;
    if (key !== st.legKey) {
      st.legKey = key;
      const u = Math.min(1 - 1e-6, Math.max(1e-6, rng()));
      st.h = Math.log(u / (1 - u));
    }
    const speed = Math.hypot(p.vx, p.vy);
    const seen = (w.sees.get(p.pid) || NONE).size > 0;
    const busy = body.target != null || !!body.dodge || !!body.waitingFire || !!(cmd.peek && !cmd.peek.done) || !!cmd.action ||
      p.planting || p.defusing || !!p.throwing;
    const calm = !busy && !seen && !(body.hurtBy && w.t - body.hurtBy.t < (g.contact_hurt_s ?? 3)) && !p.firing;
    // holding an area: the brain's hold spot is here; the keys are tapped as the pros tap them (shuffle)
    const goal = cmd.goal;
    const holding = calm && HG && G.on.shuffle && cmd.intent === 'hold' && goal &&
      Math.hypot(p.x - goal.x, p.y - goal.y) < 2 * holdR && Math.abs(p.z - (goal.z ?? p.z)) < 70;
    if (holding) shuffle(body, st, goal);
    else st.sh = null;
    const moving = !!(out.wx || out.wy);
    // speed: only for plain path following and hold presses out of a fight (peeks, dodges, fire exits, counter-strafes
    // keep theirs)
    const plain = moving && !busy;
    if (plain && out.mode !== 'crouch' && G.on.walk) {
      if (cmd.urgent) { out.mode = 'run'; st.walk = false; }
      else if (!holding || !st.sh || st.sh.phase !== 'press' || st.sh.modeAt !== st.sh.until) {
        const S = stealth(w, p, body);
        st.s = S.s; st.de = S.de;
        st.walk = S.s > st.h;
        if (st.sh) st.sh.modeAt = st.sh.until;
      }
      if (!cmd.urgent) out.mode = st.walk ? 'walk' : 'run';
    }
    // ducking while holding: a standing holder ducks after an exponential wait at the measured rate and stays down for
    // a measured duck duration (presses become crouch steps), if the crouched eye keeps the angle he watches
    const still = !moving && speed < 10;
    if (calm && (holding || still) && G.on.crouch && DK) {
      if (st.holdT == null) { st.holdT = w.t; st.ducked = false; st.duckAt = w.t + duckWait(rng()); }
      if (!st.ducked && w.t >= st.duckAt) {
        if (crouchKeepsView(w, p, cmd)) { st.ducked = true; st.duckUntil = w.t + duckDur(rng()); }
        else st.duckAt = w.t + duckWait(rng());
      } else if (st.ducked && w.t >= st.duckUntil) { st.ducked = false; st.duckAt = w.t + duckWait(rng()); }
      if (st.ducked) { out.duck = true; if (moving) out.mode = 'crouch'; }
    } else if (!calm || moving) { st.holdT = null; st.ducked = false; }
  }

  // Corners pushed out of the wall they wrap around, so that the walked line passes each corner at a clearance drawn
  // from the measured pro clearance of corners with the same turn (M.path.corners, build_movement.geometry).
  //  - A corner is a run of funnel vertices less than 24 u apart (door frames, stairs, area seams: one geometric
  //    corner) whose overall turn, from the vertex before to the vertex after, is >= 15 deg (the measurement's rule).
  //  - One line through the corners: the clearance quantiles of consecutive corners are drawn with the measured
  //    correlation rho(ds) = s (a + (1 - a) exp(-ds / L)) over the path distance ds (M.path.corners.line): normal
  //    scores z = sqrt(s) (sqrt(a) Z_path + sqrt(1 - a) X) + sqrt(1 - s) e, X an AR(1) process along the path.
  //  - Each corner moves along its outer bisector as a whole; the pushes are solved together (sweeps of push +=
  //    target - current clearance of its vertices to the whole new polyline), capped by the walkable space on the
  //    outer side, then halved where a leg is not walkable (the corner stays where it was after 4 halvings).
  function shapePath(body, path) {
    if (!path || !clearByTurn || !G.on.corners || body.p.brain !== 'rules' || path.pts.length < 3) return path;
    const w = body.w, nav = w.nav, rng = body.rng;
    const pts = path.pts, n = pts.length;
    const allow = new Set(path.areas);
    const C = [];
    const zPath = rng.normal();
    let x = null, prevMid = null;
    for (let k = 1; k + 1 < n;) {
      let e = k;
      while (e + 2 < n && Math.hypot(pts[e + 1][0] - pts[e][0], pts[e + 1][1] - pts[e][1]) < 24) e++;
      const first = k, last = e;
      k = e + 1;
      const A = pts[first - 1], B = pts[last + 1];
      let mx = 0, my = 0;
      for (let i = first; i <= last; i++) { mx += pts[i][0]; my += pts[i][1]; }
      mx /= last - first + 1; my /= last - first + 1;
      const ux = mx - A[0], uy = my - A[1], vx = B[0] - mx, vy = B[1] - my;
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      if (lu < 1e-6 || lv < 1e-6) continue;
      const cosT = (ux * vx + uy * vy) / (lu * lv);
      if (cosT > Math.cos(15 / R2D)) continue;
      const turn = Math.acos(Math.max(-1, Math.min(1, cosT))) * R2D;
      let ti = 0;
      while (ti + 1 < clearByTurn.length && turn >= turnEdges[ti + 1]) ti++;
      // the line process: path distance from the previous corner
      const ds = prevMid ? Math.hypot(mx - prevMid[0], my - prevMid[1]) : Infinity;
      const rho = Number.isFinite(ds) ? Math.exp(-ds / line.L) : 0;
      x = x == null ? rng.normal() : rho * x + Math.sqrt(1 - rho * rho) * rng.normal();
      prevMid = [mx, my];
      const z = Math.sqrt(line.s) * (Math.sqrt(line.a) * zPath + Math.sqrt(1 - line.a) * x) + Math.sqrt(1 - line.s) * rng.normal();
      const c = clearByTurn[ti](normCdf(z));
      let ox = ux / lu - vx / lv, oy = uy / lu - vy / lv;
      const ol = Math.hypot(ox, oy) || 1; ox /= ol; oy /= ol;
      let max = Math.min(PUSH_MAX, 6 * c);
      const aV = nav.findArea(mx, my, pts[first][2]);
      if (aV < 0) max = 0;
      else {
        const r = nav.walkable(aV, mx, my, mx + ox * max, my + oy * max, 12, allow);
        if (!r.ok) max = Math.max(0, Math.hypot(r.x - mx, r.y - my) - 4);
      }
      if (c > 1 && max > 1) C.push({ first, last, ox, oy, c, max, d: 0 });
    }
    if (!C.length) return { ...path, shaped: true };
    const Q = pts.map((q) => q.slice(0, 3));
    const clearOf = (cr) => {
      let m = Infinity;
      for (let j = cr.first; j <= cr.last; j++) {
        const V = pts[j];
        for (let i = 1; i < n; i++) m = Math.min(m, segDist(V[0], V[1], Q[i - 1][0], Q[i - 1][1], Q[i][0], Q[i][1]));
      }
      return m;
    };
    const place = (cr) => { for (let j = cr.first; j <= cr.last; j++) { const V = pts[j]; Q[j] = [V[0] + cr.ox * cr.d, V[1] + cr.oy * cr.d, Q[j][2]]; } };
    for (let it = 0; it < 16; it++) {
      for (const cr of C) { cr.d = Math.max(0, Math.min(cr.max, cr.d + cr.c - clearOf(cr))); place(cr); }
    }
    // walkable legs: where a leg is not walkable, the pushes at its ends shrink to the largest walkable fraction
    // (bisection, 5 steps; 0 = the corner stays where it was)
    const at = new Array(n).fill(null);
    for (const cr of C) for (let j = cr.first; j <= cr.last; j++) at[j] = cr;
    const extra = new Set();
    const legOk = (i) => {
      const P = Q[i - 1], N = Q[i], b = at[i];
      const aP = nav.findArea(P[0], P[1], P[2]);
      const r = aP >= 0 ? nav.walkable(aP, P[0], P[1], N[0], N[1], 12, allow) : null;
      const ok = !!(r && r.ok && Math.hypot(r.x - N[0], r.y - N[1]) <= 2 && (!b || !b.d || Math.abs(r.z - pts[i][2]) <= 30));
      if (ok && b && b.d) { Q[i][2] = r.z; extra.add(r.ai); }
      return ok;
    };
    for (let i = 1; i < n; i++) {
      const a = at[i - 1], b = at[i];
      if ((!a || !a.d) && (!b || !b.d)) continue;
      if (legOk(i)) continue;
      const ends = a === b ? [a] : [a, b].filter((cr) => cr && cr.d);
      const d0 = ends.map((cr) => cr.d);
      let lo = 0, hi = 1;
      for (let it = 0; it < 5; it++) {
        const f = (lo + hi) / 2;
        ends.forEach((cr, j) => { cr.d = d0[j] * f; place(cr); });
        if (legOk(i)) lo = f; else hi = f;
      }
      ends.forEach((cr, j) => { cr.d = d0[j] * lo; place(cr); });
      if (lo > 0) legOk(i);
      // the leg before this one may have lost its walkability with the moved corner: check it again
      if (i > 1 && at[i - 1] && at[i - 1].d && !legOk(i - 1)) { at[i - 1].d = 0; place(at[i - 1]); }
    }
    for (let i = 0; i < n; i++) if (!at[i] || !at[i].d) Q[i] = pts[i];
    let length = 0;
    for (let i = 1; i < n; i++) length += Math.hypot(Q[i][0] - Q[i - 1][0], Q[i][1] - Q[i - 1][1]);
    return { ...path, pts: Q, length, areas: extra.size ? [...path.areas, ...extra] : path.areas, shaped: true };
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
  const G = { v, R, W, on: { walk: true, crouch: true, shuffle: true, corners: true, peek: true, afterKill: true }, stealth, drive, shapePath, peekPlan, afterKill, duckWait, audible: (world, p) => audibleDistance(world, p, v) };
  return G;
}
