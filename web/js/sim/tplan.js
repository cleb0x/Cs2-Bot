// T round plans copied from pro rounds (docs/SIM.md "T plans: copied from pro rounds", data/stats/tplans.json,
// cs2bot/stats/build_tplans.py).
//
// What the Ts do before the plant is a plan a real pro team played: at freeze end the team samples one train round of
// its buy class (full: >= 4 rifles / snipers; other) from the library, each library round weighted by the inverse
// probability that a round is still uncensored at its commit time (so the drawn commit times follow the Kaplan-Meier
// estimate that keeps the rounds in which the Ts died before stepping onto a site). Every bot takes one pro's route:
// the bomb carrier the pro who planted (else who carried the bomb at the commit), the others by spawn spot. A route is
// the pro's own steps: the places he passed through ('via': where he entered each) and the areas he held ('hold':
// >= 1 s holding an area; the spot and view yaw he held, and until when). The bot holds a spot until the pro left it
// (absolute round time), so the team's spread, waits, lurks, fakes, rushes and the commit keep the pro team's timing;
// in contact the measured decision model (or the rule scores) chooses what to do and the route resumes after.
//
// Commit: the plan's target site is the pro round's plant site (else its first entry), its commit time the first pro T
// on it; it times the execute utility (P.arrive). A bot whose pro died before the plant holds the pro's last spot and
// goes onto the target site at the commit. The bomb carrier plants when his route is done and he stands in the target
// site's plant zone, or when the clock leaves only the plant time and his way to a plant spot.
// Re-plan: after the first bot steps onto the target site and before the plant, the team switches to the other site
// with the measured hazard (tplans.json switch.sim: pros' rate of a first entry onto the other site after the commit).
//
//   const TP = prepareTPlans(doc, ctx)             // once per context (tplans.json is required)
//   const planner = new TPlanner(brain, TP)        // per rule brain (T)
//   planner.init(mine) -> plan                     // at the first tick of the round
//   planner.team()                                 // 8 Hz team layer: site entry, switch hazard
//   planner.player(p, m, info) -> plan intent | null   // the route intent of one player (null: no plan for him)

const SITES = ['A', 'B'];

export function prepareTPlans(doc, ctx) {
  if (!doc || !doc.library || !doc.library.length) throw new Error('sim: tplans.json has no plan library');
  const nav = ctx.nav;
  const places = doc.places;
  const snap = (x, y, z) => nav.nearest(x, y, z, 160) || nav.nearest(x, y, z, 400, { twoWay: true });
  const lib = [];
  for (const R of doc.library) {
    const players = R.players.map((pl) => {
      const steps = [];
      for (const s of pl.steps) {
        const [kind, pi, tIn, tOut, x, y, z, yaw] = s;
        const q = snap(x, y, z);
        if (!q) continue;
        steps.push({ hold: kind === 1, place: places[pi] || '', tIn, tOut, spot: { x: q.x, y: q.y, z: q.z, ai: q.ai, yaw: yaw ?? null, place: places[pi] || '' } });
      }
      return { spawn: pl.spawn, bomb0: !!pl.bomb0, planter: !!pl.planter, carrier: !!pl.carrier, death: pl.death_t, steps };
    });
    let plant = null;
    if (R.plant) { const q = snap(R.plant[0], R.plant[1], R.plant[2]); if (q) plant = { x: q.x, y: q.y, z: q.z, ai: q.ai }; }
    lib.push({ id: R.id, cls: R.cls, site: R.site, lanes: R.lanes || '', commit: R.commit_t, commitH: R.commit_H, plantT: R.plant_t, plant, w: R.w, players });
  }
  const sw = doc.switch && doc.switch.sim ? doc.switch.sim.w : null;
  const H = doc.commit_hazard;
  const haz = H ? { bin: H.bin_s, h0: H.log_h0.map(Math.exp), form: H.form || 'symmetric', beta: H.beta || { alive_diff: H.beta_alive_diff } } : null;
  return { lib, switchW: sw, places, haz };
}

