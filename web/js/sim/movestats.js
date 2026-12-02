// Movement statistics with ONE definition for pros and bots (docs/SIM.md "Movement").
//
// Pros: cs2bot/stats/build_movement.py computes the per-sample statistics in Python with the same thresholds
// and exports the path windows; tools/movement_geometry.mjs runs `windowGeometry` (below) on them.
// Bots: `attachMoveRecorder(world)` samples every alive player at 16 Hz (the knowledge rate of the pro samples)
// and keeps the same statistics; `movementSummary(records, gait)` aggregates rounds for the runner summary.
//
//   windowGeometry(nav, pts)   pts = [[x,y,z], ...] at 8 Hz over a 3 s moving window ->
//                              { ratio, walked, shortest, corners: [[clearance, turn_deg, i_closest], ...] }
//   pathWindows(samples)       16 Hz samples [{x,y,z,s}] (s = speed) of one life -> windows of 25 points (8 Hz)
//
// Definitions (shared with build_movement.py):
//   still: horizontal speed < 10 u/s; moving: > 30 u/s; mode of a moving sample: crouch (ducking), walk (walk
//   key), else run. Speed bins are fractions of the active weapon's max speed.
//   Path windows: 48 samples (3 s) of one life, >= 90% of them faster than 60 u/s, net displacement >= 300 u,
//   non-overlapping (the next search starts after an accepted window, else 8 samples later); points every 2nd
//   sample. Corner clearance: for each interior corner of the nav shortest path (A* + funnel, nav.js) between the
//   window's end points that turns by >= 15 deg, the smallest distance from the walked polyline to the corner
//   point (the funnel corner sits 8 u inside the hull-inset mesh boundary). Corners are kept when the walked
//   path is at most 1.6 x the shortest one (same route).

export const STILL = 10, MOVING = 30;
export const SPEED_BINS = [0, 0.05, 0.2, 0.4, 0.6, 0.8, 0.95, 10];
export const WIN = { len: 48, fast: 60, fastShare: 0.9, net: 300, every: 2, retry: 8, maxRatio: 1.6, minTurn: 15 };

export function pathWindows(S) {
  const out = [];
  let s = 0;
  while (s + WIN.len <= S.length) {
    let fast = 0;
    for (let i = s; i < s + WIN.len; i++) if (S[i].s > WIN.fast) fast++;
    const a = S[s], b = S[s + WIN.len - 1];
    if (fast >= WIN.fastShare * WIN.len && Math.hypot(b.x - a.x, b.y - a.y) >= WIN.net) {
      const pts = [];
      for (let i = s; i < s + WIN.len; i += WIN.every) pts.push([S[i].x, S[i].y, S[i].z, S[i].de ?? 1e9]);
      pts.push([b.x, b.y, b.z, b.de ?? 1e9]);
      out.push(pts);
      s += WIN.len;
    } else s += WIN.retry;
  }
  return out;
}

// holding an area (build_movement.hold_local): every position of the same life within +-2 s (every 4th 16 Hz sample)
// lies within 150 u of the current one
export const HOLD = { win: 32, step: 4, radius: 150 };
export function holdLocal(S) {
  const n = S.length, out = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    let mx = 0;
    for (let lag = -HOLD.win; lag <= HOLD.win; lag += HOLD.step) {
      const j = i + lag;
      if (lag === 0 || j < 0 || j >= n) continue;
      const d = Math.hypot(S[j].x - S[i].x, S[j].y - S[i].y);
      if (d > mx) mx = d;
    }
    out[i] = mx < HOLD.radius;
  }
  return out;
}

function segDist(px, py, ax, ay, bx, by) {
  const ex = bx - ax, ey = by - ay, L2 = ex * ex + ey * ey;
  let t = L2 > 1e-9 ? ((px - ax) * ex + (py - ay) * ey) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(ax + t * ex - px, ay + t * ey - py);
}