// the commit hazard without the class term (it cancels): h0(t) exp(g(d, t)), d = own alive - enemies alive (scoreboard),
// t = round time (build_tplans.numbers_terms: symmetric b d, or b_behind min(d, 0) + b_ahead max(d, 0) [+ b_behind_t
// min(d, 0) t / 60])
export function commitRate(Z, t, d) {
  const B = Z.beta;
  let g;
  if (Z.form === 'symmetric') g = B.alive_diff * d;
  else {
    const neg = Math.min(d, 0);
    g = B.behind * neg + B.ahead * Math.max(d, 0) + (Z.form === 'behind_ahead_t' ? B.behind_x_t_min * neg * t / 60 : 0);
  }
  return Z.h0[Math.min(Z.h0.length - 1, Math.max(0, Math.floor(t / Z.bin)))] * Math.exp(g);
}

// the team's buy class as the Ts know it at freeze end (build_tplans.t_class): >= 4 rifles / snipers = full
export function tClass(world, mine) {
  const n = mine.filter((p) => ['rifle', 'sniper'].includes(world.cb.category(p.primary_id))).length;
  return n >= 4 ? 'full' : 'other';
}

function polyContains(poly, x, y) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// on a site as build_tplans.on_site defines it: nav place BombsiteX inside the map.json bombsite outline
export function onSite(world, p) {
  const pl = world.nav.areas[p.ai] ? world.nav.areas[p.ai].place : '';
  for (const s of SITES) if (pl === 'Bombsite' + s && polyContains(world.ctx.map.bombsites[s].poly, p.x, p.y)) return s;
  return null;
}

// all permutations of [0..n) (n <= 5)
function perms(n) {
  if (n <= 1) return [[...Array(n).keys()]];
  const out = [];
  for (const p of perms(n - 1)) for (let i = 0; i <= p.length; i++) out.push([...p.slice(0, i), n - 1, ...p.slice(i)]);
  return out;
}

// where a library player is at time t (the step whose window contains t, else the last one before), or null if dead
function posAt(pl, t) {
  if (pl.death != null && pl.death <= t) return null;
  let last = null;
  for (const s of pl.steps) { if (s.tIn > t) break; last = s; }
  return last ? last.spot : (pl.steps[0] ? pl.steps[0].spot : null);
}

export class TPlanner {
  constructor(brain, TP) {
    this.b = brain; this.w = brain.w; this.TP = TP;
    this.rng = brain.rng.fork('tplan');
  }

  // sample the plan and give each bot a pro's route; returns the plan object of the rule brain
  init(mine) {
    const w = this.w, rng = this.rng, TP = this.TP;
    const cls = tClass(w, mine);
    const fixed = w.scenario.plan && w.scenario.plan.T;
    let cand = TP.lib.filter((R) => R.cls === cls);
    if (fixed && fixed.site) {
      // a scenario asks for a site (and a lane by its plan name: 'long' / 'short' / 'tunnels' / 'doors')
      const lane = fixed.name ? ['long', 'short', 'tunnels', 'doors'].find((k) => fixed.name.toLowerCase().includes(k)) : null;
      const f = TP.lib.filter((R) => R.site === fixed.site && (!lane || R.lanes.split('+').includes(lane)));
      cand = f.length ? f : TP.lib.filter((R) => R.site === fixed.site);
    }
    if (!cand.length) cand = TP.lib;
    const t0 = w.t;
    // the bots' positions now: at freeze end every bot is on a spawn spot (the pros' too); a scenario that starts later
    // or with fewer Ts takes the library round whose alive pros were closest to the bots at that time
    let R, assign;
    const late = t0 > 1 || mine.length < 5;
    if (!late) {
      R = cand[rng.weighted(cand.map((q) => q.w))];
      assign = this._assign(R, mine, t0, true);
    } else {
      let best = Infinity;
      for (const q of cand) {
        const a = this._assign(q, mine, t0, false);
        if (a && a.cost < best) { best = a.cost; R = q; assign = a; }
      }
      if (!R) { R = cand[rng.weighted(cand.map((q) => q.w))]; assign = this._assign(R, mine, t0, true); }
    }
    // the commit: the pro team's accumulated commit hazard at its commit (E) is what this team must accumulate, with its
    // own numbers, before it commits (H); until then P.arrive is the predicted commit time (execute utility timing)
    const plan = { kind: 'T', name: `pro round ${R.id} (${R.site} ${R.lanes}, commit ${R.commit} s)`, site: R.site, arrive: R.commit, lib: R.id, cls,
      smokes: 0, phase: 'default', entered: null, switched: null, tc: R.commit, E: R.commitH, H: 0, hT: t0, commitAt: null, shift: 0 };
    if (!TP.haz || R.commitH == null) { plan.commitAt = R.commit; plan.H = plan.E = 0; }
    else if (t0 > 0) {
      // a scenario that starts later: the hazard of the time before it, with the numbers it starts with
      const d = mine.length - w.memory[this.b.team].enemiesAlive;
      for (let tt = 0; tt < t0; tt += 1) plan.H += commitRate(TP.haz, tt, d) * Math.min(1, t0 - tt);
      if (plan.H >= plan.E) { plan.commitAt = t0; plan.shift = t0 - plan.tc; }
    }
    const plantGo = R.plantT != null ? R.plantT - (w.rules.plantTime ?? 3.125) : null;
    mine.forEach((p, i) => {
      const m = this.b.mind(p.pid);
      const src = R.players[assign.idx[i]];
      // steps still ahead at the start time (a scenario that starts mid-round skips the pro's earlier steps)
      let steps = src.steps.filter((s) => s.tOut > t0).map((s) => ({ ...s, spot: { ...s.spot } }));
      // the pro's plant time is the plant's end (bomb_planted): he stood at his plant spot planting for the game's plant
      // time before it, so the planter's route ends when the pro began to plant
      if (src.planter && plantGo != null) steps = steps.filter((s) => s.tIn < plantGo).map((s) => (s.tOut > plantGo ? { ...s, tOut: plantGo } : s));
      m.role = `pro ${assign.idx[i] + 1}` + (src.planter ? ' (planter)' : src.carrier ? ' (bomb)' : '');
      // the planter follows the pro who planted to his plant spot; in a library round without a plant (the Ts died, won
      // by kills or ran out of time) nobody planted, so the bomb carrier copies his pro only until the commit and then
      // goes onto the target site like any carrier without a planter's route
      m.route = { steps, src: assign.idx[i], planter: src.planter, death: src.death, plant: R.plant, plantT: R.plantT, plantGo };
      m.stop = 0; m.orphanGo = false;
    });
    this.R = R;
    return plan;
  }

  // bots -> library players: the bomb carrier to the planter (or the pro carrying the bomb at the commit), the rest by
  // the smallest summed distance between the bots and the pros' positions at time t (spawn spots at freeze end)
  _assign(R, mine, t, force) {
    const n = mine.length;
    const pos = R.players.map((pl) => (t <= 1 ? { x: pl.spawn[0], y: pl.spawn[1] } : posAt(pl, t)));
    const alive = R.players.map((pl, j) => (pos[j] ? j : -1)).filter((j) => j >= 0);
    if (alive.length < n && !force) return null;
    const pool = alive.length >= n ? alive : R.players.map((_, j) => j);
    const bombJ = R.players.findIndex((pl) => pl.planter) >= 0 ? R.players.findIndex((pl) => pl.planter) : R.players.findIndex((pl) => pl.carrier);
    const carrierI = mine.findIndex((p) => p.has_bomb);
    let best = null;
    // choose n of the pool (pool <= 5) and a permutation
    const combos = [];
    const pick = (start, acc) => { if (acc.length === n) { combos.push(acc.slice()); return; } for (let k = start; k < pool.length; k++) { acc.push(pool[k]); pick(k + 1, acc); acc.pop(); } };
    pick(0, []);
    const P = perms(n);
    for (const c of combos) {
      for (const pr of P) {
        const idx = pr.map((k) => c[k]);
        if (carrierI >= 0 && bombJ >= 0 && pool.includes(bombJ) && idx[carrierI] !== bombJ) continue;
        let cost = 0;
        for (let i = 0; i < n; i++) {
          const q = pos[idx[i]] || { x: R.players[idx[i]].spawn[0], y: R.players[idx[i]].spawn[1] };
          cost += Math.hypot(mine[i].x - q.x, mine[i].y - q.y);
        }
        if (!best || cost < best.cost) best = { idx, cost };
      }
    }
    return best;
  }