export function windowGeometry(nav, pts) {
  const a = pts[0], b = pts[pts.length - 1];
  const path = nav.findPath({ x: a[0], y: a[1], z: a[2] }, { x: b[0], y: b[1], z: b[2] });
  if (!path || path.length < 1) return null;
  let walked = 0;
  for (let i = 1; i < pts.length; i++) walked += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const ratio = walked / Math.max(path.length, 1);
  const corners = [];
  if (ratio <= WIN.maxRatio) {
    const P = path.pts;
    for (let k = 1; k + 1 < P.length; k++) {
      const ux = P[k][0] - P[k - 1][0], uy = P[k][1] - P[k - 1][1], vx = P[k + 1][0] - P[k][0], vy = P[k + 1][1] - P[k][1];
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      if (lu < 1 || lv < 1) continue;
      const turn = Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)))) * 180 / Math.PI;
      if (turn < WIN.minTurn) continue;
      let best = Infinity, bi = 0;
      for (let i = 1; i < pts.length; i++) {
        const d = segDist(P[k][0], P[k][1], pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
        if (d < best) { best = d; bi = i; }
      }
      corners.push([Math.round(best * 10) / 10, Math.round(turn), bi]);
    }
  }
  return { ratio: Math.round(ratio * 1000) / 1000, walked: Math.round(walked), shortest: Math.round(path.length), corners };
}

// ---------------------------------------------------------------- bot recorder (16 Hz, same definitions)
const HZ = 16, EVERY = 4;
const BODY_Z = [64, 40, 12], BODY_Z_DUCK = [46, 30, 12];
const DE_BINS = [0, 250, 500, 750, 1000, 1250, 1500, 2000, 2500, 3000, 1e9];
const TYPES = ['jump', 'crouch', 'jiggle', 'wide', 'slow', 'stop'];

function deEff(w, p, v) {
  let best = Infinity;
  for (const e of w.memory[p.team].enemies.values()) {
    if (e.dead) continue;
    const d = Math.max(0, Math.hypot(e.x - p.x, e.y - p.y) - v * (w.t - e.t));
    if (d < best) best = d;
  }
  return best;
}

// true line of sight from p's eye to any body point of a living enemy (FOV ignored, smoke aware): the LOS of the
// pro 'peek' label and of the pro exposure statistic
function losAny(w, p) {
  const ez = w.eye(p);
  for (const e of w.players) {
    if (!e.alive || e.team === p.team) continue;
    for (const oz of (e.ducking ? BODY_Z_DUCK : BODY_Z)) if (w.los(p.x, p.y, ez, e.x, e.y, e.z + oz, true)) return true;
  }
  return false;
}

export function attachMoveRecorder(world, M) {
  const w = world;
  const v = M && M.gait ? M.gait.v_approach : 150;
  const lives = new Map();          // pid -> current life samples
  const done = [];
  const kills = [];
  let firstContact = null;
  const life = (p) => { let L = lives.get(p.pid); if (!L) { L = { pid: p.pid, team: p.team, S: [] }; lives.set(p.pid, L); } return L; };
  const hook = (wd) => {
    if (wd.tick % EVERY !== 0) return;
    for (const p of wd.players) {
      if (!p.alive) { const L = lives.get(p.pid); if (L) { done.push(L); lives.delete(p.pid); } continue; }
      const b = wd.bodies.get(p.pid);
      const sees = (wd.sees.get(p.pid) || new Set()).size > 0;
      life(p).S.push({
        t: wd.t, x: p.x, y: p.y, z: p.z, s: Math.hypot(p.vx, p.vy), max: wd.maxSpeed(p), walk: !!p.walking, duck: !!p.ducking,
        de: deEff(wd, p, v), sees, hurt: !!(b && b.hurtBy && wd.t - b.hurtBy.t < 3), fire: !!p.firing, los: losAny(wd, p),
        team: p.team, vx: p.vx, vy: p.vy, wx: b ? b.out.wx : 0, wy: b ? b.out.wy : 0,
      });
    }
    for (const k of kills) if (k.t3 == null) {
      const p = wd.byPid.get(k.pid);
      if (!p.alive) k.t3 = -1;
      else if (wd.t - k.t >= 3 - 1e-9) { k.t3 = wd.t; k.disp = Math.hypot(p.x - k.x, p.y - k.y); }
    }
  };
  w.hooks.push(hook);
  const off = w.on((ev) => {
    if (ev.type === 'hurt' && ev.attacker != null && !firstContact) {
      const a = w.byPid.get(ev.attacker), vv = w.byPid.get(ev.pid);
      if (a && vv && a.team !== vv.team) {
        firstContact = { t: w.t - w.t0 };
        for (const q of [a, vv]) firstContact[q.team] = w.nav.areas[q.ai].place || '';
      }
    }
    if (ev.type === 'kill' && ev.attacker != null) {
      const a = w.byPid.get(ev.attacker), vv = w.byPid.get(ev.pid);
      const left = w.players.some((q) => q.alive && q.team === vv.team);
      if (a && a.alive && a.team !== vv.team && left && Math.hypot(a.vx, a.vy) < 60) kills.push({ pid: a.pid, t: w.t, x: a.x, y: a.y, t3: null });
    }
  });
  return {
    finish() {
      off();
      for (const L of lives.values()) done.push(L);
      lives.clear();
      return analyseLives(done, kills, firstContact, M);
    },
  };
}