  // 8 Hz team layer: the team's first entry onto the target site, then the switch hazard until the plant
  team() {
    const w = this.w, P = this.b.plan;
    if (P.phase === 'planted') return;
    this._commitClock();
    if (!P.entered) {
      for (const pid of this.b.pids) {
        const p = w.byPid.get(pid);
        if (p && p.alive && onSite(w, p) === P.site) { P.entered = w.t; break; }
      }
      return;
    }
    const W = this.TP.switchW;
    if (!W || P.switched) return;
    const mem = w.memory[this.b.team];
    const nT = this.b.pids.filter((pid) => { const q = w.byPid.get(pid); return q && q.alive; }).length;
    const x = [1, nT - mem.enemiesAlive, w.timeLeft() / 60];
    let lh = 0; for (let k = 0; k < W.length; k++) lh += W[k] * x[k];
    const dt = 8 / 64;
    if (this.rng() < 1 - Math.exp(-Math.exp(lh) * dt)) {
      const other = P.site === 'A' ? 'B' : 'A';
      P.switched = { t: w.t, from: P.site };
      P.site = other; P.entered = null; P.arrive = w.t; if (P.commitAt == null) { P.commitAt = w.t; P.shift = w.t - P.tc; }
      for (const pid of this.b.pids) {
        const m = this.b.mind(pid);
        if (m.route) { m.route.steps = []; m.route.planter = false; m.route.plant = null; m.stop = 0; m.orphanGo = true; m.plantSpot = null; }
        m.dirty = true;
      }
    }
  }

  // the team's commit clock (8 Hz): accumulate h0(t) exp(g(d, t)) with d = own alive - enemies alive (scoreboard); the
  // pro team stepped onto the site when its accumulated hazard reached E, so this team plans its first entry for when
  // its own reaches E: a pro-like course of numbers enters at the pro's time; picks bring it forward, losses push it back
  // (tplans.json commit_hazard). P.arrive = the predicted entry with the numbers as they are now (it times the execute
  // utility). The team leaves for the site (P.commitAt) once the predicted entry is no farther away than the way of its
  // quickest player onto the site, so that the first T steps onto it at the predicted time
  _commitClock() {
    const w = this.w, P = this.b.plan, Z = this.TP.haz;
    if (P.commitAt != null || !Z) return;
    const t = w.t, dt = t - P.hT;           // round time (s since freeze end)
    P.hT = t;
    const nT = this.b.pids.filter((pid) => { const q = w.byPid.get(pid); return q && q.alive; }).length;
    const d = nT - w.memory[this.b.team].enemiesAlive;
    const rate = (tt) => commitRate(Z, tt, d);
    if (dt > 0) P.H += rate(t - dt / 2) * dt;
    let left = P.E - P.H, tt = t;
    while (left > 0 && tt < 200) {
      const r = rate(tt + 0.5);
      if (r >= left) { tt += left / r; left = 0; } else { left -= r; tt += 1; }
    }
    P.arrive = tt;
    // the way onto the site (nav path at running speed): recomputed once a second, and at every update in the last second
    // before the release
    if (P.leadT == null || t - P.leadT >= 1 || P.arrive - P.lead <= t + 1) { P.lead = this._lead(); P.leadT = t; }
    if (P.arrive - P.lead <= t) { P.commitAt = t; P.arrive = t + P.lead; P.shift = P.arrive - P.tc; }
  }