function quant(arr, qs = [0.1, 0.25, 0.5, 0.75, 0.9]) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const at = (q) => { const x = (a.length - 1) * q, i = Math.floor(x); return a[i] + (a[Math.min(a.length - 1, i + 1)] - a[i]) * (x - i); };
  const o = {};
  for (const q of qs) o['p' + Math.round(q * 100)] = Math.round(at(q) * 1000) / 1000;
  o.n = a.length;
  return o;
}

function modeOf(s) { return s.s < STILL ? 0 : s.s > MOVING ? (s.duck ? 3 : s.walk ? 1 : 2) : -1; }

function runLengths(S, pred) {
  const out = [];
  let n = 0;
  for (const s of S) { if (pred(s)) n++; else { if (n >= 4) out.push(n / HZ); n = 0; } }
  if (n >= 4) out.push(n / HZ);
  return out;
}

// one round's movement record (per-round sums and lists; movementSummary pools them)
function analyseLives(lives, kills, firstContact, M) {
  const R = M && M.gait ? M.gait.hear_radius : 1250;
  const rec = { modes: { T: [0, 0, 0, 0], CT: [0, 0, 0, 0] }, n: { T: 0, CT: 0 }, speed: new Array(SPEED_BINS.length - 1).fill(0),
    walkDe: DE_BINS.slice(0, -1).map(() => [0, 0]), walkEp: [], runEp: [], holdEp: [], calm: [0, 0], onset: [], exposures: [],
    windows: [], postKill: kills.filter((k) => k.disp != null).map((k) => k.disp), firstContact,
    hold: { n: 0, modes: [0, 0, 0, 0], duck: 0, still: [], alive: 0 }, stops: [] };
  for (const L of lives) {
    const S = L.S;
    for (const s of S) {
      rec.n[L.team]++;
      const m = modeOf(s);
      if (m >= 0) rec.modes[L.team][m]++;
      const f = s.s / Math.max(1, s.max);
      for (let i = 0; i + 1 < SPEED_BINS.length; i++) if (f >= SPEED_BINS[i] && f < SPEED_BINS[i + 1]) { rec.speed[i]++; break; }
      if (s.s > MOVING && !s.duck && !(s.sees || s.hurt) && Number.isFinite(s.de)) {
        for (let i = 0; i + 1 < DE_BINS.length; i++) if (s.de >= DE_BINS[i] && s.de < DE_BINS[i + 1]) { rec.walkDe[i][0] += s.walk ? 1 : 0; rec.walkDe[i][1]++; break; }
      }
    }
    // holding an area, calm (no enemy seen, not hurt in 3 s, not firing): mode shares and still stretches
    const loc = holdLocal(S);
    rec.hold.alive += S.length;
    let sn = 0;
    for (let i = 0; i <= S.length; i++) {
      const h = i < S.length && loc[i] && !S[i].sees && !S[i].hurt && !S[i].fire;
      if (h) { rec.hold.n++; if (S[i].duck) rec.hold.duck++; const m = modeOf(S[i]); if (m >= 0) rec.hold.modes[m]++; }
      if (h && S[i].s < STILL) sn++;
      else { if (sn >= 1) rec.hold.still.push(sn / HZ); sn = 0; }
    }
    // stops out of a fight (build_movement.stops): a still stretch (>= 0.25 s) reached from >= 0.6 x max speed within
    // 0.75 s, no shot within 0.5 s; counter-strafe = the wish points against the velocity (cos < -0.5) while slowing
    for (let i = 1; i < S.length; i++) {
      if (!(S[i].s < STILL) || S[i - 1].s < STILL) continue;
      let len = 0;
      while (i + len < S.length && S[i + len].s < STILL) len++;
      if (len < 4) continue;
      let d = -1;
      for (let b = 1; b <= 12 && i - b >= 0; b++) if (S[i - b].s / Math.max(1, S[i - b].max) >= 0.6) { d = i - b; break; }
      if (d < 0) continue;
      let fire = false;
      for (let k = Math.max(0, d - 8); k < Math.min(S.length, i + 8); k++) if (S[k].fire) { fire = true; break; }
      if (fire) continue;
      let cs = false;
      for (let k = d; k < i; k++) {
        const q = S[k], wl = Math.hypot(q.wx, q.wy), vl = Math.hypot(q.vx, q.vy);
        if (wl > 0 && vl > 5 && (q.wx * q.vx + q.wy * q.vy) / (wl * vl) < -0.5) { cs = true; break; }
      }
      rec.stops.push([cs ? 1 : 0, (i - d) / HZ, S[i].de < R ? 1 : 0]);
    }
    rec.walkEp.push(...runLengths(S, (s) => modeOf(s) === 1));
    rec.runEp.push(...runLengths(S, (s) => modeOf(s) === 2));
    rec.holdEp.push(...runLengths(S, (s) => s.s < 20));
    // crouch at calm holds
    let st = -1;
    for (let i = 0; i <= S.length; i++) {
      const calm = i < S.length && S[i].s < STILL && !S[i].sees && !S[i].hurt && !S[i].fire;
      if (calm) { rec.calm[1]++; if (S[i].duck) rec.calm[0]++; if (st < 0) st = i; }
      else if (st >= 0) {
        if (i - st >= HZ) { let o = Infinity; for (let k = st; k < i; k++) if (S[k].duck) { o = (k - st) / HZ; break; } rec.onset.push(o); }
        st = -1;
      }
    }
    // exposures (peeks)
    for (let i = 8; i < S.length; i++) {
      if (!S[i].los) continue;
      let prev = false;
      for (let k = 1; k <= 8; k++) if (S[i - k].los) { prev = true; break; }
      if (prev) continue;
      let mv = false;
      for (let k = 0; k <= 4 && i - k >= 0; k++) if (S[i - k].s > MOVING) { mv = true; break; }
      if (!mv) continue;
      const s = S[i], f = s.s / Math.max(1, s.max);
      const a = S[i - 4], dx = s.x - a.x, dy = s.y - a.y, Ld = Math.max(Math.hypot(dx, dy), 1e-6);
      const over = i + 8 < S.length ? ((S[i + 8].x - s.x) * dx + (S[i + 8].y - s.y) * dy) / Ld : NaN;
      let lost = 99;
      for (let k = 1; k <= 24; k++) { if (i + k >= S.length) break; if (!S[i + k].los) { lost = k; break; } }
      const back = lost <= 12 && over < 0;
      const type = s.duck ? 1 : back ? 2 : f >= 0.7 && over > 40 ? 3 : f < 0.6 ? 4 : 5;
      rec.exposures.push([Math.round(f * 1000) / 1000, Number.isFinite(over) ? Math.round(over) : null, type]);
    }
    for (const win of pathWindows(S)) rec.windows.push(win.map((q) => [Math.round(q[0]), Math.round(q[1]), Math.round(q[2]), q[3] < R ? 1 : 0]));
  }
  return rec;
}