  // the quickest way of a living bot onto the target site: to the first step of his route on it, else to the site goal
  _lead() {
    const w = this.w, P = this.b.plan, S = w.ctx.spots;
    let best = Infinity;
    for (const pid of this.b.pids) {
      const p = w.byPid.get(pid);
      if (!p || !p.alive) continue;
      const m = this.b.mind(pid), R = m.route;
      let g = null;
      if (R) for (let k = m.stop; k < R.steps.length; k++) if (R.steps[k].place === 'Bombsite' + P.site) { g = R.steps[k].spot; break; }
      if (!g) g = S.siteCenter[P.site];
      if (g) best = Math.min(best, this._pathTime(p, p, g));
    }
    return Number.isFinite(best) ? best : 0;
  }

  // sim time of a pro time tau: before his commit it is tau (cut at the bots' commit if that came first); after it,
  // tau shifted by the difference between the commits; Infinity while the bots have not committed
  _simTime(tau) {
    const P = this.b.plan;
    if (tau < P.tc) return P.commitAt != null ? Math.min(tau, P.commitAt) : tau;
    return P.commitAt != null ? tau + P.shift : Infinity;
  }

  // the route intent of player p before the plant: { intent, goal, holdYaw, mode, action } or null
  player(p, m, info) {
    const w = this.w, P = this.b.plan, b = info.bomb, R = m.route, S = w.ctx.spots;
    if (!R) return null;
    const steps = R.steps;
    // advance along the pro's steps: a hold is left at the pro's time (absolute), at once if he arrives after it
    while (m.stop < steps.length) {
      const st = steps[m.stop];
      // once the team has committed, what the pro did before his commit is over: from wherever the bot is he takes
      // the shortest way to the pro's first step of the execute (a bot behind his pro's timeline cuts the route)
      if (P.commitAt != null && st.tOut <= P.tc) { m.stop++; continue; }
      const here = this._reached(p, st);
      if (st.hold) {
        // he leaves when the pro left, or earlier so as to reach the next step when the pro reached it (a bot who
        // walks where the pro ran, or holds a spot farther back, keeps the pro's arrival times)
        const nx = steps[m.stop + 1];
        if (nx && st.next == null) st.next = this._pathTime(p, st.spot, nx.spot);
        const leave = nx ? Math.min(this._simTime(st.tOut), this._simTime(nx.tIn) - st.next) : this._simTime(st.tOut);
        if (w.t >= leave) { m.stop++; continue; }
        break;
      }
      // a step of the pro's execute waits for the team's commit
      if (st.tIn >= P.tc && P.commitAt == null) break;
      // a via is passed once he stands in its place, or is closer to the next step than the via is (he went round it)
      const pl = w.nav.areas[p.ai] ? w.nav.areas[p.ai].place : '';
      const nx = steps[m.stop + 1];
      const past = nx && Math.hypot(p.x - nx.spot.x, p.y - nx.spot.y) < Math.hypot(st.spot.x - nx.spot.x, st.spot.y - nx.spot.y);
      if (here || pl === st.place || past) { m.stop++; continue; }
      break;
    }
    const done = m.stop >= steps.length;
    // the bomb carrier: plant when his route is done (the pro planted there) and he stands in the target site's plant
    // zone; or, in any plant zone, plant where he stands once the clock no longer leaves the plant time and his way to
    // where he would plant (checked at every decision, 8 Hz)
    if (p.has_bomb && b.state === 'carried') {
      const zone = S.plantSite(p.x, p.y, p.z);
      const plantS = w.rules.plantTime ?? 3.125;
      const endSpot = R.planter && !done ? steps[steps.length - 1].spot : m.plantSpot && m.plantSite === P.site ? m.plantSpot : null;
      // his way to it (nav path at running speed), recomputed once a second
      if (!endSpot) m.plantWay = null;
      else if (!m.plantWay || w.t - m.plantWay.t >= 1) m.plantWay = { t: w.t, v: this._pathTime(p, p, endSpot) };
      const travel = endSpot ? m.plantWay.v : 0;
      // behind his pro: the pro had begun to plant by now (shifted like the execute)
      const behind = R.planter && !done && R.plantGo != null && w.t >= this._simTime(R.plantGo);
      // the plant needs him standing (< 30 u/s): his braking time with the game's friction, plus one decision period
      let vx = p.vx, vy = p.vy, brake = 0;
      while (Math.hypot(vx, vy) >= 30 && brake < 2) { [vx, vy] = w.ctx.mv.step(vx, vy, 0, 0, 0, 1 / 64); brake += 1 / 64; }
      const late = w.timeLeft() < plantS + travel + brake + 8 / 64;
      const routeDone = done || !R.planter || behind;
      // late for the clock, or behind his pro's plant time: plant where he stands
      if (zone && (late || (behind && zone === P.site)) && !(m.plantSpot && m.plantSpot.here)) { m.plantSite = zone; m.plantSpot = { x: p.x, y: p.y, z: p.z, ai: p.ai, here: true }; }
      if (zone && ((zone === P.site && routeDone && P.commitAt != null) || late)) {
        if (!m.plantSpot || m.plantSite !== zone) {
          m.plantSite = zone;
          const lib = R.plant && S.plantSite(R.plant.x, R.plant.y, R.plant.z) === zone ? { ...R.plant } : null;
          m.plantSpot = lib && Math.hypot(lib.x - p.x, lib.y - p.y) < 500 ? lib
            : S.sample(this.rng, 'plant_' + zone, (s) => S.plantSite(s.x, s.y, s.z) === zone, { sharpen: 1.2, jitter: false, weight: (s) => 1 / (1 + Math.hypot(s.x - p.x, s.y - p.y) / 300) });
        }
        if (m.plantSpot) return { intent: 'plant', goal: m.plantSpot, action: 'plant', mode: 'run' };
      }
      // carrying the bomb without the planter's route (picked it up, or the team switched): onto the target site at the commit
      if ((!R.planter || done) && P.commitAt != null) return this._toSite(p, m, P.site, 'push');
    }
    if (!done) {
      const st = steps[m.stop];
      const d = Math.hypot(p.x - st.spot.x, p.y - st.spot.y);
      if (st.hold && this._reached(p, st)) return { intent: 'hold', goal: st.spot, holdYaw: st.spot.yaw, mode: 'walk' };
      if (st.tIn >= P.tc && P.commitAt == null) {
        // waiting for the commit before the pro's execute: hold where the last step left him
        const prev = steps[m.stop - 1];
        if (!m.waitAt || m.waitAt.k !== m.stop) m.waitAt = { k: m.stop, spot: prev ? prev.spot : { x: p.x, y: p.y, z: p.z, ai: p.ai, yaw: null } };
        const q = m.waitAt.spot, dq = Math.hypot(p.x - q.x, p.y - q.y);
        if (dq > 90) return { intent: 'rotate', goal: q, mode: 'run', dist: dq };
        return { intent: 'hold', goal: q, holdYaw: q.yaw ?? null, mode: 'walk' };
      }
      // the step onto the target site is a push (he takes the site where the pro stepped on it)
      return { intent: st.place === 'Bombsite' + P.site ? 'push' : 'rotate', goal: st.spot, mode: 'run', dist: d };
    }
    // route done: the pro died here before the plant, the team switched site, or he waits for the plant. Hold the last
    // spot until the commit, then go onto the target site
    // (a pro who outlived the plant ends his route where he was at the plant: if the bots have not planted by then,
    // he goes onto the site too)
    const last = steps[steps.length - 1];
    const lateForPlant = R.plantT != null && w.t >= this._simTime(R.plantT);
    if (!m.orphanGo && P.commitAt != null && (R.death != null || !last || P.switched || lateForPlant) && onSite(w, p) !== P.site) m.orphanGo = true;
    if (m.orphanGo) return this._toSite(p, m, P.site, 'push');
    if (last) {
      const d = Math.hypot(p.x - last.spot.x, p.y - last.spot.y);
      if (d > 90) return { intent: 'rotate', goal: last.spot, mode: 'run', dist: d };
      return { intent: 'hold', goal: last.spot, holdYaw: last.spot.yaw, mode: 'walk' };
    }
    return { intent: 'hold', goal: null };
  }

  // travel time of player p from a to b: the nav path's length at his running speed (the weapon's max speed, game files)
  _pathTime(p, a, b) {
    const path = this.w.nav.findPath({ x: a.x, y: a.y, z: a.z, ai: a.ai }, { x: b.x, y: b.y, z: b.z, ai: b.ai });
    return (path ? path.length : Math.hypot(b.x - a.x, b.y - a.y)) / this.w.maxSpeed(p);
  }

  // onto the target site: the library plant position when the plan has one there, else the site's centre (measured
  // plant-spot centroid, spots.js); held once there
  _toSite(p, m, site, intent) {
    const w = this.w, S = w.ctx.spots;
    if (!m.siteGoal || m.siteGoal.site !== site) {
      const lib = m.route && m.route.plant && S.plantSite(m.route.plant.x, m.route.plant.y, m.route.plant.z) === site ? m.route.plant : null;
      const c = lib || S.siteCenter[site];
      m.siteGoal = c ? { site, x: c.x, y: c.y, z: c.z, ai: c.ai, yaw: null } : null;
    }
    const g = m.siteGoal;
    if (!g) return { intent: 'hold', goal: null };
    const d = Math.hypot(p.x - g.x, p.y - g.y);
    if (d > 120) return { intent, goal: g, mode: 'run', dist: d };
    return { intent: 'hold', goal: g, holdYaw: null, mode: 'walk' };
  }