// pools round records into the runner summary's `movement` block (geometry needs the nav mesh)
export function movementSummary(recs, nav) {
  const r3 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);
  const modes = {};
  for (const side of ['T', 'CT', 'all']) {
    const c = [0, 0, 0, 0]; let n = 0;
    for (const r of recs) for (const tm of side === 'all' ? ['T', 'CT'] : [side]) { for (let i = 0; i < 4; i++) c[i] += r.modes[tm][i]; n += r.n[tm]; }
    modes[side] = { still: r3(c[0] / n), walk: r3(c[1] / n), run: r3(c[2] / n), crouch: r3(c[3] / n), n };
  }
  const sp = new Array(SPEED_BINS.length - 1).fill(0);
  for (const r of recs) r.speed.forEach((v, i) => { sp[i] += v; });
  const spN = sp.reduce((a, b) => a + b, 0) || 1;
  const wd = DE_BINS.slice(0, -1).map(() => [0, 0]);
  for (const r of recs) r.walkDe.forEach(([a, b], i) => { wd[i][0] += a; wd[i][1] += b; });
  const exp = recs.flatMap((r) => r.exposures);
  const mix = {};
  TYPES.forEach((t, k) => { mix[t] = r3(exp.filter((e) => e[2] === k).length / Math.max(1, exp.length)); });
  const calm = recs.reduce((a, r) => [a[0] + r.calm[0], a[1] + r.calm[1]], [0, 0]);
  const onset = recs.flatMap((r) => r.onset);
  const ts = [0, 0.25, 0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24];
  const out = {
    modes, speed_hist: { bins: SPEED_BINS.slice(0, -1), all: sp.map((v) => r3(v / spN)) },
    walk_share_by_d_eff: { bins: DE_BINS.slice(0, -1), all: wd.map(([a, b]) => (b >= 200 ? r3(a / b) : null)), n: wd.map(([, b]) => b) },
    walk_share_moving: null,
    episodes: { walk_s: quant(recs.flatMap((r) => r.walkEp)), run_s: quant(recs.flatMap((r) => r.runEp)), hold_s: quant(recs.flatMap((r) => r.holdEp)) },
    crouch_hold: { share_calm_still: r3(calm[0] / Math.max(1, calm[1])), n_holds: onset.length,
      crouched_by: ts.map((t) => [t, r3(onset.filter((o) => o <= t).length / Math.max(1, onset.length))]) },
    peeks: { n: exp.length, type_mix: mix, speed_frac: quant(exp.map((e) => e[0])), overshoot_u: quant(exp.map((e) => e[1]).filter((x) => x != null)) },
    post_kill: { n: recs.reduce((a, r) => a + r.postKill.length, 0), disp_3s: quant(recs.flatMap((r) => r.postKill)),
      share_over_150: r3(recs.flatMap((r) => r.postKill).filter((d) => d > 150).length / Math.max(1, recs.reduce((a, r) => a + r.postKill.length, 0))) },
  };
  // holding an area (calm): mode shares, still stretches, share of alive time
  {
    const c = [0, 0, 0, 0]; let n = 0, alive = 0, duck = 0;
    for (const r of recs) { if (!r.hold) continue; for (let i = 0; i < 4; i++) c[i] += r.hold.modes[i]; n += r.hold.n; alive += r.hold.alive; duck += r.hold.duck || 0; }
    out.hold = { share_of_alive_time: r3(n / Math.max(1, alive)), duck_share: r3(duck / Math.max(1, n)), modes: { still: r3(c[0] / Math.max(1, n)), walk: r3(c[1] / Math.max(1, n)), run: r3(c[2] / Math.max(1, n)), crouch: r3(c[3] / Math.max(1, n)), n },
      still_s: quant(recs.flatMap((r) => (r.hold ? r.hold.still : []))) };
  }
  // stops out of a fight
  {
    const st = recs.flatMap((r) => r.stops || []);
    const share = (a) => (a.length ? r3(a.filter((x) => x[0]).length / a.length) : null);
    out.stops = { n: st.length, counter_strafe_share: share(st), counter_strafe_share_near: share(st.filter((x) => x[2])),
      counter_strafe_share_far: share(st.filter((x) => !x[2])), duration_s: quant(st.map((x) => x[1])) };
  }
  // moving samples that walk (all moving, like the pro walk_share_moving)
  let wN = 0, wW = 0;
  for (const r of recs) { wW += r.modes.T[1] + r.modes.CT[1]; wN += r.modes.T[1] + r.modes.CT[1] + r.modes.T[2] + r.modes.CT[2]; }
  out.walk_share_moving = r3(wW / Math.max(1, wN));
  // path geometry with the same nav code as the pro windows
  if (nav) {
    const ratio = [], clear = [], clearD = [], clearS = [];
    for (const r of recs) for (const win of r.windows) {
      const g = windowGeometry(nav, win);
      if (!g) continue;
      ratio.push(g.ratio);
      for (const [c, , i] of g.corners) { clear.push(c); (win[i][3] ? clearD : clearS).push(c); }
    }
    out.path = { n_windows: ratio.length, ratio: quant(ratio), corners: { all: quant(clear), danger: quant(clearD), safe: quant(clearS) } };
  }
  // first contact per callout
  const fc = { T: {}, CT: {} };
  const fcs = recs.map((r) => r.firstContact).filter(Boolean);
  for (const side of ['T', 'CT']) {
    const by = {};
    for (const c of fcs) if (c[side]) (by[c[side]] ||= []).push(c.t);
    for (const [pl, arr] of Object.entries(by)) fc[side][pl] = { p50: quant(arr).p50, n_rounds: arr.length, share: r3(arr.length / Math.max(1, recs.length)) };
  }
  fc.all = quant(fcs.map((c) => c.t));
  out.first_contact = fc;
  return out;
}

// the pro block of movement.json in the layout of the summary's `movement` block (the runner's reference)
export function movementReference(M) {
  if (!M) return null;
  const pm = M.modes || {};
  return {
    source: 'data/stats/movement.json (cs2bot/stats/build_movement.py)',
    modes: { T: pm.T, CT: pm.CT, all: pm.all }, speed_hist: M.speed_hist, walk_share_by_d_eff: M.gait && M.gait.walk_share_by_d_eff,
    walk_share_moving: M.gait && M.gait.walk_share_moving, episodes: M.episodes,
    crouch_hold: M.crouch_hold && { share_calm_still: M.crouch_hold.share_calm_still, crouched_by: M.crouch_hold.crouched_by },
    peeks: M.peeks && { n: M.peeks.n, type_mix: M.peeks.type_mix, speed_frac: M.peeks.speed_frac, overshoot_u: M.peeks.overshoot_u },
    post_kill: M.post_kill && M.post_kill['3s'] && { disp_3s: M.post_kill['3s'].disp, share_over_150: M.post_kill['3s'].share_over_150 },
    path: M.path && { ratio: M.path.ratio, corners: { all: M.path.corners.all, danger: M.path.corners.danger, safe: M.path.corners.safe } },
    first_contact: M.first_contact,
    stops: M.stops && { n: M.stops.n, counter_strafe_share: M.stops.counter_strafe_share, counter_strafe_share_near: M.stops.counter_strafe_share_near,
      counter_strafe_share_far: M.stops.counter_strafe_share_far, duration_s: M.stops.duration_s },
    hold: M.hold && M.hold.all && { share_of_alive_time: M.hold.share_of_alive_time, modes: M.hold.all.modes, still_s: M.hold.all.still_s,
      press_share: M.hold.all.press_share, radius_u: M.hold.radius_u, duck_share: M.hold.duck && M.hold.duck.share },
  };
}