  _reached(p, st) { return Math.hypot(p.x - st.spot.x, p.y - st.spot.y) < 90 && Math.abs(p.z - (st.spot.z ?? p.z)) < 70; }

  // [plan-decisions] the plan facts of player p that the measured decision model reads (cs2bot/brain/planfacts.py, the
  // same definitions on pro rounds): before the plant, the team's target site, whether it has left for the site
  // (P.commitAt: the release of the commit clock), whether its first T is on the site (P.entered), the seconds to the
  // planned entry (P.arrive), his path distance to the target site (area-graph field of ctplans.json `sites`) and
  // whether he stands on it. Only his own team's plan and his own position. null after the plant; a team that saves has
  // no target any more (as pro rounds without a commit: T_known 0, the distance to the nearer site)
  facts(p) {
    const w = this.w, P = this.b.plan;
    if (!P || P.phase === 'planted' || !P.site || w.bomb.state === 'planted') return null;
    const FF = w.ctx.ctplans && w.ctx.ctplans.fields;
    const fd = (s) => { const v = FF && p.ai != null && p.ai >= 0 ? FF[s][p.ai] : 3000; return Number.isFinite(v) ? v : 3000; };
    if (P.save) return { T_known: 0, T_to_entry: Infinity, T_dist: Math.min(fd('A'), fd('B')) };
    const d = fd(P.site);
    const entered = P.entered != null;
    return {
      T_known: 1, T_left: P.commitAt != null ? 1 : 0, T_entered: entered ? 1 : 0,
      T_to_entry: entered ? 0 : Math.max(0, P.arrive - w.t), T_since_entry: entered ? w.t - P.entered : 0,
      T_dist: d, T_on_target: onSite(w, p) === P.site ? 1 : 0,
    };
  }

  // after a detour (fetching the dropped bomb): continue with the first step not yet over
  resync(p, m) {
    const R = m.route;
    if (!R) return;
    while (m.stop < R.steps.length && this._simTime(R.steps[m.stop].tOut) <= this.w.t) m.stop++;
  }
}
